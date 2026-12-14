import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data' show BytesBuilder;
import 'dart:ui' show AppLifecycleState;

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../l10n/lang.dart';
import 'local_bridge.dart';

/// 家庭私有同步目标（公开配对信息：Tailscale IPv4 + 家庭端叶证书 SHA-256 指纹）。
///
/// 不含任何密钥：IP 与证书摘要均为公开信息，用于严格锁定唯一私有目标并防中间人。
@immutable
class HomeSyncTarget {
  const HomeSyncTarget({
    required this.ip,
    required this.certSha256,
  });

  /// 规范十进制点分 Tailscale CGNAT IPv4（仅允许 100.64.0.0/10）。
  final String ip;

  /// 家庭端 TLS 叶证书 DER 字节的 64 位小写十六进制 SHA-256 摘要。
  final String certSha256;

  /// 公开配对文本：`IP#64位小写hex`。
  String get pairingText => '$ip#$certSha256';

  /// 紧凑摘要展示（首 8 + 尾 8），便于卡片扫读；确认弹窗仍展示完整 64 位。
  String get shortFingerprint =>
      '${certSha256.substring(0, 8)}…${certSha256.substring(56)}';

  /// 固定私有同步端点（不可改成任意 URL 或其他端口）。
  String get endpointDisplay =>
      'https://$ip:${HomeSyncService.wirePort}${HomeSyncService.wirePath}';

  static final RegExp _canonicalOctet = RegExp(r'^(?:0|[1-9][0-9]{0,2})$');
  static final RegExp _lowerSha256Hex = RegExp(r'^[0-9a-f]{64}$');

  /// 校验是否为单个规范 IPv4 且位于 Tailscale CGNAT 段（100.64.0.0/10）。
  ///
  /// 拒绝域名、URL、端口、CIDR、IPv6、前导零（如 100.064.0.1）、空白符、
  /// 回环、局域网 RFC1918 及公网地址。
  static bool isValidTailscaleIpv4(String ip) {
    final parts = ip.split('.');
    if (parts.length != 4) return false;
    final octets = <int>[];
    for (final p in parts) {
      if (!_canonicalOctet.hasMatch(p)) return false;
      final v = int.tryParse(p);
      if (v == null || v < 0 || v > 255) return false;
      octets.add(v);
    }
    if (octets[0] != 100 || octets[1] < 64 || octets[1] > 127) return false;
    final canonical = '${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}';
    if (canonical != ip) return false;
    final parsed = InternetAddress.tryParse(ip);
    return parsed != null &&
        parsed.type == InternetAddressType.IPv4 &&
        parsed.address == ip;
  }

  /// 校验是否为 64 位小写十六进制 SHA-256 指纹。
  static bool isValidCertFingerprint(String hex) =>
      _lowerSha256Hex.hasMatch(hex);

  /// 解析并严格校验 `IP#64位小写hex`；不合法时返回 null。
  static HomeSyncTarget? tryParse(String raw) => parseWithReason(raw).target;

  /// 解析公开配对文本并给出具体错误原因（供表单校验提示）。
  static HomeSyncParseResult parseWithReason(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) {
      return const HomeSyncParseResult.error(HomeSyncParseError.empty);
    }
    final parts = trimmed.split('#');
    if (parts.length != 2) {
      return const HomeSyncParseResult.error(
        HomeSyncParseError.missingSeparator,
      );
    }
    final ip = parts[0];
    final fp = parts[1];
    if (!isValidTailscaleIpv4(ip)) {
      return const HomeSyncParseResult.error(HomeSyncParseError.invalidIp);
    }
    if (!isValidCertFingerprint(fp)) {
      return const HomeSyncParseResult.error(
        HomeSyncParseError.invalidFingerprint,
      );
    }
    return HomeSyncParseResult.ok(HomeSyncTarget(ip: ip, certSha256: fp));
  }

  @override
  bool operator ==(Object other) =>
      other is HomeSyncTarget &&
      other.ip == ip &&
      other.certSha256 == certSha256;

  @override
  int get hashCode => Object.hash(ip, certSha256);
}

enum HomeSyncParseError {
  empty,
  missingSeparator,
  invalidIp,
  invalidFingerprint,
}

@immutable
class HomeSyncParseResult {
  const HomeSyncParseResult.ok(HomeSyncTarget this.target) : error = null;
  const HomeSyncParseResult.error(HomeSyncParseError this.error)
      : target = null;

  final HomeSyncTarget? target;
  final HomeSyncParseError? error;

  bool get isValid => target != null;

  String? get localizedError {
    return switch (error) {
      null => null,
      HomeSyncParseError.empty =>
        tx('请先粘贴家用配对文本（IP#64位小写SHA-256）',
            en: 'Paste your home pairing text (IP#64-char lowercase SHA-256)'),
      HomeSyncParseError.missingSeparator =>
        tx('格式应为「Tailscale IP#64位小写SHA-256」，中间用一个 # 分隔',
            en: 'Use format "Tailscale IP#64-char lowercase SHA-256" separated by a single #'),
      HomeSyncParseError.invalidIp =>
        tx('地址无效：只接受单个标准 Tailscale IPv4（100.64.0.0/10），不支持域名、网址、端口或前导零',
            en: 'Invalid address: only a single canonical Tailscale IPv4 (100.64.0.0/10) is allowed — no domains, URLs, ports, or leading zeros'),
      HomeSyncParseError.invalidFingerprint =>
        tx('证书指纹无效：必须是 64 位小写十六进制 SHA-256（不含冒号或空格）',
            en: 'Invalid fingerprint: must be 64 lowercase hex characters (no colons or spaces)'),
    };
  }
}

/// 家庭端 200 ACK 回执（只有收到并校验通过后才记录和展示成功）。
@immutable
class HomeSyncReceipt {
  const HomeSyncReceipt({
    required this.syncedAt,
    required this.syncedAtIso,
    required this.sessionCount,
  });

  final DateTime syncedAt;
  final String syncedAtIso;
  final int sessionCount;

  @override
  bool operator ==(Object other) =>
      other is HomeSyncReceipt &&
      other.syncedAtIso == syncedAtIso &&
      other.sessionCount == sessionCount;

  @override
  int get hashCode => Object.hash(syncedAtIso, sessionCount);
}

/// 网卡地址只读视图（用于严格挑选 `tun*` 隧道网卡，同时方便单测注入）。
@immutable
class HomeSyncInterface {
  const HomeSyncInterface({
    required this.name,
    required this.addresses,
  });

  final String name;
  final List<InternetAddress> addresses;
}

enum HomeSyncStatus { idle, syncing, succeeded, failed }

enum HomeSyncErrorCode {
  notConfigured,
  invalidConfig,
  noTailscaleTunnel,
  proxyForbidden,
  pinMismatch,
  tlsHandshake,
  timeout,
  networkUnreachable,
  redirectBlocked,
  httpStatus,
  responseTooLarge,
  invalidAck,
  countMismatch,
  cancelled,
  unexpected,
}

class HomeSyncException implements Exception {
  const HomeSyncException(this.code, {this.httpStatus});

  final HomeSyncErrorCode code;
  final int? httpStatus;
}

/// 严格挑选本机活跃 VPN 隧道网卡（`tun*`）上的 Tailscale IPv4 地址。
///
/// 刻意拒绝 `wlan*`、`rmnet*`、`eth*`、`utun*` 等非 `tun*` 网卡（即使运营商
/// 蜂窝网使用同段 CGNAT 地址也不会误选）；找不到时返回 null（默认关闭失败）。
InternetAddress? selectTailscaleSourceAddress(
  List<HomeSyncInterface> interfaces,
) {
  for (final iface in interfaces) {
    if (!iface.name.startsWith('tun')) continue;
    for (final addr in iface.addresses) {
      if (addr.type != InternetAddressType.IPv4) continue;
      if (addr.isLoopback || addr.isLinkLocal || addr.isMulticast) continue;
      if (HomeSyncTarget.isValidTailscaleIpv4(addr.address)) {
        return addr;
      }
    }
  }
  return null;
}

/// 证书钉扎核验：同时校验精确主机、精确端口与叶证书 DER 的 SHA-256 指纹。
bool verifyPinnedDerBytes({
  required List<int> derBytes,
  required String host,
  required int port,
  required String expectedHost,
  required int expectedPort,
  required String expectedFingerprint,
}) {
  if (derBytes.isEmpty) return false;
  if (host != expectedHost || port != expectedPort) return false;
  if (!HomeSyncTarget.isValidTailscaleIpv4(expectedHost)) return false;
  if (!HomeSyncTarget.isValidCertFingerprint(expectedFingerprint)) return false;
  final actual = sha256.convert(derBytes).toString();
  return _constantTimeHexEquals(actual, expectedFingerprint);
}

bool _constantTimeHexEquals(String a, String b) {
  if (a.length != 64 || b.length != 64) return false;
  var diff = 0;
  for (var i = 0; i < 64; i++) {
    diff |= a.codeUnitAt(i) ^ b.codeUnitAt(i);
  }
  return diff == 0;
}

final RegExp _isoUtcPattern = RegExp(
  r'^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|\+00:00)$',
);

/// 严格解析 ISO-8601 UTC 时间戳（必须显式为 `Z` 或 `+00:00`，且禁止无效日期进位）。
DateTime? parseIsoUtcTimestamp(String raw) {
  final m = _isoUtcPattern.firstMatch(raw);
  if (m == null) return null;
  final year = int.parse(m.group(1)!);
  final month = int.parse(m.group(2)!);
  final day = int.parse(m.group(3)!);
  final hour = int.parse(m.group(4)!);
  final minute = int.parse(m.group(5)!);
  final second = int.parse(m.group(6)!);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  final dt = DateTime.tryParse(raw);
  if (dt == null || !dt.isUtc) return null;
  if (dt.year != year ||
      dt.month != month ||
      dt.day != day ||
      dt.hour != hour ||
      dt.minute != minute ||
      dt.second != second) {
    return null;
  }
  return dt;
}

/// 校验并解析 200 ACK 响应体：`{ok:true, syncedAt:ISO UTC, sessionCount:n}`。
HomeSyncReceipt parseHomeSyncAck(
  String rawBody, {
  required int expectedSessionCount,
}) {
  final Object? decoded;
  try {
    decoded = jsonDecode(rawBody);
  } on FormatException {
    throw const HomeSyncException(HomeSyncErrorCode.invalidAck);
  }
  if (decoded is! Map) {
    throw const HomeSyncException(HomeSyncErrorCode.invalidAck);
  }
  final ok = decoded['ok'];
  if (ok is! bool || !ok) {
    throw const HomeSyncException(HomeSyncErrorCode.invalidAck);
  }
  final syncedAtRaw = decoded['syncedAt'];
  if (syncedAtRaw is! String) {
    throw const HomeSyncException(HomeSyncErrorCode.invalidAck);
  }
  final parsedAt = parseIsoUtcTimestamp(syncedAtRaw);
  if (parsedAt == null) {
    throw const HomeSyncException(HomeSyncErrorCode.invalidAck);
  }
  final sessionCount = decoded['sessionCount'];
  if (sessionCount is! int || sessionCount != expectedSessionCount) {
    throw const HomeSyncException(HomeSyncErrorCode.countMismatch);
  }
  return HomeSyncReceipt(
    syncedAt: parsedAt,
    syncedAtIso: syncedAtRaw,
    sessionCount: sessionCount,
  );
}

/// 限额读取响应字节（同时拦截超限 `Content-Length` 与 chunked 流）。
Future<Uint8List> readCappedResponseBytes(
  Stream<List<int>> stream, {
  required int maxBytes,
  int? contentLength,
}) async {
  if (contentLength != null && contentLength > maxBytes) {
    throw const HomeSyncException(HomeSyncErrorCode.responseTooLarge);
  }
  final buf = BytesBuilder(copy: false);
  await for (final chunk in stream) {
    if (buf.length + chunk.length > maxBytes) {
      buf.clear();
      throw const HomeSyncException(HomeSyncErrorCode.responseTooLarge);
    }
    buf.add(chunk);
  }
  return buf.takeBytes();
}

/// 回执时间格式化（本地绝对日期时间，避免「昨天/刚刚」歧义）。
String formatHomeSyncReceiptTime(DateTime utc) {
  final local = utc.toLocal();
  final y = local.year.toString().padLeft(4, '0');
  final mo = local.month.toString().padLeft(2, '0');
  final d = local.day.toString().padLeft(2, '0');
  final h = local.hour.toString().padLeft(2, '0');
  final mi = local.minute.toString().padLeft(2, '0');
  return '$y-$mo-$d $h:$mi';
}

/// 私有同步传输抽象（生产走 [DefaultHomeSyncTransport]，单测注入内存桩）。
abstract class HomeSyncTransport {
  Future<HomeSyncReceipt> send({
    required HomeSyncTarget target,
    required Uint8List payloadBytes,
    required int expectedSessionCount,
    required InternetAddress sourceAddress,
    required Duration timeout,
    required bool Function() isCancelled,
    required void Function(void Function() cancel) registerCanceller,
  });
}

/// 真实私有传输层：
/// - 固定 `https://<Tailscale IP>:18765/v1/snapshot` `POST`
/// - 禁止重定向、禁止代理（`DIRECT`）
/// - 空 `SecurityContext(withTrustedRoots: false)`：绝不信任任何系统 CA
/// - `connectionFactory` 先以 `Socket.startConnect(sourceAddress: ...)` 绑定
///   已选中的 `tun*` Tailscale 源 IPv4，再显式 `SecureSocket.secure(...)` 完成
///   TLS 握手并在握手后复核 `peerCertificate.der`；未通过前绝不交给 HTTP 写数据
class DefaultHomeSyncTransport implements HomeSyncTransport {
  const DefaultHomeSyncTransport();

  @override
  Future<HomeSyncReceipt> send({
    required HomeSyncTarget target,
    required Uint8List payloadBytes,
    required int expectedSessionCount,
    required InternetAddress sourceAddress,
    required Duration timeout,
    required bool Function() isCancelled,
    required void Function(void Function() cancel) registerCanceller,
  }) async {
    if (isCancelled()) {
      throw const HomeSyncException(HomeSyncErrorCode.cancelled);
    }
    if (!HomeSyncTarget.isValidTailscaleIpv4(target.ip) ||
        !HomeSyncTarget.isValidCertFingerprint(target.certSha256) ||
        sourceAddress.type != InternetAddressType.IPv4 ||
        !HomeSyncTarget.isValidTailscaleIpv4(sourceAddress.address)) {
      throw const HomeSyncException(HomeSyncErrorCode.invalidConfig);
    }

    final uri = Uri(
      scheme: 'https',
      host: target.ip,
      port: HomeSyncService.wirePort,
      path: HomeSyncService.wirePath,
    );

    final emptyContext = SecurityContext(withTrustedRoots: false);
    final client = HttpClient(context: emptyContext);
    client.findProxy = (_) => 'DIRECT';
    client.connectionTimeout = timeout;
    client.idleTimeout = const Duration(seconds: 5);
    client.autoUncompress = false;

    var pinVerified = false;
    var pinRejected = false;
    var closed = false;
    ConnectionTask<Socket>? pendingTask;

    void abortClient() {
      if (closed) return;
      closed = true;
      pendingTask?.cancel();
      pendingTask = null;
      client.close(force: true);
    }

    registerCanceller(abortClient);

    client.connectionFactory =
        (Uri url, String? proxyHost, int? proxyPort) async {
      if (isCancelled() || closed) {
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }
      if (proxyHost != null || proxyPort != null) {
        throw const HomeSyncException(HomeSyncErrorCode.proxyForbidden);
      }
      if (url.scheme != 'https' ||
          url.host != target.ip ||
          url.port != HomeSyncService.wirePort) {
        throw const HomeSyncException(HomeSyncErrorCode.invalidConfig);
      }

      // Dart HttpClient 在设置 connectionFactory 后不会自动升级 TLS，
      // 必须先绑定 tun* 源地址建 TCP，再显式 SecureSocket.secure 握手并钉扎。
      final tcpTask = await Socket.startConnect(
        InternetAddress(target.ip),
        HomeSyncService.wirePort,
        sourceAddress: sourceAddress,
      );
      if (isCancelled() || closed) {
        tcpTask.cancel();
        unawaited(
          tcpTask.socket.then(
            (s) {
              try {
                s.destroy();
              } catch (_) {}
            },
            onError: (Object _) {},
          ),
        );
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }

      var taskCancelled = false;
      Socket? activeRawSocket;
      SecureSocket? activeSecureSocket;

      void destroyRaw() {
        final raw = activeRawSocket;
        activeRawSocket = null;
        if (raw != null) {
          try {
            raw.destroy();
          } catch (_) {}
        }
      }

      void destroySecure() {
        final sec = activeSecureSocket;
        activeSecureSocket = null;
        if (sec != null) {
          try {
            sec.destroy();
          } catch (_) {}
        }
      }

      void cancelTask() {
        if (taskCancelled) return;
        taskCancelled = true;
        tcpTask.cancel();
        destroyRaw();
        destroySecure();
      }

      Future<Socket> establishSecure() async {
        Socket rawSocket;
        try {
          rawSocket = await tcpTask.socket;
        } catch (_) {
          if (taskCancelled || isCancelled() || closed) {
            throw const HomeSyncException(HomeSyncErrorCode.cancelled);
          }
          rethrow;
        }
        if (taskCancelled || isCancelled() || closed) {
          try {
            rawSocket.destroy();
          } catch (_) {}
          throw const HomeSyncException(HomeSyncErrorCode.cancelled);
        }
        activeRawSocket = rawSocket;

        SecureSocket secureSocket;
        try {
          secureSocket = await SecureSocket.secure(
            rawSocket,
            host: target.ip,
            context: emptyContext,
            onBadCertificate: (X509Certificate cert) {
              if (taskCancelled || isCancelled() || closed) {
                pinRejected = true;
                return false;
              }
              final ok = verifyPinnedDerBytes(
                derBytes: cert.der,
                host: url.host,
                port: url.port,
                expectedHost: target.ip,
                expectedPort: HomeSyncService.wirePort,
                expectedFingerprint: target.certSha256,
              );
              if (ok) {
                pinVerified = true;
                return true;
              }
              pinRejected = true;
              return false;
            },
          );
        } catch (_) {
          activeRawSocket = null;
          try {
            rawSocket.destroy();
          } catch (_) {}
          if (taskCancelled || isCancelled() || closed) {
            throw const HomeSyncException(HomeSyncErrorCode.cancelled);
          }
          rethrow;
        }
        activeRawSocket = null;

        if (taskCancelled || isCancelled() || closed) {
          try {
            secureSocket.destroy();
          } catch (_) {}
          throw const HomeSyncException(HomeSyncErrorCode.cancelled);
        }

        // 握手完成后再次核验真实对端叶证书 DER 指纹；缺席或不匹配一律销毁并拒绝。
        final peer = secureSocket.peerCertificate;
        final peerOk = peer != null &&
            verifyPinnedDerBytes(
              derBytes: peer.der,
              host: url.host,
              port: url.port,
              expectedHost: target.ip,
              expectedPort: HomeSyncService.wirePort,
              expectedFingerprint: target.certSha256,
            );
        if (!peerOk || !pinVerified || pinRejected) {
          pinRejected = true;
          pinVerified = false;
          try {
            secureSocket.destroy();
          } catch (_) {}
          throw const HomeSyncException(HomeSyncErrorCode.pinMismatch);
        }

        activeSecureSocket = secureSocket;
        return secureSocket;
      }

      final secureTask = ConnectionTask.fromSocket<Socket>(
        establishSecure(),
        cancelTask,
      );
      pendingTask = secureTask;
      return secureTask;
    };

    try {
      return await _executeRequest(
        client: client,
        uri: uri,
        payloadBytes: payloadBytes,
        expectedSessionCount: expectedSessionCount,
        isCancelled: isCancelled,
        isPinVerified: () => pinVerified,
        isPinRejected: () => pinRejected,
      ).timeout(timeout, onTimeout: () {
        abortClient();
        throw const HomeSyncException(HomeSyncErrorCode.timeout);
      });
    } on HomeSyncException {
      rethrow;
    } on TimeoutException {
      abortClient();
      throw const HomeSyncException(HomeSyncErrorCode.timeout);
    } on HandshakeException {
      if (isCancelled()) {
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }
      throw HomeSyncException(
        pinRejected
            ? HomeSyncErrorCode.pinMismatch
            : HomeSyncErrorCode.tlsHandshake,
      );
    } on TlsException {
      if (isCancelled()) {
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }
      throw HomeSyncException(
        pinRejected
            ? HomeSyncErrorCode.pinMismatch
            : HomeSyncErrorCode.tlsHandshake,
      );
    } on SocketException {
      if (isCancelled()) {
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }
      throw const HomeSyncException(HomeSyncErrorCode.networkUnreachable);
    } on HttpException {
      if (isCancelled()) {
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }
      throw const HomeSyncException(HomeSyncErrorCode.networkUnreachable);
    } on FormatException {
      throw const HomeSyncException(HomeSyncErrorCode.invalidAck);
    } catch (_) {
      if (isCancelled()) {
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }
      throw const HomeSyncException(HomeSyncErrorCode.unexpected);
    } finally {
      abortClient();
    }
  }

  Future<HomeSyncReceipt> _executeRequest({
    required HttpClient client,
    required Uri uri,
    required Uint8List payloadBytes,
    required int expectedSessionCount,
    required bool Function() isCancelled,
    required bool Function() isPinVerified,
    required bool Function() isPinRejected,
  }) async {
    // postUrl 在返回 HttpClientRequest 前已完成 TCP 建连与 TLS 握手（含钉扎回调）。
    final request = await client.postUrl(uri);
    if (isCancelled()) {
      request.abort();
      throw const HomeSyncException(HomeSyncErrorCode.cancelled);
    }
    // 双重闸门：证书钉扎未明确通过前绝不写入任何请求头或业务数据。
    if (!isPinVerified() || isPinRejected()) {
      request.abort();
      throw const HomeSyncException(HomeSyncErrorCode.pinMismatch);
    }
    request.followRedirects = false;
    request.maxRedirects = 0;
    request.persistentConnection = false;
    request.headers.contentType =
        ContentType('application', 'json', charset: 'utf-8');
    request.headers.set(HttpHeaders.acceptEncodingHeader, 'identity');
    request.contentLength = payloadBytes.length;
    request.add(payloadBytes);

    final response = await request.close();
    if (isCancelled()) {
      throw const HomeSyncException(HomeSyncErrorCode.cancelled);
    }
    final status = response.statusCode;
    if (status >= 300 && status < 400) {
      throw const HomeSyncException(HomeSyncErrorCode.redirectBlocked);
    }
    if (status != HttpStatus.ok) {
      throw HomeSyncException(
        HomeSyncErrorCode.httpStatus,
        httpStatus: status,
      );
    }
    final bytes = await readCappedResponseBytes(
      response,
      maxBytes: HomeSyncService.maxResponseBytes,
      contentLength: response.contentLength,
    );
    if (isCancelled()) {
      throw const HomeSyncException(HomeSyncErrorCode.cancelled);
    }
    final text = utf8.decode(bytes);
    return parseHomeSyncAck(text, expectedSessionCount: expectedSessionCount);
  }
}

/// 手机端可选家用私有同步服务（仅手动单次发送，独立于局域网 HTTP 监听桥）。
///
/// 安全边界：
/// - 永不在手机端开监听端口，不访问公网或代理，不自动后台上传；
/// - 仅存公开目标（Tailscale IPv4 + 叶证书 SHA-256 指纹）与上次确认回执，无密钥；
/// - 严格绑定活跃 `tun*` 隧道网卡上的 Tailscale IPv4，缺席即拒绝；
/// - 固定 `https://<IP>:18765/v1/snapshot`，空根证书库 + 严格叶证书钉扎；
/// - 配置变更或断开立即取消并忽略过时回调；仅 200 匹配回执才能显示成功。
class HomeSyncService extends ChangeNotifier {
  HomeSyncService({
    required this.prefs,
    required this.snapshotBuilder,
    Future<List<HomeSyncInterface>> Function()? interfaceProbe,
    HomeSyncTransport? transport,
    this.timeout = defaultTimeout,
  })  : _interfaceProbe = interfaceProbe ?? defaultInterfaceProbe,
        _transport = transport ?? const DefaultHomeSyncTransport() {
    _loadFromPrefs();
  }

  /// 固定私有接收端口与路径。
  static const int wirePort = 18765;
  static const String wirePath = '/v1/snapshot';

  /// 单次同步有界超时与响应体上限（字节）。
  static const Duration defaultTimeout = Duration(seconds: 15);
  static const int maxResponseBytes = 8192;

  static const String targetIpKey = 'home_sync_target_ip_v1';
  static const String certSha256Key = 'home_sync_cert_sha256_v1';
  static const String reminderEnabledKey = 'home_sync_reminder_enabled_v1';
  static const String lastSyncedAtKey = 'home_sync_last_synced_at_v1';
  static const String lastSessionCountKey = 'home_sync_last_session_count_v1';

  /// 按 `LocalBridgeService` 实例弱绑定，免改容器且保证各测试隔离不串味。
  static final Expando<HomeSyncService> _byBridge = Expando<HomeSyncService>();

  static HomeSyncService forBridge(LocalBridgeService bridge) {
    return _byBridge[bridge] ??= HomeSyncService(
      prefs: bridge.prefs,
      snapshotBuilder: bridge.buildHomeSnapshot,
    );
  }

  @visibleForTesting
  static void bindForTesting(
    LocalBridgeService bridge,
    HomeSyncService service,
  ) {
    _byBridge[bridge] = service;
  }

  static Future<List<HomeSyncInterface>> defaultInterfaceProbe() async {
    try {
      final list = await NetworkInterface.list(
        type: InternetAddressType.IPv4,
        includeLoopback: false,
        includeLinkLocal: false,
      );
      return [
        for (final i in list)
          HomeSyncInterface(name: i.name, addresses: i.addresses),
      ];
    } on Exception {
      return const [];
    }
  }

  final SharedPreferences prefs;
  final Future<Map<String, dynamic>> Function() snapshotBuilder;
  final Future<List<HomeSyncInterface>> Function() _interfaceProbe;
  final HomeSyncTransport _transport;
  final Duration timeout;

  HomeSyncTarget? _target;
  HomeSyncReceipt? _lastReceipt;
  HomeSyncStatus _status = HomeSyncStatus.idle;
  HomeSyncErrorCode? _errorCode;
  int? _lastHttpStatus;
  bool _syncing = false;
  bool _reminderEnabled = true;
  bool _coldOpenHandled = false;
  bool _reminderVisibleForVisit = false;
  bool _wasBackgrounded = false;
  bool _disposed = false;

  int _generation = 0;
  void Function()? _activeCanceller;

  // ---------- 只读状态 ----------

  HomeSyncTarget? get target => _target;
  bool get isConfigured => _target != null;
  HomeSyncReceipt? get lastReceipt => _lastReceipt;
  HomeSyncStatus get status => _status;
  HomeSyncErrorCode? get errorCode => _errorCode;
  int? get lastHttpStatus => _lastHttpStatus;
  bool get syncing => _syncing;
  bool get reminderEnabled => _reminderEnabled;

  /// 当前是否应当展示非模态紧凑提醒。
  /// 训练进行中始终隐藏，绝不打断训练。
  bool shouldShowReminder({required bool workoutActive}) {
    if (workoutActive) return false;
    return _reminderEnabled && _reminderVisibleForVisit;
  }

  /// 安全的用户可读错误信息（含清晰 Tailscale 提示，不暴露原始异常或路径）。
  String? get localizedErrorMessage {
    final code = _errorCode;
    if (code == null) return null;
    return switch (code) {
      HomeSyncErrorCode.notConfigured =>
        tx('尚未配置家用同步目标', en: 'Home sync target is not configured'),
      HomeSyncErrorCode.invalidConfig =>
        tx('家用目标配置无效，请重新核对配对信息',
            en: 'Invalid home target configuration. Re-check pairing text.'),
      HomeSyncErrorCode.noTailscaleTunnel =>
        tx('未检测到 Tailscale 隧道，请先打开 Tailscale 再重试',
            en: 'Tailscale tunnel not detected. Open Tailscale and retry.'),
      HomeSyncErrorCode.proxyForbidden =>
        tx('私有同步禁止经过代理，请关闭代理后通过 Tailscale 重试',
            en: 'Proxies are blocked for home sync. Connect via Tailscale directly and retry.'),
      HomeSyncErrorCode.pinMismatch =>
        tx('家用端证书指纹不匹配，已中止发送，请核对配对信息',
            en: 'Home certificate pin mismatch; send aborted. Verify pairing text.'),
      HomeSyncErrorCode.tlsHandshake =>
        tx('加密握手失败，请确认 Tailscale 已开启且家用端服务正常',
            en: 'TLS handshake failed. Check Tailscale and your home receiver.'),
      HomeSyncErrorCode.timeout =>
        tx('同步超时，请确认 Tailscale 已连接且家用接收端在线后重试',
            en: 'Sync timed out. Check that Tailscale is on and your home receiver is online, then retry.'),
      HomeSyncErrorCode.networkUnreachable =>
        tx('无法连接到家用端，请先打开 Tailscale 并确认家中设备在线',
            en: 'Cannot reach home receiver. Open Tailscale and check your home device.'),
      HomeSyncErrorCode.redirectBlocked =>
        tx('家用端返回了跳转响应，已按安全策略拒绝',
            en: 'Home receiver returned a redirect, which is blocked for safety.'),
      HomeSyncErrorCode.httpStatus =>
        tx('家用端拒绝了本次同步（HTTP ${_lastHttpStatus ?? 0}），请稍后重试',
            en: 'Home receiver rejected sync (HTTP ${_lastHttpStatus ?? 0}). Try again later.'),
      HomeSyncErrorCode.responseTooLarge =>
        tx('家用端响应超出上限，本次未确认同步',
            en: 'Home receiver response exceeded limit; sync not confirmed.'),
      HomeSyncErrorCode.invalidAck =>
        tx('家用端回执格式无效，本次未确认同步',
            en: 'Invalid receipt from home receiver; sync not confirmed.'),
      HomeSyncErrorCode.countMismatch =>
        tx('家用端确认的训练条数不一致，本次未确认同步',
            en: 'Session count mismatch in home receipt; sync not confirmed.'),
      HomeSyncErrorCode.cancelled => null,
      HomeSyncErrorCode.unexpected =>
        tx('同步未完成，请确认 Tailscale 已连接后重试',
            en: 'Sync did not finish. Check Tailscale and retry.'),
    };
  }

  // ---------- 偏好读写（仅公开目标、开关与回执，无密钥） ----------

  void _loadFromPrefs() {
    _reminderEnabled = prefs.getBool(reminderEnabledKey) ?? true;
    final ip = prefs.getString(targetIpKey);
    final fp = prefs.getString(certSha256Key);
    if (ip != null && fp != null) {
      final parsed = HomeSyncTarget.tryParse('$ip#$fp');
      if (parsed != null) {
        _target = parsed;
        final syncedAtRaw = prefs.getString(lastSyncedAtKey);
        final count = prefs.getInt(lastSessionCountKey);
        if (syncedAtRaw != null && count != null && count >= 0) {
          final dt = parseIsoUtcTimestamp(syncedAtRaw);
          if (dt != null) {
            _lastReceipt = HomeSyncReceipt(
              syncedAt: dt,
              syncedAtIso: syncedAtRaw,
              sessionCount: count,
            );
          }
        }
      }
    }
  }

  /// 用户显式确认后保存家用目标（取消任何在途旧同步）。
  Future<void> saveTarget(HomeSyncTarget next) async {
    final changed = _target != next;
    _generation++;
    _cancelInFlightState();
    _target = next;
    await prefs.setString(targetIpKey, next.ip);
    await prefs.setString(certSha256Key, next.certSha256);
    if (changed) {
      _lastReceipt = null;
      await prefs.remove(lastSyncedAtKey);
      await prefs.remove(lastSessionCountKey);
    }
    _safeNotify();
  }

  /// 断开并忘记家用目标：清除本机偏好中的目标、证书指纹和回执，取消在途同步。
  Future<void> disconnect() async {
    _generation++;
    _cancelInFlightState();
    _target = null;
    _lastReceipt = null;
    await prefs.remove(targetIpKey);
    await prefs.remove(certSha256Key);
    await prefs.remove(lastSyncedAtKey);
    await prefs.remove(lastSessionCountKey);
    _safeNotify();
  }

  void _cancelInFlightState() {
    final cancel = _activeCanceller;
    _activeCanceller = null;
    cancel?.call();
    _syncing = false;
    _status = HomeSyncStatus.idle;
    _errorCode = null;
    _lastHttpStatus = null;
  }

  // ---------- 提醒生命周期 ----------

  /// 冷启动进入主壳时调用一次（同实例幂等，避免重建重复弹）。
  /// 在 `didChangeDependencies` 中安全调用：不触发同步 `notifyListeners`。
  void onColdOpen({required bool workoutActive}) {
    if (_coldOpenHandled) return;
    _coldOpenHandled = true;
    _reminderVisibleForVisit = !workoutActive;
  }

  /// 监听应用前后台切换：只有真正退到后台（`paused`/`hidden`）后再回到前台
  /// 才重新提示一次；通知栏下拉等瞬时 `inactive -> resumed` 绝不重复提示；
  /// 训练进行中始终抑制，不打断训练。
  void handleAppLifecycle(
    AppLifecycleState state, {
    required bool workoutActive,
  }) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden) {
      _wasBackgrounded = true;
      return;
    }
    if (state == AppLifecycleState.resumed) {
      if (!_wasBackgrounded) return;
      _wasBackgrounded = false;
      if (workoutActive) {
        if (_reminderVisibleForVisit) {
          _reminderVisibleForVisit = false;
          _safeNotify();
        }
        return;
      }
      final wasVisible = _reminderVisibleForVisit;
      final resetSucceeded = !_syncing && _status == HomeSyncStatus.succeeded;
      if (resetSucceeded) {
        _status = HomeSyncStatus.idle;
      }
      _reminderVisibleForVisit = true;
      if (!wasVisible || resetSucceeded) {
        _safeNotify();
      }
    }
  }

  /// 关闭本次访问的提醒（切 Tab 或页面重建不会再次出现）。
  void dismissReminderForVisit() {
    if (!_reminderVisibleForVisit) return;
    _reminderVisibleForVisit = false;
    _safeNotify();
  }

  /// 关闭或重新启用同步提醒。
  Future<void> setReminderEnabled(bool enabled) async {
    if (_reminderEnabled == enabled) return;
    _reminderEnabled = enabled;
    if (enabled) {
      _reminderVisibleForVisit = true;
    }
    await prefs.setBool(reminderEnabledKey, enabled);
    _safeNotify();
  }

  // ---------- 手动单次同步 ----------

  /// 用户手动触发一次只读快照发送。
  ///
  /// 永不由生命周期自动调用；内置并发忙锁、有界超时、配置变更取消与过时回调隔离。
  /// 只有收到校验通过的 200 ACK 才会更新回执并返回 true。
  Future<bool> syncNow() async {
    if (_syncing) return false;
    final target = _target;
    if (target == null) {
      _status = HomeSyncStatus.failed;
      _errorCode = HomeSyncErrorCode.notConfigured;
      _lastHttpStatus = null;
      _safeNotify();
      return false;
    }

    final myGen = _generation;
    _syncing = true;
    _status = HomeSyncStatus.syncing;
    _errorCode = null;
    _lastHttpStatus = null;
    _safeNotify();

    Timer? deadlineTimer;
    void Function()? transportCanceller;
    final race = Completer<HomeSyncReceipt>();

    void failRace(Object err) {
      if (!race.isCompleted) {
        race.completeError(err);
      }
    }

    void cancelThisAttempt() {
      deadlineTimer?.cancel();
      deadlineTimer = null;
      final c = transportCanceller;
      transportCanceller = null;
      c?.call();
      failRace(const HomeSyncException(HomeSyncErrorCode.cancelled));
    }

    _activeCanceller = cancelThisAttempt;
    deadlineTimer = Timer(timeout, () {
      if (_generation == myGen) {
        final c = transportCanceller;
        transportCanceller = null;
        c?.call();
        failRace(const HomeSyncException(HomeSyncErrorCode.timeout));
      }
    });

    Future<HomeSyncReceipt> runWork() async {
      // 1. 必须先检测到活跃 tun* 隧道网卡与 Tailscale IPv4，缺席则直接默认关闭失败。
      final interfaces = await _interfaceProbe();
      if (_generation != myGen) {
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }
      final sourceAddress = selectTailscaleSourceAddress(interfaces);
      if (sourceAddress == null) {
        throw const HomeSyncException(HomeSyncErrorCode.noTailscaleTunnel);
      }

      // 2. 复用只读组装器在内存中构建快照（不写盘，不含偏好/诊断日志）。
      final snapshot = await snapshotBuilder();
      if (_generation != myGen) {
        throw const HomeSyncException(HomeSyncErrorCode.cancelled);
      }
      final sessionsObj = snapshot['sessions'];
      final expectedCount = sessionsObj is Map ? sessionsObj['count'] : null;
      if (expectedCount is! int || expectedCount < 0) {
        throw const HomeSyncException(HomeSyncErrorCode.unexpected);
      }
      final payloadBytes = Uint8List.fromList(utf8.encode(jsonEncode(snapshot)));

      // 3. 经绑定 tun* 源地址与叶证书钉扎的 HTTPS 通道发送，等待 200 ACK。
      return _transport.send(
        target: target,
        payloadBytes: payloadBytes,
        expectedSessionCount: expectedCount,
        sourceAddress: sourceAddress,
        timeout: timeout,
        isCancelled: () => _generation != myGen || race.isCompleted,
        registerCanceller: (c) {
          if (_generation != myGen || race.isCompleted) {
            c();
            return;
          }
          transportCanceller = c;
        },
      );
    }

    unawaited(
      runWork().then(
        (receipt) {
          if (!race.isCompleted) race.complete(receipt);
        },
        onError: (Object err, StackTrace st) {
          if (!race.isCompleted) race.completeError(err, st);
        },
      ),
    );

    try {
      final receipt = await race.future;
      if (_generation != myGen) return false;
      await prefs.setString(lastSyncedAtKey, receipt.syncedAtIso);
      if (_generation != myGen) {
        await prefs.remove(lastSyncedAtKey);
        return false;
      }
      await prefs.setInt(lastSessionCountKey, receipt.sessionCount);
      if (_generation != myGen) {
        await prefs.remove(lastSyncedAtKey);
        await prefs.remove(lastSessionCountKey);
        return false;
      }
      _lastReceipt = receipt;
      _status = HomeSyncStatus.succeeded;
      _errorCode = null;
      _lastHttpStatus = null;
      return true;
    } on HomeSyncException catch (e) {
      if (_generation != myGen || e.code == HomeSyncErrorCode.cancelled) {
        return false;
      }
      _status = HomeSyncStatus.failed;
      _errorCode = e.code;
      _lastHttpStatus = e.httpStatus;
      return false;
    } catch (_) {
      if (_generation != myGen) return false;
      _status = HomeSyncStatus.failed;
      _errorCode = HomeSyncErrorCode.unexpected;
      _lastHttpStatus = null;
      return false;
    } finally {
      deadlineTimer?.cancel();
      if (_generation == myGen) {
        _syncing = false;
        if (identical(_activeCanceller, cancelThisAttempt)) {
          _activeCanceller = null;
        }
        _safeNotify();
      }
    }
  }

  void _safeNotify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _generation++;
    final cancel = _activeCanceller;
    _activeCanceller = null;
    cancel?.call();
    super.dispose();
  }
}
