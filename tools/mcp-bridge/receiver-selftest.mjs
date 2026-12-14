// 家庭私有接收端（receiver.mjs）自测：零依赖，直接运行 `node tools/mcp-bridge/receiver-selftest.mjs`。
// 使用纯合成数据、临时自签证书、注入状态提供器与真实 TLS 握手，不访问外网也不调用真实 Tailscale。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

import {
  createHomeHandler,
  readValidatedSnapshot,
  startWatch,
  syncSnapshot,
} from './home.mjs';
import {
  RECEIVER_PATH,
  RECEIVER_PORT,
  authorizePeerRequest,
  createReceiverServer,
  getPairingString,
  initReceiver,
  isValidTailscaleIpv4,
  loadReceiverState,
  resolveSelfTailscaleIpv4,
} from './receiver.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RECEIVER_CLI = join(HERE, 'receiver.mjs');
const HOME_CLI = join(HERE, 'home.mjs');

const SELF_IP = '100.64.0.10';
const ANDROID_IP = '100.64.0.22';
const OTHER_ANDROID_IP = '100.64.0.33';
const ANDROID_PEER_ID = 'nTestAndroidPeer01';
const OTHER_PEER_ID = 'nTestOtherPeer02';
const SELF_USER_ID = 10001;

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

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'baoji_rx_selftest_'));
}

function makeStatus({
  backendState = 'Running',
  selfOnline = true,
  selfExpired = false,
  selfUserId = SELF_USER_ID,
  selfIps = [SELF_IP, 'fd7a:115c:a1e0::10'],
  peerId = ANDROID_PEER_ID,
  peerOnline = true,
  peerExpired = false,
  peerKeyExpiry = '0001-01-01T00:00:00Z',
  peerUserId = SELF_USER_ID,
  peerOs = 'android',
  peerIps = [ANDROID_IP, 'fd7a:115c:a1e0::22'],
  includePeer = true,
} = {}) {
  const Peer = {
    'nodekey:other0002': {
      ID: OTHER_PEER_ID,
      UserID: SELF_USER_ID,
      OS: 'android',
      Online: true,
      Expired: false,
      TailscaleIPs: [OTHER_ANDROID_IP],
    },
  };
  if (includePeer) {
    Peer['nodekey:android0001'] = {
      ID: peerId,
      UserID: peerUserId,
      OS: peerOs,
      Online: peerOnline,
      Expired: peerExpired,
      KeyExpiry: peerKeyExpiry,
      TailscaleIPs: peerIps,
    };
  }
  return {
    BackendState: backendState,
    Self: {
      ID: 'nTestHomeSelf00',
      UserID: selfUserId,
      OS: 'macOS',
      Online: selfOnline,
      Expired: selfExpired,
      TailscaleIPs: selfIps,
    },
    Peer,
  };
}

function samplePushPayload(count = 2) {
  const allSessions = [
    {
      date: '2026-12-08',
      dayTitle: '推日 A',
      durationMin: 46,
      impression: 2,
      status: 'done',
      notes: '合成记录 1',
      exercises: [
        {
          name: '杠铃卧推',
          exerciseKey: '杠铃卧推',
          kind: 'compound',
          restSec: 120,
          target: '4×6-8',
          sets: [
            {
              weightKg: 75,
              reps: 8,
              rir: 2,
              rirRecorded: true,
              kind: 'working',
              doneAt: 1765180000000,
              painLevel: 0,
              painArea: '',
            },
          ],
        },
      ],
    },
    {
      date: '2026-12-12',
      dayTitle: '推日 A',
      durationMin: 50,
      impression: 3,
      status: 'done',
      notes: '合成记录 2',
      exercises: [
        {
          name: '平板杠铃卧推',
          exerciseKey: '杠铃卧推',
          kind: 'compound',
          restSec: 120,
          target: '4×6-8',
          sets: [
            {
              weightKg: 80,
              reps: 8,
              rir: 2,
              rirRecorded: true,
              kind: 'working',
              doneAt: 1765520000000,
              painLevel: 1,
              painArea: '右肩',
            },
          ],
        },
      ],
    },
  ];
  const sessions = allSessions.slice(0, count);
  const next7 = [
    {
      date: '2026-12-14',
      title: '推日 A',
      exercises: [
        {
          name: '杠铃卧推',
          exerciseKey: '杠铃卧推',
          sets: 4,
          repsMin: 6,
          repsMax: 8,
          restSec: 120,
          kind: 'compound',
          supersetTag: '',
        },
      ],
    },
    { date: '2026-12-15', title: null, exercises: [] },
  ];
  return {
    api: 1,
    sessions: { count: sessions.length, sessions },
    summary: '## 训练概要\n- 训练次数：2 次\n- 卧推最高 80kg\n',
    plan: {
      date: '2026-12-14',
      planName: '合成三分化计划',
      today: next7[0],
      next7,
    },
  };
}

function runCli(scriptPath, args, env = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.end();
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString()));
    child.stderr.on('data', (c) => (stderr += c.toString()));
    child.on('close', (code, signal) => resolvePromise({ code, signal, stdout, stderr }));
  });
}

function makeMemorySocketPair() {
  const serverSide = new Duplex({
    read() {},
    write(chunk, enc, cb) {
      clientSide.push(chunk);
      cb();
    },
    final(cb) {
      clientSide.push(null);
      cb();
    },
  });
  const clientSide = new Duplex({
    read() {},
    write(chunk, enc, cb) {
      serverSide.push(chunk);
      cb();
    },
    final(cb) {
      serverSide.push(null);
      cb();
    },
  });
  for (const s of [serverSide, clientSide]) {
    s.setTimeout = () => s;
    s.setNoDelay = () => s;
    s.setKeepAlive = () => s;
    s.ref = () => s;
    s.unref = () => s;
  }
  return { serverSide, clientSide };
}

/**
 * 经真实 OpenSSL TLS 握手与 https.Server 发送请求（无任何 receiver.mjs 鉴权绕过钩子）。
 */
function tlsRequest(
  server,
  {
    remoteAddress = ANDROID_IP,
    method = 'POST',
    path = RECEIVER_PATH,
    headers = { 'content-type': 'application/json; charset=utf-8' },
    body = null,
    chunks = null,
    chunkDelayMs = 0,
    stallAfterFirstChunk = false,
  } = {},
) {
  return new Promise((resolvePromise, reject) => {
    const { serverSide, clientSide } = makeMemorySocketPair();
    server.prependOnceListener('secureConnection', (tlsSock) => {
      tlsSock._peername = { address: remoteAddress, family: 'IPv4', port: 54321 };
    });
    server.emit('connection', serverSide);

    let peerDerSha256 = null;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolvePromise(val);
    };

    const req = https.request(
      {
        method,
        path,
        headers: { host: `${SELF_IP}:${RECEIVER_PORT}`, ...headers },
        createConnection: () => {
          const sock = tls.connect({
            socket: clientSide,
            rejectUnauthorized: false,
            minVersion: 'TLSv1.2',
          });
          sock.once('secureConnect', () => {
            const pc = sock.getPeerCertificate(true);
            if (pc && pc.raw) {
              peerDerSha256 = createHash('sha256').update(pc.raw).digest('hex');
            }
          });
          return sock;
        },
      },
      (res) => {
        const out = [];
        res.on('data', (c) => out.push(c));
        res.on('end', () => {
          const text = Buffer.concat(out).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch (err) {
            finish(
              new assert.AssertionError({
                message: `接收端 HTTP ${res.statusCode} 响应必须为合法 JSON：${err instanceof Error ? err.message : String(err)}`,
                actual: text.slice(0, 200),
                expected: 'valid JSON response',
              }),
            );
            return;
          }
          finish(null, {
            status: res.statusCode,
            headers: res.headers,
            text,
            json,
            peerDerSha256,
          });
        });
      },
    );

    req.on('error', (err) => {
      finish(err);
    });

    if (Array.isArray(chunks)) {
      (async () => {
        for (let i = 0; i < chunks.length; i++) {
          if (settled || req.destroyed) return;
          req.write(chunks[i]);
          if (stallAfterFirstChunk && i === 0) return;
          if (chunkDelayMs > 0) {
            await new Promise((r) => setTimeout(r, chunkDelayMs));
          }
        }
        if (!settled && !req.destroyed) req.end();
      })();
    } else if (body !== null && body !== undefined) {
      req.end(typeof body === 'string' ? body : JSON.stringify(body));
    } else {
      req.end();
    }
  });
}

function assertNoSensitiveLeak(text, { dir, token, certSha256, pairing, extra = [] }) {
  assert.equal(text.includes(dir), false, '日志或响应不得泄露私有目录路径');
  if (token) assert.equal(text.includes(token), false, '日志或响应不得泄露 phone.json 随机密钥');
  assert.equal(text.includes('PRIVATE KEY'), false, '日志或响应不得泄露私钥 PEM');
  if (certSha256) assert.equal(text.includes(certSha256), false, '非 pairing 输出不得泄露证书指纹');
  if (pairing) assert.equal(text.includes(pairing), false, '非 pairing 输出不得泄露配对串');
  for (const s of extra) {
    if (s) assert.equal(text.includes(s), false, `不得泄露敏感信息：${s}`);
  }
}

console.log('1) 初始化、权限、防覆盖/防符号链接、CLI 禁绕过与 receiverOnly 护栏：');

await checkAsync('init 生成 0700 目录、0600 证书/密钥/phone.json/receiver.json 且绝不覆盖或接受符号链接', async () => {
  const base = makeTempDir();
  const dir = join(base, 'rx');
  try {
    const cliInit = await runCli(RECEIVER_CLI, ['init', '--dir', dir, '--peer', ANDROID_PEER_ID]);
    assert.equal(cliInit.code, 0, cliInit.stderr);

    assert.equal(statSync(dir).mode & 0o777, 0o700);
    for (const f of ['cert.pem', 'key.pem', 'phone.json', 'receiver.json']) {
      const p = join(dir, f);
      assert.equal(existsSync(p), true, `${f} 应存在`);
      assert.equal(statSync(p).mode & 0o777, 0o600, `${f} 必须为 0600`);
    }
    assert.equal(existsSync(join(dir, 'cache.json')), false, 'init 不得提前写入 cache.json');

    const certPem = readFileSync(join(dir, 'cert.pem'), 'utf8');
    const x509 = new X509Certificate(certPem);
    assert.equal(x509.subject.includes('CN=leanlift.local'), true);
    const certSha256 = createHash('sha256').update(x509.raw).digest('hex');

    const phone = JSON.parse(readFileSync(join(dir, 'phone.json'), 'utf8'));
    assert.equal(phone.host, '127.0.0.1');
    assert.equal(phone.port, 18765);
    assert.equal(phone.apiVersion, 1);
    assert.equal(phone.receiverOnly, true);
    assert.match(phone.token, /^[0-9a-f]{64}$/);
    assert.ok(!Number.isNaN(Date.parse(phone.pairedAt)));

    // init 输出绝不含路径、私钥、随机密钥、证书指纹或配对串
    assertNoSensitiveLeak(cliInit.stdout + '\n' + cliInit.stderr, {
      dir,
      token: phone.token,
      certSha256,
      pairing: `${SELF_IP}#${certSha256}`,
      extra: [ANDROID_PEER_ID],
    });

    // 拒绝覆盖已初始化目录
    const reinit = await runCli(RECEIVER_CLI, ['init', '--dir', dir, '--peer', ANDROID_PEER_ID]);
    assert.notEqual(reinit.code, 0);
    assertNoSensitiveLeak(reinit.stdout + '\n' + reinit.stderr, {
      dir,
      token: phone.token,
      certSha256,
    });

    // 拒绝符号链接目录
    const linkDir = join(base, 'rx-link');
    symlinkSync(dir, linkDir);
    await assert.rejects(
      () => initReceiver({ dir: linkDir, peerId: ANDROID_PEER_ID }),
      (e) => e.code === 'unsafe_path',
    );
    assert.throws(() => loadReceiverState(linkDir), (e) => e.code === 'unsafe_path');

    // 拒绝放宽权限（0755 目录或 0644 文件）
    chmodSync(join(dir, 'phone.json'), 0o644);
    assert.throws(() => loadReceiverState(dir), (e) => e.code === 'unsafe_permissions');
    chmodSync(join(dir, 'phone.json'), 0o600);
    chmodSync(dir, 0o755);
    assert.throws(() => loadReceiverState(dir), (e) => e.code === 'unsafe_permissions');
    chmodSync(dir, 0o700);

    // 拒绝符号链接文件（cache.json 符号链接）
    const decoy = join(base, 'decoy.json');
    writeFileSync(decoy, '{}', { mode: 0o600 });
    symlinkSync(decoy, join(dir, 'cache.json'));
    assert.throws(() => loadReceiverState(dir), (e) => e.code === 'unsafe_path');
    rmSync(join(dir, 'cache.json'));

    // CLI 拒绝相对路径、IP 当作 peer、以及任何监听地址/测试绕过参数
    for (const badArgs of [
      ['init', '--dir', 'relative/path', '--peer', ANDROID_PEER_ID],
      ['init', '--dir', join(base, 'bad1'), '--peer', '100.64.0.22'],
      ['serve', '--dir', dir, '--host', '127.0.0.1'],
      ['serve', '--dir', dir, '--port', '18765'],
      ['serve', '--dir', dir, '--listen', '0.0.0.0:18765'],
      ['serve', '--dir', dir, '--status-file', '/tmp/fake.json'],
      ['pairing', '--dir', dir, '--force'],
    ]) {
      const r = await runCli(RECEIVER_CLI, badArgs);
      assert.notEqual(r.code, 0, `应拒绝非法参数：${badArgs.join(' ')}`);
      assertNoSensitiveLeak(r.stdout + '\n' + r.stderr, { dir, token: phone.token, certSha256 });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await checkAsync('home.mjs 对 receiverOnly 配置拒绝 syncSnapshot/startWatch，绝不外发本地随机密钥', async () => {
  const base = makeTempDir();
  const dir = join(base, 'rx');
  try {
    await initReceiver({ dir, peerId: ANDROID_PEER_ID });
    const phonePath = join(dir, 'phone.json');
    const cachePath = join(dir, 'cache.json');

    await assert.rejects(
      () => syncSnapshot({ configFile: phonePath, cacheFile: cachePath }),
      (e) => e.code === 'receiver_only_config',
    );
    assert.throws(
      () => startWatch({ configFile: phonePath, cacheFile: cachePath }),
      (e) => e.code === 'receiver_only_config',
    );

    // 未收到首次推送前，home.mjs 严格报告 unsynced（非空记录）
    const loaded = readValidatedSnapshot({ configFile: phonePath, cacheFile: cachePath });
    assert.equal(loaded.state, 'unsynced');
    assert.equal(loaded.config.receiverOnly, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

console.log('\n2) pairing 仅交互终端打印与 Tailscale CGNAT/Peer 校验：');

await checkAsync('pairing 仅在交互终端输出 TailscaleIPv4#lowerhexSHA256，非交互管道直接拒绝且不泄露', async () => {
  const base = makeTempDir();
  const dir = join(base, 'rx');
  try {
    await initReceiver({ dir, peerId: ANDROID_PEER_ID });
    const state = loadReceiverState(dir);
    const expectedPairing = `${SELF_IP}#${state.certSha256}`;

    // 非交互 CLI 子进程必须失败且不输出配对串或路径
    const nonInteractiveCli = await runCli(RECEIVER_CLI, ['pairing', '--dir', dir]);
    assert.notEqual(nonInteractiveCli.code, 0);
    assertNoSensitiveLeak(nonInteractiveCli.stdout + '\n' + nonInteractiveCli.stderr, {
      dir,
      certSha256: state.certSha256,
      pairing: expectedPairing,
    });

    // 非交互 API 同样拒绝
    await assert.rejects(
      () => getPairingString({ dir, statusProvider: async () => makeStatus(), interactive: false }),
      (e) => e.code === 'interactive_required',
    );

    // 交互态输出严格为 TailscaleIPv4#64位小写SHA256
    const pairing = await getPairingString({
      dir,
      statusProvider: async () => makeStatus(),
      interactive: true,
    });
    assert.equal(pairing, expectedPairing);
    assert.match(pairing, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}#[0-9a-f]{64}$/);

    // Tailscale 未运行 / Self 离线 / 无 CGNAT IPv4 一律失败关闭
    assert.equal(isValidTailscaleIpv4('100.64.0.1'), true);
    assert.equal(isValidTailscaleIpv4('100.127.255.254'), true);
    assert.equal(isValidTailscaleIpv4('100.63.255.255'), false);
    assert.equal(isValidTailscaleIpv4('100.128.0.0'), false);
    assert.equal(isValidTailscaleIpv4('192.168.1.10'), false);
    assert.equal(isValidTailscaleIpv4('127.0.0.1'), false);
    assert.equal(isValidTailscaleIpv4('100.064.0.1'), false);

    assert.throws(
      () => resolveSelfTailscaleIpv4(makeStatus({ backendState: 'Stopped' })),
      (e) => e.code === 'tailscale_not_running',
    );
    assert.throws(
      () => resolveSelfTailscaleIpv4(makeStatus({ selfOnline: false })),
      (e) => e.code === 'tailscale_self_offline',
    );
    assert.throws(
      () => resolveSelfTailscaleIpv4(makeStatus({ selfIps: ['192.168.1.10', 'fd7a::1'] })),
      (e) => e.code === 'tailscale_no_self_ipv4',
    );

    // Peer 纯校验边界：错 ID、离线、过期、过去 KeyExpiry、错 UserID、非 Android、错 IP 一律拒绝
    assert.throws(
      () => authorizePeerRequest(makeStatus({ includePeer: false }), { expectedPeerId: ANDROID_PEER_ID, remoteAddress: ANDROID_IP }),
      (e) => e.code === 'peer_not_found',
    );
    assert.throws(
      () => authorizePeerRequest(makeStatus({ peerOnline: false }), { expectedPeerId: ANDROID_PEER_ID, remoteAddress: ANDROID_IP }),
      (e) => e.code === 'peer_offline',
    );
    assert.throws(
      () => authorizePeerRequest(makeStatus({ peerExpired: true }), { expectedPeerId: ANDROID_PEER_ID, remoteAddress: ANDROID_IP }),
      (e) => e.code === 'peer_expired',
    );
    assert.throws(
      () =>
        authorizePeerRequest(
          makeStatus({ peerKeyExpiry: '2026-12-01T00:00:00Z' }),
          { expectedPeerId: ANDROID_PEER_ID, remoteAddress: ANDROID_IP, nowMs: Date.parse('2026-12-14T00:00:00Z') },
        ),
      (e) => e.code === 'peer_expired',
    );
    assert.throws(
      () => authorizePeerRequest(makeStatus({ peerUserId: 99999 }), { expectedPeerId: ANDROID_PEER_ID, remoteAddress: ANDROID_IP }),
      (e) => e.code === 'peer_user_mismatch',
    );
    assert.throws(
      () => authorizePeerRequest(makeStatus({ peerOs: 'macOS' }), { expectedPeerId: ANDROID_PEER_ID, remoteAddress: ANDROID_IP }),
      (e) => e.code === 'peer_not_android',
    );
    assert.throws(
      () => authorizePeerRequest(makeStatus(), { expectedPeerId: ANDROID_PEER_ID, remoteAddress: OTHER_ANDROID_IP }),
      (e) => e.code === 'peer_ip_mismatch',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

console.log('\n3) 真实 TLS 握手、POST /v1/snapshot 原子落盘、home.mjs 5 工具回读与故障保底：');

await checkAsync('授权 Android 节点经真实 TLS 推送快照 -> 精确 200 ACK -> home.mjs 全部 5 只读工具及子进程 stdio 正常回读', async () => {
  const base = makeTempDir();
  const dir = join(base, 'rx');
  const logs = [];
  const fixedNow = () => new Date('2026-12-14T01:02:03.000Z');
  try {
    await initReceiver({ dir, peerId: ANDROID_PEER_ID, now: fixedNow });
    const state = loadReceiverState(dir);
    const phone = JSON.parse(readFileSync(state.phonePath, 'utf8'));
    const pairing = await getPairingString({
      dir,
      statusProvider: async () => makeStatus(),
      interactive: true,
      now: fixedNow,
    });

    let statusCalls = 0;
    const server = createReceiverServer({
      dir,
      statusProvider: async () => {
        statusCalls++;
        return makeStatus();
      },
      now: fixedNow,
      logger: (line) => logs.push(line),
    });

    try {
      const res = await tlsRequest(server, {
        remoteAddress: `::ffff:${ANDROID_IP}`,
        body: samplePushPayload(2),
      });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.peerDerSha256, state.certSha256, '真实 TLS 叶证书 DER SHA-256 必须匹配 pairing 指纹');
      assert.deepEqual(res.json, {
        ok: true,
        syncedAt: '2026-12-14T01:02:03.000Z',
        sessionCount: 2,
      });
      assert.equal(Object.keys(res.json).length, 3, '200 ACK 字段必须严格为 ok/syncedAt/sessionCount');
      assert.equal(statusCalls, 2, '每次 POST 必须在读 body 前和落盘前各鉴权一次');

      // cache.json 权限为 0600 且不含 phone.json 随机密钥
      assert.equal(statSync(state.cachePath).mode & 0o777, 0o600);
      const cacheRaw = readFileSync(state.cachePath, 'utf8');
      assert.equal(cacheRaw.includes(phone.token), false, 'cache.json 绝不含 phone.json 密钥原文');

      // 使用 home.mjs 进程内 handler 完整验证全部 5 个只读 MCP 工具
      const handle = createHomeHandler({
        configFile: state.phonePath,
        cacheFile: state.cachePath,
        now: () => new Date('2026-12-14T02:00:00.000Z'),
      });
      const listRes = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      assert.equal(listRes.result.tools.length, 5);

      const stCall = await handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_companion_status', arguments: {} },
      });
      assert.equal(stCall.result.isError, false);
      const stData = JSON.parse(stCall.result.content[0].text);
      assert.equal(stData.state, 'synced');
      assert.equal(stData.sessionCount, 2);
      assert.equal(stData.asOf, '2026-12-14T01:02:03.000Z');

      const sessCall = await handle({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_recent_sessions', arguments: { limit: 5 } },
      });
      assert.equal(sessCall.result.isError, false);
      assert.equal(JSON.parse(sessCall.result.content[0].text).returnedCount, 2);

      const sumCall = await handle({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_training_summary', arguments: {} },
      });
      assert.equal(sumCall.result.isError, false);
      assert.equal(sumCall.result.content[0].text.includes('卧推最高 80kg'), true);

      const progCall = await handle({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'get_exercise_progress', arguments: { key: '杠铃卧推' } },
      });
      assert.equal(progCall.result.isError, false);
      const progData = JSON.parse(progCall.result.content[0].text);
      assert.equal(progData.found, true);
      assert.equal(progData.bestWeightKgInSnapshot, 80);

      const planCall = await handle({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'get_cached_plan', arguments: {} },
      });
      assert.equal(planCall.result.isError, false);
      assert.equal(JSON.parse(planCall.result.content[0].text).planName, '合成三分化计划');

      // 使用真实 home.mjs serve --config .../phone.json --cache .../cache.json 子进程回读验证
      const child = spawn(
        process.execPath,
        [HOME_CLI, 'serve', '--config', state.phonePath, '--cache', state.cachePath],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      try {
        const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
        const replyPromise = new Promise((resolvePromise) => {
          const replies = [];
          rl.on('line', (line) => {
            replies.push(JSON.parse(line));
            if (replies.length === 2) resolvePromise(replies);
          });
        });
        child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
          }) + '\n',
        );
        child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'get_companion_status', arguments: {} },
          }) + '\n',
        );
        const [initReply, statusReply] = await replyPromise;
        assert.equal(initReply.result.serverInfo.name, 'baoji-home-companion');
        assert.equal(JSON.parse(statusReply.result.content[0].text).sessionCount, 2);
      } finally {
        child.stdin.end();
        child.kill('SIGTERM');
      }

      assertNoSensitiveLeak(logs.join('\n'), {
        dir,
        token: phone.token,
        certSha256: state.certSha256,
        pairing,
        extra: [SELF_IP, ANDROID_IP, ANDROID_PEER_ID],
      });
    } finally {
      server.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

await checkAsync('未授权节点、离线、伪造转发头、传输中撤销、畸形/超限/超时请求一律拒绝且完好保留旧缓存', async () => {
  const base = makeTempDir();
  const dir = join(base, 'rx');
  const logs = [];
  const fixedNow = () => new Date('2026-12-14T03:00:00.000Z');
  try {
    await initReceiver({ dir, peerId: ANDROID_PEER_ID, now: fixedNow });
    const state = loadReceiverState(dir);
    const phone = JSON.parse(readFileSync(state.phonePath, 'utf8'));

    let nextStatuses = [];
    let defaultStatus = makeStatus();
    const server = createReceiverServer({
      dir,
      statusProvider: async () => {
        if (nextStatuses.length > 0) {
          const item = nextStatuses.shift();
          if (item instanceof Error) throw item;
          return item;
        }
        return defaultStatus;
      },
      now: fixedNow,
      logger: (line) => logs.push(line),
      maxBodyBytes: 8 * 1024,
      bodyTimeoutMs: 120,
    });

    try {
      // 先写入一份有效旧缓存作为保底基线
      const seedRes = await tlsRequest(server, { body: samplePushPayload(2) });
      assert.equal(seedRes.status, 200);
      const baselineCache = readFileSync(state.cachePath, 'utf8');

      // 1) 错节点 IP（即使同 UserID、在线 Android）
      const wrongPeer = await tlsRequest(server, {
        remoteAddress: OTHER_ANDROID_IP,
        body: samplePushPayload(1),
      });
      assert.equal(wrongPeer.status, 403);

      // 2) 伪造转发头（X-Forwarded-For / Forwarded / X-Real-IP 均伪装成合法 Android IP）
      for (const badRemote of [OTHER_ANDROID_IP, '192.168.1.50', '127.0.0.1']) {
        const spoofed = await tlsRequest(server, {
          remoteAddress: badRemote,
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `${ANDROID_IP}, 10.0.0.1`,
            forwarded: `for=${ANDROID_IP}`,
            'x-real-ip': ANDROID_IP,
          },
          body: samplePushPayload(1),
        });
        assert.equal(spoofed.status, 403, `伪造转发头（来自 ${badRemote}）必须 403 拒绝`);
      }

      // 3) 节点离线、Tailscale 停止、statusProvider 失败
      defaultStatus = makeStatus({ peerOnline: false });
      assert.equal((await tlsRequest(server, { body: samplePushPayload(1) })).status, 403);

      defaultStatus = makeStatus({ backendState: 'Stopped' });
      assert.equal((await tlsRequest(server, { body: samplePushPayload(1) })).status, 503);

      nextStatuses = [Object.assign(new Error('tailscale down'), { code: 'tailscale_unavailable' })];
      assert.equal((await tlsRequest(server, { body: samplePushPayload(1) })).status, 503);
      defaultStatus = makeStatus();

      // 4) 传输中途节点离线（读 body 前放行，落盘前二次鉴权拦下，旧缓存不受影响）
      nextStatuses = [makeStatus({ peerOnline: true }), makeStatus({ peerOnline: false })];
      const midOffline = await tlsRequest(server, { body: samplePushPayload(1) });
      assert.equal(midOffline.status, 403);

      // 5) 禁止 GET、错误路径、查询参数、非 application/json、压缩编码
      assert.equal((await tlsRequest(server, { method: 'GET' })).status, 405);
      assert.equal((await tlsRequest(server, { path: '/v1/health' })).status, 404);
      assert.equal((await tlsRequest(server, { path: '/v1/snapshot?extra=1' })).status, 404);
      assert.equal(
        (
          await tlsRequest(server, {
            headers: { 'content-type': 'text/plain' },
            body: JSON.stringify(samplePushPayload(1)),
          })
        ).status,
        415,
      );
      assert.equal(
        (
          await tlsRequest(server, {
            headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
            body: JSON.stringify(samplePushPayload(1)),
          })
        ).status,
        415,
      );

      // 6) 畸形 JSON、错误 api、多余字段、严格 count 不一致、HTML 摘要
      assert.equal((await tlsRequest(server, { body: '{not-json' })).status, 400);

      const badApi = { ...samplePushPayload(1), api: 2 };
      assert.equal((await tlsRequest(server, { body: badApi })).status, 400);

      const extraField = { ...samplePushPayload(1), prefs: { secret: 1 } };
      assert.equal((await tlsRequest(server, { body: extraField })).status, 400);

      const badCount = samplePushPayload(1);
      badCount.sessions.count = 99;
      assert.equal((await tlsRequest(server, { body: badCount })).status, 400);

      const overLimit = samplePushPayload(0);
      overLimit.sessions.sessions = Array.from({ length: 101 }, () => ({ date: '2026-12-01', exercises: [] }));
      overLimit.sessions.count = 101;
      assert.equal((await tlsRequest(server, { body: overLimit })).status, 400);

      const htmlSummary = { ...samplePushPayload(1), summary: '<html><body>nope</body></html>' };
      assert.equal((await tlsRequest(server, { body: htmlSummary })).status, 400);

      // 7) 超限（显式 Content-Length 与分块流）+ 读取超时
      const huge = JSON.stringify({ ...samplePushPayload(1), summary: 'x'.repeat(12 * 1024) });
      const overLen = await tlsRequest(server, {
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(huge, 'utf8')),
        },
        body: huge,
      });
      assert.equal(overLen.status, 413);

      const overChunked = await tlsRequest(server, {
        headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        chunks: ['{"api":1,"summary":"', 'a'.repeat(5000), 'b'.repeat(5000), '"}'],
        chunkDelayMs: 5,
      });
      assert.equal(overChunked.status, 413);

      const timedOut = await tlsRequest(server, {
        headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        chunks: ['{"api":1,'],
        stallAfterFirstChunk: true,
      });
      assert.equal(timedOut.status, 408);

      // 所有拒绝与异常后，旧有效缓存字节级完好无损
      assert.equal(readFileSync(state.cachePath, 'utf8'), baselineCache, '任何失败均不得修改既有缓存');

      // 8) 撤销 phone.json 后：home.mjs 立即拒读，且 receiver.mjs 立即拒绝写入
      rmSync(state.phonePath);
      assert.throws(
        () => readValidatedSnapshot({ configFile: state.phonePath, cacheFile: state.cachePath }),
        (e) => e.code === 'pairing_missing',
      );
      const afterRevoke = await tlsRequest(server, { body: samplePushPayload(1) });
      assert.equal(afterRevoke.status, 503);
      assert.equal(readFileSync(state.cachePath, 'utf8'), baselineCache);

      // 日志与报错无任何敏感泄露
      assertNoSensitiveLeak(logs.join('\n'), {
        dir,
        token: phone.token,
        certSha256: state.certSha256,
        extra: [SELF_IP, ANDROID_IP, OTHER_ANDROID_IP, ANDROID_PEER_ID, 'x-forwarded-for'],
      });
    } finally {
      server.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

console.log('\n4) 可选本机 TCP 回环 TLS 拒绝验证（非 Tailscale 来源必须 403）：');

await checkAsync('本机 TCP 回环 TLS 请求（即使伪造 X-Forwarded-For）必须被 403 拒绝', async () => {
  const base = makeTempDir();
  const dir = join(base, 'rx');
  try {
    await initReceiver({ dir, peerId: ANDROID_PEER_ID });
    const server = createReceiverServer({
      dir,
      statusProvider: async () => makeStatus(),
      logger: () => {},
    });
    try {
      await new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolvePromise());
      });
      const { port } = server.address();
      const outcome = await new Promise((resolvePromise, reject) => {
        const req = https.request(
          {
            host: '127.0.0.1',
            port,
            method: 'POST',
            path: RECEIVER_PATH,
            rejectUnauthorized: false,
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': ANDROID_IP,
            },
          },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () => resolvePromise({ status: res.statusCode, body }));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify(samplePushPayload(1)));
      });
      assert.equal(outcome.status, 403);
    } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'EACCES')) {
        console.log('    (sandbox blocked local loopback TCP connect with EPERM; in-memory real TLS tests already passed)');
        return;
      }
      throw e;
    } finally {
      await new Promise((resolvePromise) => server.close(() => resolvePromise()));
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

console.log(`\n${passed} 项通过${process.exitCode ? '，存在失败' : '，全部通过 ✓'}`);
