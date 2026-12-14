#!/usr/bin/env node
// 薄肌训练计时器 · 可选个人家庭伴侣（Mac / Linux NAS，仅 tools/mcp-bridge/）
//
// 定位：给公开 Android App 的可选个人扩展，不改手机联网规则、不需要云服务器、不开任何 HTTP 监听端口。
// 1) sync：在可信家庭局域网内复用已配对配置（~/.baoji-bridge.json），只读拉取有界训练快照，
//          以 0600 原子写入本地缓存，并与当前配对配置身份绑定；
// 2) watch：仅限数字回环（127/8）的有界定时同步（防重叠、收 SIGINT/SIGTERM 优雅停止，
//           拒绝局域网地址以防设备切网后自动外发明文令牌）；
// 3) serve：标准只读 MCP stdio 服务（本地直连或经既有 Tailscale SSH 调用），手机离线也能查；
// 4) status：查看配对匹配状态、快照同步时间（as-of）、过期与数据边界（绝不输出令牌）。
//
// 零第三方依赖（Node 22+），复用 baoji-mcp.mjs 的 MCP 协议与 stdio 传输实现。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs, {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  API_VERSION,
  configPath as defaultBridgeConfigPath,
  createMcpHandler,
  parseArgs,
  serveMcpStdio,
} from './baoji-mcp.mjs';

export const SERVER_NAME = 'baoji-home-companion';
export const SERVER_VERSION = '1.0.0';
export const CACHE_SCHEMA_VERSION = 1;

export const DEFAULT_SESSION_LIMIT = 100;
export const MIN_SESSION_LIMIT = 1;
export const MAX_SESSION_LIMIT = 500;

export const DEFAULT_SUMMARY_WEEKS = 8;
export const MIN_SUMMARY_WEEKS = 1;
export const MAX_SUMMARY_WEEKS = 52;

export const DEFAULT_WATCH_INTERVAL_SEC = 900;
export const MIN_WATCH_INTERVAL_SEC = 60;
export const MAX_WATCH_INTERVAL_SEC = 86400;

export const DEFAULT_STALE_HOURS = 24;
export const MIN_STALE_HOURS = 1;
export const MAX_STALE_HOURS = 720;

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 60_000;

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MiB 单接口上限，防异常响应撑爆内存
const MAX_CACHE_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB 本地快照读入上限

// ---------------------------------------------------------------- 工具函数

function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 仅允许规范数字回环 IPv4（127.0.0.0/8），拒绝域名、前导零、私有局域网和 IPv6。 */
export function isLoopbackIpv4(host) {
  if (typeof host !== 'string') return false;
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 127;
}

/** 仅允许严格的私有局域网 IPv4（10/8, 172.16/12, 192.168/16）或回环 IPv4（127/8）。 */
export function isAllowedLanOrLoopbackIpv4(host) {
  if (typeof host !== 'string') return false;
  const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 127) return true; // Loopback 127.0.0.0/8
  if (a === 10) return true; // RFC1918 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  return false;
}

/** 从文本中擦除凭据与 Bearer 令牌，确保任何输出/日志/报错都不会泄露密钥。 */
export function redactSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length > 0) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[^\s"',;}\]]+/gi, 'Bearer [REDACTED]');
  return out;
}

function isValidDateString(str) {
  if (typeof str !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === mo &&
    dt.getUTCDate() === d
  );
}

function fmtLocalDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parseBoundedInt(raw, name, { min, max, fallback, allowString = false }) {
  if (raw === undefined || raw === null || (allowString && raw === '')) return fallback;
  let n;
  if (typeof raw === 'number') {
    n = raw;
  } else if (allowString && typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    n = Number(raw.trim());
  } else {
    throw codedError('invalid_argument', `参数 ${name} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  if (!Number.isInteger(n) || n < min || n > max) {
    throw codedError('invalid_argument', `参数 ${name} 必须是 ${min} 到 ${max} 之间的整数`);
  }
  return n;
}

function normalizeExerciseTerm(s) {
  return String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-_()/（）【】[\]·・,，.。:：]+/g, '');
}

// ---------------------------------------------------------------- 配对配置与身份绑定

export function resolveConfigPath(override) {
  return override || process.env.BAOJI_BRIDGE_CONFIG || defaultBridgeConfigPath();
}

export function resolveCachePath(override) {
  return override || process.env.BAOJI_HOME_CACHE || join(homedir(), '.baoji-home-cache.json');
}

/** 计算当前配对配置的不可逆 SHA-256 身份摘要（用于绑定本地快照，绝不保存令牌原文）。 */
export function computeConfigIdentity({ host, port, token, pairedAt }) {
  return createHash('sha256')
    .update(`baoji-home-identity-v1\0${host}\0${port}\0${token}\0${pairedAt ?? ''}`)
    .digest('hex');
}

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * 严格读取并校验已配对的桥配置文件。
 * - 拒绝缺失文件、符号链接、非 JSON、缺字段、不兼容接口版本；
 * - 拒绝任何非私有局域网 IPv4 / 非回环 IPv4 地址（禁止公网、CGNAT、链路本地、域名、IPv6）。
 */
export function loadPairedConfig({ configFile } = {}) {
  const path = resolveConfigPath(configFile);
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      throw codedError(
        'pairing_missing',
        `配对配置缺失：未找到 ${path}。请先在可信家庭 Wi-Fi 下运行 baoji-mcp.mjs pair 完成配对。`,
      );
    }
    throw codedError('pairing_invalid', `无法读取配对配置：${e.message}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw codedError('pairing_invalid', '配对配置必须是普通文件（拒绝符号链接或目录）。');
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw codedError('pairing_invalid', '配对配置文件不是合法 JSON。');
  }
  if (!isPlainObject(parsed)) {
    throw codedError('pairing_invalid', '配对配置格式无效。');
  }

  const host = typeof parsed.host === 'string' ? parsed.host.trim() : '';
  const port =
    typeof parsed.port === 'number'
      ? parsed.port
      : typeof parsed.port === 'string' && /^\d+$/.test(parsed.port.trim())
        ? Number(parsed.port.trim())
        : NaN;
  const token = typeof parsed.token === 'string' ? parsed.token : '';
  const apiVersion =
    parsed.apiVersion === undefined || parsed.apiVersion === null
      ? API_VERSION
      : typeof parsed.apiVersion === 'number'
        ? parsed.apiVersion
        : NaN;
  const pairedAt = typeof parsed.pairedAt === 'string' ? parsed.pairedAt : '';
  if (parsed.receiverOnly !== undefined && typeof parsed.receiverOnly !== 'boolean') {
    throw codedError('pairing_invalid', '配对配置的 receiverOnly 字段必须是布尔值。');
  }
  const receiverOnly = parsed.receiverOnly === true;

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw codedError(
      'pairing_missing',
      '配对配置不完整（缺少 host/port/token）。请重新运行 baoji-mcp.mjs pair。',
    );
  }
  if (/[\s\r\n]/.test(token)) {
    throw codedError('pairing_invalid', '配对令牌包含非法空白或换行符。');
  }
  if (!isAllowedLanOrLoopbackIpv4(host)) {
    throw codedError(
      'pairing_invalid',
      `已拒绝配对地址「${host}」：仅允许显式配对的私有局域网 IPv4（10/8、172.16/12、192.168/16）或回环 IPv4（127/8）。`,
    );
  }
  if (apiVersion !== API_VERSION) {
    throw codedError(
      'pairing_invalid',
      `配对配置接口版本 v${apiVersion} 与当前伴侣 v${API_VERSION} 不兼容，请升级后重新配对。`,
    );
  }

  return {
    configFile: path,
    host,
    port,
    token,
    apiVersion,
    pairedAt,
    receiverOnly,
    identity: computeConfigIdentity({ host, port, token, pairedAt }),
  };
}

// ---------------------------------------------------------------- 直连局域网 HTTP 客户端（无代理、禁重定向）

/**
 * 通过 node:http 直连已配对的私有 IPv4/回环地址：
 * - 不走任何 HTTP_PROXY / ALL_PROXY / NODE_USE_ENV_PROXY；
 * - 显式拒绝所有 3xx 重定向；
 * - 固定只读 GET、白名单路径、硬上限响应体与超时。
 */
function directLanGet(
  cfg,
  reqPath,
  { accept = 'application/json', timeoutMs = DEFAULT_TIMEOUT_MS, signal, loopbackOnly = false } = {},
) {
  if (cfg.receiverOnly) {
    return Promise.reject(
      codedError('receiver_only_config', '禁止将 receiverOnly 本地配置用于主动拉取'),
    );
  }
  if (loopbackOnly && !isLoopbackIpv4(cfg.host)) {
    return Promise.reject(
      codedError(
        'watch_loopback_only',
        `watch 模式仅允许数字回环地址（127.0.0.0/8），已拒绝向 ${cfg.host} 自动发送局域网凭据；请在确认处于可信家庭 Wi-Fi 时手动运行 sync。`,
      ),
    );
  }
  if (!isAllowedLanOrLoopbackIpv4(cfg.host)) {
    return Promise.reject(
      codedError('pairing_invalid', `拒绝访问非私有局域网/回环地址：${cfg.host}`),
    );
  }
  if (typeof reqPath !== 'string' || !reqPath.startsWith('/v1/')) {
    return Promise.reject(codedError('invalid_path', '拒绝非法请求路径'));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(val);
    };

    if (signal?.aborted) {
      finish(codedError('aborted', '同步已取消'));
      return;
    }

    const req = http.request(
      {
        host: cfg.host,
        port: cfg.port,
        family: 4,
        method: 'GET',
        path: reqPath,
        agent: false,
        timeout: timeoutMs,
        headers: {
          accept,
          authorization: `Bearer ${cfg.token}`,
          'user-agent': `${SERVER_NAME}/${SERVER_VERSION}`,
          connection: 'close',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;

        // 二次核对实际连接对端地址（防止底层异常路由）
        const remoteRaw = res.socket?.remoteAddress || '';
        const remote = remoteRaw.startsWith('::ffff:') ? remoteRaw.slice(7) : remoteRaw;
        if (remote && (remote !== cfg.host || (loopbackOnly && !isLoopbackIpv4(remote)))) {
          res.destroy();
          finish(
            codedError(
              loopbackOnly && !isLoopbackIpv4(remote) ? 'watch_loopback_only' : 'network_mismatch',
              `对端地址不匹配（预期 ${cfg.host}）`,
            ),
          );
          return;
        }

        // 严格禁止跟随任何 HTTP 重定向
        if (status >= 300 && status < 400) {
          res.resume();
          res.destroy();
          finish(
            codedError(
              'redirect_blocked',
              `拒绝跟随 HTTP ${status} 重定向（安全边界：禁止重定向）`,
            ),
          );
          return;
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            res.destroy();
            finish(codedError('response_too_large', `手机响应超过 ${MAX_RESPONSE_BYTES} 字节上限`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (status === 401) {
            finish(
              codedError(
                'pairing_revoked',
                '手机返回 401：未配对或令牌已被撤销（已保留上一份有效快照）。',
              ),
            );
            return;
          }
          if (status !== 200) {
            let j;
            try {
              j = JSON.parse(text);
            } catch {
              finish(codedError('http_error', `手机接口 ${reqPath} 返回 HTTP ${status}：非 JSON 错误响应`));
              return;
            }
            const detail =
              j && typeof j.error === 'string' && j.error.trim().length > 0
                ? j.error.slice(0, 200)
                : '响应未提供错误详情';
            const clean = redactSecrets(detail, [cfg.token]);
            finish(codedError('http_error', `手机接口 ${reqPath} 返回 HTTP ${status}：${clean}`));
            return;
          }
          finish(null, { status, text, contentType: String(res.headers['content-type'] || '') });
        });
        res.on('error', (e) => {
          finish(codedError('network_error', redactSecrets(`读取响应失败：${e.message}`, [cfg.token])));
        });
      },
    );

    const onAbort = () => {
      req.destroy(codedError('aborted', '同步已取消'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy(codedError('timeout', `连接手机超时（${timeoutMs}ms）`));
    });
    req.on('error', (e) => {
      if (e && (e.code === 'aborted' || e.code === 'timeout')) {
        finish(e);
        return;
      }
      finish(
        codedError(
          'network_error',
          redactSecrets(`无法连接局域网手机 ${cfg.host}:${cfg.port}：${e.message}`, [cfg.token]),
        ),
      );
    });
    req.end();
  });
}

// ---------------------------------------------------------------- 手机数据 Schema 严格校验

function validateHealthPayload(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw codedError('malformed_response', '/v1/health 返回非合法 JSON');
  }
  if (!isPlainObject(obj)) throw codedError('malformed_response', '/v1/health 必须是对象');
  if (obj.app !== 'baoji-timer') {
    throw codedError('malformed_response', `/v1/health 应用标识不匹配（收到 ${String(obj.app)}）`);
  }
  if (obj.api !== API_VERSION) {
    throw codedError('incompatible_api', `手机桥接口版本 v${String(obj.api)} 与当前 v${API_VERSION} 不兼容`);
  }
  if (obj.paired !== true) {
    throw codedError(
      'pairing_revoked',
      '手机侧显示当前设备未配对或配对已撤销（/v1/health paired=false），已保留上一份有效快照。',
    );
  }
  const pairedDevices = Number.isInteger(obj.pairedDevices) && obj.pairedDevices >= 0 ? obj.pairedDevices : 0;
  return { app: obj.app, api: obj.api, pairedDevices };
}

const ALLOWED_LOGGING_MODES = new Set(['reps', 'time', 'reps_per_side']);
const ALLOWED_STORED_LOGGING_MODES = new Set(['reps', 'time', 'reps_per_side', 'unknown']);

function validateSetPayload(raw) {
  if (!isPlainObject(raw)) throw codedError('malformed_response', '训练组条目必须是对象');
  const weightKg = raw.weightKg;
  const reps = raw.reps;
  const rir = raw.rir === undefined || raw.rir === null ? 0 : raw.rir;
  const doneAt = raw.doneAt === undefined || raw.doneAt === null ? 0 : raw.doneAt;
  const painLevel = raw.painLevel === undefined || raw.painLevel === null ? 0 : raw.painLevel;
  // 负重允许带符号有限数（负数表示辅助器械配重，如 -30 -> -20 代表减少辅助 +10kg）
  if (
    typeof weightKg !== 'number' ||
    !Number.isFinite(weightKg) ||
    typeof reps !== 'number' ||
    !Number.isInteger(reps) ||
    reps < 0 ||
    typeof rir !== 'number' ||
    !Number.isFinite(rir)
  ) {
    throw codedError('malformed_response', '训练组数值字段（weightKg/reps/rir）非法');
  }
  let durationSec = null;
  if (raw.durationSec !== undefined && raw.durationSec !== null) {
    if (
      typeof raw.durationSec !== 'number' ||
      !Number.isInteger(raw.durationSec) ||
      raw.durationSec < 0
    ) {
      throw codedError('malformed_response', '训练组 durationSec 字段非法');
    }
    durationSec = raw.durationSec;
  }
  let note = '';
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== 'string') {
      throw codedError('malformed_response', '训练组 note 字段非法');
    }
    if (raw.note.trim().length > 0) {
      note = raw.note;
    }
  }
  const normalized = {
    weightKg: Object.is(weightKg, -0) ? 0 : weightKg,
    reps,
    rir,
    rirRecorded: Boolean(raw.rirRecorded),
    kind: typeof raw.kind === 'string' ? raw.kind : 'working',
    doneAt: typeof doneAt === 'number' && Number.isFinite(doneAt) ? doneAt : 0,
    painLevel: typeof painLevel === 'number' && Number.isFinite(painLevel) ? painLevel : 0,
    painArea: typeof raw.painArea === 'string' ? raw.painArea : '',
  };
  if (durationSec !== null) {
    normalized.durationSec = durationSec;
  }
  if (note.length > 0) {
    normalized.note = note;
  }
  return normalized;
}

function validateSessionsObject(obj, sessionLimit, { strictKeys = false } = {}) {
  if (!isPlainObject(obj) || !Array.isArray(obj.sessions)) {
    throw codedError('malformed_response', '/v1/sessions 缺少合法的 sessions 数组');
  }
  if (strictKeys) {
    const keys = Object.keys(obj);
    if (
      keys.length !== 2 ||
      !Object.prototype.hasOwnProperty.call(obj, 'count') ||
      !Object.prototype.hasOwnProperty.call(obj, 'sessions')
    ) {
      throw codedError('malformed_response', '/v1/sessions 字段必须严格为 count 与 sessions');
    }
  }
  if (!Number.isInteger(obj.count) || obj.count < 0 || obj.count !== obj.sessions.length) {
    throw codedError('malformed_response', '/v1/sessions 的 count 与 sessions 长度不一致');
  }
  if (obj.sessions.length > sessionLimit) {
    throw codedError('malformed_response', '/v1/sessions 返回数量超过有界上限');
  }

  const sessions = obj.sessions.map((s) => {
    if (!isPlainObject(s) || !isValidDateString(s.date) || !Array.isArray(s.exercises)) {
      throw codedError('malformed_response', '/v1/sessions 包含格式错误的训练记录');
    }
    if (
      s.durationMin !== null &&
      s.durationMin !== undefined &&
      (typeof s.durationMin !== 'number' || !Number.isFinite(s.durationMin) || s.durationMin < 0)
    ) {
      throw codedError('malformed_response', '/v1/sessions 的 durationMin 字段非法');
    }
    if (
      s.impression !== null &&
      s.impression !== undefined &&
      (typeof s.impression !== 'number' || !Number.isInteger(s.impression))
    ) {
      throw codedError('malformed_response', '/v1/sessions 的 impression 字段非法');
    }
    const exercises = s.exercises.map((ex) => {
      if (!isPlainObject(ex) || typeof ex.name !== 'string' || !Array.isArray(ex.sets)) {
        throw codedError('malformed_response', '/v1/sessions 包含格式错误的动作条目');
      }
      let logging = 'unknown';
      if (ex.logging !== undefined && ex.logging !== null && ex.logging !== '') {
        if (typeof ex.logging !== 'string' || !ALLOWED_LOGGING_MODES.has(ex.logging)) {
          throw codedError('malformed_response', '/v1/sessions 动作 logging 字段非法');
        }
        logging = ex.logging;
      }
      return {
        name: ex.name,
        exerciseKey: typeof ex.exerciseKey === 'string' ? ex.exerciseKey : '',
        kind: typeof ex.kind === 'string' ? ex.kind : '',
        logging,
        restSec: typeof ex.restSec === 'number' && Number.isFinite(ex.restSec) ? ex.restSec : 0,
        target: typeof ex.target === 'string' ? ex.target : '',
        sets: ex.sets.map(validateSetPayload),
      };
    });
    return {
      date: s.date,
      dayTitle: typeof s.dayTitle === 'string' ? s.dayTitle : '',
      durationMin: s.durationMin ?? null,
      impression: s.impression ?? null,
      status: typeof s.status === 'string' ? s.status : '',
      notes: typeof s.notes === 'string' ? s.notes : '',
      exercises,
    };
  });

  return {
    count: sessions.length,
    truncated: sessions.length >= sessionLimit,
    sessions,
  };
}

function validateSessionsPayload(text, sessionLimit) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw codedError('malformed_response', '/v1/sessions 返回非合法 JSON');
  }
  return validateSessionsObject(obj, sessionLimit);
}

function validateSummaryPayload(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw codedError('malformed_response', '/v1/summary 返回空摘要');
  }
  if (/^\s*<(?:!doctype|html)\b/i.test(text)) {
    throw codedError('malformed_response', '/v1/summary 返回了 HTML 而非训练摘要 Markdown');
  }
  return text;
}

function validatePlanDay(day) {
  if (!isPlainObject(day) || !isValidDateString(day.date) || !Array.isArray(day.exercises)) {
    throw codedError('malformed_response', '/v1/today 包含格式错误的日程项');
  }
  if (day.title !== null && day.title !== undefined && typeof day.title !== 'string') {
    throw codedError('malformed_response', '/v1/today 日程标题类型非法');
  }
  const exercises = day.exercises.map((e) => {
    if (!isPlainObject(e) || typeof e.name !== 'string') {
      throw codedError('malformed_response', '/v1/today 动作条目格式错误');
    }
    return {
      name: e.name,
      exerciseKey: typeof e.exerciseKey === 'string' ? e.exerciseKey : '',
      sets: typeof e.sets === 'number' && Number.isFinite(e.sets) ? e.sets : 0,
      repsMin: typeof e.repsMin === 'number' && Number.isFinite(e.repsMin) ? e.repsMin : 0,
      repsMax: typeof e.repsMax === 'number' && Number.isFinite(e.repsMax) ? e.repsMax : 0,
      restSec: typeof e.restSec === 'number' && Number.isFinite(e.restSec) ? e.restSec : 0,
      kind: typeof e.kind === 'string' ? e.kind : '',
      supersetTag: typeof e.supersetTag === 'string' ? e.supersetTag : '',
    };
  });
  return {
    date: day.date,
    title: day.title ?? null,
    exercises,
  };
}

function validatePlanObject(obj, { strictKeys = false } = {}) {
  if (!isPlainObject(obj) || !isValidDateString(obj.date) || !Array.isArray(obj.next7)) {
    throw codedError('malformed_response', '/v1/today 缺少 date 或 next7 数组');
  }
  if (strictKeys) {
    const allowed = new Set(['date', 'planName', 'today', 'next7']);
    for (const k of Object.keys(obj)) {
      if (!allowed.has(k)) {
        throw codedError('malformed_response', '/v1/today 包含未允许的字段');
      }
    }
  }
  if (obj.planName !== null && obj.planName !== undefined && typeof obj.planName !== 'string') {
    throw codedError('malformed_response', '/v1/today 的 planName 字段非法');
  }
  if (obj.next7.length > 14) {
    throw codedError('malformed_response', '/v1/today 的 next7 长度异常');
  }
  const capturedDay = obj.today === null || obj.today === undefined ? null : validatePlanDay(obj.today);
  const next7 = obj.next7.map(validatePlanDay);
  return {
    capturedDate: obj.date,
    planName: obj.planName ?? null,
    capturedDay,
    next7,
  };
}

function validatePlanPayload(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw codedError('malformed_response', '/v1/today 返回非合法 JSON');
  }
  return validatePlanObject(obj);
}

/**
 * 校验手机手动推送的固定形态快照：
 * `{ api: 1, sessions: { count, sessions }, summary: markdown, plan: todayObject }`。
 */
export function validatePushedSnapshot(
  rawPayload,
  { sessionLimit = DEFAULT_SESSION_LIMIT, summaryWeeks = DEFAULT_SUMMARY_WEEKS } = {},
) {
  const limit = parseBoundedInt(sessionLimit, 'sessions', {
    min: MIN_SESSION_LIMIT,
    max: MAX_SESSION_LIMIT,
    fallback: DEFAULT_SESSION_LIMIT,
    allowString: true,
  });
  const weeks = parseBoundedInt(summaryWeeks, 'weeks', {
    min: MIN_SUMMARY_WEEKS,
    max: MAX_SUMMARY_WEEKS,
    fallback: DEFAULT_SUMMARY_WEEKS,
    allowString: true,
  });

  if (!isPlainObject(rawPayload)) {
    throw codedError('malformed_response', '推送快照必须是 JSON 对象');
  }
  const keys = Object.keys(rawPayload);
  const expectedKeys = ['api', 'sessions', 'summary', 'plan'];
  if (
    keys.length !== expectedKeys.length ||
    !expectedKeys.every((k) => Object.prototype.hasOwnProperty.call(rawPayload, k))
  ) {
    throw codedError('malformed_response', '推送快照顶层字段必须严格为 api/sessions/summary/plan');
  }
  if (rawPayload.api !== API_VERSION) {
    throw codedError(
      'incompatible_api',
      `推送快照接口版本 v${String(rawPayload.api)} 与当前 v${API_VERSION} 不兼容`,
    );
  }
  const sessions = validateSessionsObject(rawPayload.sessions, limit, { strictKeys: true });
  const summaryMarkdown = validateSummaryPayload(rawPayload.summary);
  const plan = validatePlanObject(rawPayload.plan, { strictKeys: true });
  return {
    api: rawPayload.api,
    limits: {
      sessionLimit: limit,
      summaryWeeks: weeks,
    },
    data: {
      sessions,
      summary: {
        weeks,
        markdown: summaryMarkdown,
      },
      plan,
    },
  };
}

// ---------------------------------------------------------------- 原子 0600 缓存读写

function assertSafeRegularOrAbsent(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw codedError('unsafe_cache_path', `拒绝使用符号链接作为缓存路径：${filePath}`);
    }
    if (!st.isFile()) {
      throw codedError('unsafe_cache_path', `缓存路径不是普通文件：${filePath}`);
    }
    return st;
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

function writeSnapshotAtomic(cachePath, snapshot) {
  assertSafeRegularOrAbsent(cachePath);
  const dir = dirname(cachePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = join(dir, `.baoji-home-cache.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  const payload = JSON.stringify(snapshot, null, 2) + '\n';
  const buf = Buffer.from(payload, 'utf8');
  let fd = null;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    fchmodSync(fd, 0o600);
    let offset = 0;
    while (offset < buf.length) {
      const remaining = buf.length - offset;
      const written = fs.writeSync(fd, buf, offset, remaining, offset);
      if (!Number.isInteger(written) || written <= 0 || written > remaining) {
        throw codedError('short_write', '原子写入缓存失败：未能写入全部 UTF-8 字节');
      }
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, cachePath);
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        process.stderr.write('[baoji-home] 警告：缓存写入失败后关闭临时文件句柄失败\n');
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      process.stderr.write('[baoji-home] 警告：缓存写入失败后清理临时文件失败\n');
    }
    throw e;
  }
}

function validateStoredSnapshot(obj) {
  if (!isPlainObject(obj)) return false;
  if (obj.schemaVersion !== CACHE_SCHEMA_VERSION) return false;
  if (typeof obj.configIdentity !== 'string' || !/^[0-9a-f]{64}$/.test(obj.configIdentity)) return false;
  if (typeof obj.syncedAt !== 'string' || Number.isNaN(Date.parse(obj.syncedAt))) return false;
  if (!isPlainObject(obj.limits)) return false;
  if (!Number.isInteger(obj.limits.sessionLimit) || !Number.isInteger(obj.limits.summaryWeeks)) return false;
  if (!isPlainObject(obj.data)) return false;
  const { sessions, summary, plan } = obj.data;
  if (!isPlainObject(sessions) || !Array.isArray(sessions.sessions) || !Number.isInteger(sessions.count) || sessions.count !== sessions.sessions.length) return false;
  for (const s of sessions.sessions) {
    if (!isPlainObject(s) || !isValidDateString(s.date) || !Array.isArray(s.exercises)) return false;
    for (const ex of s.exercises) {
      if (!isPlainObject(ex) || typeof ex.name !== 'string' || !Array.isArray(ex.sets)) return false;
      if (
        ex.logging !== undefined &&
        ex.logging !== null &&
        ex.logging !== '' &&
        (typeof ex.logging !== 'string' || !ALLOWED_STORED_LOGGING_MODES.has(ex.logging))
      ) {
        return false;
      }
      for (const st of ex.sets) {
        if (!isPlainObject(st)) return false;
        if (typeof st.weightKg !== 'number' || !Number.isFinite(st.weightKg)) return false;
        if (typeof st.reps !== 'number' || !Number.isInteger(st.reps) || st.reps < 0) return false;
        if (
          st.durationSec !== undefined &&
          st.durationSec !== null &&
          (typeof st.durationSec !== 'number' || !Number.isInteger(st.durationSec) || st.durationSec < 0)
        ) {
          return false;
        }
        if (st.note !== undefined && st.note !== null && typeof st.note !== 'string') {
          return false;
        }
      }
    }
  }
  if (!isPlainObject(summary) || typeof summary.markdown !== 'string' || !Number.isInteger(summary.weeks)) return false;
  if (!isPlainObject(plan) || !isValidDateString(plan.capturedDate) || !Array.isArray(plan.next7)) return false;
  return true;
}

/**
 * 读取并校验本地缓存快照：
 * 1) 必须先验证当前配对配置存在且合法；
 * 2) 若缓存文件不存在 -> 返回 state='unsynced'（绝不伪装成空记录）；
 * 3) 若缓存身份与当前配对配置不一致 -> 直接抛出 pairing_changed 拒绝读取。
 */
export function readValidatedSnapshot({ configFile, cacheFile } = {}) {
  const config = loadPairedConfig({ configFile });
  const cachePath = resolveCachePath(cacheFile);

  const st = assertSafeRegularOrAbsent(cachePath);
  if (!st) {
    return { state: 'unsynced', config, cachePath, snapshot: null };
  }
  if (st.size > MAX_CACHE_FILE_BYTES) {
    throw codedError('cache_corrupt', '本地快照体积超出上限，请重新运行 sync。');
  }

  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(cachePath, 'utf8'));
  } catch {
    throw codedError('cache_corrupt', '本地快照文件损坏（无法解析 JSON），请运行 sync 重建。');
  }
  if (!validateStoredSnapshot(snapshot)) {
    throw codedError('cache_corrupt', '本地快照结构无效或版本不匹配，请运行 sync 重建。');
  }
  if (!safeHexEqual(snapshot.configIdentity, config.identity)) {
    throw codedError(
      'pairing_changed',
      '配对配置已变更（与本地快照绑定的配对身份不一致），已拒绝读取旧快照。' +
        '请先在家庭局域网运行 `node tools/mcp-bridge/home.mjs sync` 刷新，或删除旧缓存文件。',
    );
  }
  return { state: 'synced', config, cachePath, snapshot };
}

/**
 * 复用 home.mjs 的严格校验与 0600 原子落盘，将手机推送的固定形态快照写入与配对配置绑定的本地缓存。
 * 任何校验、配对或路径异常均不触碰既有缓存。
 */
export function storePushedSnapshot({
  configFile,
  cacheFile,
  payload,
  sessionLimit = DEFAULT_SESSION_LIMIT,
  summaryWeeks = DEFAULT_SUMMARY_WEEKS,
  now = () => new Date(),
} = {}) {
  const cfg = loadPairedConfig({ configFile });
  const cachePath = resolveCachePath(cacheFile);
  assertSafeRegularOrAbsent(cachePath);

  const validated = validatePushedSnapshot(payload, {
    sessionLimit,
    summaryWeeks,
  });

  const syncedDate = now();
  const syncedAt = syncedDate.toISOString();
  const snapshot = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    configIdentity: cfg.identity,
    pairedEndpoint: {
      host: cfg.host,
      port: cfg.port,
      apiVersion: cfg.apiVersion,
    },
    syncedAt,
    syncDurationMs: 0,
    limits: validated.limits,
    phone: {
      app: 'baoji-timer',
      api: validated.api,
      pairedDevices: 1,
    },
    data: validated.data,
  };

  writeSnapshotAtomic(cachePath, snapshot);

  return {
    ok: true,
    syncedAt,
    sessionCount: validated.data.sessions.count,
  };
}

// ---------------------------------------------------------------- 单次同步（sync）

async function syncSnapshotWithConfig(
  cfg,
  {
    cacheFile,
    sessionLimit = DEFAULT_SESSION_LIMIT,
    summaryWeeks = DEFAULT_SUMMARY_WEEKS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    now = () => new Date(),
    requireLoopback = false,
  } = {},
) {
  const limit = parseBoundedInt(sessionLimit, 'sessions', {
    min: MIN_SESSION_LIMIT,
    max: MAX_SESSION_LIMIT,
    fallback: DEFAULT_SESSION_LIMIT,
    allowString: true,
  });
  const weeks = parseBoundedInt(summaryWeeks, 'weeks', {
    min: MIN_SUMMARY_WEEKS,
    max: MAX_SUMMARY_WEEKS,
    fallback: DEFAULT_SUMMARY_WEEKS,
    allowString: true,
  });
  const timeout = parseBoundedInt(timeoutMs, 'timeout-ms', {
    min: MIN_TIMEOUT_MS,
    max: MAX_TIMEOUT_MS,
    fallback: DEFAULT_TIMEOUT_MS,
    allowString: true,
  });

  if (cfg.receiverOnly) {
    throw codedError(
      'receiver_only_config',
      '当前配对配置为私有接收端只读配置（receiverOnly: true），不支持 sync 主动拉取；请从手机端手动发送快照。',
    );
  }
  if (requireLoopback && !isLoopbackIpv4(cfg.host)) {
    throw codedError(
      'watch_loopback_only',
      `watch 模式仅允许数字回环地址（127.0.0.0/8），已拒绝向 ${cfg.host} 自动发送局域网凭据；请在确认处于可信家庭 Wi-Fi 时手动运行 sync。`,
    );
  }
  const cachePath = resolveCachePath(cacheFile);
  // 写前先检查目标路径不是符号链接/目录，避免白跑网络请求
  assertSafeRegularOrAbsent(cachePath);

  const startedAt = Date.now();
  try {
    // 顺序拉取 4 个只读接口，避免瞬间并发给手机端添压，同时在 health 阶段即早拦截撤销/版本错配
    const healthRes = await directLanGet(cfg, '/v1/health', {
      accept: 'application/json',
      timeoutMs: timeout,
      signal,
      loopbackOnly: requireLoopback,
    });
    const phone = validateHealthPayload(healthRes.text);

    const sessionsRes = await directLanGet(cfg, `/v1/sessions?limit=${limit}`, {
      accept: 'application/json',
      timeoutMs: timeout,
      signal,
      loopbackOnly: requireLoopback,
    });
    const sessions = validateSessionsPayload(sessionsRes.text, limit);

    const summaryRes = await directLanGet(cfg, `/v1/summary?weeks=${weeks}`, {
      accept: 'text/markdown, text/plain',
      timeoutMs: timeout,
      signal,
      loopbackOnly: requireLoopback,
    });
    const summaryMarkdown = validateSummaryPayload(summaryRes.text);

    const planRes = await directLanGet(cfg, '/v1/today', {
      accept: 'application/json',
      timeoutMs: timeout,
      signal,
      loopbackOnly: requireLoopback,
    });
    const plan = validatePlanPayload(planRes.text);

    const syncedDate = now();
    const syncedAt = syncedDate.toISOString();
    const snapshot = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      configIdentity: cfg.identity,
      pairedEndpoint: {
        host: cfg.host,
        port: cfg.port,
        apiVersion: cfg.apiVersion,
      },
      syncedAt,
      syncDurationMs: Math.max(0, Date.now() - startedAt),
      limits: {
        sessionLimit: limit,
        summaryWeeks: weeks,
      },
      phone,
      data: {
        sessions,
        summary: {
          weeks,
          markdown: summaryMarkdown,
        },
        plan,
      },
    };

    writeSnapshotAtomic(cachePath, snapshot);

    return {
      ok: true,
      syncedAt,
      syncDurationMs: snapshot.syncDurationMs,
      cachePath,
      sessionCount: sessions.count,
      snapshotMayBeTruncated: sessions.truncated,
      planName: plan.planName,
      planCapturedDate: plan.capturedDate,
      limits: snapshot.limits,
    };
  } catch (e) {
    // 兜底再次擦除潜在凭据，且不触碰已有缓存
    const clean = codedError(e?.code || 'sync_failed', redactSecrets(e?.message || String(e), [cfg.token]));
    throw clean;
  }
}

/**
 * 从已配对局域网手机手动单次拉取有界快照（health + sessions + summary + today），
 * 全部成功并通过 schema 校验后才以 0600 原子覆盖本地缓存；任何失败均完整保留上一份快照。
 */
export async function syncSnapshot({
  configFile,
  cacheFile,
  sessionLimit = DEFAULT_SESSION_LIMIT,
  summaryWeeks = DEFAULT_SUMMARY_WEEKS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  now = () => new Date(),
} = {}) {
  const cfg = loadPairedConfig({ configFile });
  return syncSnapshotWithConfig(cfg, {
    cacheFile,
    sessionLimit,
    summaryWeeks,
    timeoutMs,
    signal,
    now,
    requireLoopback: false,
  });
}

// ---------------------------------------------------------------- 新鲜度、状态与离线查询计算

function computeFreshness(snapshot, { now = () => new Date(), staleAfterHours = DEFAULT_STALE_HOURS } = {}) {
  const nowDate = now();
  const syncedAtMs = Date.parse(snapshot.syncedAt);
  const rawDiffMs = nowDate.getTime() - syncedAtMs;
  const clockSkew = rawDiffMs < -60_000;
  const ageMs = Math.max(0, rawDiffMs);
  const ageMinutes = Math.round((ageMs / 60_000) * 10) / 10;
  const ageHours = Math.round((ageMs / 3_600_000) * 10) / 10;
  const stale = ageMs > staleAfterHours * 3_600_000;
  const currentDate = fmtLocalDate(nowDate);
  const capturedDate = snapshot.data.plan.capturedDate;
  const capturedDateMatchesCurrentDate = capturedDate === currentDate;
  return {
    asOf: snapshot.syncedAt,
    currentDate,
    capturedDate,
    capturedDateMatchesCurrentDate,
    ageMinutes,
    ageHours,
    stale,
    staleAfterHours,
    clockSkew,
  };
}

function buildStatusReport({ configFile, cacheFile, staleAfterHours = DEFAULT_STALE_HOURS, now = () => new Date() } = {}) {
  const staleHours = parseBoundedInt(staleAfterHours, 'stale-hours', {
    min: MIN_STALE_HOURS,
    max: MAX_STALE_HOURS,
    fallback: DEFAULT_STALE_HOURS,
    allowString: true,
  });
  const loaded = readValidatedSnapshot({ configFile, cacheFile });

  if (loaded.state === 'unsynced') {
    const unsyncedHint = loaded.config.receiverOnly
      ? '请确认家用接收端已启动，并在手机端手动点击同步。'
      : '请在可信家庭 Wi-Fi 下运行 `node tools/mcp-bridge/home.mjs sync`。';
    return {
      source: 'offline-home-snapshot',
      state: 'unsynced',
      synced: false,
      asOf: null,
      stale: null,
      staleAfterHours: staleHours,
      sessionCount: null,
      planName: null,
      planCapturedDate: null,
      limits: null,
      note:
        `配对配置有效，但本机尚未同步过任何快照（这是“未同步”，不是“空训练记录”）。${unsyncedHint}`,
    };
  }

  const { snapshot } = loaded;
  const fresh = computeFreshness(snapshot, { now, staleAfterHours: staleHours });
  const sessions = snapshot.data.sessions.sessions;
  const dates = sessions.map((s) => s.date).sort();
  return {
    source: 'offline-home-snapshot',
    state: fresh.stale ? 'stale' : 'synced',
    synced: true,
    asOf: fresh.asOf,
    currentDate: fresh.currentDate,
    ageMinutes: fresh.ageMinutes,
    ageHours: fresh.ageHours,
    stale: fresh.stale,
    staleAfterHours: fresh.staleAfterHours,
    clockSkew: fresh.clockSkew,
    sessionCount: snapshot.data.sessions.count,
    empty: snapshot.data.sessions.count === 0,
    sessionDateRange: dates.length > 0 ? { from: dates[0], to: dates[dates.length - 1] } : null,
    planName: snapshot.data.plan.planName,
    planCapturedDate: fresh.capturedDate,
    planCapturedDateMatchesCurrentDate: fresh.capturedDateMatchesCurrentDate,
    limits: {
      syncedSessionLimit: snapshot.limits.sessionLimit,
      syncedSummaryWeeks: snapshot.limits.summaryWeeks,
      snapshotMayBeTruncated: Boolean(snapshot.data.sessions.truncated),
    },
    offlineMode: true,
    note: fresh.stale
      ? loaded.config.receiverOnly
        ? `快照已超过 ${fresh.staleAfterHours} 小时未更新（最后同步：${fresh.asOf}），请在手机端手动点击同步刷新。`
        : `快照已超过 ${fresh.staleAfterHours} 小时未更新（最后同步：${fresh.asOf}），建议回到家庭 Wi-Fi 后运行 sync 刷新。`
      : `当前为离线只读缓存快照（截至 ${fresh.asOf}）；手机离线时仍可查询，但不会包含同步后的新记录。`,
  };
}

function validateArgsObject(rawArgs, allowedKeys) {
  if (rawArgs === undefined || rawArgs === null) return {};
  if (!isPlainObject(rawArgs)) {
    throw codedError('invalid_argument', '工具参数必须是 JSON 对象');
  }
  const allow = new Set(allowedKeys);
  for (const key of Object.keys(rawArgs)) {
    if (!allow.has(key)) {
      throw codedError('invalid_argument', `不支持的参数：${key}`);
    }
  }
  return rawArgs;
}

function validateShortString(raw, name, { maxLen = 100 } = {}) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw codedError('invalid_argument', `参数 ${name} 必须是字符串`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    throw codedError('invalid_argument', `参数 ${name} 长度不能超过 ${maxLen} 个字符`);
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw codedError('invalid_argument', `参数 ${name} 包含非法控制字符`);
  }
  return trimmed;
}

function requireSyncedSnapshot(opts) {
  const loaded = readValidatedSnapshot(opts);
  if (loaded.state === 'unsynced') {
    const unsyncedHint = loaded.config.receiverOnly
      ? '请确认家用接收端已启动，并在手机端手动点击同步。'
      : '请先在可信家庭局域网下运行 `node tools/mcp-bridge/home.mjs sync`。';
    throw codedError(
      'unsynced',
      `尚未同步（unsynced）：本地还没有快照文件，这不代表手机训练记录为空。${unsyncedHint}`,
    );
  }
  return loaded.snapshot;
}

function hasExplicitLogging(ex) {
  return typeof ex?.logging === 'string' && ALLOWED_LOGGING_MODES.has(ex.logging);
}

function isTimedExercise(ex) {
  return ex?.logging === 'time';
}

function isTimedSet(ex, set) {
  return (
    (typeof set?.durationSec === 'number' && Number.isInteger(set.durationSec) && set.durationSec >= 0) ||
    isTimedExercise(ex)
  );
}

function isUnknownUnitSet(ex, set) {
  // 预升级老记录缺少 logging 与 durationSec 时，计时动作按旧版 Android 契约恒存 weightKg=0；
  // 零负重且无模式/无时长无法区分次数或秒数，标为 unknown，不按动作名猜；带符号非零负重仍视为有效次数组。
  if (hasExplicitLogging(ex)) return false;
  if (isTimedSet(ex, set)) return false;
  return set?.weightKg === 0;
}

function getEffectiveExerciseLogging(ex) {
  if (hasExplicitLogging(ex)) return ex.logging;
  const sets = Array.isArray(ex?.sets) ? ex.sets : [];
  if (sets.some((x) => isTimedSet(ex, x))) return 'time';
  if (sets.length === 0 || sets.some((x) => isUnknownUnitSet(ex, x))) return 'unknown';
  return 'reps';
}

function getTimedSeconds(ex, set) {
  if (typeof set?.durationSec === 'number' && Number.isInteger(set.durationSec) && set.durationSec >= 0) {
    return set.durationSec;
  }
  if (isTimedExercise(ex) && typeof set?.reps === 'number' && Number.isInteger(set.reps) && set.reps >= 0) {
    return set.reps;
  }
  return null;
}

function formatSetForMcp(ex, set) {
  const timedSec = getTimedSeconds(ex, set);
  const unknownUnit = timedSec === null && isUnknownUnitSet(ex, set);
  const out = {
    weightKg: set.weightKg,
    reps: timedSec !== null || unknownUnit ? null : set.reps,
    ...(timedSec !== null ? { durationSec: timedSec } : {}),
    ...(unknownUnit ? { rawValue: set.reps, unit: 'unknown' } : {}),
    rir: set.rir,
    rirRecorded: Boolean(set.rirRecorded),
    kind: set.kind,
    doneAt: set.doneAt,
    painLevel: set.painLevel,
    painArea: set.painArea,
  };
  if (typeof set.note === 'string' && set.note.trim().length > 0) {
    out.note = set.note;
  }
  return out;
}

function estimateEpley1Rm(weightKg, reps) {
  if (weightKg <= 0 || reps < 1 || reps > 15) return null;
  if (reps === 1) return Math.round(weightKg * 10) / 10;
  return Math.round(weightKg * (1 + reps / 30) * 10) / 10;
}

function queryRecentSessions(snapshot, rawArgs, fresh) {
  const args = validateArgsObject(rawArgs, ['limit', 'from', 'to', 'includeSets']);
  const limit = parseBoundedInt(args.limit, 'limit', { min: 1, max: 100, fallback: 10 });
  const includeSets = args.includeSets === undefined ? true : args.includeSets;
  if (typeof includeSets !== 'boolean') {
    throw codedError('invalid_argument', '参数 includeSets 必须是布尔值');
  }

  let from = null;
  let to = null;
  if (args.from !== undefined && args.from !== null && args.from !== '') {
    if (!isValidDateString(args.from)) {
      throw codedError('invalid_argument', '参数 from 必须是合法日期 yyyy-MM-dd');
    }
    from = args.from;
  }
  if (args.to !== undefined && args.to !== null && args.to !== '') {
    if (!isValidDateString(args.to)) {
      throw codedError('invalid_argument', '参数 to 必须是合法日期 yyyy-MM-dd');
    }
    to = args.to;
  }
  if (from && to && from > to) {
    throw codedError('invalid_argument', '参数 from 不能晚于 to');
  }

  const all = snapshot.data.sessions.sessions;
  const filtered = all.filter((s) => {
    if (from && s.date < from) return false;
    if (to && s.date > to) return false;
    return true;
  });

  // 按最新优先返回最近 limit 次，便于模型直接聚焦近期训练
  const newestFirst = [...filtered].reverse().slice(0, limit);
  const sessions = newestFirst.map((s) => {
    const base = {
      date: s.date,
      dayTitle: s.dayTitle,
      durationMin: s.durationMin,
      impression: s.impression,
      status: s.status,
      notes: s.notes,
    };
    if (!includeSets) {
      return {
        ...base,
        exerciseCount: s.exercises.length,
        exercises: s.exercises.map((ex) => {
          const working = ex.sets.filter((x) => x.kind === 'working');
          const hasTimed = isTimedExercise(ex) || ex.sets.some((x) => isTimedSet(ex, x));
          const unknownUnitSetsCount = ex.sets.filter((x) => isUnknownUnitSet(ex, x)).length;
          let totalWorkingDurationSec = 0;
          for (const x of working) {
            const sec = getTimedSeconds(ex, x);
            if (sec !== null) totalWorkingDurationSec += sec;
          }
          return {
            name: ex.name,
            exerciseKey: ex.exerciseKey,
            logging: getEffectiveExerciseLogging(ex),
            target: ex.target,
            workingSetsCount: working.length,
            ...(hasTimed ? { totalWorkingDurationSec } : {}),
            ...(unknownUnitSetsCount > 0 ? { unknownUnitSetsCount } : {}),
          };
        }),
      };
    }
    return {
      ...base,
      exercises: s.exercises.map((ex) => {
        const working = ex.sets.filter((x) => x.kind === 'working');
        const hasTimed = isTimedExercise(ex) || ex.sets.some((x) => isTimedSet(ex, x));
        const unknownUnitSetsCount = ex.sets.filter((x) => isUnknownUnitSet(ex, x)).length;
        let totalWorkingDurationSec = 0;
        for (const x of working) {
          const sec = getTimedSeconds(ex, x);
          if (sec !== null) totalWorkingDurationSec += sec;
        }
        return {
          name: ex.name,
          exerciseKey: ex.exerciseKey,
          kind: ex.kind,
          logging: getEffectiveExerciseLogging(ex),
          restSec: ex.restSec,
          target: ex.target,
          ...(hasTimed ? { totalWorkingDurationSec } : {}),
          ...(unknownUnitSetsCount > 0 ? { unknownUnitSetsCount } : {}),
          sets: ex.sets.map((x) => formatSetForMcp(ex, x)),
        };
      }),
    };
  });

  return JSON.stringify(
    {
      source: 'offline-home-snapshot',
      asOf: fresh.asOf,
      ageMinutes: fresh.ageMinutes,
      ageHours: fresh.ageHours,
      stale: fresh.stale,
      staleAfterHours: fresh.staleAfterHours,
      limits: {
        syncedSessionLimit: snapshot.limits.sessionLimit,
        syncedSummaryWeeks: snapshot.limits.summaryWeeks,
        requestedLimit: limit,
        maxToolLimit: 100,
        snapshotMayBeTruncated: Boolean(snapshot.data.sessions.truncated),
      },
      empty: all.length === 0,
      order: 'newest-first',
      filter: { from, to, includeSets },
      totalInSnapshot: all.length,
      matchedCount: filtered.length,
      returnedCount: sessions.length,
      sessions,
    },
    null,
    2,
  );
}

function queryTrainingSummary(snapshot, rawArgs, fresh) {
  const args = validateArgsObject(rawArgs, ['maxChars']);
  const maxChars = parseBoundedInt(args.maxChars, 'maxChars', {
    min: 500,
    max: 50_000,
    fallback: 20_000,
  });

  const md = snapshot.data.summary.markdown;
  const truncatedByTool = md.length > maxChars;
  const body = truncatedByTool ? `${md.slice(0, maxChars)}\n\n…（已按 maxChars=${maxChars} 截断）` : md;

  const warnings = [];
  if (!fresh.capturedDateMatchesCurrentDate) {
    warnings.push(
      `注意：下方手机摘要生成于 ${fresh.capturedDate}（当前日期 ${fresh.currentDate}），文中若出现“今天/明天”等相对表述均指 ${fresh.capturedDate}，切勿当作今天（${fresh.currentDate}）的实时计划。`,
    );
  }
  if (fresh.stale) {
    warnings.push(`注意：快照已过期（已过 ${fresh.ageHours} 小时，阈值 ${fresh.staleAfterHours} 小时）。`);
  }
  if (snapshot.data.sessions.count === 0) {
    warnings.push('说明：该快照已成功同步，截至同步时刻手机内有 0 次已完成训练记录（空记录，非未同步）。');
  }

  const header = [
    `# 离线缓存训练摘要（offline-home-snapshot）`,
    `- 同步时间（asOf）：${fresh.asOf}（约 ${fresh.ageHours} 小时前 / ${fresh.ageMinutes} 分钟前，stale=${fresh.stale}）`,
    `- 快照捕获日期：${fresh.capturedDate}（当前日期：${fresh.currentDate}）`,
    `- 同步边界：summaryWeeks=${snapshot.limits.summaryWeeks}，sessionLimit=${snapshot.limits.sessionLimit}，snapshotSessions=${snapshot.data.sessions.count}，snapshotMayBeTruncated=${Boolean(snapshot.data.sessions.truncated)}`,
    `- 输出上限：maxChars=${maxChars}，truncated=${truncatedByTool}`,
    ...warnings.map((w) => `- ⚠️ ${w}`),
    '',
    '---',
    '',
  ].join('\n');

  return header + body;
}

function queryExerciseProgress(snapshot, rawArgs, fresh) {
  const args = validateArgsObject(rawArgs, ['name', 'key', 'limit']);
  const name = validateShortString(args.name, 'name', { maxLen: 100 });
  const key = validateShortString(args.key, 'key', { maxLen: 100 });
  const hasQuery = Boolean(name || key);
  const limit = parseBoundedInt(args.limit, 'limit', {
    min: 1,
    max: 50,
    fallback: hasQuery ? 10 : 20,
  });

  const sessions = snapshot.data.sessions.sessions;
  const limits = {
    syncedSessionLimit: snapshot.limits.sessionLimit,
    syncedSummaryWeeks: snapshot.limits.summaryWeeks,
    requestedLimit: limit,
    maxToolLimit: 50,
    snapshotMayBeTruncated: Boolean(snapshot.data.sessions.truncated),
  };

  // 构建身份索引：按非空 exerciseKey 归并，空键回退规范化名称
  const index = new Map();
  for (const s of sessions) {
    for (const ex of s.exercises) {
      const idKey = ex.exerciseKey.trim() || normalizeExerciseTerm(ex.name);
      if (!idKey) continue;
      let bucket = index.get(idKey);
      if (!bucket) {
        bucket = {
          exerciseKey: ex.exerciseKey.trim() || idKey,
          names: new Set(),
          entries: [],
        };
        index.set(idKey, bucket);
      }
      bucket.names.add(ex.name);
      bucket.entries.push({ session: s, exercise: ex });
    }
  }

  // 未提供 name/key 时，返回缓存窗口内出现过的动作概览列表（有界）
  if (!hasQuery) {
    const items = [];
    for (const bucket of index.values()) {
      let bestWeight = null;
      let lastDate = '';
      let lastLoadDate = '';
      let lastTopWeight = null;
      let workingSetCount = 0;
      let painFlaggedSetsCount = 0;
      let unknownUnitSetsCount = 0;
      let totalWorkingDurationSec = 0;
      let bestDurationSec = null;
      let hasTimed = false;
      let latestLogging = 'unknown';
      let hasExplicitLoggingAny = false;
      let latestExplicitLogging = 'reps';
      let latestExplicitDate = '';
      for (const { session, exercise } of bucket.entries) {
        const entryLogging = getEffectiveExerciseLogging(exercise);
        if (hasExplicitLogging(exercise) && session.date >= latestExplicitDate) {
          hasExplicitLoggingAny = true;
          latestExplicitDate = session.date;
          latestExplicitLogging = exercise.logging;
        }
        const entryHasTimed = isTimedExercise(exercise) || exercise.sets.some((x) => isTimedSet(exercise, x));
        if (entryHasTimed) hasTimed = true;
        for (const x of exercise.sets) {
          if (x.painLevel > 0) painFlaggedSetsCount++;
          if (isUnknownUnitSet(exercise, x)) unknownUnitSetsCount++;
        }
        const working = exercise.sets.filter((x) => x.kind === 'working');
        workingSetCount += working.length;
        const loadWorking = working.filter((x) => !isTimedSet(exercise, x) && !isUnknownUnitSet(exercise, x));
        const timedWorking = working.filter((x) => isTimedSet(exercise, x));
        for (const x of timedWorking) {
          const sec = getTimedSeconds(exercise, x);
          if (sec !== null) {
            totalWorkingDurationSec += sec;
            if (bestDurationSec === null || sec > bestDurationSec) bestDurationSec = sec;
          }
        }
        if (session.date >= lastDate) {
          lastDate = session.date;
          latestLogging = entryLogging;
        }
        if (loadWorking.length > 0) {
          const top = loadWorking.reduce((m, x) => Math.max(m, x.weightKg), -Infinity);
          if (bestWeight === null || top > bestWeight) bestWeight = top;
          if (session.date >= lastLoadDate) {
            lastLoadDate = session.date;
            lastTopWeight = top;
          }
        }
      }
      const namesArr = [...bucket.names];
      const normalizedLastLoadDate = lastLoadDate || null;
      items.push({
        name: namesArr[namesArr.length - 1],
        allNames: namesArr,
        exerciseKey: bucket.exerciseKey,
        logging: hasTimed ? 'time' : hasExplicitLoggingAny ? latestExplicitLogging : latestLogging,
        sessionCount: bucket.entries.length,
        workingSetCount,
        painFlaggedSetsCount,
        ...(unknownUnitSetsCount > 0 ? { unknownUnitSetsCount } : {}),
        // 兼容旧字段：最近出现/计划日期（含跳过与仅热身场次），切勿把负重归因到此日期
        lastDate,
        lastPlannedDate: lastDate,
        lastLoadDate: normalizedLastLoadDate,
        lastTopWeightKg: lastTopWeight,
        lastLoad: normalizedLastLoadDate ? { date: normalizedLastLoadDate, topWeightKg: lastTopWeight } : null,
        bestWeightKgInSnapshot: bestWeight,
        ...(hasTimed
          ? {
              totalWorkingDurationSecInSnapshot: totalWorkingDurationSec,
              bestDurationSecInSnapshot: bestDurationSec,
            }
          : {}),
      });
    }
    items.sort((a, b) => (b.lastDate > a.lastDate ? 1 : b.lastDate < a.lastDate ? -1 : b.sessionCount - a.sessionCount));
    return JSON.stringify(
      {
        source: 'offline-home-snapshot',
        mode: 'index',
        asOf: fresh.asOf,
        ageMinutes: fresh.ageMinutes,
        ageHours: fresh.ageHours,
        stale: fresh.stale,
        staleAfterHours: fresh.staleAfterHours,
        limits,
        empty: sessions.length === 0,
        totalExercisesInSnapshot: items.length,
        returnedCount: Math.min(items.length, limit),
        fieldSemantics: {
          lastDate:
            'Legacy alias for lastPlannedDate (latest session appearance including skipped/warmup-only days); NEVER attribute lastTopWeightKg or load weight to lastDate.',
          lastPlannedDate: 'Latest session date where this exercise appeared (may have 0 working load sets).',
          lastLoad: 'Paired { date, topWeightKg } from the SAME latest valid working-load session, or null when no valid load session exists.',
          lastLoadDate: 'Date of the same valid working-load session as lastTopWeightKg (null without load).',
          loggingUnknown:
            'Pre-upgrade zero-load sets without logging/durationSec are marked unknown (rawValue preserved) and excluded from load trends, reps, volume, and e1RM.',
        },
        exercises: items.slice(0, limit),
        coverageNote:
          `以上统计仅基于离线快照中最近 ${sessions.length} 次训练（上限 ${snapshot.limits.sessionLimit} 次，截至 ${fresh.asOf}），不包含更早历史。` +
          '注意：lastDate 仅为兼容别名（等同 lastPlannedDate，含跳过/仅热身日），绝勿把 lastTopWeightKg 归因到 lastDate；请始终使用配对的 lastLoad（lastLoadDate + lastTopWeightKg）。',
      },
      null,
      2,
    );
  }

  // 单动作进展查询：优先按 key 匹配，否则按名称并合并共享 exerciseKey 的历史行
  const normKey = normalizeExerciseTerm(key);
  const normName = normalizeExerciseTerm(name);
  const matchedKeys = new Set();

  for (const [idKey, bucket] of index.entries()) {
    if (key) {
      if (bucket.exerciseKey === key || normalizeExerciseTerm(bucket.exerciseKey) === normKey) {
        matchedKeys.add(idKey);
      }
    } else if (name) {
      const nameHit =
        bucket.exerciseKey === name ||
        normalizeExerciseTerm(bucket.exerciseKey) === normName ||
        [...bucket.names].some((n) => n === name || normalizeExerciseTerm(n) === normName);
      if (nameHit) matchedKeys.add(idKey);
    }
  }

  if (matchedKeys.size === 0) {
    const available = [...index.values()]
      .slice(0, 20)
      .map((b) => ({ name: [...b.names].at(-1), exerciseKey: b.exerciseKey }));
    return JSON.stringify(
      {
        source: 'offline-home-snapshot',
        mode: 'exercise',
        asOf: fresh.asOf,
        ageMinutes: fresh.ageMinutes,
        ageHours: fresh.ageHours,
        stale: fresh.stale,
        staleAfterHours: fresh.staleAfterHours,
        limits,
        empty: sessions.length === 0,
        query: { name: name || null, key: key || null },
        found: false,
        sessionCount: 0,
        workingSetCount: 0,
        availableExercisesSample: available,
        coverageNote:
          `在离线快照的 ${sessions.length} 次训练（截至 ${fresh.asOf}）中未找到匹配动作；若更早练过但超出同步上限 ${snapshot.limits.sessionLimit} 次，则不在此快照内。`,
      },
      null,
      2,
    );
  }

  const matchedNames = new Set();
  const matchedExerciseKeys = new Set();
  const rawEntries = [];
  for (const idKey of matchedKeys) {
    const bucket = index.get(idKey);
    matchedExerciseKeys.add(bucket.exerciseKey);
    for (const n of bucket.names) matchedNames.add(n);
    for (const entry of bucket.entries) rawEntries.push(entry);
  }
  // 按日期从早到晚稳定排序，保持同一天内原顺序
  rawEntries.sort((a, b) => (a.session.date < b.session.date ? -1 : a.session.date > b.session.date ? 1 : 0));

  let bestWeightKg = null;
  let bestEst1RmKg = null;
  let totalWorkingSets = 0;
  let totalWorkingDurationSecInSnapshot = 0;
  let bestDurationSecInSnapshot = null;
  let hasAnyTimedEntry = false;
  let painFlaggedSetsCount = 0;
  let unknownUnitSetsCountInSnapshot = 0;

  const perSession = rawEntries.map(({ session, exercise }) => {
    const working = exercise.sets.filter((x) => x.kind === 'working');
    const warmupCount = exercise.sets.filter((x) => x.kind === 'warmup').length;
    const failureCount = exercise.sets.filter((x) => x.kind === 'failure').length;
    const loadWorking = working.filter((x) => !isTimedSet(exercise, x) && !isUnknownUnitSet(exercise, x));
    const timedWorking = working.filter((x) => isTimedSet(exercise, x));
    const unknownSetsCount = exercise.sets.filter((x) => isUnknownUnitSet(exercise, x)).length;
    const unknownWorkingCount = working.filter((x) => isUnknownUnitSet(exercise, x)).length;
    unknownUnitSetsCountInSnapshot += unknownSetsCount;
    const entryHasTimed = isTimedExercise(exercise) || exercise.sets.some((x) => isTimedSet(exercise, x));
    if (entryHasTimed) hasAnyTimedEntry = true;

    let topWeight = null;
    let totalReps = 0;
    let totalDurationSec = 0;
    let bestDurationSec = null;
    let workingVolume = 0;
    let hasPositiveLoad = false;
    let hasNegativeLoad = false;
    const recordedRirs = [];
    const painEvents = [];

    // 疼痛统计覆盖全部实际完成组（含热身、正式、力竭与未知单位组）
    for (const x of exercise.sets) {
      if (x.painLevel > 0) {
        painFlaggedSetsCount++;
        const timedSec = getTimedSeconds(exercise, x);
        const unknownUnit = timedSec === null && isUnknownUnitSet(exercise, x);
        painEvents.push({
          kind: x.kind,
          painLevel: x.painLevel,
          painArea: x.painArea,
          weightKg: x.weightKg,
          ...(timedSec !== null
            ? { durationSec: timedSec, reps: null }
            : unknownUnit
              ? { reps: null, rawValue: x.reps, unit: 'unknown' }
              : { reps: x.reps }),
          ...(typeof x.note === 'string' && x.note.trim().length > 0 ? { note: x.note } : {}),
        });
      }
    }

    for (const x of working) {
      totalWorkingSets++;
      if (x.rirRecorded) recordedRirs.push(x.rir);
    }

    // 仅非计时、非未知单位正式组参与负重趋势；带符号负重支持辅助配重，正负重才计容量与 1RM
    for (const x of loadWorking) {
      if (topWeight === null || x.weightKg > topWeight) topWeight = x.weightKg;
      if (bestWeightKg === null || x.weightKg > bestWeightKg) bestWeightKg = x.weightKg;
      const e1rm = estimateEpley1Rm(x.weightKg, x.reps);
      if (e1rm !== null && (bestEst1RmKg === null || e1rm > bestEst1RmKg)) bestEst1RmKg = e1rm;
      totalReps += x.reps;
      if (x.weightKg > 0) {
        hasPositiveLoad = true;
        workingVolume += x.weightKg * x.reps;
      } else if (x.weightKg < 0) {
        hasNegativeLoad = true;
      }
    }

    // 计时正式组只累计秒数与最长保持，绝不计次数、容量或 1RM
    for (const x of timedWorking) {
      const sec = getTimedSeconds(exercise, x);
      if (sec !== null) {
        totalDurationSec += sec;
        totalWorkingDurationSecInSnapshot += sec;
        if (bestDurationSec === null || sec > bestDurationSec) bestDurationSec = sec;
        if (bestDurationSecInSnapshot === null || sec > bestDurationSecInSnapshot) {
          bestDurationSecInSnapshot = sec;
        }
      }
    }

    const hasLoadWorking = loadWorking.length > 0;
    const hasTimedWorking = timedWorking.length > 0;
    const timedOnly = entryHasTimed && !hasLoadWorking;
    const unknownOnly = (unknownSetsCount > 0 || unknownWorkingCount > 0) && !hasLoadWorking && !entryHasTimed;

    return {
      date: session.date,
      dayTitle: session.dayTitle,
      loggedName: exercise.name,
      logging: getEffectiveExerciseLogging(exercise),
      target: exercise.target,
      topWeightKg: topWeight,
      workingSetsCount: working.length,
      warmupSetsCount: warmupCount,
      failureSetsCount: failureCount,
      ...(unknownSetsCount > 0 ? { unknownUnitSetsCount: unknownSetsCount } : {}),
      totalWorkingReps: timedOnly || unknownOnly ? null : totalReps,
      ...(entryHasTimed || hasTimedWorking
        ? {
            totalWorkingDurationSec: totalDurationSec,
            bestDurationSec,
          }
        : {}),
      workingVolumeKg: hasPositiveLoad
        ? Math.round(workingVolume * 10) / 10
        : hasLoadWorking && !hasNegativeLoad
          ? 0
          : null,
      avgRecordedRir:
        recordedRirs.length > 0
          ? Math.round((recordedRirs.reduce((a, b) => a + b, 0) / recordedRirs.length) * 10) / 10
          : null,
      painEvents,
      workingSets: working.map((x) => formatSetForMcp(exercise, x)),
      allSets: exercise.sets.map((x) => formatSetForMcp(exercise, x)),
      _hasLoadWorking: hasLoadWorking,
      _hasTimedWorking: hasTimedWorking,
      _totalDurationSec: totalDurationSec,
    };
  });

  const stripInternal = (entry) => {
    const { _hasLoadWorking, _hasTimedWorking, _totalDurationSec, ...pub } = entry;
    return pub;
  };

  const recentRawSlice = perSession.slice(-limit);
  const recentSlice = recentRawSlice.map(stripInternal);
  const latestRaw = perSession[perSession.length - 1] ?? null;

  // 负重趋势严格排除无正式组与纯计时会话，绝不为跳过/纯热身/纯计时场次捏造回退
  const loadSessions = perSession.filter((s) => s._hasLoadWorking);
  const loadRecentSlice = recentRawSlice.filter((s) => s._hasLoadWorking);
  const latestLoad = loadSessions[loadSessions.length - 1] ?? null;
  const previousLoad = loadSessions.length >= 2 ? loadSessions[loadSessions.length - 2] : null;
  const earliestLoadInSlice = loadRecentSlice[0] ?? null;

  const timedSessions = perSession.filter((s) => s._hasTimedWorking);
  const latestTimed = timedSessions[timedSessions.length - 1] ?? null;
  const previousTimed = timedSessions.length >= 2 ? timedSessions[timedSessions.length - 2] : null;

  return JSON.stringify(
    {
      source: 'offline-home-snapshot',
      mode: 'exercise',
      asOf: fresh.asOf,
      ageMinutes: fresh.ageMinutes,
      ageHours: fresh.ageHours,
      stale: fresh.stale,
      staleAfterHours: fresh.staleAfterHours,
      limits,
      query: { name: name || null, key: key || null },
      found: true,
      exerciseKeys: [...matchedExerciseKeys],
      matchedNames: [...matchedNames],
      sessionCount: perSession.length,
      workingSetCount: totalWorkingSets,
      ...(unknownUnitSetsCountInSnapshot > 0 ? { unknownUnitSetsCount: unknownUnitSetsCountInSnapshot } : {}),
      bestWeightKgInSnapshot: bestWeightKg,
      bestEst1RmKgInSnapshot: bestEst1RmKg,
      ...(hasAnyTimedEntry
        ? {
            totalWorkingDurationSecInSnapshot,
            bestDurationSecInSnapshot,
          }
        : {}),
      trend: {
        latestDate: latestLoad?.date ?? null,
        latestTopWeightKg: latestLoad?.topWeightKg ?? null,
        previousDate: previousLoad?.date ?? null,
        previousTopWeightKg: previousLoad?.topWeightKg ?? null,
        deltaTopWeightKg:
          latestLoad && previousLoad
            ? Math.round((latestLoad.topWeightKg - previousLoad.topWeightKg) * 100) / 100
            : null,
        windowStartDate: earliestLoadInSlice?.date ?? null,
        windowDeltaTopWeightKg:
          latestLoad && earliestLoadInSlice && loadRecentSlice.length >= 2
            ? Math.round((latestLoad.topWeightKg - earliestLoadInSlice.topWeightKg) * 100) / 100
            : null,
        excludedFromLoadTrendCount: perSession.length - loadSessions.length,
        painFlaggedSetsCount,
      },
      ...(hasAnyTimedEntry
        ? {
            timedTrend: {
              latestDate: latestTimed?.date ?? null,
              latestTotalDurationSec: latestTimed?._totalDurationSec ?? null,
              previousDate: previousTimed?.date ?? null,
              previousTotalDurationSec: previousTimed?._totalDurationSec ?? null,
              deltaTotalDurationSec:
                latestTimed && previousTimed
                  ? latestTimed._totalDurationSec - previousTimed._totalDurationSec
                  : null,
            },
          }
        : {}),
      lastSession: latestRaw ? stripInternal(latestRaw) : null,
      returnedSessionsCount: recentSlice.length,
      recentSessions: recentSlice,
      coverageNote:
        `进展与最高重量仅基于离线快照中最近 ${sessions.length} 次训练（同步上限 ${snapshot.limits.sessionLimit} 次，截至 ${fresh.asOf}），` +
        (snapshot.data.sessions.truncated
          ? '更早的历史可能已被窗口截断，不代表全历史 PR。'
          : '快照已覆盖当前窗口内记录，但手机端同步后的新训练尚未计入。'),
    },
    null,
    2,
  );
}

function queryCachedPlan(snapshot, rawArgs, fresh) {
  validateArgsObject(rawArgs, []);
  const plan = snapshot.data.plan;
  const hasActivePlan = plan.planName !== null;

  let projectedForCurrentDate = null;
  let currentDateOutsideCachedWindow = false;
  if (hasActivePlan) {
    const hit = plan.next7.find((d) => d.date === fresh.currentDate);
    if (hit) {
      projectedForCurrentDate = {
        ...hit,
        isCachedProjection: true,
        note: fresh.capturedDateMatchesCurrentDate
          ? `来自 ${fresh.asOf} 同步的缓存快照（与当前日期同日，但手机端如在同步后修改计划则未反映）。`
          : `这是根据 ${fresh.capturedDate}（${fresh.asOf}）同步的 7 天计划缓存推算出的 ${fresh.currentDate} 安排，并非今日实时查询结果；请勿当作实时“今天”计划。`,
      };
    } else {
      currentDateOutsideCachedWindow = true;
    }
  }

  let stalenessWarning = null;
  if (!fresh.capturedDateMatchesCurrentDate) {
    stalenessWarning = currentDateOutsideCachedWindow
      ? `计划快照捕获于 ${fresh.capturedDate}，当前日期为 ${fresh.currentDate}，已超出缓存的 7 天窗口；绝不可将旧计划称为“今天”，请回到家庭 Wi-Fi 同步刷新。`
      : `计划快照捕获于 ${fresh.capturedDate}，并非当前日期 ${fresh.currentDate}；capturedDay 代表 ${fresh.capturedDate} 当时的安排，绝不可将其称为“今天”。`;
  } else if (fresh.stale) {
    stalenessWarning = `计划快照已超过 ${fresh.staleAfterHours} 小时未同步（asOf=${fresh.asOf}），可能已过时。`;
  }

  return JSON.stringify(
    {
      source: 'offline-home-snapshot',
      asOf: fresh.asOf,
      ageMinutes: fresh.ageMinutes,
      ageHours: fresh.ageHours,
      stale: fresh.stale,
      staleAfterHours: fresh.staleAfterHours,
      clockSkew: fresh.clockSkew,
      capturedDate: fresh.capturedDate,
      currentDate: fresh.currentDate,
      capturedDateMatchesCurrentDate: fresh.capturedDateMatchesCurrentDate,
      stalenessWarning,
      hasActivePlan,
      planName: plan.planName,
      capturedDay: plan.capturedDay,
      projectedForCurrentDate,
      currentDateOutsideCachedWindow,
      scheduleWindow: {
        from: plan.next7[0]?.date ?? null,
        to: plan.next7[plan.next7.length - 1]?.date ?? null,
        daysCount: plan.next7.length,
        days: plan.next7,
      },
      limits: {
        syncedSessionLimit: snapshot.limits.sessionLimit,
        syncedSummaryWeeks: snapshot.limits.summaryWeeks,
      },
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------- MCP 工具定义与 Handler

export const HOME_TOOLS = [
  {
    name: 'get_companion_status',
    description:
      '查看家庭离线伴侣的同步状态、最新同步时间（as-of）、是否过期、同步数据上限与覆盖范围；' +
      '明确区分「未同步（unsynced）」与「已同步但训练记录为空（empty）」。手机离线时可用。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'list_recent_sessions',
    description:
      '从本地离线快照读取近期力量训练明细（JSON，最新优先）：日期、训练日、时长、自评与动作各组。' +
      '附带 as-of 时间戳、过期状态与同步上限；输入有界（limit 1-100）。手机离线时可用。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          description: '返回最近多少次训练，默认 10，范围 1-100',
          minimum: 1,
          maximum: 100,
        },
        from: {
          type: 'string',
          description: '可选起始日期 yyyy-MM-dd',
        },
        to: {
          type: 'string',
          description: '可选结束日期 yyyy-MM-dd',
        },
        includeSets: {
          type: 'boolean',
          description: '是否返回每组明细，默认 true；false 只看摘要头',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_training_summary',
    description:
      '读取本地离线快照里的手机训练数据包（Markdown 概要、容量与身体数据），附带 as-of、过期提示与日期边界告警。' +
      '手机离线时可用。',
    inputSchema: {
      type: 'object',
      properties: {
        maxChars: {
          type: 'integer',
          description: '返回字符数上限，默认 20000，范围 500-50000',
          minimum: 500,
          maximum: 50000,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_exercise_progress',
    description:
      '基于离线快照统计单个动作的重量进展、上次正式组、窗口最高重量与疼痛标记（按 exerciseKey 归并改名动作）；' +
      '不传 name/key 时返回快照内动作概览列表。手机离线时可用。',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '可选：动作名称（最多 100 字），例如「杠铃卧推」',
          maxLength: 100,
        },
        key: {
          type: 'string',
          description: '可选：动作稳定键 exerciseKey（最多 100 字），改名动作查询最稳',
          maxLength: 100,
        },
        limit: {
          type: 'integer',
          description: '返回条数上限（单动作默认 10 / 列表默认 20，范围 1-50）',
          minimum: 1,
          maximum: 50,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_cached_plan',
    description:
      '读取上次同步捕获的训练计划与 7 天日程缓存快照。明确区分捕获日期（capturedDate）与当前日期，' +
      '绝不把旧计划伪装为“今天”的实时计划。手机离线时可用。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

export function createHomeHandler({
  configFile,
  cacheFile,
  staleAfterHours = DEFAULT_STALE_HOURS,
  now = () => new Date(),
  protocolVersion = '2024-11-05',
} = {}) {
  const staleHours = parseBoundedInt(staleAfterHours, 'stale-hours', {
    min: MIN_STALE_HOURS,
    max: MAX_STALE_HOURS,
    fallback: DEFAULT_STALE_HOURS,
    allowString: true,
  });

  async function invokeTool(toolName, rawArgs) {
    if (toolName === 'get_companion_status') {
      validateArgsObject(rawArgs, []);
      const report = buildStatusReport({ configFile, cacheFile, staleAfterHours: staleHours, now });
      return JSON.stringify(report, null, 2);
    }

    const snapshot = requireSyncedSnapshot({ configFile, cacheFile });
    const fresh = computeFreshness(snapshot, { now, staleAfterHours: staleHours });

    switch (toolName) {
      case 'list_recent_sessions':
        return queryRecentSessions(snapshot, rawArgs, fresh);
      case 'get_training_summary':
        return queryTrainingSummary(snapshot, rawArgs, fresh);
      case 'get_exercise_progress':
        return queryExerciseProgress(snapshot, rawArgs, fresh);
      case 'get_cached_plan':
        return queryCachedPlan(snapshot, rawArgs, fresh);
      default:
        throw codedError('unknown_tool', `未知工具：${toolName}`);
    }
  }

  return createMcpHandler({
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    tools: HOME_TOOLS,
    protocolVersion,
    errorPrefix: '',
    callTool: invokeTool,
  });
}

// ---------------------------------------------------------------- 有界定时同步（watch，无重叠、可优雅停止）

export function startWatch({
  configFile,
  cacheFile,
  intervalMs = DEFAULT_WATCH_INTERVAL_SEC * 1000,
  bounds = { minMs: MIN_WATCH_INTERVAL_SEC * 1000, maxMs: MAX_WATCH_INTERVAL_SEC * 1000 },
  sessionLimit = DEFAULT_SESSION_LIMIT,
  summaryWeeks = DEFAULT_SUMMARY_WEEKS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
  onTick,
  logger = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  if (!Number.isFinite(intervalMs) || intervalMs < bounds.minMs || intervalMs > bounds.maxMs) {
    throw codedError(
      'invalid_argument',
      `watch 间隔超出允许范围（${Math.round(bounds.minMs / 1000)}s - ${Math.round(bounds.maxMs / 1000)}s）`,
    );
  }
  // 启动前先核对配对配置，缺配对、非法地址、receiverOnly 或非回环地址直接失败
  const initialCfg = loadPairedConfig({ configFile });
  if (initialCfg.receiverOnly) {
    throw codedError(
      'receiver_only_config',
      '当前配对配置为私有接收端只读配置（receiverOnly: true），不支持 watch 主动拉取。',
    );
  }
  if (!isLoopbackIpv4(initialCfg.host)) {
    throw codedError(
      'watch_loopback_only',
      `为了防止设备切网后无人值守外发明文局域网令牌，watch 模式仅允许数字回环地址（127.0.0.0/8），已拒绝 ${initialCfg.host}；请在确认处于可信家庭 Wi-Fi 时手动运行 sync。`,
    );
  }
  const initialIdentity = initialCfg.identity;

  let stopped = false;
  let inFlight = false;
  let timer = null;
  let tickController = null;
  let fatalError = null;

  let resolveDone;
  const done = new Promise((r) => {
    resolveDone = r;
  });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (signal) signal.removeEventListener('abort', stop);
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (tickController) {
      tickController.abort();
    }
    if (!inFlight) {
      resolveDone({ stopped: true, fatalError });
    }
  };

  if (signal) {
    if (signal.aborted) {
      stopped = true;
      resolveDone({ stopped: true, fatalError: null });
      return { stop, done };
    }
    signal.addEventListener('abort', stop, { once: true });
  }

  const scheduleNext = () => {
    if (stopped) {
      resolveDone({ stopped: true, fatalError });
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void runTick();
    }, intervalMs);
  };

  const runTick = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    tickController = new AbortController();
    let tickEvent;
    try {
      // 每轮重读配对配置：若配对被删、换了设备或变为 receiverOnly，立即停止而不是静默串号覆盖
      const currentCfg = loadPairedConfig({ configFile });
      if (currentCfg.receiverOnly) {
        const err = codedError(
          'receiver_only_config',
          '检测到配对配置已变更为 receiverOnly，watch 已停止。',
        );
        fatalError = err;
        stopped = true;
        tickEvent = { ok: false, fatal: true, error: err };
        logger(`[baoji-home] ${new Date().toISOString()} ${err.message}`);
        return;
      }
      if (!isLoopbackIpv4(currentCfg.host)) {
        const err = codedError(
          'watch_loopback_only',
          `watch 模式仅允许数字回环地址（127.0.0.0/8），检测到非回环地址 ${currentCfg.host}，watch 已停止。`,
        );
        fatalError = err;
        stopped = true;
        tickEvent = { ok: false, fatal: true, error: err };
        logger(`[baoji-home] ${new Date().toISOString()} ${err.message}`);
        return;
      }
      if (!safeHexEqual(currentCfg.identity, initialIdentity)) {
        const err = codedError(
          'pairing_changed',
          '检测到配对配置已变更，watch 已停止以防止覆盖不同配对的快照；请重启 watch。',
        );
        fatalError = err;
        stopped = true;
        tickEvent = { ok: false, fatal: true, error: err };
        logger(`[baoji-home] ${new Date().toISOString()} ${err.message}`);
        return;
      }

      // 直接使用本轮已校验的 currentCfg 执行同步，杜绝重读配对文件竞态
      const res = await syncSnapshotWithConfig(currentCfg, {
        cacheFile,
        sessionLimit,
        summaryWeeks,
        timeoutMs,
        signal: tickController.signal,
        requireLoopback: true,
      });
      tickEvent = { ok: true, result: res };
      logger(
        `[baoji-home] ${res.syncedAt} 同步完成：sessions=${res.sessionCount}（上限 ${res.limits.sessionLimit}），耗时 ${res.syncDurationMs}ms`,
      );
    } catch (e) {
      if (stopped && e?.code === 'aborted') {
        tickEvent = { ok: false, aborted: true, error: e };
      } else if (
        e?.code === 'pairing_missing' ||
        e?.code === 'pairing_invalid' ||
        e?.code === 'receiver_only_config' ||
        e?.code === 'watch_loopback_only'
      ) {
        fatalError = e;
        stopped = true;
        tickEvent = { ok: false, fatal: true, error: e };
        logger(`[baoji-home] ${new Date().toISOString()} ${e.message}（watch 已停止）`);
      } else {
        tickEvent = { ok: false, fatal: false, error: e };
        logger(
          `[baoji-home] ${new Date().toISOString()} 同步未成功（保留上次快照）：${e?.message || String(e)}`,
        );
      }
    } finally {
      tickController = null;
      inFlight = false;
      if (onTick && tickEvent && !tickEvent.aborted) {
        try {
          onTick(tickEvent);
        } catch {
          process.stderr.write('[baoji-home] 警告：watch onTick 回调抛出异常，已继续调度\n');
        }
      }
      if (stopped) {
        if (signal) signal.removeEventListener('abort', stop);
        resolveDone({ stopped: true, fatalError });
      } else {
        scheduleNext();
      }
    }
  };

  // 立即跑首轮，之后串行等待间隔，绝不重叠
  void runTick();
  return { stop, done };
}

// ---------------------------------------------------------------- CLI 入口

function usageText() {
  return [
    '薄肌训练计时器 · 可选个人家庭离线伴侣（Mac / Linux NAS，只读无监听端口）',
    'LeanLift Optional Personal Home Companion (Read-Only, No HTTP Listener)',
    '',
    '用法 / Usage:',
    '  node tools/mcp-bridge/home.mjs sync   [--sessions 100] [--weeks 8] [--config <path>] [--cache <path>] [--json]',
    '  node tools/mcp-bridge/home.mjs watch  [--interval 900] [--sessions 100] [--weeks 8] [--config <path>] [--cache <path>]',
    '  node tools/mcp-bridge/home.mjs serve  [--stale-hours 24] [--config <path>] [--cache <path>]',
    '  node tools/mcp-bridge/home.mjs status [--stale-hours 24] [--config <path>] [--cache <path>] [--json]',
    '',
    '说明 / Notes:',
    '  - 首次使用请先在可信家庭 Wi-Fi 下通过 baoji-mcp.mjs pair 完成配对。',
    '  - sync 仅用于你在明确可信的家庭局域网（或回环）下手动单次同步，不跟随重定向、不走代理。',
    '  - watch 仅允许数字回环 IPv4（127.0.0.0/8），默认拒绝局域网地址且不提供绕过开关，防止便携设备切网后自动外发明文局域网令牌。',
    '  - Manual one-shot `sync` is for explicitly trusted home LAN (or loopback) only; unattended `watch` is restricted to numeric loopback 127.0.0.0/8 (no LAN bypass flag) to prevent plaintext token leaks on untrusted networks.',
    '  - serve 只走标准 MCP stdio（可本地直跑或通过既有 Tailscale SSH 远程调用），手机离线亦可查询。',
    '  - 详细中英指南（含受限 SSH、停用撤销与离线边界）：tools/mcp-bridge/HOME_COMPANION.md',
    '',
  ].join('\n');
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const a = parseArgs(rest);
  const configFile = a.config;
  const cacheFile = a.cache;

  switch (cmd) {
    case 'sync': {
      const res = await syncSnapshot({
        configFile,
        cacheFile,
        sessionLimit: a.sessions,
        summaryWeeks: a.weeks,
        timeoutMs: a['timeout-ms'],
      });
      if (a.json === 'true') {
        process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      } else {
        process.stdout.write(
          `同步成功 ✓\n` +
            `  asOf：${res.syncedAt}（耗时 ${res.syncDurationMs}ms）\n` +
            `  记录数：${res.sessionCount}（上限 ${res.limits.sessionLimit}${res.snapshotMayBeTruncated ? '，可能已触及上限' : ''}）\n` +
            `  摘要窗口：近 ${res.limits.summaryWeeks} 周\n` +
            `  计划快照：${res.planName ?? '无使用中计划'}（捕获日 ${res.planCapturedDate}）\n` +
            `  缓存文件（0600）：${res.cachePath}\n`,
        );
      }
      break;
    }

    case 'watch': {
      const allowedWatchFlags = new Set(['_', 'interval', 'sessions', 'weeks', 'timeout-ms', 'config', 'cache']);
      for (const k of Object.keys(a)) {
        if (!allowedWatchFlags.has(k)) {
          throw codedError('invalid_argument', `watch 不支持参数 --${k}`);
        }
      }
      if (a._.length > 0) {
        throw codedError('invalid_argument', `watch 不支持多余参数：${a._.join(' ')}`);
      }
      const intervalSec = parseBoundedInt(a.interval, 'interval', {
        min: MIN_WATCH_INTERVAL_SEC,
        max: MAX_WATCH_INTERVAL_SEC,
        fallback: DEFAULT_WATCH_INTERVAL_SEC,
        allowString: true,
      });
      const sessionLimit = parseBoundedInt(a.sessions, 'sessions', {
        min: MIN_SESSION_LIMIT,
        max: MAX_SESSION_LIMIT,
        fallback: DEFAULT_SESSION_LIMIT,
        allowString: true,
      });
      const summaryWeeks = parseBoundedInt(a.weeks, 'weeks', {
        min: MIN_SUMMARY_WEEKS,
        max: MAX_SUMMARY_WEEKS,
        fallback: DEFAULT_SUMMARY_WEEKS,
        allowString: true,
      });
      const timeoutMs = parseBoundedInt(a['timeout-ms'], 'timeout-ms', {
        min: MIN_TIMEOUT_MS,
        max: MAX_TIMEOUT_MS,
        fallback: DEFAULT_TIMEOUT_MS,
        allowString: true,
      });

      const watcher = startWatch({
        configFile,
        cacheFile,
        intervalMs: intervalSec * 1000,
        sessionLimit,
        summaryWeeks,
        timeoutMs,
      });

      const onSignal = (sig) => {
        process.stderr.write(`[baoji-home] 收到 ${sig}，正在优雅停止…\n`);
        watcher.stop();
      };
      process.once('SIGINT', () => onSignal('SIGINT'));
      process.once('SIGTERM', () => onSignal('SIGTERM'));

      const outcome = await watcher.done;
      if (outcome.fatalError) {
        process.exitCode = 1;
      }
      break;
    }

    case 'serve': {
      const staleHours = parseBoundedInt(a['stale-hours'] ?? process.env.BAOJI_HOME_STALE_HOURS, 'stale-hours', {
        min: MIN_STALE_HOURS,
        max: MAX_STALE_HOURS,
        fallback: DEFAULT_STALE_HOURS,
        allowString: true,
      });
      const handle = createHomeHandler({
        configFile,
        cacheFile,
        staleAfterHours: staleHours,
      });
      await serveMcpStdio(handle, { logPrefix: '[baoji-home]' });
      break;
    }

    case 'status': {
      const staleHours = parseBoundedInt(a['stale-hours'] ?? process.env.BAOJI_HOME_STALE_HOURS, 'stale-hours', {
        min: MIN_STALE_HOURS,
        max: MAX_STALE_HOURS,
        fallback: DEFAULT_STALE_HOURS,
        allowString: true,
      });
      const report = buildStatusReport({ configFile, cacheFile, staleAfterHours: staleHours });
      if (a.json === 'true') {
        process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      } else if (report.state === 'unsynced') {
        process.stdout.write(`状态：未同步（unsynced）\n${report.note}\n`);
      } else {
        process.stdout.write(
          `状态：${report.state === 'stale' ? '已过期（stale）' : '已同步（synced）'}\n` +
            `  asOf：${report.asOf}（约 ${report.ageHours} 小时前，过期阈值 ${report.staleAfterHours}h）\n` +
            `  训练记录：${report.sessionCount} 次${report.empty ? '（空记录）' : ''}（上限 ${report.limits.syncedSessionLimit}，摘要近 ${report.limits.syncedSummaryWeeks} 周）\n` +
            `  计划快照：${report.planName ?? '无使用中计划'}（捕获日 ${report.planCapturedDate}，当前日 ${report.currentDate}）\n`,
        );
      }
      break;
    }

    case 'help':
    case '--help':
    case '-h':
    case undefined:
      process.stdout.write(usageText());
      break;

    default:
      throw codedError('unknown_command', `未知命令：${cmd}\n\n${usageText()}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    process.stderr.write(`[baoji-home] ${redactSecrets(e?.message || String(e))}\n`);
    process.exit(1);
  });
}
