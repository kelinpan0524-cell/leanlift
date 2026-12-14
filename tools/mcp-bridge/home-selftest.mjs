// 家庭离线伴侣（home.mjs）自测：零依赖，直接运行 `node tools/mcp-bridge/home-selftest.mjs`。
//
// 使用临时本地回环（127.0.0.1）合成手机服务 + 真实子进程 MCP stdio，覆盖：
//   1) 安全边界：仅允许显式配对的私有局域网 IPv4 / 回环地址、拒绝公网/CGNAT/主机名/重定向/代理；
//   2) 原子 0600 私有存储与配置身份绑定：凭据不落盘不输出、配对缺失或变更即拒绝；
//   3) 异常/部分失败保留上一份有效快照（断连、500、401、paired:false、畸形响应、重定向）；
//   4) 真实子进程 MCP stdio 握手、全部 5 个只读工具、手机关停后的离线查询；
//   5) 语义准确性：明确报告 as-of / 边界限制 / 过期状态、绝不把旧计划叫“今天”、严格区分未同步与空数据、有界输入校验；
//   6) watch 有界间隔、防重叠执行与优雅停止。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  createHomeHandler,
  isAllowedLanOrLoopbackIpv4,
  isLoopbackIpv4,
  loadPairedConfig,
  readValidatedSnapshot,
  redactSecrets,
  startWatch,
  storePushedSnapshot,
  syncSnapshot,
  validatePushedSnapshot,
} from './home.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME_CLI = join(HERE, 'home.mjs');

let passed = 0;
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✕ ${name}\n    ${e.stack || e.message}`);
    process.exitCode = 1;
  }
}

function fmtLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function addDays(base, delta) {
  const d = new Date(base.getTime());
  d.setDate(d.getDate() + delta);
  return d;
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'baoji_home_selftest_'));
}

function writePairedConfig(file, { host = '127.0.0.1', port, token, apiVersion = 1, pairedAt }) {
  writeFileSync(
    file,
    JSON.stringify(
      {
        host,
        port,
        token,
        apiVersion,
        pairedAt: pairedAt ?? '2026-12-13T08:00:00.000Z',
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
}

/** 合成手机本地桥：按 lib/services/local_bridge.dart 真实 schema 返回响应，支持注入故障。 */
async function startSyntheticPhone(initialState = {}) {
  const state = {
    token: initialState.token ?? 'secret-token-baoji-test-9f8e7d6c5b4a',
    api: initialState.api ?? 1,
    app: initialState.app ?? 'baoji-timer',
    paired: initialState.paired ?? true,
    pairedDevices: initialState.pairedDevices ?? 1,
    sessions: initialState.sessions ?? sampleSessions(),
    summary: initialState.summary ?? sampleSummaryMarkdown(),
    todayPlan: initialState.todayPlan ?? sampleTodayPlan(fmtLocalDate(new Date())),
    delayMs: initialState.delayMs ?? 0,
    faults: initialState.faults ?? {}, // path -> function(req, res) | { status, headers, body }
    requests: [],
    inFlight: 0,
    maxInFlight: 0,
  };

  const server = http.createServer(async (req, res) => {
    state.inFlight++;
    if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight;
    const url = new URL(req.url, 'http://127.0.0.1');
    state.requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      auth: req.headers.authorization || '',
    });

    try {
      if (state.delayMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayMs));
      }

      const fault = state.faults[url.pathname];
      if (fault) {
        if (typeof fault === 'function') {
          await fault(req, res, state);
          return;
        }
        res.writeHead(fault.status ?? 500, fault.headers ?? { 'content-type': 'application/json' });
        res.end(fault.body ?? JSON.stringify({ error: 'injected fault' }));
        return;
      }

      const auth = req.headers.authorization || '';
      const authed = state.paired && auth === `Bearer ${state.token}`;

      if (req.method === 'GET' && url.pathname === '/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            app: state.app,
            api: state.api,
            paired: authed,
            pairedDevices: state.pairedDevices,
          }),
        );
        return;
      }

      if (!authed) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '未配对或令牌无效' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/sessions') {
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || 20)));
        const sliced = state.sessions.slice(-limit);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ count: sliced.length, sessions: sliced }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/summary') {
        res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
        res.end(state.summary);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/v1/today') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(state.todayPlan));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `未知接口：${url.pathname}` }));
    } finally {
      state.inFlight--;
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const { port } = server.address();
  return {
    port,
    state,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function sampleSessions() {
  return [
    {
      date: '2026-12-06',
      dayTitle: '推日 A',
      durationMin: 48,
      impression: 2,
      status: 'done',
      notes: '状态一般',
      exercises: [
        {
          name: '杠铃卧推',
          exerciseKey: '杠铃卧推',
          kind: 'compound',
          restSec: 120,
          target: '4×6-8',
          sets: [
            {
              weightKg: 60,
              reps: 8,
              rir: 4,
              rirRecorded: false,
              kind: 'warmup',
              doneAt: 1765000000000,
              painLevel: 0,
              painArea: '',
            },
            {
              weightKg: 80,
              reps: 8,
              rir: 2,
              rirRecorded: true,
              kind: 'working',
              doneAt: 1765000180000,
              painLevel: 0,
              painArea: '',
            },
            {
              weightKg: 80,
              reps: 7,
              rir: 1,
              rirRecorded: true,
              kind: 'working',
              doneAt: 1765000360000,
              painLevel: 0,
              painArea: '',
            },
          ],
        },
      ],
    },
    {
      date: '2026-12-10',
      dayTitle: '推日 A',
      durationMin: 52,
      impression: 3,
      status: 'done',
      notes: '推起顺畅',
      exercises: [
        {
          name: '平板卧推（改名测试）',
          exerciseKey: '杠铃卧推',
          kind: 'compound',
          restSec: 120,
          target: '4×6-8',
          sets: [
            {
              weightKg: 82.5,
              reps: 8,
              rir: 2,
              rirRecorded: true,
              kind: 'working',
              doneAt: 1765350000000,
              painLevel: 0,
              painArea: '',
            },
            {
              weightKg: 82.5,
              reps: 8,
              rir: 1,
              rirRecorded: true,
              kind: 'working',
              doneAt: 1765350200000,
              painLevel: 1,
              painArea: '右肩',
            },
          ],
        },
        {
          name: '哑铃侧平举',
          exerciseKey: '哑铃侧平举',
          kind: 'assistance',
          restSec: 60,
          target: '3×12-15',
          sets: [
            {
              weightKg: 10,
              reps: 15,
              rir: 1,
              rirRecorded: true,
              kind: 'working',
              doneAt: 1765350600000,
              painLevel: 0,
              painArea: '',
            },
          ],
        },
      ],
    },
  ];
}

function sampleSummaryMarkdown() {
  return [
    '## 当前计划与日程',
    '- 今天练：推日 A',
    '',
    '## 训练概要',
    '- 数据时间范围：2026-10-15 至 2026-12-10',
    '- 训练次数：2 次',
    '',
    '## 各动作累计容量（kg）',
    '- 杠铃卧推: 2520',
  ].join('\n');
}

function sampleTodayPlan(capturedDateStr) {
  const base = new Date(`${capturedDateStr}T12:00:00`);
  const next7 = [];
  for (let i = 0; i < 7; i++) {
    const dStr = fmtLocalDate(addDays(base, i));
    if (i % 2 === 0) {
      next7.push({
        date: dStr,
        title: i === 0 ? '推日 A' : `拉日 Day+${i}`,
        exercises: [
          {
            name: i === 0 ? '杠铃卧推' : '引体向上',
            exerciseKey: i === 0 ? '杠铃卧推' : '引体向上',
            sets: 4,
            repsMin: 6,
            repsMax: 8,
            restSec: 120,
            kind: 'compound',
            supersetTag: '',
          },
        ],
      });
    } else {
      next7.push({ date: dStr, title: null, exercises: [] });
    }
  }
  return {
    date: capturedDateStr,
    planName: '薄肌三分化',
    today: next7[0],
    next7,
  };
}

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOME_CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString()));
    child.stderr.on('data', (c) => (stderr += c.toString()));
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function spawnMcpClient(args, env = {}) {
  const child = spawn(process.execPath, [HOME_CLI, 'serve', ...args], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c.toString()));

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  const rawLines = [];
  rl.on('line', (line) => {
    rawLines.push(line);
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (parsed && parsed.id != null && pending.has(parsed.id)) {
      const { resolve } = pending.get(parsed.id);
      pending.delete(parsed.id);
      resolve(parsed);
    }
  });

  let nextId = 1;
  return {
    child,
    rawLines,
    getStderr: () => stderr,
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`MCP stdio 请求超时：${method} (stderr: ${stderr})`));
        }, 5000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    async close() {
      child.stdin.end();
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('close', () => resolve());
      });
      rl.close();
    },
  };
}

// ============================================================================
console.log('1) 网络与地址安全边界：');

await checkAsync('仅允许私有局域网 IPv4 与回环 IPv4，拒绝公网/CGNAT/链路本地/主机名/IPv6', async () => {
  for (const okIp of [
    '127.0.0.1',
    '127.0.1.1',
    '10.0.0.5',
    '10.255.255.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.18.70',
  ]) {
    assert.equal(isAllowedLanOrLoopbackIpv4(okIp), true, `应当允许 ${okIp}`);
  }
  for (const badHost of [
    'localhost',
    'example.com',
    '8.8.8.8',
    '1.1.1.1',
    '100.64.0.1', // CGNAT / Tailscale
    '100.100.72.2',
    '169.254.169.254', // link-local / metadata
    '0.0.0.0',
    '172.15.0.1',
    '172.32.0.1',
    '192.169.1.1',
    '224.0.0.1',
    '255.255.255.255',
    '010.0.0.1', // 八进制/前导零
    '192.168.01.5',
    '::1',
    '[::1]',
    'http://192.168.1.5',
    '192.168.1.5:8765',
    '127.0.0.1@evil.com',
    '',
  ]) {
    assert.equal(isAllowedLanOrLoopbackIpv4(badHost), false, `应当拒绝 ${badHost}`);
  }
});

await checkAsync('拒绝公网/非法主机配置，且绝不发起网络请求', async () => {
  const dir = makeTempDir();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '8.8.8.8', port: 8765, token: randomUUID() });
    assert.throws(() => loadPairedConfig({ configFile: cfg }), /私有局域网|回环|private|loopback/i);
    await assert.rejects(
      () => syncSnapshot({ configFile: cfg, cacheFile: cache }),
      /私有局域网|回环|private|loopback/i,
    );
    assert.equal(existsSync(cache), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('同步禁止跟随 HTTP 重定向，且忽略 HTTP_PROXY / ALL_PROXY', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  let trapHits = 0;
  const trapServer = http.createServer((req, res) => {
    trapHits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ trapped: true }));
  });
  await new Promise((r) => trapServer.listen(0, '127.0.0.1', r));
  const trapPort = trapServer.address().port;

  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    // 1) 设置恶意代理环境变量：直连同步必须忽略代理，不命中 trapServer
    const syncRes = await runCli(['sync', '--config', cfg, '--cache', cache], {
      HTTP_PROXY: `http://127.0.0.1:${trapPort}`,
      http_proxy: `http://127.0.0.1:${trapPort}`,
      ALL_PROXY: `http://127.0.0.1:${trapPort}`,
      NODE_USE_ENV_PROXY: '1',
    });
    assert.equal(syncRes.code, 0, `sync 应成功，实际 stderr=${syncRes.stderr}`);
    assert.equal(trapHits, 0, '同步绝不能走代理服务器');
    const goodSnapshotRaw = readFileSync(cache, 'utf8');

    // 2) 手机返回 302 重定向到 trapServer：必须拒绝，且保留上一份快照
    phone.state.faults['/v1/today'] = {
      status: 302,
      headers: { location: `http://127.0.0.1:${trapPort}/evil` },
      body: '',
    };
    await assert.rejects(
      () => syncSnapshot({ configFile: cfg, cacheFile: cache }),
      /重定向|redirect/i,
    );
    assert.equal(trapHits, 0, '同步绝不能跟随重定向');
    assert.equal(readFileSync(cache, 'utf8'), goodSnapshotRaw, '重定向失败必须保留上一份有效快照');
  } finally {
    await new Promise((r) => trapServer.close(r));
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
console.log('\n2) 原子 0600 存储、凭据零泄露与故障保底：');

await checkAsync('同步落盘权限为 0600，不含令牌原文，且拒绝符号链接缓存目标', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    const res = await syncSnapshot({ configFile: cfg, cacheFile: cache, sessionLimit: 50, summaryWeeks: 6 });
    assert.equal(res.sessionCount, 2);
    assert.equal(statSync(cache).mode & 0o777, 0o600, '缓存文件权限必须为 0600');

    const raw = readFileSync(cache, 'utf8');
    assert.equal(raw.includes(phone.state.token), false, '缓存文件绝不能包含令牌原文');
    assert.equal(JSON.stringify(res).includes(phone.state.token), false, '同步返回绝不能包含令牌原文');

    // 符号链接目标必须被拒绝
    const realTarget = join(dir, 'victim.txt');
    writeFileSync(realTarget, 'do-not-overwrite');
    const symCache = join(dir, 'symlink-cache.json');
    symlinkSync(realTarget, symCache);
    await assert.rejects(
      () => syncSnapshot({ configFile: cfg, cacheFile: symCache }),
      /符号链接|symlink/i,
    );
    assert.equal(readFileSync(realTarget, 'utf8'), 'do-not-overwrite');
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('部分失败、畸形响应、配对撤销与错误回显令牌时：保底上一份快照且不泄露凭据', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    await syncSnapshot({ configFile: cfg, cacheFile: cache });
    const goodBefore = readFileSync(cache, 'utf8');

    // (a) /v1/today 部分失败且服务端故意在错误体中回显令牌
    phone.state.faults['/v1/today'] = {
      status: 500,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: `boom with Bearer ${phone.state.token}` }),
    };
    await assert.rejects(
      () => syncSnapshot({ configFile: cfg, cacheFile: cache }),
      (err) => {
        assert.equal(err.message.includes(phone.state.token), false, '报错不得泄露令牌');
        return true;
      },
    );
    assert.equal(readFileSync(cache, 'utf8'), goodBefore);
    delete phone.state.faults['/v1/today'];

    // (b) /v1/sessions 返回畸形 JSON / 非法 schema
    phone.state.faults['/v1/sessions'] = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: '{"count":1,"sessions":"not-an-array"}',
    };
    await assert.rejects(() => syncSnapshot({ configFile: cfg, cacheFile: cache }), /格式|schema|sessions/i);
    assert.equal(readFileSync(cache, 'utf8'), goodBefore);
    delete phone.state.faults['/v1/sessions'];

    // (c) /v1/summary 返回空内容
    phone.state.faults['/v1/summary'] = {
      status: 200,
      headers: { 'content-type': 'text/markdown' },
      body: '   ',
    };
    await assert.rejects(() => syncSnapshot({ configFile: cfg, cacheFile: cache }), /summary|摘要|空/i);
    assert.equal(readFileSync(cache, 'utf8'), goodBefore);
    delete phone.state.faults['/v1/summary'];

    // (d) 手机侧撤销配对（/v1/health paired:false）
    phone.state.paired = false;
    await assert.rejects(() => syncSnapshot({ configFile: cfg, cacheFile: cache }), /未配对|撤销|paired|401/i);
    assert.equal(readFileSync(cache, 'utf8'), goodBefore);

    // 校验 redactSecrets 函数本身
    assert.equal(
      redactSecrets(`Authorization: Bearer ${phone.state.token}`, [phone.state.token]).includes(phone.state.token),
      false,
    );
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
console.log('\n3) 真实子进程 MCP stdio（离线查询、状态区分、旧计划不叫今天、有界输入、身份拒访）：');

await checkAsync('未同步 vs 同步后空数据：严格区分 unsynced 与 empty', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone({
    sessions: [],
    summary: '## 训练概要\n- 数据时间范围：2026-10-15 至 2026-12-13\n- 训练次数：0 次\n',
    todayPlan: { date: fmtLocalDate(new Date()), planName: null, today: null, next7: [] },
  });
  const cfg = join(dir, 'bridge.json');
  const cache = join(dir, 'cache.json');
  writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

  const client = spawnMcpClient(['--config', cfg, '--cache', cache]);
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'home-selftest', version: '1.0' },
    });
    assert.equal(init.result.serverInfo.name, 'baoji-home-companion');
    client.notify('notifications/initialized', {});

    // 未同步状态：get_companion_status 报告 unsynced；数据工具明确报错 unsynced（而非返回空数组）
    const stUnsynced = await client.request('tools/call', {
      name: 'get_companion_status',
      arguments: {},
    });
    assert.equal(stUnsynced.result.isError, false);
    const stPayload = JSON.parse(stUnsynced.result.content[0].text);
    assert.equal(stPayload.state, 'unsynced');
    assert.equal(stPayload.synced, false);
    assert.equal(stPayload.asOf, null);

    const sessUnsynced = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: {},
    });
    assert.equal(sessUnsynced.result.isError, true);
    assert.match(sessUnsynced.result.content[0].text, /未同步|unsynced/i);

    // 现在执行一次真实同步（手机里确实 0 次训练、无计划），然后关停手机验证离线空数据
    await syncSnapshot({ configFile: cfg, cacheFile: cache });
    await phone.close();

    const stEmpty = await client.request('tools/call', {
      name: 'get_companion_status',
      arguments: {},
    });
    assert.equal(stEmpty.result.isError, false);
    const stEmptyObj = JSON.parse(stEmpty.result.content[0].text);
    assert.equal(stEmptyObj.state, 'synced');
    assert.equal(stEmptyObj.synced, true);
    assert.equal(stEmptyObj.sessionCount, 0);
    assert.ok(stEmptyObj.asOf);

    const sessEmpty = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: {},
    });
    assert.equal(sessEmpty.result.isError, false);
    const sessEmptyObj = JSON.parse(sessEmpty.result.content[0].text);
    assert.equal(sessEmptyObj.empty, true);
    assert.deepEqual(sessEmptyObj.sessions, []);
    assert.ok(sessEmptyObj.asOf);

    const planEmpty = await client.request('tools/call', {
      name: 'get_cached_plan',
      arguments: {},
    });
    assert.equal(planEmpty.result.isError, false);
    const planEmptyObj = JSON.parse(planEmpty.result.content[0].text);
    assert.equal(planEmptyObj.hasActivePlan, false);
    assert.equal(planEmptyObj.planName, null);
  } finally {
    await client.close();
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('手机关停后通过真实子进程 MCP stdio 离线查询全套 5 工具 + 绝不把旧计划叫今天 + 有界输入校验', async () => {
  const dir = makeTempDir();
  const twoDaysAgo = fmtLocalDate(addDays(new Date(), -2));
  const phone = await startSyntheticPhone({
    todayPlan: sampleTodayPlan(twoDaysAgo),
  });
  const cfg = join(dir, 'bridge.json');
  const cache = join(dir, 'cache.json');
  writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

  // 同步后立即关闭手机，证明全流程完全离线可用
  await syncSnapshot({ configFile: cfg, cacheFile: cache, sessionLimit: 2, summaryWeeks: 8 });
  await phone.close();

  const client = spawnMcpClient(['--config', cfg, '--cache', cache]);
  try {
    await client.request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test' } });
    client.notify('notifications/initialized', {});

    const ping = await client.request('ping', {});
    assert.deepEqual(ping.result, {});

    const listRes = await client.request('tools/list', {});
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 5);
    for (const expected of [
      'get_companion_status',
      'list_recent_sessions',
      'get_training_summary',
      'get_exercise_progress',
      'get_cached_plan',
    ]) {
      assert.ok(toolNames.includes(expected), `缺少工具 ${expected}`);
    }
    // 工具名不得误导为 live "today"
    assert.equal(toolNames.includes('get_today_plan'), false);

    // 1) list_recent_sessions
    const sessRes = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: { limit: 1 },
    });
    assert.equal(sessRes.result.isError, false);
    const sessObj = JSON.parse(sessRes.result.content[0].text);
    assert.equal(sessObj.returnedCount, 1);
    assert.equal(sessObj.totalInSnapshot, 2);
    assert.equal(sessObj.sessions[0].date, '2026-12-10'); // 最新一条
    assert.equal(sessObj.limits.syncedSessionLimit, 2);
    assert.equal(sessObj.limits.snapshotMayBeTruncated, true); // 2 === limit(2)
    assert.ok(sessObj.asOf);
    assert.equal(sessRes.result.content[0].text.includes(phone.state.token), false);

    // 2) get_training_summary
    const sumRes = await client.request('tools/call', {
      name: 'get_training_summary',
      arguments: { maxChars: 2000 },
    });
    assert.equal(sumRes.result.isError, false);
    assert.match(sumRes.result.content[0].text, /asOf|同步时间/);
    assert.match(sumRes.result.content[0].text, new RegExp(twoDaysAgo));
    assert.match(sumRes.result.content[0].text, /2520/);
    assert.equal(sumRes.result.content[0].text.includes(phone.state.token), false);

    // 3) get_exercise_progress（支持按改名前后共享 exerciseKey 合并）
    const progRes = await client.request('tools/call', {
      name: 'get_exercise_progress',
      arguments: { name: '杠铃卧推', limit: 10 },
    });
    assert.equal(progRes.result.isError, false);
    const progObj = JSON.parse(progRes.result.content[0].text);
    assert.equal(progObj.found, true);
    assert.equal(progObj.sessionCount, 2, '改名后共享 exerciseKey 的两次训练必须合并');
    assert.equal(progObj.bestWeightKgInSnapshot, 82.5);
    assert.equal(progObj.trend.deltaTopWeightKg, 2.5);
    assert.equal(progObj.trend.painFlaggedSetsCount, 1);
    assert.ok(progObj.asOf);
    assert.ok(progObj.limits);

    // 3b) get_exercise_progress 列表概览模式、key 精确匹配与未命中提示
    const idxRes = await client.request('tools/call', {
      name: 'get_exercise_progress',
      arguments: {},
    });
    assert.equal(idxRes.result.isError, false);
    const idxObj = JSON.parse(idxRes.result.content[0].text);
    assert.equal(idxObj.mode, 'index');
    assert.equal(idxObj.totalExercisesInSnapshot, 2);

    const byKeyRes = await client.request('tools/call', {
      name: 'get_exercise_progress',
      arguments: { key: '杠铃卧推', limit: 5 },
    });
    assert.equal(byKeyRes.result.isError, false);
    assert.equal(JSON.parse(byKeyRes.result.content[0].text).sessionCount, 2);

    const notFoundRes = await client.request('tools/call', {
      name: 'get_exercise_progress',
      arguments: { name: '不存在的动作' },
    });
    assert.equal(notFoundRes.result.isError, false);
    const notFoundObj = JSON.parse(notFoundRes.result.content[0].text);
    assert.equal(notFoundObj.found, false);
    assert.ok(notFoundObj.availableExercisesSample.length >= 2);

    // 3c) list_recent_sessions 日期过滤与 includeSets: false
    const filteredRes = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: { from: '2026-12-08', to: '2026-12-12', includeSets: false },
    });
    assert.equal(filteredRes.result.isError, false);
    const filteredObj = JSON.parse(filteredRes.result.content[0].text);
    assert.equal(filteredObj.returnedCount, 1);
    assert.equal(filteredObj.sessions[0].date, '2026-12-10');
    assert.equal(filteredObj.sessions[0].exercises[0].sets, undefined);

    // 4) get_cached_plan：旧快照绝不能把 capturedDay 标为 today，但若当日在 next7 内标明为缓存推算
    const planRes = await client.request('tools/call', {
      name: 'get_cached_plan',
      arguments: {},
    });
    assert.equal(planRes.result.isError, false);
    const planObj = JSON.parse(planRes.result.content[0].text);
    assert.equal(planObj.today, undefined, '旧计划返回字段绝不能叫 today');
    assert.equal(planObj.capturedDate, twoDaysAgo);
    assert.equal(planObj.capturedDateMatchesCurrentDate, false);
    assert.ok(planObj.stalenessWarning, '跨天计划必须给出明确提示');
    assert.equal(planObj.projectedForCurrentDate.date, fmtLocalDate(new Date()));
    assert.equal(planObj.projectedForCurrentDate.isCachedProjection, true);

    // 5) 有界输入与防注入（拒绝 URL/host 未知参数、超界/非整数 limit、非法日期/倒置区间）
    const badUrlArg = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: { url: 'http://169.254.169.254/latest/meta-data' },
    });
    assert.equal(badUrlArg.result.isError, true);

    const badLimit = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: { limit: 9999 },
    });
    assert.equal(badLimit.result.isError, true);

    const badLimitType = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: { limit: [5] },
    });
    assert.equal(badLimitType.result.isError, true);

    const badDate = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: { from: '2026-02-31', to: '2026-03-05' },
    });
    assert.equal(badDate.result.isError, true);

    const reversedDate = await client.request('tools/call', {
      name: 'list_recent_sessions',
      arguments: { from: '2026-12-12', to: '2026-12-01' },
    });
    assert.equal(reversedDate.result.isError, true);

    const badMaxChars = await client.request('tools/call', {
      name: 'get_training_summary',
      arguments: { maxChars: 100 },
    });
    assert.equal(badMaxChars.result.isError, true);

    const badExtraPlanArg = await client.request('tools/call', {
      name: 'get_cached_plan',
      arguments: { host: '127.0.0.1' },
    });
    assert.equal(badExtraPlanArg.result.isError, true);

    // stdout 每行都必须是合法 JSON-RPC（无杂散日志污染 stdio）
    for (const line of client.rawLines) {
      assert.doesNotThrow(() => JSON.parse(line), `stdout 含非 JSON 行：${line}`);
    }
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('过旧快照（>7天与超过期阈值）：标明 stale、currentDateOutsideCachedWindow 且不称今日', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone({
    todayPlan: sampleTodayPlan('2026-11-01'),
  });
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });
    await syncSnapshot({
      configFile: cfg,
      cacheFile: cache,
      now: () => new Date('2026-11-01T10:00:00.000Z'),
    });
    await phone.close();

    const handle = createHomeHandler({
      configFile: cfg,
      cacheFile: cache,
      staleAfterHours: 24,
      now: () => new Date('2026-11-15T10:00:00.000Z'),
    });

    const stRes = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_companion_status', arguments: {} },
    });
    const st = JSON.parse(stRes.result.content[0].text);
    assert.equal(st.state, 'stale');
    assert.equal(st.stale, true);
    assert.ok(st.ageHours >= 336);

    const planRes = await handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_cached_plan', arguments: {} },
    });
    const plan = JSON.parse(planRes.result.content[0].text);
    assert.equal(plan.stale, true);
    assert.equal(plan.projectedForCurrentDate, null);
    assert.equal(plan.currentDateOutsideCachedWindow, true);
    assert.equal(plan.today, undefined);
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('配对变更或被删除后：serve 立刻拒绝读取旧快照，绝不泄露旧数据', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  const cfg = join(dir, 'bridge.json');
  const cache = join(dir, 'cache.json');
  writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });
  await syncSnapshot({ configFile: cfg, cacheFile: cache });
  await phone.close();

  const client = spawnMcpClient(['--config', cfg, '--cache', cache]);
  try {
    await client.request('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test' } });

    // 正常可读
    const okRes = await client.request('tools/call', { name: 'list_recent_sessions', arguments: {} });
    assert.equal(okRes.result.isError, false);

    // 1) 变更配对（新令牌）：不重启 serve 进程也必须立即拒绝！
    const rotatedToken = randomUUID();
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: rotatedToken });
    const changedRes = await client.request('tools/call', { name: 'list_recent_sessions', arguments: {} });
    assert.equal(changedRes.result.isError, true);
    assert.match(changedRes.result.content[0].text, /配对.*变更|changed/i);
    assert.equal(changedRes.result.content[0].text.includes('杠铃卧推'), false, '拒绝时不得泄露缓存数据');
    assert.equal(changedRes.result.content[0].text.includes(rotatedToken), false);

    const changedStatus = await client.request('tools/call', { name: 'get_companion_status', arguments: {} });
    assert.equal(changedStatus.result.isError, true);
    assert.match(changedStatus.result.content[0].text, /配对.*变更|changed/i);

    // 2) 删除配对配置文件（用户撤销/停用）：同样立刻拒绝！
    rmSync(cfg, { force: true });
    const missingRes = await client.request('tools/call', { name: 'get_cached_plan', arguments: {} });
    assert.equal(missingRes.result.isError, true);
    assert.match(missingRes.result.content[0].text, /配对|缺失|missing/i);
    assert.equal(missingRes.result.content[0].text.includes('薄肌三分化'), false);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
console.log('\n4) watch 有界间隔、防重叠与优雅停止：');

await checkAsync('watch 拒绝越界间隔参数（<60s 或 >86400s）', async () => {
  const dir = makeTempDir();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: 8765, token: randomUUID() });

    const tooSmall = await runCli(['watch', '--interval', '5', '--config', cfg, '--cache', cache]);
    assert.notEqual(tooSmall.code, 0);
    assert.match(tooSmall.stderr, /interval|间隔|60/i);

    const tooBig = await runCli(['watch', '--interval', '999999', '--config', cfg, '--cache', cache]);
    assert.notEqual(tooBig.code, 0);
    assert.match(tooBig.stderr, /interval|间隔|86400/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('watch 不重叠执行（慢响应超过间隔仍保持单并发）且可优雅停止', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone({ delayMs: 45 });
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    const ticks = [];
    const controller = new AbortController();
    const watcher = startWatch({
      configFile: cfg,
      cacheFile: cache,
      intervalMs: 20, // 故意短于每次请求累计耗时（4×45ms=180ms）
      bounds: { minMs: 10, maxMs: 60_000 },
      signal: controller.signal,
      logger: () => {},
      onTick: (ev) => {
        ticks.push(ev);
        if (ticks.length >= 2 || !ev.ok) controller.abort();
      },
    });

    try {
      await watcher.done;
      assert.equal(ticks.length, 2);
      assert.equal(ticks[0].ok, true);
      assert.equal(ticks[1].ok, true);
      assert.equal(phone.state.maxInFlight, 1, 'watch 绝不能并发重叠 sync');
    } finally {
      controller.abort();
      await watcher.done;
    }
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('watch 子进程收到 SIGTERM 优雅退出且不损坏快照', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    const child = spawn(
      process.execPath,
      [HOME_CLI, 'watch', '--interval', '60', '--config', cfg, '--cache', cache],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c.toString()));

    try {
      // 等待首次 sync 落盘完成
      const deadline = Date.now() + 5000;
      while (!existsSync(cache) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(existsSync(cache), true, `首次 watch sync 应落盘 (stderr: ${stderr})`);

      child.kill('SIGTERM');
      const exit = await new Promise((resolve) => {
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      assert.equal(exit.code, 0, `SIGTERM 应优雅退出 code=0，实际 code=${exit.code}, signal=${exit.signal}, stderr=${stderr}`);
      assert.equal(stderr.includes(phone.state.token), false, 'watch 日志不得泄露令牌');
      assert.doesNotThrow(() => JSON.parse(readFileSync(cache, 'utf8')));
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await new Promise((resolve) => child.once('close', resolve));
      }
    }
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('watch 遭遇临时手机失败保留旧快照，遇到配对变更立即停止且不覆盖', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    const ticks = [];
    const controller = new AbortController();
    let goodRaw = '';
    const watcher = startWatch({
      configFile: cfg,
      cacheFile: cache,
      intervalMs: 15,
      bounds: { minMs: 10, maxMs: 60_000 },
      signal: controller.signal,
      logger: () => {},
      onTick: (ev) => {
        ticks.push(ev);
        if (ticks.length === 1) {
          goodRaw = readFileSync(cache, 'utf8');
          // 第二轮注入临时 500 失败
          phone.state.faults['/v1/summary'] = { status: 500, body: '{"error":"temp"}' };
        } else if (ticks.length === 2) {
          delete phone.state.faults['/v1/summary'];
          // 第三轮前修改配对配置 -> watch 必须停下且保留旧快照
          writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: randomUUID() });
        }
      },
    });

    try {
      const outcome = await watcher.done;
      assert.equal(ticks.length, 3);
      assert.equal(ticks[0].ok, true);
      assert.equal(ticks[1].ok, false);
      assert.equal(ticks[1].fatal, false);
      assert.equal(ticks[2].ok, false);
      assert.equal(ticks[2].fatal, true);
      assert.ok(outcome.fatalError);
      assert.equal(readFileSync(cache, 'utf8'), goodRaw, '临时故障与配对变更均不得损坏既有快照');
    } finally {
      controller.abort();
      await watcher.done;
    }
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('sync CLI 校验有界参数、支持环境变量路径，且 home.mjs 不含任何 HTTP 监听', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    const badSessions = await runCli(['sync', '--sessions', '501', '--config', cfg, '--cache', cache]);
    assert.notEqual(badSessions.code, 0);

    const badWeeks = await runCli(['sync', '--weeks', '0', '--config', cfg, '--cache', cache]);
    assert.notEqual(badWeeks.code, 0);

    // 通过环境变量指定 config / cache（适合受限 SSH / launchd / systemd）
    const envSync = await runCli(['sync', '--json'], {
      BAOJI_BRIDGE_CONFIG: cfg,
      BAOJI_HOME_CACHE: cache,
    });
    assert.equal(envSync.code, 0, envSync.stderr);
    assert.equal(JSON.parse(envSync.stdout).sessionCount, 2);

    // 静态核对 home.mjs 绝不开启任何 HTTP/TCP 监听端口
    const src = readFileSync(HOME_CLI, 'utf8');
    assert.equal(/\bcreateServer\s*\(/.test(src), false, 'home.mjs 不得创建监听服务');
    assert.equal(/\.listen\s*\(/.test(src), false, 'home.mjs 不得监听端口');
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('status CLI 输出可读状态且不含令牌，对损坏缓存明确报错', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    await syncSnapshot({ configFile: cfg, cacheFile: cache });
    const stRes = await runCli(['status', '--config', cfg, '--cache', cache, '--json']);
    assert.equal(stRes.code, 0, stRes.stderr);
    assert.equal(stRes.stdout.includes(phone.state.token), false);
    const parsed = JSON.parse(stRes.stdout);
    assert.equal(parsed.state, 'synced');
    assert.equal(parsed.sessionCount, 2);

    // 写入损坏缓存 -> 明确拒绝
    chmodSync(cache, 0o600);
    writeFileSync(cache, '{corrupt-json', { mode: 0o600 });
    const badRes = await runCli(['status', '--config', cfg, '--cache', cache]);
    assert.notEqual(badRes.code, 0);
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('watch 仅允许数字回环 127/8：首轮前拦截、中途切网即停、无 CLI 绕过参数，保留手动 LAN sync', async () => {
  // 1) 数字回环校验
  for (const ok of ['127.0.0.1', '127.0.1.5', '127.255.255.254']) {
    assert.equal(isLoopbackIpv4(ok), true, `应允许回环 ${ok}`);
  }
  for (const bad of [
    '192.168.1.5',
    '10.0.0.5',
    '172.16.0.1',
    '100.64.0.1',
    'localhost',
    '127.0.0.01',
    '127.0.0.256',
    '::1',
    '::ffff:127.0.0.1',
    '',
  ]) {
    assert.equal(isLoopbackIpv4(bad), false, `watch 必须拒绝非数字回环 ${bad}`);
  }

  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  try {
    const lanCfg = join(dir, 'lan-bridge.json');
    const cfg = join(dir, 'loop-bridge.json');
    const cache = join(dir, 'cache.json');
    const lanToken = randomUUID();
    writePairedConfig(lanCfg, { host: '192.168.1.5', port: 8765, token: lanToken });

    // 手动单次 sync 仍认可显式配对的私有局域网配置
    const loadedLan = loadPairedConfig({ configFile: lanCfg });
    assert.equal(loadedLan.host, '192.168.1.5');

    // startWatch 在首轮请求前直接同步拒绝局域网配置（0 次网络调用）
    const origReq = http.request;
    let outboundCalls = 0;
    http.request = (...args) => {
      outboundCalls++;
      return origReq(...args);
    };
    try {
      assert.throws(
        () =>
          startWatch({
            configFile: lanCfg,
            cacheFile: cache,
            intervalMs: 60_000,
            logger: () => {},
          }),
        (e) => e && e.code === 'watch_loopback_only',
      );
      assert.equal(outboundCalls, 0, 'watch 拒绝局域网配置时绝不能发出任何网络请求');
    } finally {
      http.request = origReq;
    }

    // CLI watch 拒绝局域网配置，且不提供任何绕过开关
    const lanCli = await runCli(['watch', '--config', lanCfg, '--cache', cache]);
    assert.notEqual(lanCli.code, 0);
    assert.equal(lanCli.stderr.includes(lanToken), false);

    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });
    for (const badArgs of [
      ['watch', '--allow-lan', '--config', cfg, '--cache', cache],
      ['watch', '--lan', '--config', cfg, '--cache', cache],
      ['watch', '--force', '--config', cfg, '--cache', cache],
      ['watch', 'extra-pos', '--config', cfg, '--cache', cache],
    ]) {
      const r = await runCli(badArgs);
      assert.notEqual(r.code, 0, `watch 必须拒绝绕过/未知参数：${badArgs.join(' ')}`);
    }

    // 运行中若配置文件被改写为局域网地址，下一轮在发请求前立即致命停止且保留既有快照
    const ticks = [];
    const controller = new AbortController();
    let goodRaw = '';
    const seenHosts = [];
    http.request = (opts, ...rest) => {
      seenHosts.push(opts?.host);
      return origReq(opts, ...rest);
    };
    try {
      const watcher = startWatch({
        configFile: cfg,
        cacheFile: cache,
        intervalMs: 15,
        bounds: { minMs: 10, maxMs: 60_000 },
        signal: controller.signal,
        logger: () => {},
        onTick: (ev) => {
          ticks.push(ev);
          if (ticks.length === 1) {
            if (!ev.ok) {
              controller.abort();
              return;
            }
            goodRaw = readFileSync(cache, 'utf8');
            writePairedConfig(cfg, { host: '192.168.1.5', port: phone.port, token: phone.state.token });
          } else if (ticks.length >= 3) {
            controller.abort();
          }
        },
      });
      try {
        const outcome = await watcher.done;
        assert.equal(ticks.length, 2);
        assert.equal(ticks[0].ok, true);
        assert.equal(ticks[1].ok, false);
        assert.equal(ticks[1].fatal, true);
        assert.equal(outcome.fatalError?.code, 'watch_loopback_only');
        assert.equal(seenHosts.includes('192.168.1.5'), false, '绝不能向切后的局域网地址发送任何请求');
        assert.equal(readFileSync(cache, 'utf8'), goodRaw);
      } finally {
        controller.abort();
        await watcher.done;
      }
    } finally {
      http.request = origReq;
    }

    // 中英帮助文案明确区分手动 LAN sync 与仅回环 watch
    const helpRes = await runCli(['--help']);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /127\.0\.0\.0\/8/);
    assert.match(helpRes.stdout, /no LAN bypass/i);
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('原子写全量 UTF-8 循环：短写分片完整落盘，部分写后返回 0 或抛错均保留旧缓存且无残留临时文件', async () => {
  const dir = makeTempDir();
  const phone = await startSyntheticPhone();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    await syncSnapshot({ configFile: cfg, cacheFile: cache });
    const origWriteSync = fs.writeSync;

    // 1) 模拟短写：每次最多写入 17 字节（切分多字节 UTF-8 中文），必须循环写满全部字节
    phone.state.sessions[0].notes = '中文短写验证：杠铃卧推与平板支撑全量落盘';
    let shortWriteCalls = 0;
    fs.writeSync = function shortChunkWrite(fd, buf, offset, length, position) {
      if (fd > 2 && Buffer.isBuffer(buf)) {
        shortWriteCalls++;
        const chunkLen = Math.min(length, 17);
        return origWriteSync.call(fs, fd, buf, offset, chunkLen, position);
      }
      return origWriteSync.apply(fs, arguments);
    };
    try {
      await syncSnapshot({ configFile: cfg, cacheFile: cache });
    } finally {
      fs.writeSync = origWriteSync;
    }
    assert.ok(shortWriteCalls > 10, `应触发多次短写循环，实际 ${shortWriteCalls} 次`);
    const afterShortRaw = readFileSync(cache, 'utf8');
    const afterShortObj = JSON.parse(afterShortRaw);
    assert.equal(afterShortObj.data.sessions.sessions[0].notes, '中文短写验证：杠铃卧推与平板支撑全量落盘');
    assert.equal(readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0, '不得残留 .tmp 文件');

    // 2) 部分写入后下一次返回 0 字节 -> 必须报错、删临时文件且原缓存字节不变
    phone.state.sessions[0].notes = '不应落盘的零字节中断版本';
    let callIdx = 0;
    fs.writeSync = function partialThenZero(fd, buf, offset, length, position) {
      if (fd > 2 && Buffer.isBuffer(buf)) {
        callIdx++;
        if (callIdx === 1) {
          return origWriteSync.call(fs, fd, buf, offset, Math.min(length, 24), position);
        }
        return 0;
      }
      return origWriteSync.apply(fs, arguments);
    };
    try {
      await assert.rejects(
        () => syncSnapshot({ configFile: cfg, cacheFile: cache }),
        (e) => e && e.code === 'short_write',
      );
    } finally {
      fs.writeSync = origWriteSync;
    }
    assert.equal(readFileSync(cache, 'utf8'), afterShortRaw, '0 字节中断不得破坏上一份有效快照');
    assert.equal(readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0);

    // 3) 部分写入后抛 ENOSPC -> 必须报错、删临时文件且原缓存字节不变
    phone.state.sessions[0].notes = '不应落盘的磁盘满版本';
    callIdx = 0;
    fs.writeSync = function partialThenError(fd, buf, offset, length, position) {
      if (fd > 2 && Buffer.isBuffer(buf)) {
        callIdx++;
        if (callIdx === 1) {
          return origWriteSync.call(fs, fd, buf, offset, Math.min(length, 24), position);
        }
        const err = new Error('no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      return origWriteSync.apply(fs, arguments);
    };
    try {
      await assert.rejects(
        () => syncSnapshot({ configFile: cfg, cacheFile: cache }),
        (e) => e && e.code === 'ENOSPC',
      );
    } finally {
      fs.writeSync = origWriteSync;
    }
    assert.equal(readFileSync(cache, 'utf8'), afterShortRaw, '写盘报错不得破坏上一份有效快照');
    assert.equal(readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0);
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('带符号负重（辅助配重 -30 -> -20 = +10）：拒绝非有限数、无假 0、无负容量与辅助 1RM', async () => {
  const dir = makeTempDir();
  const assistedSessions = [
    {
      date: '2026-12-01',
      dayTitle: '拉日 A',
      durationMin: 40,
      impression: 2,
      status: 'done',
      notes: '',
      exercises: [
        {
          name: '辅助引体向上',
          exerciseKey: '辅助引体向上',
          kind: 'compound',
          logging: 'reps',
          restSec: 120,
          target: '2×6-10',
          sets: [
            { weightKg: -30, reps: 8, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733011200000, painLevel: 0, painArea: '' },
            { weightKg: -30, reps: 8, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733011300000, painLevel: 0, painArea: '' },
          ],
        },
      ],
    },
    {
      date: '2026-12-08',
      dayTitle: '拉日 B',
      durationMin: 42,
      impression: 3,
      status: 'done',
      notes: '',
      exercises: [
        {
          name: '辅助引体向上',
          exerciseKey: '辅助引体向上',
          kind: 'compound',
          logging: 'reps',
          restSec: 120,
          target: '2×6-10',
          sets: [
            { weightKg: -20, reps: 8, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733616000000, painLevel: 0, painArea: '' },
            { weightKg: -25, reps: 8, rir: 1, rirRecorded: true, kind: 'working', doneAt: 1733616100000, painLevel: 0, painArea: '' },
          ],
        },
      ],
    },
  ];
  const phone = await startSyntheticPhone({ sessions: assistedSessions });
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    // 非有限 weightKg（NaN / Infinity）必须被校验拒绝
    for (const badWeight of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '10']) {
      assert.throws(
        () =>
          validatePushedSnapshot({
            api: 1,
            sessions: {
              count: 1,
              sessions: [
                {
                  ...assistedSessions[0],
                  exercises: [
                    {
                      ...assistedSessions[0].exercises[0],
                      sets: [{ ...assistedSessions[0].exercises[0].sets[0], weightKg: badWeight }],
                    },
                  ],
                },
              ],
            },
            summary: '# 概要',
            plan: sampleTodayPlan('2026-12-08'),
          }),
        (e) => e && e.code === 'malformed_response',
      );
    }

    await syncSnapshot({ configFile: cfg, cacheFile: cache });
    const handle = createHomeHandler({ configFile: cfg, cacheFile: cache });

    // 单动作进展
    const progRes = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_exercise_progress', arguments: { name: '辅助引体向上' } },
    });
    assert.equal(progRes.result.isError, false);
    const prog = JSON.parse(progRes.result.content[0].text);
    assert.equal(prog.found, true);
    assert.equal(prog.bestWeightKgInSnapshot, -20, '最高负载应为 -20，绝不能变成假 0');
    assert.equal(prog.bestEst1RmKgInSnapshot, null, '辅助负重绝不估算 1RM');
    assert.equal(prog.trend.previousTopWeightKg, -30);
    assert.equal(prog.trend.latestTopWeightKg, -20);
    assert.equal(prog.trend.deltaTopWeightKg, 10, '-30 -> -20 减少 10kg 辅助应计为 +10');
    assert.equal(prog.trend.windowDeltaTopWeightKg, 10);
    assert.equal(prog.recentSessions[0].topWeightKg, -30);
    assert.equal(prog.recentSessions[0].workingVolumeKg, null, '辅助负重绝不产生负容量或假 0');
    assert.equal(prog.recentSessions[1].topWeightKg, -20);
    assert.equal(prog.recentSessions[1].workingVolumeKg, null);

    // 动作索引概览模式同样保留带符号负重，不产生假 0
    const idxRes = await handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_exercise_progress', arguments: {} },
    });
    assert.equal(idxRes.result.isError, false);
    const idx = JSON.parse(idxRes.result.content[0].text);
    assert.equal(idx.exercises[0].lastTopWeightKg, -20);
    assert.equal(idx.exercises[0].bestWeightKgInSnapshot, -20);
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('负重趋势排除无正式组与跳过场次、疼痛统计覆盖热身与力竭全组并保留完整明细', async () => {
  const dir = makeTempDir();
  const sessions = [
    {
      date: '2026-12-01',
      dayTitle: '腿日 1',
      durationMin: 45,
      impression: 3,
      status: 'done',
      notes: '',
      exercises: [
        {
          name: '深蹲',
          exerciseKey: '深蹲',
          kind: 'compound',
          logging: 'reps',
          restSec: 180,
          target: '3×5-8',
          sets: [
            { weightKg: 80, reps: 8, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733011200000, painLevel: 0, painArea: '' },
          ],
        },
        {
          name: '划船',
          exerciseKey: '划船',
          kind: 'compound',
          logging: 'reps',
          restSec: 120,
          target: '3×8-12',
          sets: [
            { weightKg: 60, reps: 10, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733011300000, painLevel: 0, painArea: '' },
          ],
        },
      ],
    },
    {
      date: '2026-12-05',
      dayTitle: '腿日 2',
      durationMin: 48,
      impression: 3,
      status: 'done',
      notes: '',
      exercises: [
        {
          name: '深蹲',
          exerciseKey: '深蹲',
          kind: 'compound',
          logging: 'reps',
          restSec: 180,
          target: '3×5-8',
          sets: [
            { weightKg: 82.5, reps: 8, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733356800000, painLevel: 0, painArea: '' },
          ],
        },
        {
          name: '划船',
          exerciseKey: '划船',
          kind: 'compound',
          logging: 'reps',
          restSec: 120,
          target: '3×8-12',
          sets: [], // 跳过动作，仅 1 场有效正式组
        },
      ],
    },
    {
      date: '2026-12-09',
      dayTitle: '腿日 3（仅热身与力竭）',
      durationMin: 25,
      impression: 1,
      status: 'done',
      notes: '膝腰不适提前收工',
      exercises: [
        {
          name: '深蹲',
          exerciseKey: '深蹲',
          kind: 'compound',
          logging: 'reps',
          restSec: 180,
          target: '3×5-8',
          sets: [
            { weightKg: 50, reps: 8, rir: 4, rirRecorded: false, kind: 'warmup', doneAt: 1733702400000, painLevel: 2, painArea: '膝' },
            { weightKg: 60, reps: 3, rir: 0, rirRecorded: true, kind: 'failure', doneAt: 1733702500000, painLevel: 3, painArea: '腰' },
          ],
        },
      ],
    },
    {
      date: '2026-12-11',
      dayTitle: '腿日 4（跳过深蹲）',
      durationMin: 30,
      impression: 2,
      status: 'done',
      notes: '',
      exercises: [
        {
          name: '深蹲',
          exerciseKey: '深蹲',
          kind: 'compound',
          logging: 'reps',
          restSec: 180,
          target: '3×5-8',
          sets: [],
        },
      ],
    },
  ];
  const phone = await startSyntheticPhone({ sessions });
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });
    await syncSnapshot({ configFile: cfg, cacheFile: cache });

    const handle = createHomeHandler({ configFile: cfg, cacheFile: cache });

    const squatRes = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_exercise_progress', arguments: { name: '深蹲' } },
    });
    assert.equal(squatRes.result.isError, false);
    const squat = JSON.parse(squatRes.result.content[0].text);

    assert.equal(squat.sessionCount, 4, '全部 4 场记录明细必须保留');
    assert.equal(squat.bestWeightKgInSnapshot, 82.5);
    assert.equal(squat.trend.latestDate, '2026-12-05', '负重趋势必须排除纯热身/力竭与跳过场次');
    assert.equal(squat.trend.latestTopWeightKg, 82.5);
    assert.equal(squat.trend.previousDate, '2026-12-01');
    assert.equal(squat.trend.previousTopWeightKg, 80);
    assert.equal(squat.trend.deltaTopWeightKg, 2.5, '不得把跳过或纯热身捏造成负重回退');
    assert.equal(squat.trend.excludedFromLoadTrendCount, 2);
    assert.equal(squat.trend.painFlaggedSetsCount, 2, '热身与力竭组疼痛都必须计入总数');

    const warmupSession = squat.recentSessions[2];
    assert.equal(warmupSession.date, '2026-12-09');
    assert.equal(warmupSession.topWeightKg, null);
    assert.equal(warmupSession.workingSetsCount, 0);
    assert.equal(warmupSession.warmupSetsCount, 1);
    assert.equal(warmupSession.failureSetsCount, 1);
    assert.equal(warmupSession.allSets.length, 2);
    assert.equal(warmupSession.painEvents.length, 2);
    assert.equal(warmupSession.painEvents[0].kind, 'warmup');
    assert.equal(warmupSession.painEvents[0].painArea, '膝');
    assert.equal(warmupSession.painEvents[1].kind, 'failure');
    assert.equal(warmupSession.painEvents[1].painArea, '腰');

    assert.equal(squat.lastSession.date, '2026-12-11');
    assert.equal(squat.lastSession.topWeightKg, null);
    assert.equal(squat.lastSession.workingSetsCount, 0);

    // 只有 1 场有效正式组 + 1 场跳过 -> delta 必须为 null（绝不捏造回退）
    const rowRes = await handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'get_exercise_progress', arguments: { name: '划船' } },
    });
    const row = JSON.parse(rowRes.result.content[0].text);
    assert.equal(row.sessionCount, 2);
    assert.equal(row.trend.latestTopWeightKg, 60);
    assert.equal(row.trend.deltaTopWeightKg, null);
    assert.equal(row.trend.excludedFromLoadTrendCount, 1);

    // 索引模式：lastTopWeightKg 保持最近有效正式组（82.5），疼痛计数包含热身/力竭
    const idxRes = await handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_exercise_progress', arguments: {} },
    });
    const idx = JSON.parse(idxRes.result.content[0].text);
    const squatIdx = idx.exercises.find((e) => e.exerciseKey === '深蹲');
    assert.equal(squatIdx.lastDate, '2026-12-11');
    assert.equal(squatIdx.lastPlannedDate, '2026-12-11');
    assert.equal(squatIdx.lastLoadDate, '2026-12-05');
    assert.equal(squatIdx.lastTopWeightKg, 82.5);
    assert.deepEqual(squatIdx.lastLoad, { date: '2026-12-05', topWeightKg: 82.5 });
    assert.equal(squatIdx.painFlaggedSetsCount, 2);
    assert.match(idx.fieldSemantics.lastDate, /NEVER attribute.*lastDate/i);
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('计时组（durationSec/logging）、单组私有备注往返校验、MCP 区分秒数与次数，且旧 v1 缓存仍可加载', async () => {
  const dir = makeTempDir();
  try {
    const cfg = join(dir, 'bridge.json');
    const cache = join(dir, 'cache.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: 18765, token: randomUUID() });

    const pushedPayload = {
      api: 1,
      sessions: {
        count: 2,
        sessions: [
          {
            date: '2026-12-01',
            dayTitle: '核心日 A',
            durationMin: 30,
            impression: 2,
            status: 'done',
            notes: '',
            exercises: [
              {
                name: '平板支撑',
                exerciseKey: '平板支撑',
                kind: 'assistance',
                logging: 'time',
                restSec: 60,
                target: '2×30-60',
                sets: [
                  {
                    weightKg: 0,
                    reps: 20,
                    durationSec: 20,
                    rir: 4,
                    rirRecorded: false,
                    kind: 'warmup',
                    doneAt: 1733011100000,
                    painLevel: 1,
                    painArea: '腰',
                    note: '热身微酸',
                  },
                  {
                    // 负重平板支撑：即使 weightKg > 0，计时组仍绝不算 1RM 或容量
                    weightKg: 10,
                    reps: 40,
                    durationSec: 40,
                    rir: 2,
                    rirRecorded: true,
                    kind: 'working',
                    doneAt: 1733011200000,
                    painLevel: 0,
                    painArea: '',
                    note: '私有备注：第一场保持稳定',
                  },
                ],
              },
            ],
          },
          {
            date: '2026-12-08',
            dayTitle: '核心日 B',
            durationMin: 32,
            impression: 3,
            status: 'done',
            notes: '',
            exercises: [
              {
                name: '平板支撑',
                exerciseKey: '平板支撑',
                kind: 'assistance',
                logging: 'time',
                restSec: 60,
                target: '2×30-60',
                sets: [
                  {
                    weightKg: 10,
                    reps: 45,
                    durationSec: 45,
                    rir: 2,
                    rirRecorded: true,
                    kind: 'working',
                    doneAt: 1733616000000,
                    painLevel: 0,
                    painArea: '',
                    note: '私有备注：加时 5 秒',
                  },
                  {
                    weightKg: 10,
                    reps: 50,
                    durationSec: 50,
                    rir: 1,
                    rirRecorded: true,
                    kind: 'working',
                    doneAt: 1733616100000,
                    painLevel: 0,
                    painArea: '',
                    note: '   ',
                  },
                ],
              },
            ],
          },
        ],
      },
      summary: '# 训练概要（合成计时测试）',
      plan: sampleTodayPlan('2026-12-08'),
    };

    // 畸形 logging / durationSec / note 必须被校验拒绝
    assert.throws(
      () =>
        validatePushedSnapshot({
          ...pushedPayload,
          sessions: {
            count: 1,
            sessions: [
              {
                ...pushedPayload.sessions.sessions[0],
                exercises: [{ ...pushedPayload.sessions.sessions[0].exercises[0], logging: 'bad_mode' }],
              },
            ],
          },
        }),
      (e) => e && e.code === 'malformed_response',
    );
    assert.throws(
      () =>
        validatePushedSnapshot({
          ...pushedPayload,
          sessions: {
            count: 1,
            sessions: [
              {
                ...pushedPayload.sessions.sessions[0],
                exercises: [
                  {
                    ...pushedPayload.sessions.sessions[0].exercises[0],
                    sets: [{ ...pushedPayload.sessions.sessions[0].exercises[0].sets[1], durationSec: -5 }],
                  },
                ],
              },
            ],
          },
        }),
      (e) => e && e.code === 'malformed_response',
    );
    assert.throws(
      () =>
        validatePushedSnapshot({
          ...pushedPayload,
          sessions: {
            count: 1,
            sessions: [
              {
                ...pushedPayload.sessions.sessions[0],
                exercises: [
                  {
                    ...pushedPayload.sessions.sessions[0].exercises[0],
                    sets: [{ ...pushedPayload.sessions.sessions[0].exercises[0].sets[1], note: 123 }],
                  },
                ],
              },
            ],
          },
        }),
      (e) => e && e.code === 'malformed_response',
    );

    // 落盘与缓存往返校验
    const stored = storePushedSnapshot({ configFile: cfg, cacheFile: cache, payload: pushedPayload });
    assert.equal(stored.ok, true);
    assert.equal(stored.sessionCount, 2);

    const reloaded = readValidatedSnapshot({ configFile: cfg, cacheFile: cache });
    assert.equal(reloaded.state, 'synced');
    const cachedSet0 = reloaded.snapshot.data.sessions.sessions[1].exercises[0].sets[0];
    const cachedSet1 = reloaded.snapshot.data.sessions.sessions[1].exercises[0].sets[1];
    assert.equal(reloaded.snapshot.data.sessions.sessions[1].exercises[0].logging, 'time');
    assert.equal(cachedSet0.durationSec, 45);
    assert.equal(cachedSet0.note, '私有备注：加时 5 秒');
    assert.equal(cachedSet1.note, undefined, '纯空白备注应在校验归一化时省略');

    const handle = createHomeHandler({ configFile: cfg, cacheFile: cache });

    // 1) list_recent_sessions (includeSets: true) 区分秒数而非 reps，并透出单组私有备注
    const listRes = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_recent_sessions', arguments: { includeSets: true } },
    });
    assert.equal(listRes.result.isError, false);
    const listObj = JSON.parse(listRes.result.content[0].text);
    const latestEx = listObj.sessions[0].exercises[0];
    assert.equal(latestEx.logging, 'time');
    assert.equal(latestEx.totalWorkingDurationSec, 95);
    assert.equal(latestEx.sets[0].durationSec, 45);
    assert.equal(latestEx.sets[0].reps, null, '计时组绝不能把秒数冒充 reps');
    assert.equal(latestEx.sets[0].note, '私有备注：加时 5 秒');
    assert.equal(latestEx.sets[1].durationSec, 50);
    assert.equal(latestEx.sets[1].reps, null);
    assert.equal(latestEx.sets[1].note, undefined);

    // 2) list_recent_sessions (includeSets: false) 摘要含 logging 与总秒数
    const compactRes = await handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_recent_sessions', arguments: { includeSets: false } },
    });
    const compactObj = JSON.parse(compactRes.result.content[0].text);
    assert.equal(compactObj.sessions[0].exercises[0].logging, 'time');
    assert.equal(compactObj.sessions[0].exercises[0].totalWorkingDurationSec, 95);

    // 3) get_exercise_progress（单动作）：只算总秒数与最长秒数，绝不算 1RM / 容量 / reps
    const progRes = await handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_exercise_progress', arguments: { name: '平板支撑' } },
    });
    assert.equal(progRes.result.isError, false);
    const prog = JSON.parse(progRes.result.content[0].text);
    assert.equal(prog.bestWeightKgInSnapshot, null);
    assert.equal(prog.bestEst1RmKgInSnapshot, null, '计时动作绝不算 1RM');
    assert.equal(prog.totalWorkingDurationSecInSnapshot, 135);
    assert.equal(prog.bestDurationSecInSnapshot, 50);
    assert.equal(prog.trend.latestDate, null);
    assert.equal(prog.trend.deltaTopWeightKg, null);
    assert.equal(prog.trend.excludedFromLoadTrendCount, 2);
    assert.equal(prog.trend.painFlaggedSetsCount, 1);
    assert.equal(prog.timedTrend.previousTotalDurationSec, 40);
    assert.equal(prog.timedTrend.latestTotalDurationSec, 95);
    assert.equal(prog.timedTrend.deltaTotalDurationSec, 55);
    assert.equal(prog.lastSession.totalWorkingReps, null);
    assert.equal(prog.lastSession.workingVolumeKg, null, '计时动作绝不算容量');
    assert.equal(prog.lastSession.topWeightKg, null);
    assert.equal(prog.lastSession.totalWorkingDurationSec, 95);
    assert.equal(prog.lastSession.bestDurationSec, 50);
    assert.equal(prog.lastSession.workingSets[0].reps, null);
    assert.equal(prog.lastSession.workingSets[0].durationSec, 45);
    assert.equal(prog.lastSession.workingSets[0].note, '私有备注：加时 5 秒');
    assert.equal(prog.recentSessions[0].painEvents[0].kind, 'warmup');
    assert.equal(prog.recentSessions[0].painEvents[0].durationSec, 20);
    assert.equal(prog.recentSessions[0].painEvents[0].reps, null);
    assert.equal(prog.recentSessions[0].painEvents[0].note, '热身微酸');

    // 4) get_exercise_progress（索引模式）
    const idxRes = await handle({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'get_exercise_progress', arguments: {} },
    });
    const idx = JSON.parse(idxRes.result.content[0].text);
    assert.equal(idx.exercises[0].logging, 'time');
    assert.equal(idx.exercises[0].lastPlannedDate, '2026-12-08');
    assert.equal(idx.exercises[0].lastLoadDate, null);
    assert.equal(idx.exercises[0].lastTopWeightKg, null);
    assert.equal(idx.exercises[0].lastLoad, null);
    assert.equal(idx.exercises[0].bestWeightKgInSnapshot, null);
    assert.equal(idx.exercises[0].totalWorkingDurationSecInSnapshot, 135);
    assert.equal(idx.exercises[0].bestDurationSecInSnapshot, 50);

    // 5) 旧版 v1 缓存文件（不含 logging / durationSec / note 字段）必须继续正常加载查询
    const loadedCfg = loadPairedConfig({ configFile: cfg });
    const legacyV1Cache = {
      schemaVersion: 1,
      configIdentity: loadedCfg.identity,
      pairedEndpoint: { host: loadedCfg.host, port: loadedCfg.port, apiVersion: 1 },
      syncedAt: '2026-12-08T10:00:00.000Z',
      syncDurationMs: 12,
      limits: { sessionLimit: 100, summaryWeeks: 8 },
      phone: { app: 'baoji-timer', api: 1, pairedDevices: 1 },
      data: {
        sessions: {
          count: 1,
          truncated: false,
          sessions: [
            {
              date: '2026-12-01',
              dayTitle: '旧缓存推日',
              durationMin: 40,
              impression: 3,
              status: 'done',
              notes: '',
              exercises: [
                {
                  name: '杠铃卧推',
                  exerciseKey: '杠铃卧推',
                  kind: 'compound',
                  restSec: 180,
                  target: '3×5-8',
                  sets: [
                    {
                      weightKg: 80,
                      reps: 8,
                      rir: 2,
                      rirRecorded: true,
                      kind: 'working',
                      doneAt: 1733011200000,
                      painLevel: 0,
                      painArea: '',
                    },
                  ],
                },
              ],
            },
          ],
        },
        summary: { weeks: 8, markdown: '# 旧缓存概要' },
        plan: {
          capturedDate: '2026-12-08',
          planName: null,
          capturedDay: null,
          next7: [],
        },
      },
    };
    const legacyCacheFile = join(dir, 'legacy-v1-cache.json');
    writeFileSync(legacyCacheFile, JSON.stringify(legacyV1Cache, null, 2) + '\n', { mode: 0o600 });

    const legacyLoaded = readValidatedSnapshot({ configFile: cfg, cacheFile: legacyCacheFile });
    assert.equal(legacyLoaded.state, 'synced');
    const legacyHandle = createHomeHandler({ configFile: cfg, cacheFile: legacyCacheFile });
    const legacyList = await legacyHandle({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'list_recent_sessions', arguments: {} },
    });
    assert.equal(legacyList.result.isError, false);
    const legacyListObj = JSON.parse(legacyList.result.content[0].text);
    assert.equal(legacyListObj.sessions[0].exercises[0].logging, 'reps');
    assert.equal(legacyListObj.sessions[0].exercises[0].sets[0].reps, 8);
    assert.equal(legacyListObj.sessions[0].exercises[0].sets[0].durationSec, undefined);

    const legacyProg = await legacyHandle({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'get_exercise_progress', arguments: { name: '杠铃卧推' } },
    });
    assert.equal(legacyProg.result.isError, false);
    const legacyProgObj = JSON.parse(legacyProg.result.content[0].text);
    assert.equal(legacyProgObj.bestWeightKgInSnapshot, 80);
    assert.equal(legacyProgObj.lastSession.workingVolumeKg, 640);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await checkAsync('预升级零负重 35s 旧记录（无 logging/durationSec）：同步与既有缓存均标 unknown，保留原值与疼痛且排除趋势/次数/容量/1RM', async () => {
  const dir = makeTempDir();
  const legacySession = {
    date: '2026-12-02',
    dayTitle: '旧版兼容日',
    durationMin: 35,
    impression: 2,
    status: 'done',
    notes: '',
    exercises: [
      {
        // 无 logging、无 durationSec、weightKg=0 -> 必须标 unknown（不按动作名猜）
        name: '合成零负重旧项',
        exerciseKey: '合成零负重旧项',
        kind: 'assistance',
        restSec: 60,
        target: '2×30-60',
        sets: [
          { weightKg: 0, reps: 35, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733097600000, painLevel: 2, painArea: '腰' },
        ],
      },
      {
        // 无 logging、带符号非零负重 -> 按旧 Android 契约仍为有效次数组
        name: '旧版辅助引体',
        exerciseKey: '旧版辅助引体',
        kind: 'compound',
        restSec: 120,
        target: '2×6-10',
        sets: [
          { weightKg: -25, reps: 8, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733097700000, painLevel: 0, painArea: '' },
        ],
      },
      {
        // 显式 logging='reps' 的自重动作保持不变
        name: '显式自重俯卧撑',
        exerciseKey: '显式自重俯卧撑',
        kind: 'assistance',
        logging: 'reps',
        restSec: 90,
        target: '2×12-20',
        sets: [
          { weightKg: 0, reps: 15, rir: 2, rirRecorded: true, kind: 'working', doneAt: 1733097800000, painLevel: 0, painArea: '' },
        ],
      },
    ],
  };

  async function verifyAllViews(handle) {
    const call = async (name, args) => {
      const r = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      assert.equal(r.result.isError, false, r.result.content[0].text);
      return JSON.parse(r.result.content[0].text);
    };

    // 1) list_recent_sessions full
    const full = await call('list_recent_sessions', { includeSets: true });
    const [unkFull, assistedFull, bwFull] = full.sessions[0].exercises;
    assert.equal(unkFull.logging, 'unknown');
    assert.equal(unkFull.unknownUnitSetsCount, 1);
    assert.equal(unkFull.totalWorkingDurationSec, undefined);
    assert.equal(unkFull.sets[0].reps, null);
    assert.equal(unkFull.sets[0].durationSec, undefined);
    assert.equal(unkFull.sets[0].rawValue, 35);
    assert.equal(unkFull.sets[0].unit, 'unknown');
    assert.equal(unkFull.sets[0].painLevel, 2);
    assert.equal(assistedFull.logging, 'reps');
    assert.equal(assistedFull.sets[0].reps, 8);
    assert.equal(bwFull.logging, 'reps');
    assert.equal(bwFull.sets[0].reps, 15);

    // 2) list_recent_sessions compact
    const compact = await call('list_recent_sessions', { includeSets: false });
    const unkCompact = compact.sessions[0].exercises[0];
    assert.equal(unkCompact.logging, 'unknown');
    assert.equal(unkCompact.workingSetsCount, 1);
    assert.equal(unkCompact.unknownUnitSetsCount, 1);
    assert.equal(unkCompact.totalWorkingDurationSec, undefined);

    // 3) get_exercise_progress index
    const idx = await call('get_exercise_progress', {});
    const unkIdx = idx.exercises.find((e) => e.exerciseKey === '合成零负重旧项');
    assert.equal(unkIdx.logging, 'unknown');
    assert.equal(unkIdx.workingSetCount, 1);
    assert.equal(unkIdx.painFlaggedSetsCount, 1);
    assert.equal(unkIdx.unknownUnitSetsCount, 1);
    assert.equal(unkIdx.lastPlannedDate, '2026-12-02');
    assert.equal(unkIdx.lastLoadDate, null);
    assert.equal(unkIdx.lastTopWeightKg, null);
    assert.equal(unkIdx.lastLoad, null);
    assert.equal(unkIdx.bestWeightKgInSnapshot, null);
    assert.equal(unkIdx.totalWorkingDurationSecInSnapshot, undefined);

    const assistedIdx = idx.exercises.find((e) => e.exerciseKey === '旧版辅助引体');
    assert.equal(assistedIdx.logging, 'reps');
    assert.deepEqual(assistedIdx.lastLoad, { date: '2026-12-02', topWeightKg: -25 });

    const bwIdx = idx.exercises.find((e) => e.exerciseKey === '显式自重俯卧撑');
    assert.equal(bwIdx.logging, 'reps');
    assert.deepEqual(bwIdx.lastLoad, { date: '2026-12-02', topWeightKg: 0 });

    // 4) get_exercise_progress specific
    const prog = await call('get_exercise_progress', { name: '合成零负重旧项' });
    assert.equal(prog.workingSetCount, 1);
    assert.equal(prog.unknownUnitSetsCount, 1);
    assert.equal(prog.bestWeightKgInSnapshot, null);
    assert.equal(prog.bestEst1RmKgInSnapshot, null);
    assert.equal(prog.totalWorkingDurationSecInSnapshot, undefined);
    assert.equal(prog.trend.latestDate, null);
    assert.equal(prog.trend.latestTopWeightKg, null);
    assert.equal(prog.trend.deltaTopWeightKg, null);
    assert.equal(prog.trend.excludedFromLoadTrendCount, 1);
    assert.equal(prog.trend.painFlaggedSetsCount, 1);
    assert.equal(prog.lastSession.logging, 'unknown');
    assert.equal(prog.lastSession.totalWorkingReps, null);
    assert.equal(prog.lastSession.workingVolumeKg, null);
    assert.equal(prog.lastSession.workingSets[0].reps, null);
    assert.equal(prog.lastSession.workingSets[0].durationSec, undefined);
    assert.equal(prog.lastSession.workingSets[0].rawValue, 35);
    assert.equal(prog.lastSession.workingSets[0].unit, 'unknown');
    assert.equal(prog.lastSession.painEvents[0].reps, null);
    assert.equal(prog.lastSession.painEvents[0].rawValue, 35);
    assert.equal(prog.lastSession.painEvents[0].unit, 'unknown');
    assert.equal(prog.lastSession.painEvents[0].painArea, '腰');
  }

  const phone = await startSyntheticPhone({ sessions: [legacySession] });
  try {
    const cfg = join(dir, 'bridge.json');
    const syncedCache = join(dir, 'synced-cache.json');
    const preCachedFile = join(dir, 'pre-cached.json');
    writePairedConfig(cfg, { host: '127.0.0.1', port: phone.port, token: phone.state.token });

    // A) 经 syncSnapshot 同步旧版载荷：落盘记录 logging='unknown'，且重读校验通过
    await syncSnapshot({ configFile: cfg, cacheFile: syncedCache });
    const syncedLoaded = readValidatedSnapshot({ configFile: cfg, cacheFile: syncedCache });
    assert.equal(syncedLoaded.snapshot.data.sessions.sessions[0].exercises[0].logging, 'unknown');
    await verifyAllViews(createHomeHandler({ configFile: cfg, cacheFile: syncedCache }));

    // B) 既有旧缓存文件（磁盘上完全缺失 logging 键）：校验与查询口径完全一致
    const loadedCfg = loadPairedConfig({ configFile: cfg });
    writeFileSync(
      preCachedFile,
      JSON.stringify({
        schemaVersion: 1,
        configIdentity: loadedCfg.identity,
        pairedEndpoint: { host: loadedCfg.host, port: loadedCfg.port, apiVersion: 1 },
        syncedAt: '2026-12-08T10:00:00.000Z',
        syncDurationMs: 5,
        limits: { sessionLimit: 100, summaryWeeks: 8 },
        phone: { app: 'baoji-timer', api: 1, pairedDevices: 1 },
        data: {
          sessions: { count: 1, truncated: false, sessions: [legacySession] },
          summary: { weeks: 8, markdown: '# 旧缓存' },
          plan: { capturedDate: '2026-12-08', planName: null, capturedDay: null, next7: [] },
        },
      }),
      { mode: 0o600 },
    );
    assert.equal(readValidatedSnapshot({ configFile: cfg, cacheFile: preCachedFile }).state, 'synced');
    await verifyAllViews(createHomeHandler({ configFile: cfg, cacheFile: preCachedFile }));
  } finally {
    await phone.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} 项通过${process.exitCode ? '，存在失败' : '，全部通过 ✓'}`);
