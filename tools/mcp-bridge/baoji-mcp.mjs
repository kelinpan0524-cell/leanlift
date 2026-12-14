#!/usr/bin/env node
// 薄肌训练计时器 · 局域网数据桥的电脑端 MCP 代理（方案 B）
//
// 手机在局域网里开一个只读 HTTP 服务（App 设置页「局域网连接」），
// 本脚本把那个 HTTP 接口转译成 MCP 工具，接到 Claude Desktop / Cursor 等
// 支持 MCP 的 AI 客户端上——手机当数据源，电脑当 AI 大脑。
//
// 用法：
//   1) 配对（只需一次，配对码看手机设置页）
//      node baoji-mcp.mjs pair --host 192.168.1.5 --port 8765 --code 123456
//   2) 接进 AI 客户端（在 MCP 配置里把本脚本作为 command 启动）
//      node baoji-mcp.mjs serve
//
// 不依赖任何第三方包：HTTP 用 Node 内置 fetch，MCP 走 stdio 上的
// 行分隔 JSON-RPC 2.0（MCP 标准传输之一）。
//
// 环境变量（可选，覆盖配置文件）：
//   BAOJI_BRIDGE_HOST / BAOJI_BRIDGE_PORT / BAOJI_BRIDGE_TOKEN
//   BAOJI_BRIDGE_CONFIG   配置文件路径，默认 ~/.baoji-bridge.json

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

export const API_VERSION = 1;
const SERVER_NAME = 'baoji-timer-bridge';
const SERVER_VERSION = '1.0.0';

// ---------------------------------------------------------------- 配置

export function configPath() {
  return process.env.BAOJI_BRIDGE_CONFIG || join(homedir(), '.baoji-bridge.json');
}

export function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(readFileSync(configPath(), 'utf8'));
  } catch {
    file = {};
  }
  const cfg = {
    host: process.env.BAOJI_BRIDGE_HOST || file.host,
    port: Number(process.env.BAOJI_BRIDGE_PORT || file.port || 0),
    token: process.env.BAOJI_BRIDGE_TOKEN || file.token,
    apiVersion: file.apiVersion,
    pairedAt: file.pairedAt,
  };
  if (!cfg.host || !cfg.port || !cfg.token) {
    throw new Error(
      `还没配对或配置不完整。先运行：\n` +
        `  node ${process.argv[1]} pair --host <手机IP> --port 8765 --code <配对码>\n` +
        `配置文件位置：${configPath()}`,
    );
  }
  if (cfg.apiVersion && cfg.apiVersion !== API_VERSION && !versionWarned) {
    // serve 模式下这个函数每次请求都会调用，告警只该说一次
    versionWarned = true;
    process.stderr.write(
      `[baoji] 警告：手机端接口版本 v${cfg.apiVersion} 与本代理 v${API_VERSION} 不一致，` +
        `请升级两端后重新配对。\n`,
    );
  }
  return cfg;
}

let versionWarned = false;

function saveConfig(cfg) {
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

// ---------------------------------------------------------------- HTTP 客户端

export function createBackend(cfg, { fetchImpl = fetch } = {}) {
  const base = `http://${cfg.host}:${cfg.port}`;
  const defaultToken = cfg.token;
  return {
    base,
    async request(path, { params, method = 'GET', body, token } = {}) {
      const url = new URL(base + path);
      for (const [k, v] of Object.entries(params || {})) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
      const headers = { accept: 'application/json, text/markdown' };
      // 配对成功后令牌随配置常驻，serve 模式下每个请求自动带上
      const tok = token ?? defaultToken;
      if (tok) headers.authorization = `Bearer ${tok}`;
      if (body) headers['content-type'] = 'application/json';
      const res = await fetchImpl(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30000),
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text;
        try {
          msg = JSON.parse(text).error || text;
        } catch {
          /* 保持原文 */
        }
        const hint =
          res.status === 401
            ? '（提示：手机上的「局域网连接」可能没开；或配对已被撤销，重新在手机上开开关再 pair 一次）'
            : '';
        const err = new Error(`手机返回 ${res.status}：${msg}${hint}`);
        err.status = res.status;
        throw err;
      }
      return text;
    },
  };
}

/**
 * serve 模式专用：**每次请求都重读一遍配置文件**。
 *
 * 这样"手机重开开关 → 电脑重新 pair → AI 客户端不用重启"才成立：
 * 否则 serve 进程会把启动那一刻的旧令牌一直攥在手里，手机换了新令牌就全线 401。
 * 配置文件很小，读一次的开销可以忽略。
 */
export function createReloadingBackend({ fetchImpl = fetch } = {}) {
  return {
    get base() {
      const cfg = loadConfig();
      return `http://${cfg.host}:${cfg.port}`;
    },
    async request(path, opts = {}) {
      return createBackend(loadConfig(), { fetchImpl }).request(path, opts);
    },
  };
}

// ---------------------------------------------------------------- 工具定义

const TOOLS = [
  {
    name: 'get_training_summary',
    description:
      '获取手机里最近若干周的力量训练数据包（Markdown）：训练概要、每次训练明细、' +
      '各动作累计容量、身体数据。适合做整体趋势分析、阶段复盘、发现停滞动作。',
    inputSchema: {
      type: 'object',
      properties: {
        weeks: {
          type: 'integer',
          description: '回溯周数，默认 8，范围 1-52',
          minimum: 1,
          maximum: 52,
        },
      },
    },
  },
  {
    name: 'list_recent_sessions',
    description:
      '列出训练记录明细（结构化 JSON）：日期、训练日标题、时长、主观自评、' +
      '每个动作的目标与实际各组（重量/次数/余力 RIR）。用于查看具体某几次练了什么。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: '取最近多少次训练，默认 20，范围 1-500',
          minimum: 1,
          maximum: 500,
        },
        from: { type: 'string', description: '起始日期 yyyy-MM-dd（与 to 一起用）' },
        to: { type: 'string', description: '结束日期 yyyy-MM-dd（与 from 一起用）' },
      },
    },
  },
  {
    name: 'get_today_plan',
    description:
      '获取当前使用中的训练计划与未来 7 天安排：今天练什么（含动作、组数、次数区间、' +
      '休息秒数），以及后续几天的训练日/休息日。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_exercise_history',
    description:
      '获取单个动作的战绩：历史最高重量（PR）、上次训练的全部正式组、以及历史正式组序列。' +
      '用于判断某个动作是否该加重、最近是否停滞。',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '动作名称，需与 App 里的叫法一致，例如「杠铃卧推」',
        },
        key: {
          type: 'string',
          description:
            '可选：动作稳定身份键（从 /v1/sessions 或 /v1/today 的 exerciseKey 取得）；' +
            '改名后保留旧键的动作用它查询最稳。',
        },
        limit: {
          type: 'integer',
          description: '历史组返回条数上限，默认 40',
          minimum: 1,
          maximum: 2000,
        },
      },
      required: ['name'],
    },
  },
];

/** 工具名 → 手机接口。抽出来便于单测（selftest.mjs 直接调它）。 */
export async function callTool(name, args, backend) {
  switch (name) {
    case 'get_training_summary': {
      const text = await backend.request('/v1/summary', {
        params: { weeks: args?.weeks },
      });
      return text;
    }
    case 'list_recent_sessions': {
      const text = await backend.request('/v1/sessions', {
        params: { limit: args?.limit, from: args?.from, to: args?.to },
      });
      return `训练记录：\n${pretty(text)}`;
    }
    case 'get_today_plan': {
      const text = await backend.request('/v1/today');
      return `当前计划与日程：\n${pretty(text)}`;
    }
    case 'get_exercise_history': {
      const n = (args?.name || '').trim();
      const k = (args?.key || '').trim();
      if (!n && !k) throw new Error('必须提供动作名称 name（或稳定键 key）');
      const text = await backend.request('/v1/exercise', {
        params: {
          name: n || undefined,
          key: k || undefined,
          limit: args?.limit,
        },
      });
      return `动作「${n || k}」的战绩：\n${pretty(text)}`;
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}

function pretty(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------- MCP 服务

/**
 * 通用 MCP JSON-RPC 2.0 消息处理器（供 baoji-mcp.mjs 与 home.mjs 复用，避免重复协议实现）。
 * 通知类消息返回 null，不写响应。
 */
export function createMcpHandler({
  serverInfo,
  tools,
  callTool: invokeTool,
  protocolVersion = '2024-11-05',
  errorPrefix = '读取失败：',
} = {}) {
  return async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return err(null, -32600, '无效请求：消息必须是 JSON 对象');
    }
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    if (typeof method !== 'string' || !method) {
      return isNotification ? null : err(id, -32600, '无效请求：缺少 method');
    }
    switch (method) {
      case 'initialize':
        return ok(id, {
          protocolVersion: params?.protocolVersion || protocolVersion,
          capabilities: { tools: {} },
          serverInfo,
        });
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;
      case 'ping':
        return isNotification ? null : ok(id, {});
      case 'tools/list':
        return ok(id, { tools });
      case 'tools/call': {
        // MCP 要求工具名在 params.name；参数在 params.arguments
        const toolName = params?.name;
        if (!tools.some((t) => t.name === toolName)) {
          return ok(id, toolResult(`未知工具：${toolName}`, true));
        }
        try {
          const out = await invokeTool(toolName, params?.arguments);
          if (out && typeof out === 'object' && 'text' in out && 'isError' in out) {
            return ok(id, toolResult(String(out.text), Boolean(out.isError)));
          }
          return ok(id, toolResult(String(out), false));
        } catch (e) {
          // 返回 isError 而不是 JSON-RPC error：模型能看到具体原因（未配对/手机没开/未同步）
          return ok(id, toolResult(`${errorPrefix}${e.message}`, true));
        }
      }
      default:
        if (isNotification) return null;
        return err(id, -32601, `不支持的方法：${method}`);
    }
  };
}

/**
 * 单个 JSON-RPC 消息 → 响应（通知类返回 null，不响应）。
 * 与传输层解耦，selftest 可直接喂消息进来断言。
 */
export function createHandler({ backend, protocolVersion = '2024-11-05' } = {}) {
  return createMcpHandler({
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    tools: TOOLS,
    protocolVersion,
    callTool: (toolName, args) => callTool(toolName, args, backend),
  });
}

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const err = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const toolResult = (text, isError) => ({
  content: [{ type: 'text', text }],
  isError,
});

/** 通用 MCP stdio 传输：逐行 JSON-RPC 2.0（标准 MCP stdio 传输格式）。 */
export async function serveMcpStdio(
  handle,
  {
    input = process.stdin,
    output = process.stdout,
    stderr = process.stderr,
    logPrefix = '[baoji]',
  } = {},
) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  for await (const line of rl) {
    const raw = line.trim();
    if (!raw) continue;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      stderr.write(`${logPrefix} 忽略无法解析的消息：${raw.slice(0, 200)}\n`);
      continue;
    }
    try {
      const res = await handle(msg);
      if (res) output.write(JSON.stringify(res) + '\n');
    } catch (e) {
      if (msg && msg.id != null) {
        output.write(
          JSON.stringify(err(msg.id, -32603, String(e && e.message))) + '\n',
        );
      }
    }
  }
}

/** stdio 传输：逐行 JSON-RPC（MCP 标准 stdio 传输格式）。 */
export async function serveStdio(backend) {
  return serveMcpStdio(createHandler({ backend }), { logPrefix: '[baoji]' });
}

// ---------------------------------------------------------------- CLI

export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
        out[key] = val;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

async function cmdPair(argv) {
  const a = parseArgs(argv);
  const host = a.host;
  const port = Number(a.port || 8765);
  const code = a.code;
  if (!host || !code) {
    throw new Error('用法：node baoji-mcp.mjs pair --host <手机IP> --port 8765 --code <配对码>');
  }
  const backend = createBackend({ host, port });
  const body = await backend.request('/v1/pair', {
    method: 'POST',
    body: { code: String(code) },
  });
  const { token } = JSON.parse(body);
  saveConfig({
    host,
    port,
    token,
    apiVersion: API_VERSION,
    pairedAt: new Date().toISOString(),
  });
  process.stdout.write(
    `配对成功 ✓\n  手机：http://${host}:${port}\n  令牌已保存到 ${configPath()}\n` +
      `接下来把本脚本接到 AI 客户端：\n` +
      `  {"command":"node","args":["${process.argv[1]}","serve"]}\n`,
  );
}

async function cmdStatus() {
  const backend = createReloadingBackend();
  const text = await backend.request('/v1/health');
  let extra = '';
  try {
    const h = JSON.parse(text);
    extra =
      h.paired === true
        ? '这台电脑：已配对 ✓\n'
        : `这台电脑：未配对或配对已失效（手机上说配过 ${h.pairedDevices ?? 0} 台）\n` +
          '→ 手机上重新开启「局域网连接」，再用 pair 命令配一次\n';
  } catch {
    /* 手机返回的不是 JSON 就照原样打印 */
  }
  process.stdout.write(`手机在线 ✓ ${backend.base}\n${extra}${text}\n`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'pair':
      await cmdPair(rest);
      break;
    case 'status':
      await cmdStatus();
      break;
    case 'serve':
      // 用"每次请求重读配置"的 backend：手机上重新配对后无需重启 AI 客户端
      await serveStdio(createReloadingBackend());
      break;
    default:
      process.stdout.write(
        '薄肌训练计时器 · 局域网数据桥（MCP 代理）\n\n' +
          '  node baoji-mcp.mjs pair   --host <手机IP> --port 8765 --code <配对码>\n' +
          '  node baoji-mcp.mjs status\n' +
          '  node baoji-mcp.mjs serve\n\n' +
          '手机上：设置 → 连接与智能 → 局域网连接 → 开启。\n' +
          '完整图文步骤（含各 AI 客户端配置写法）：docs/MCP_GUIDE.md\n',
      );
  }
}

// 被 import 时不执行 CLI（selftest 依赖这一点）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`[baoji] ${e.message}\n`);
    process.exit(1);
  });
}
