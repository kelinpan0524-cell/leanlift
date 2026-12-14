#!/usr/bin/env node
// 薄肌训练计时器 · 可选家庭私有接收端（Mac / Linux NAS，仅 tools/mcp-bridge/）
//
// 仅监听本机 Tailscale CGNAT IPv4（100.64.0.0/10）固定端口 18765，仅接受
// POST /v1/snapshot（application/json），每次请求读 body 前与落盘前双重校验
// 实际 TCP 对端地址与指定在线 Android 节点（同 UserID、未过期）。
// 零第三方依赖（Node 22+），复用 home.mjs 校验与 0600 原子缓存写入。

import { execFile } from 'node:child_process';
import {
  X509Certificate,
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeSync,
} from 'node:fs';
import https from 'node:https';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { API_VERSION } from './baoji-mcp.mjs';
import {
  DEFAULT_SESSION_LIMIT,
  DEFAULT_SUMMARY_WEEKS,
  loadPairedConfig,
  storePushedSnapshot,
  validatePushedSnapshot,
} from './home.mjs';

export const RECEIVER_PORT = 18765;
export const RECEIVER_PATH = '/v1/snapshot';
export const RECEIVER_META_VERSION = 1;
export const MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_BODY_TIMEOUT_MS = 15_000;
export const DEFAULT_TAILSCALE_TIMEOUT_MS = 5_000;
const MAX_TAILSCALE_STATUS_BYTES = 4 * 1024 * 1024;
const OPENSSL_TIMEOUT_MS = 30_000;

const PEER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SHA256_LOWER_RE = /^[0-9a-f]{64}$/;
const CANONICAL_IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** 严格校验规范十进制点分 Tailscale CGNAT IPv4（100.64.0.0/10）。 */
export function isValidTailscaleIpv4(ip) {
  if (typeof ip !== 'string') return false;
  const m = CANONICAL_IPV4_RE.exec(ip);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 100 && b >= 64 && b <= 127;
}

export function isValidPeerId(peerId) {
  return typeof peerId === 'string' && PEER_ID_RE.test(peerId);
}

export function normalizeSocketAddress(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

// ---------------------------------------------------------------- Tailscale 状态与对端鉴权

export function createExecTailscaleStatusProvider({
  binary = 'tailscale',
  timeoutMs = DEFAULT_TAILSCALE_TIMEOUT_MS,
} = {}) {
  return () =>
    new Promise((resolvePromise, reject) => {
      execFile(
        binary,
        ['status', '--json'],
        {
          shell: false,
          timeout: timeoutMs,
          maxBuffer: MAX_TAILSCALE_STATUS_BYTES,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err) {
            reject(codedError('tailscale_unavailable', 'tailscale status failed'));
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(String(stdout || ''));
          } catch {
            reject(codedError('tailscale_invalid', 'tailscale status returned invalid JSON'));
            return;
          }
          resolvePromise(parsed);
        },
      );
    });
}

function isNodeExpired(node, nowMs) {
  if (node.Expired === true) return true;
  if (node.Expired !== undefined && typeof node.Expired !== 'boolean') return true;
  if (typeof node.KeyExpiry === 'string' && node.KeyExpiry.length > 0) {
    if (!node.KeyExpiry.startsWith('0001-01-01')) {
      const expMs = Date.parse(node.KeyExpiry);
      if (Number.isNaN(expMs) || expMs <= nowMs) return true;
    }
  }
  return false;
}

function validateRunningSelf(status, nowMs = Date.now()) {
  if (!isPlainObject(status)) {
    throw codedError('tailscale_invalid', 'tailscale status is not an object');
  }
  if (status.BackendState !== 'Running') {
    throw codedError('tailscale_not_running', 'tailscale backend is not Running');
  }
  const self = status.Self;
  if (!isPlainObject(self)) {
    throw codedError('tailscale_self_missing', 'tailscale Self node missing');
  }
  if (self.Online !== true) {
    throw codedError('tailscale_self_offline', 'tailscale Self node is offline');
  }
  if (isNodeExpired(self, nowMs)) {
    throw codedError('tailscale_self_expired', 'tailscale Self node is expired');
  }
  if (typeof self.UserID !== 'number' || !Number.isSafeInteger(self.UserID) || self.UserID <= 0) {
    throw codedError('tailscale_self_userid_missing', 'tailscale Self UserID missing');
  }
  if (!Array.isArray(self.TailscaleIPs)) {
    throw codedError('tailscale_no_self_ipv4', 'tailscale Self TailscaleIPs missing');
  }
  const ipv4s = self.TailscaleIPs.filter(isValidTailscaleIpv4);
  if (ipv4s.length === 0) {
    throw codedError('tailscale_no_self_ipv4', 'tailscale Self has no valid CGNAT IPv4');
  }
  return { selfIp: ipv4s[0], selfUserId: self.UserID };
}

export function resolveSelfTailscaleIpv4(status, { nowMs = Date.now() } = {}) {
  return validateRunningSelf(status, nowMs).selfIp;
}

/**
 * 严格校验实际 TCP 对端地址与显式指定的在线 Android Peer ID（同 UserID、未过期）。
 * 任何缺失、错配或离线一律失败关闭。
 */
export function authorizePeerRequest(status, { expectedPeerId, remoteAddress, nowMs = Date.now() }) {
  if (!isValidPeerId(expectedPeerId)) {
    throw codedError('peer_invalid', 'configured peer ID invalid');
  }
  const remoteIp = normalizeSocketAddress(remoteAddress);
  if (!isValidTailscaleIpv4(remoteIp)) {
    throw codedError('non_tailscale_remote', 'remote address is not a Tailscale CGNAT IPv4');
  }
  const { selfUserId } = validateRunningSelf(status, nowMs);

  if (!isPlainObject(status.Peer)) {
    throw codedError('peer_not_found', 'configured peer not found');
  }
  const matches = [];
  for (const peer of Object.values(status.Peer)) {
    if (isPlainObject(peer) && peer.ID === expectedPeerId) {
      matches.push(peer);
    }
  }
  if (matches.length === 0) {
    throw codedError('peer_not_found', 'configured peer not found');
  }
  if (matches.length > 1) {
    throw codedError('peer_ambiguous', 'multiple peers matched configured ID');
  }

  const peer = matches[0];
  if (
    typeof peer.UserID !== 'number' ||
    !Number.isSafeInteger(peer.UserID) ||
    peer.UserID !== selfUserId
  ) {
    throw codedError('peer_user_mismatch', 'peer UserID does not match Self');
  }
  if (isNodeExpired(peer, nowMs)) {
    throw codedError('peer_expired', 'configured peer is expired');
  }
  if (peer.Online !== true) {
    throw codedError('peer_offline', 'configured peer is offline');
  }
  if (typeof peer.OS !== 'string' || peer.OS.trim().toLowerCase() !== 'android') {
    throw codedError('peer_not_android', 'configured peer OS is not android');
  }
  if (!Array.isArray(peer.TailscaleIPs)) {
    throw codedError('peer_ip_mismatch', 'configured peer has no TailscaleIPs');
  }
  const peerIpv4s = peer.TailscaleIPs.filter(isValidTailscaleIpv4);
  if (!peerIpv4s.includes(remoteIp)) {
    throw codedError('peer_ip_mismatch', 'remote TCP address does not match configured peer');
  }
  return { authorized: true, remoteIp };
}

// ---------------------------------------------------------------- 私有目录、证书生成与状态校验

function assertValidPrivateDirArg(dir) {
  if (typeof dir !== 'string' || dir.length === 0 || dir.includes('\0')) {
    throw codedError('invalid_argument', 'private directory path is required');
  }
  if (!isAbsolute(dir)) {
    throw codedError('invalid_argument', 'private directory must be an absolute path');
  }
  if (dir.split('/').includes('..') || resolve(dir) === '/') {
    throw codedError('invalid_argument', 'private directory path is invalid');
  }
}

function assertOwnedByCurrentUser(st) {
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw codedError('unsafe_path', 'private storage owner mismatch');
  }
}

function readSecureRegularFile(filePath, { maxBytes = 1024 * 1024 } = {}) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      throw codedError('receiver_uninitialized', 'required receiver file is missing');
    }
    throw codedError('unsafe_path', 'cannot stat receiver file');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw codedError('unsafe_path', 'receiver file must be a regular file');
  }
  assertOwnedByCurrentUser(st);
  if ((st.mode & 0o777) !== 0o600) {
    throw codedError('unsafe_permissions', 'receiver file permissions must be 0600');
  }
  if (st.size > maxBytes) {
    throw codedError('receiver_invalid', 'receiver file exceeds size limit');
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(filePath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || (fst.mode & 0o777) !== 0o600) {
      throw codedError('unsafe_permissions', 'receiver file verification failed');
    }
    assertOwnedByCurrentUser(fst);
    return readFileSync(fd, 'utf8');
  } catch (e) {
    if (e && e.code && String(e.code).startsWith('unsafe_')) throw e;
    throw codedError('unsafe_path', 'cannot read receiver file safely');
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        process.stderr.write('[baoji-receiver] warning: failed to close private file descriptor\n');
      }
    }
  }
}

function writeExclusivePrivateFile(filePath, content) {
  let fd = null;
  try {
    fd = openSync(
      filePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    fchmodSync(fd, 0o600);
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        process.stderr.write('[baoji-receiver] warning: failed to close private file descriptor after write error\n');
      }
    }
    if (e && e.code === 'EEXIST') {
      throw codedError('already_exists', 'refusing to overwrite existing receiver file');
    }
    throw codedError('io_error', 'failed to write private receiver file');
  }
}

function runOpenSslCertGen(keyOut, certOut) {
  return new Promise((resolvePromise, reject) => {
    execFile(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '730',
        '-subj',
        '/CN=leanlift.local',
        '-keyout',
        keyOut,
        '-out',
        certOut,
      ],
      {
        shell: false,
        timeout: OPENSSL_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (err) => {
        if (err) {
          reject(codedError('openssl_failed', 'failed to generate local TLS certificate'));
          return;
        }
        resolvePromise();
      },
    );
  });
}

function computeCertSha256AndVerifyKey(certPem, keyPem) {
  let x509;
  try {
    x509 = new X509Certificate(certPem);
  } catch {
    throw codedError('cert_invalid', 'TLS certificate is invalid');
  }
  let pubFromKey;
  try {
    pubFromKey = createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
  } catch {
    throw codedError('cert_invalid', 'TLS private key is invalid');
  }
  const pubFromCert = x509.publicKey.export({ type: 'spki', format: 'der' });
  if (!pubFromCert.equals(pubFromKey)) {
    throw codedError('cert_invalid', 'TLS certificate and private key do not match');
  }
  return createHash('sha256').update(x509.raw).digest('hex');
}

export async function initReceiver({ dir, peerId, now = () => new Date() } = {}) {
  assertValidPrivateDirArg(dir);
  if (!isValidPeerId(peerId)) {
    throw codedError('invalid_argument', 'peer must be an explicit stable Android peer ID');
  }

  let dirExisted = false;
  let existingStat = null;
  try {
    existingStat = lstatSync(dir);
    dirExisted = true;
  } catch (e) {
    if (!e || e.code !== 'ENOENT') {
      throw codedError('unsafe_path', 'cannot inspect target private directory');
    }
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw codedError('unsafe_path', 'target path must be a real directory (symlinks refused)');
    }
    assertOwnedByCurrentUser(existingStat);
    if (readdirSync(dir).length > 0) {
      throw codedError('already_exists', 'refusing to overwrite non-empty private directory');
    }
    chmodSync(dir, 0o700);
  } else {
    const parent = dirname(dir);
    try {
      const pst = lstatSync(parent);
      if (pst.isSymbolicLink() && parent !== '/tmp' && parent !== '/var') {
        throw codedError('unsafe_path', 'parent directory symlink is refused');
      }
    } catch (e) {
      if (e && e.code === 'unsafe_path') throw e;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }

  const finalDirStat = lstatSync(dir);
  if (finalDirStat.isSymbolicLink() || !finalDirStat.isDirectory() || (finalDirStat.mode & 0o777) !== 0o700) {
    throw codedError('unsafe_permissions', 'private directory must have 0700 permissions');
  }

  const nonce = randomBytes(8).toString('hex');
  const tmpKey = join(dir, `.key.${process.pid}.${nonce}.tmp`);
  const tmpCert = join(dir, `.cert.${process.pid}.${nonce}.tmp`);
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const phonePath = join(dir, 'phone.json');
  const metaPath = join(dir, 'receiver.json');
  const created = [];

  try {
    await runOpenSslCertGen(tmpKey, tmpCert);
    chmodSync(tmpKey, 0o600);
    chmodSync(tmpCert, 0o600);

    const keyPem = readSecureRegularFile(tmpKey);
    const certPem = readSecureRegularFile(tmpCert);
    const certSha256 = computeCertSha256AndVerifyKey(certPem, keyPem);

    linkSync(tmpKey, keyPath);
    created.push(keyPath);
    rmSync(tmpKey, { force: true });

    linkSync(tmpCert, certPath);
    created.push(certPath);
    rmSync(tmpCert, { force: true });

    const createdAt = now().toISOString();
    const localToken = randomBytes(32).toString('hex');
    const phoneConfig = {
      host: '127.0.0.1',
      port: RECEIVER_PORT,
      token: localToken,
      apiVersion: API_VERSION,
      pairedAt: createdAt,
      receiverOnly: true,
    };
    writeExclusivePrivateFile(phonePath, JSON.stringify(phoneConfig, null, 2) + '\n');
    created.push(phonePath);

    const meta = {
      version: RECEIVER_META_VERSION,
      peerId,
      certSha256,
      createdAt,
    };
    writeExclusivePrivateFile(metaPath, JSON.stringify(meta, null, 2) + '\n');
    created.push(metaPath);

    return {
      ok: true,
      createdAt,
      port: RECEIVER_PORT,
      apiVersion: API_VERSION,
    };
  } catch (e) {
    for (const p of [tmpKey, tmpCert, ...created]) {
      try {
        rmSync(p, { force: true });
      } catch {
        process.stderr.write('[baoji-receiver] warning: failed to remove partial init file during cleanup\n');
      }
    }
    if (!dirExisted) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        process.stderr.write('[baoji-receiver] warning: failed to remove receiver directory during cleanup\n');
      }
    }
    if (e && e.code && ['already_exists', 'unsafe_path', 'unsafe_permissions', 'openssl_failed', 'cert_invalid'].includes(e.code)) {
      throw e;
    }
    if (e && e.code === 'EEXIST') {
      throw codedError('already_exists', 'refusing to overwrite existing receiver file');
    }
    throw codedError('init_failed', 'receiver initialization failed');
  }
}

export function loadReceiverState(dir) {
  assertValidPrivateDirArg(dir);
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      throw codedError('receiver_uninitialized', 'receiver private directory not found');
    }
    throw codedError('unsafe_path', 'cannot inspect receiver private directory');
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw codedError('unsafe_path', 'receiver path must be a real directory');
  }
  assertOwnedByCurrentUser(dirStat);
  if ((dirStat.mode & 0o777) !== 0o700) {
    throw codedError('unsafe_permissions', 'receiver private directory permissions must be 0700');
  }

  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  const phonePath = join(dir, 'phone.json');
  const metaPath = join(dir, 'receiver.json');
  const cachePath = join(dir, 'cache.json');

  const keyPem = readSecureRegularFile(keyPath);
  const certPem = readSecureRegularFile(certPath);
  const metaRaw = readSecureRegularFile(metaPath);
  readSecureRegularFile(phonePath); // 校验 0600、非符号链接、属主

  // 若 cache.json 已存在，确保它也不是符号链接且权限为 0600
  try {
    const cst = lstatSync(cachePath);
    if (cst.isSymbolicLink() || !cst.isFile()) {
      throw codedError('unsafe_path', 'cache file must be a regular file');
    }
    assertOwnedByCurrentUser(cst);
    if ((cst.mode & 0o777) !== 0o600) {
      throw codedError('unsafe_permissions', 'cache file permissions must be 0600');
    }
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }

  let meta;
  try {
    meta = JSON.parse(metaRaw);
  } catch {
    throw codedError('receiver_invalid', 'receiver metadata is not valid JSON');
  }
  if (
    !isPlainObject(meta) ||
    meta.version !== RECEIVER_META_VERSION ||
    !isValidPeerId(meta.peerId) ||
    typeof meta.certSha256 !== 'string' ||
    !SHA256_LOWER_RE.test(meta.certSha256)
  ) {
    throw codedError('receiver_invalid', 'receiver metadata is invalid');
  }

  const actualCertSha256 = computeCertSha256AndVerifyKey(certPem, keyPem);
  if (!safeHexEqual(actualCertSha256, meta.certSha256)) {
    throw codedError('cert_mismatch', 'TLS certificate fingerprint does not match receiver metadata');
  }

  let paired;
  try {
    paired = loadPairedConfig({ configFile: phonePath });
  } catch {
    throw codedError('receiver_invalid', 'local reader config is invalid');
  }
  if (
    paired.receiverOnly !== true ||
    paired.host !== '127.0.0.1' ||
    paired.port !== RECEIVER_PORT ||
    paired.apiVersion !== API_VERSION ||
    paired.token.length < 32
  ) {
    throw codedError('receiver_invalid', 'local reader config does not match receiver contract');
  }

  return {
    dir,
    keyPem,
    certPem,
    certSha256: actualCertSha256,
    peerId: meta.peerId,
    phonePath,
    cachePath,
  };
}

export async function getPairingString({
  dir,
  statusProvider = createExecTailscaleStatusProvider(),
  interactive = Boolean(process.stdout.isTTY && process.stdin.isTTY),
  now = () => new Date(),
} = {}) {
  if (!interactive) {
    throw codedError('interactive_required', 'pairing command requires an interactive terminal');
  }
  const state = loadReceiverState(dir);
  const status = await statusProvider();
  const selfIp = resolveSelfTailscaleIpv4(status, { nowMs: now().getTime() });
  return `${selfIp}#${state.certSha256}`;
}

// ---------------------------------------------------------------- HTTPS POST /v1/snapshot 处理器

function isAllowedJsonContentType(rawHeader) {
  if (typeof rawHeader !== 'string' || rawHeader.trim().length === 0) return false;
  const parts = rawHeader.split(';').map((p) => p.trim());
  if (parts[0].toLowerCase() !== 'application/json') return false;
  for (const param of parts.slice(1)) {
    if (!param) return false;
    const eq = param.indexOf('=');
    if (eq <= 0) return false;
    const key = param.slice(0, eq).trim().toLowerCase();
    let val = param.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (key === 'charset') {
      const lower = val.toLowerCase();
      if (lower !== 'utf-8' && lower !== 'utf8') return false;
    } else {
      return false;
    }
  }
  return true;
}

function parseContentLengthHeader(rawHeader) {
  if (rawHeader === undefined) return { present: false, value: null };
  if (typeof rawHeader !== 'string' || !/^\d+$/.test(rawHeader.trim())) {
    return { present: true, invalid: true, value: null };
  }
  const n = Number(rawHeader.trim());
  if (!Number.isSafeInteger(n) || n < 0) {
    return { present: true, invalid: true, value: null };
  }
  return { present: true, invalid: false, value: n };
}

function readBoundedBody(req, { maxBytes, timeoutMs }) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('aborted', onAborted);
      req.removeListener('error', onError);
      req.removeListener('close', onClose);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(codedError('body_timeout', 'request body timed out'));
    }, timeoutMs);

    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(codedError('payload_too_large', 'request body exceeds size limit'));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      if (!req.complete) {
        fail(codedError('request_aborted', 'request ended prematurely'));
        return;
      }
      settled = true;
      cleanup();
      resolvePromise(Buffer.concat(chunks).toString('utf8'));
    };

    const onAborted = () => {
      fail(codedError('request_aborted', 'request aborted'));
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(codedError('request_aborted', 'connection closed before body completed'));
      }
    };

    const onError = () => {
      fail(codedError('request_aborted', 'request stream error'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('error', onError);
    req.on('close', onClose);
    req.resume();
  });
}

function sendJson(res, statusCode, bodyObj, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(bodyObj);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload, 'utf8')),
    'cache-control': 'no-store',
    connection: 'close',
    ...extraHeaders,
  });
  res.end(payload);
}

function authErrorToStatus(code) {
  if (
    code === 'tailscale_unavailable' ||
    code === 'tailscale_invalid' ||
    code === 'tailscale_not_running' ||
    code === 'tailscale_self_missing' ||
    code === 'tailscale_self_offline' ||
    code === 'tailscale_self_expired' ||
    code === 'tailscale_self_userid_missing' ||
    code === 'tailscale_no_self_ipv4'
  ) {
    return 503;
  }
  return 403;
}

/**
 * 构建带本地 RSA TLS 证书的 HTTPS 服务器（未调用 listen；生产仅由 startReceiver 绑定到 Tailscale IPv4:18765）。
 */
export function createReceiverServer({
  dir,
  statusProvider = createExecTailscaleStatusProvider(),
  now = () => new Date(),
  logger = (line) => process.stderr.write(`${line}\n`),
  maxBodyBytes = MAX_REQUEST_BODY_BYTES,
  bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS,
} = {}) {
  const initialState = loadReceiverState(dir);
  let activeUpload = false;

  const rejectRequest = (req, res, statusCode, code, extraHeaders = {}) => {
    logger(`[baoji-receiver] rejected (${code})`);
    sendJson(res, statusCode, { error: code }, extraHeaders);
    // 未读 body 直接拒访时，等响应刷出后关闭连接避免对端滞留
    res.once('finish', () => {
      if (req.socket && !req.socket.destroyed) {
        req.socket.destroy();
      }
    });
  };

  const server = https.createServer(
    {
      key: initialState.keyPem,
      cert: initialState.certPem,
      minVersion: 'TLSv1.2',
    },
    async (req, res) => {
      // 鉴权完成前暂停读取请求体，绝不缓冲未授权请求数据
      req.pause();

      if (!req.socket || req.socket.encrypted !== true) {
        rejectRequest(req, res, 403, 'tls_required');
        return;
      }
      if (req.method !== 'POST') {
        rejectRequest(req, res, 405, 'method_not_allowed', { allow: 'POST' });
        return;
      }
      if (req.url !== RECEIVER_PATH) {
        rejectRequest(req, res, 404, 'not_found');
        return;
      }

      // 仅信任实际 TCP socket.remoteAddress，忽略一切 X-Forwarded-For / Forwarded / X-Real-IP 头
      const rawRemote = req.socket.remoteAddress;
      const remoteIp = normalizeSocketAddress(rawRemote);
      if (!isValidTailscaleIpv4(remoteIp)) {
        rejectRequest(req, res, 403, 'unauthorized_peer');
        return;
      }

      // 读 body 前第 1 次鉴权与状态复核（失败立即关闭，不读请求体）
      let liveState;
      try {
        liveState = loadReceiverState(dir);
        if (
          liveState.peerId !== initialState.peerId ||
          !safeHexEqual(liveState.certSha256, initialState.certSha256)
        ) {
          rejectRequest(req, res, 503, 'receiver_state_changed');
          return;
        }
      } catch {
        rejectRequest(req, res, 503, 'receiver_unavailable');
        return;
      }

      try {
        const statusBeforeBody = await statusProvider();
        authorizePeerRequest(statusBeforeBody, {
          expectedPeerId: liveState.peerId,
          remoteAddress: remoteIp,
          nowMs: now().getTime(),
        });
      } catch (e) {
        const code = e?.code || 'unauthorized_peer';
        rejectRequest(req, res, authErrorToStatus(code), code);
        return;
      }

      if (!isAllowedJsonContentType(req.headers['content-type'])) {
        rejectRequest(req, res, 415, 'unsupported_media_type');
        return;
      }
      const enc = req.headers['content-encoding'];
      if (enc !== undefined && String(enc).trim().toLowerCase() !== 'identity') {
        rejectRequest(req, res, 415, 'unsupported_content_encoding');
        return;
      }
      const cl = parseContentLengthHeader(req.headers['content-length']);
      if (cl.invalid) {
        rejectRequest(req, res, 400, 'invalid_content_length');
        return;
      }
      if (cl.present && cl.value > maxBodyBytes) {
        rejectRequest(req, res, 413, 'payload_too_large');
        return;
      }

      if (activeUpload) {
        rejectRequest(req, res, 429, 'busy');
        return;
      }
      if (req.headers.expect !== undefined) {
        if (String(req.headers.expect).trim().toLowerCase() !== '100-continue') {
          rejectRequest(req, res, 417, 'expectation_failed');
          return;
        }
        res.writeContinue();
      }
      activeUpload = true;

      try {
        let rawBody;
        try {
          rawBody = await readBoundedBody(req, {
            maxBytes: maxBodyBytes,
            timeoutMs: bodyTimeoutMs,
          });
        } catch (e) {
          const code = e?.code || 'bad_request';
          if (code === 'payload_too_large') {
            rejectRequest(req, res, 413, 'payload_too_large');
          } else if (code === 'body_timeout') {
            rejectRequest(req, res, 408, 'request_timeout');
          } else {
            logger('[baoji-receiver] rejected (request_aborted)');
            if (!res.writableEnded && !res.destroyed) {
              res.destroy();
            }
          }
          return;
        }

        if (cl.present && Buffer.byteLength(rawBody, 'utf8') !== cl.value) {
          rejectRequest(req, res, 400, 'content_length_mismatch');
          return;
        }

        let parsed;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          rejectRequest(req, res, 400, 'invalid_json');
          return;
        }

        // 复用 home.mjs 严格校验固定形态与数量（失败不触碰缓存）
        try {
          validatePushedSnapshot(parsed, {
            sessionLimit: DEFAULT_SESSION_LIMIT,
            summaryWeeks: DEFAULT_SUMMARY_WEEKS,
          });
        } catch (e) {
          const code = e?.code === 'incompatible_api' ? 'incompatible_api' : 'invalid_snapshot';
          rejectRequest(req, res, 400, code);
          return;
        }

        // 落盘前第 2 次鉴权与配置复核（防止传输期间对端离线/过期或本机配置撤销）
        let commitState;
        try {
          commitState = loadReceiverState(dir);
          if (
            commitState.peerId !== initialState.peerId ||
            !safeHexEqual(commitState.certSha256, initialState.certSha256)
          ) {
            rejectRequest(req, res, 503, 'receiver_state_changed');
            return;
          }
        } catch {
          rejectRequest(req, res, 503, 'receiver_unavailable');
          return;
        }

        try {
          const statusBeforeCommit = await statusProvider();
          authorizePeerRequest(statusBeforeCommit, {
            expectedPeerId: commitState.peerId,
            remoteAddress: remoteIp,
            nowMs: now().getTime(),
          });
        } catch (e) {
          const code = e?.code || 'unauthorized_peer';
          rejectRequest(req, res, authErrorToStatus(code), code);
          return;
        }

        // 复用 home.mjs 原子 0600 落盘；只有落盘完全成功后才回 200 ACK
        let receipt;
        try {
          receipt = storePushedSnapshot({
            configFile: commitState.phonePath,
            cacheFile: commitState.cachePath,
            payload: parsed,
            sessionLimit: DEFAULT_SESSION_LIMIT,
            summaryWeeks: DEFAULT_SUMMARY_WEEKS,
            now,
          });
        } catch {
          rejectRequest(req, res, 500, 'commit_failed');
          return;
        }

        logger(`[baoji-receiver] snapshot accepted (sessions=${receipt.sessionCount})`);
        sendJson(res, 200, {
          ok: true,
          syncedAt: receipt.syncedAt,
          sessionCount: receipt.sessionCount,
        });
      } finally {
        activeUpload = false;
      }
    },
  );

  server.on('checkContinue', (req, res) => {
    server.emit('request', req, res);
  });

  server.requestTimeout = Math.max(bodyTimeoutMs + 5_000, 20_000);
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 1_000;
  server.maxHeadersCount = 64;

  return server;
}

/**
 * 生产启动入口：仅绑定 Tailscale Self CGNAT IPv4 + 固定端口 18765，无任何用户可传监听地址或绕过开关。
 */
export async function startReceiver({
  dir,
  statusProvider = createExecTailscaleStatusProvider(),
  now = () => new Date(),
  logger = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  const status = await statusProvider();
  const bindIp = resolveSelfTailscaleIpv4(status, { nowMs: now().getTime() });
  const server = createReceiverServer({ dir, statusProvider, now, logger });

  await new Promise((resolvePromise, reject) => {
    const onErr = () => {
      reject(codedError('listen_failed', 'failed to bind Tailscale HTTPS receiver port'));
    };
    server.once('error', onErr);
    server.listen({ host: bindIp, port: RECEIVER_PORT, exclusive: true }, () => {
      server.removeListener('error', onErr);
      resolvePromise();
    });
  });

  logger(`[baoji-receiver] listening on https (port ${RECEIVER_PORT})`);

  return {
    server,
    port: RECEIVER_PORT,
    close() {
      return new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}

// ---------------------------------------------------------------- 严格 CLI（无测试绕过、无监听地址覆盖）

function parseStrictArgs(argv, allowedKeys) {
  const allowed = new Set(allowedKeys);
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--') || arg === '--') {
      throw codedError('invalid_argument', 'unexpected positional argument');
    }
    const eq = arg.indexOf('=');
    let key;
    let val;
    if (eq > 2) {
      key = arg.slice(2, eq);
      val = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw codedError('invalid_argument', `missing value for --${key}`);
      }
      val = next;
      i++;
    }
    if (!allowed.has(key)) {
      throw codedError('invalid_argument', `unsupported option --${key}`);
    }
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      throw codedError('invalid_argument', `duplicate option --${key}`);
    }
    if (val.length === 0) {
      throw codedError('invalid_argument', `empty value for --${key}`);
    }
    out[key] = val;
  }
  return out;
}

function usageText() {
  return [
    'LeanLift Optional Private Home Receiver (Tailscale HTTPS, POST-Only)',
    '',
    'Usage:',
    '  node tools/mcp-bridge/receiver.mjs init    --dir <abs-private-dir> --peer <android-peer-id>',
    '  node tools/mcp-bridge/receiver.mjs pairing --dir <abs-private-dir>',
    '  node tools/mcp-bridge/receiver.mjs serve   --dir <abs-private-dir>',
    '',
    'Notes:',
    '  - Binds only to local Tailscale Self CGNAT IPv4 (100.64.0.0/10) on HTTPS port 18765.',
    '  - Accepts POST /v1/snapshot only from the configured online Android peer under same UserID.',
    '  - pairing prints "<TailscaleIPv4>#<sha256>" in an interactive terminal only.',
    '  - Read-only MCP queries use: node tools/mcp-bridge/home.mjs serve --config <dir>/phone.json --cache <dir>/cache.json',
    '',
  ].join('\n');
}

const SAFE_ERROR_MESSAGES = {
  invalid_argument: 'invalid command arguments',
  unknown_command: 'unknown subcommand',
  already_exists: 'target private directory or receiver file already exists (overwrite refused)',
  unsafe_path: 'unsafe private storage path (symlinks and non-regular files are refused)',
  unsafe_permissions: 'unsafe private storage permissions (dir must be 0700, files must be 0600)',
  openssl_failed: 'openssl certificate generation failed',
  cert_invalid: 'TLS certificate or private key is invalid',
  cert_mismatch: 'TLS certificate fingerprint does not match receiver metadata',
  receiver_uninitialized: 'receiver directory is not initialized',
  receiver_invalid: 'receiver configuration or metadata is invalid',
  interactive_required: 'pairing command must be run in an interactive terminal',
  tailscale_unavailable: 'tailscale status command failed',
  tailscale_invalid: 'tailscale status output is invalid',
  tailscale_not_running: 'tailscale backend is not Running',
  tailscale_self_missing: 'tailscale Self node is unavailable',
  tailscale_self_offline: 'tailscale Self node is offline',
  tailscale_self_expired: 'tailscale Self node key is expired',
  tailscale_self_userid_missing: 'tailscale Self UserID is missing',
  tailscale_no_self_ipv4: 'tailscale Self has no valid CGNAT IPv4',
  listen_failed: 'failed to bind Tailscale HTTPS port 18765',
  init_failed: 'receiver initialization failed',
};

function safeCliErrorMessage(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  return SAFE_ERROR_MESSAGES[code] || 'receiver operation failed';
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);

  switch (cmd) {
    case 'init': {
      const a = parseStrictArgs(rest, ['dir', 'peer']);
      if (!a.dir || !a.peer) {
        throw codedError('invalid_argument', 'init requires --dir and --peer');
      }
      await initReceiver({ dir: a.dir, peerId: a.peer });
      process.stdout.write(
        `[baoji-receiver] initialized (port ${RECEIVER_PORT}; run "pairing" in an interactive terminal to view pairing string)\n`,
      );
      break;
    }

    case 'pairing': {
      const a = parseStrictArgs(rest, ['dir']);
      if (!a.dir) {
        throw codedError('invalid_argument', 'pairing requires --dir');
      }
      const pairing = await getPairingString({
        dir: a.dir,
        statusProvider: createExecTailscaleStatusProvider(),
        interactive: Boolean(process.stdout.isTTY && process.stdin.isTTY),
      });
      process.stdout.write(`${pairing}\n`);
      break;
    }

    case 'serve': {
      const a = parseStrictArgs(rest, ['dir']);
      if (!a.dir) {
        throw codedError('invalid_argument', 'serve requires --dir');
      }
      const handle = await startReceiver({
        dir: a.dir,
        statusProvider: createExecTailscaleStatusProvider(),
      });
      let closing = false;
      const shutdown = () => {
        if (closing) return;
        closing = true;
        process.stderr.write('[baoji-receiver] stopping\n');
        void handle.close().then(() => {
          process.exit(0);
        });
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      break;
    }

    case 'help':
    case '--help':
    case '-h':
    case undefined:
      process.stdout.write(usageText());
      break;

    default:
      throw codedError('unknown_command', 'unknown subcommand');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    process.stderr.write(`[baoji-receiver] error: ${safeCliErrorMessage(err)}\n`);
    process.exit(1);
  });
}
