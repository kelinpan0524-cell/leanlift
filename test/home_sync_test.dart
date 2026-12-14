import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:baoji_timer/core/app.dart';
import 'package:baoji_timer/db/db.dart';
import 'package:baoji_timer/engine/engine.dart';
import 'package:baoji_timer/l10n/lang.dart';
import 'package:baoji_timer/services/home_sync.dart';
import 'package:baoji_timer/services/local_bridge.dart';
import 'package:baoji_timer/services/plan_repository.dart';
import 'package:baoji_timer/services/settings.dart';
import 'package:baoji_timer/ui/local_bridge_page.dart';
import 'package:baoji_timer/ui/shell.dart';
import 'package:baoji_timer/ui/theme.dart';
import 'package:baoji_timer/ui/widgets/home_sync_widgets.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const String _validIpA = '100.64.0.10';
const String _validIpB = '100.100.20.30';
const String _localTunIp = '100.64.1.5';
const String _validFpA =
    '0123456789abcdef'
    '0123456789abcdef'
    '0123456789abcdef'
    '0123456789abcdef';
const String _validFpB =
    'fedcba9876543210'
    'fedcba9876543210'
    'fedcba9876543210'
    'fedcba9876543210';
const String _validPairingA = '$_validIpA#$_validFpA';
const String _validPairingB = '$_validIpB#$_validFpB';

class _RecordedSend {
  const _RecordedSend({
    required this.target,
    required this.payloadBytes,
    required this.expectedSessionCount,
    required this.sourceAddress,
    required this.timeout,
  });

  final HomeSyncTarget target;
  final Uint8List payloadBytes;
  final int expectedSessionCount;
  final InternetAddress sourceAddress;
  final Duration timeout;
}

class _FakeHomeSyncTransport implements HomeSyncTransport {
  _FakeHomeSyncTransport(this._handler);

  final Future<HomeSyncReceipt> Function(
    _RecordedSend call,
    bool Function() isCancelled,
    void Function(void Function() cancel) registerCanceller,
  ) _handler;

  final List<_RecordedSend> calls = [];
  int cancelCount = 0;

  @override
  Future<HomeSyncReceipt> send({
    required HomeSyncTarget target,
    required Uint8List payloadBytes,
    required int expectedSessionCount,
    required InternetAddress sourceAddress,
    required Duration timeout,
    required bool Function() isCancelled,
    required void Function(void Function() cancel) registerCanceller,
  }) {
    final recorded = _RecordedSend(
      target: target,
      payloadBytes: payloadBytes,
      expectedSessionCount: expectedSessionCount,
      sourceAddress: sourceAddress,
      timeout: timeout,
    );
    calls.add(recorded);
    return _handler(
      recorded,
      isCancelled,
      (cancel) => registerCanceller(() {
        cancelCount++;
        cancel();
      }),
    );
  }
}

List<HomeSyncInterface> _tunInterfaces() => [
      HomeSyncInterface(
        name: 'wlan0',
        addresses: [InternetAddress('192.168.1.25')],
      ),
      HomeSyncInterface(
        name: 'tun0',
        addresses: [InternetAddress(_localTunIp)],
      ),
    ];

Map<String, dynamic> _syntheticSnapshot({int count = 2}) => <String, dynamic>{
      'api': LocalBridgeService.apiVersion,
      'sessions': <String, dynamic>{
        'count': count,
        'sessions': List<Map<String, dynamic>>.generate(
          count,
          (i) => <String, dynamic>{'date': '2026-12-0${i + 1}', 'exercises': []},
        ),
      },
      'summary': '## 训练概要\n- 训练次数：$count 次\n',
      'plan': <String, dynamic>{
        'date': '2026-12-14',
        'planName': '合成测试计划',
        'today': null,
        'next7': const <Object>[],
      },
    };

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Database rawDb;
  late String dbPath;

  setUpAll(() async {
    sqfliteFfiInit();
    final binding = TestWidgetsFlutterBinding.instance;
    final pigeonNullReply = ByteData(3)
      ..setUint8(0, 12)
      ..setUint8(1, 1)
      ..setUint8(2, 0);
    binding.defaultBinaryMessenger.setMockMessageHandler(
      'dev.flutter.pigeon.wakelock_plus_platform_interface.WakelockPlusApi.toggle',
      (data) async => pigeonNullReply,
    );
    binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('baoji/focus'),
      (call) async => null,
    );
    binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('dexterous.com/flutter_local_notifications'),
      (call) async => null,
    );

    final dir = await databaseFactory.getDatabasesPath();
    dbPath = '$dir/home_sync_${DateTime.now().microsecondsSinceEpoch}.db';
    rawDb = await databaseFactory.openDatabase(
      dbPath,
      options: OpenDatabaseOptions(
        version: 3,
        onConfigure: (db) => db.execute('PRAGMA foreign_keys = ON'),
        onCreate: (db, v) => Db.instance.createSchema(db),
      ),
    );
  });

  tearDownAll(() async {
    await rawDb.close();
    await databaseFactory.deleteDatabase(dbPath);
  });

  late SharedPreferences prefs;
  late Db db;
  late AppContainer container;

  setUp(() async {
    Lang.setResolved(false);
    SharedPreferences.setMockInitialValues({});
    prefs = await SharedPreferences.getInstance();
    db = Db.forTesting(rawDb);
    await db.wipeAll();
    container = AppContainer(
      prefs: prefs,
      db: db,
      bridgeOverride: LocalBridgeService(
        db: db,
        prefs: prefs,
        port: 0,
        ipProbe: () async => const ['192.168.1.25'],
      ),
    );
    await container.planRepo.reload();
    await container.session.restore();
  });

  tearDown(() async {
    await container.bridge.stop();
    await db.wipeAll();
    container.dispose();
    TestWidgetsFlutterBinding.instance
        .handleAppLifecycleStateChanged(AppLifecycleState.resumed);
  });

  void setSurface(WidgetTester tester, Size size) {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
  }

  group('配对文本解析与目标校验', () {
    test('接受合法规范 Tailscale IPv4（100.64.0.0/10）与 64 位小写 SHA-256', () {
      for (final ip in [
        '100.64.0.0',
        '100.64.0.1',
        '100.100.20.30',
        '100.127.255.254',
        '100.127.255.255',
      ]) {
        final parsed = HomeSyncTarget.tryParse('  $ip#$_validFpA\n');
        expect(parsed, isNotNull, reason: '$ip 应在 Tailscale 100.64.0.0/10 范围内');
        expect(parsed!.ip, ip);
        expect(parsed.certSha256, _validFpA);
        expect(parsed.endpointDisplay, 'https://$ip:18765/v1/snapshot');
      }
    });

    test('拒绝越界 IP、公网、局域网、回环、非规范写法、CIDR、URL、域名与 IPv6', () {
      final badTargets = <String>[
        '',
        '   ',
        _validIpA,
        '$_validIpA#',
        '#$_validFpA',
        '$_validIpA#$_validFpA#extra',
        '100.63.255.255#$_validFpA',
        '100.128.0.0#$_validFpA',
        '99.64.0.1#$_validFpA',
        '101.64.0.1#$_validFpA',
        '127.0.0.1#$_validFpA',
        '192.168.1.10#$_validFpA',
        '10.0.0.5#$_validFpA',
        '172.16.0.1#$_validFpA',
        '169.254.1.1#$_validFpA',
        '8.8.8.8#$_validFpA',
        '0.0.0.0#$_validFpA',
        '100.064.0.1#$_validFpA',
        '100.64.00.1#$_validFpA',
        '100.64.0.01#$_validFpA',
        '100.+64.0.1#$_validFpA',
        '100.64.1#$_validFpA',
        '100.64.0.256#$_validFpA',
        '100.64.0.0/10#$_validFpA',
        '100.64.0.1/32#$_validFpA',
        'https://100.64.0.1#$_validFpA',
        'http://100.64.0.1:18765#$_validFpA',
        '100.64.0.1:18765#$_validFpA',
        '100.64.0.1/v1/snapshot#$_validFpA',
        'home.example.ts.net#$_validFpA',
        'localhost#$_validFpA',
        '::1#$_validFpA',
        '::ffff:100.64.0.1#$_validFpA',
        '100.64.0.1,100.64.0.2#$_validFpA',
        '100.64.0.1 #$_validFpA',
        '100.64.0.1# $_validFpA',
      ];
      for (final raw in badTargets) {
        expect(HomeSyncTarget.tryParse(raw), isNull, reason: '必须拒绝：$raw');
      }
    });

    test('拒绝大写、长度错误、带冒号或非十六进制证书指纹', () {
      final badFps = <String>[
        _validFpA.toUpperCase(),
        _validFpA.substring(0, 63),
        '${_validFpA}0',
        'sha256:$_validFpA',
        '${_validFpA.substring(0, 62)}zz',
        '01:23:45:67:89:ab:cd:ef',
      ];
      for (final fp in badFps) {
        final res = HomeSyncTarget.parseWithReason('$_validIpA#$fp');
        expect(res.isValid, isFalse, reason: '必须拒绝指纹：$fp');
        expect(res.error, HomeSyncParseError.invalidFingerprint);
      }
    });
  });

  group('tun* 网卡挑选、证书钉扎、响应上限与 ACK 校验', () {
    test('仅选择 tun* 且地址在 100.64.0.0/10 的活跃隧道网卡，其他网卡一律忽略', () {
      expect(
        selectTailscaleSourceAddress([
          HomeSyncInterface(
            name: 'wlan0',
            addresses: [InternetAddress('100.64.9.9')],
          ),
          HomeSyncInterface(
            name: 'rmnet_data0',
            addresses: [InternetAddress('100.64.8.8')],
          ),
          HomeSyncInterface(
            name: 'utun0',
            addresses: [InternetAddress('100.64.7.7')],
          ),
          HomeSyncInterface(
            name: 'tailscale0',
            addresses: [InternetAddress('100.64.6.6')],
          ),
          HomeSyncInterface(
            name: 'tun0',
            addresses: [InternetAddress('10.8.0.2')],
          ),
        ]),
        isNull,
        reason: '非 tun* 网卡与非 Tailscale 地址的 tun 网卡都必须拒绝',
      );

      final picked = selectTailscaleSourceAddress([
        HomeSyncInterface(
          name: 'tun0',
          addresses: [InternetAddress('10.8.0.2')],
        ),
        HomeSyncInterface(
          name: 'tun1',
          addresses: [
            InternetAddress('fe80::1'),
            InternetAddress(_localTunIp),
          ],
        ),
      ]);
      expect(picked?.address, _localTunIp);
    });

    test('叶证书 DER 钉扎同时校验精确主机、端口 18765 与 SHA-256 摘要', () {
      final der = Uint8List.fromList(utf8.encode('synthetic-leaf-cert-der'));
      final fp = sha256.convert(der).toString();

      expect(
        verifyPinnedDerBytes(
          derBytes: der,
          host: _validIpA,
          port: HomeSyncService.wirePort,
          expectedHost: _validIpA,
          expectedPort: HomeSyncService.wirePort,
          expectedFingerprint: fp,
        ),
        isTrue,
      );
      expect(
        verifyPinnedDerBytes(
          derBytes: Uint8List.fromList(utf8.encode('other-cert')),
          host: _validIpA,
          port: HomeSyncService.wirePort,
          expectedHost: _validIpA,
          expectedPort: HomeSyncService.wirePort,
          expectedFingerprint: fp,
        ),
        isFalse,
      );
      expect(
        verifyPinnedDerBytes(
          derBytes: der,
          host: _validIpB,
          port: HomeSyncService.wirePort,
          expectedHost: _validIpA,
          expectedPort: HomeSyncService.wirePort,
          expectedFingerprint: fp,
        ),
        isFalse,
      );
      expect(
        verifyPinnedDerBytes(
          derBytes: der,
          host: _validIpA,
          port: 443,
          expectedHost: _validIpA,
          expectedPort: HomeSyncService.wirePort,
          expectedFingerprint: fp,
        ),
        isFalse,
      );
      expect(
        verifyPinnedDerBytes(
          derBytes: const <int>[],
          host: _validIpA,
          port: HomeSyncService.wirePort,
          expectedHost: _validIpA,
          expectedPort: HomeSyncService.wirePort,
          expectedFingerprint: fp,
        ),
        isFalse,
      );
    });

    test('ACK 校验要求 ok=true、合法 ISO UTC 时间戳与匹配的 sessionCount', () {
      final okZ = parseHomeSyncAck(
        '{"ok":true,"syncedAt":"2026-12-14T00:15:30Z","sessionCount":2}',
        expectedSessionCount: 2,
      );
      expect(okZ.sessionCount, 2);
      expect(okZ.syncedAt.isUtc, isTrue);

      final okOffsetZero = parseHomeSyncAck(
        '{"ok":true,"syncedAt":"2026-12-14T00:15:30.250+00:00","sessionCount":0}',
        expectedSessionCount: 0,
      );
      expect(okOffsetZero.sessionCount, 0);

      final invalidBodies = <String>[
        'not-json',
        '[]',
        '{"ok":false,"syncedAt":"2026-12-14T00:15:30Z","sessionCount":2}',
        '{"ok":"true","syncedAt":"2026-12-14T00:15:30Z","sessionCount":2}',
        '{"ok":true,"syncedAt":"2026-12-14T08:15:30+08:00","sessionCount":2}',
        '{"ok":true,"syncedAt":"2026-12-14T00:15:30","sessionCount":2}',
        '{"ok":true,"syncedAt":"2026-02-30T00:00:00Z","sessionCount":2}',
        '{"ok":true,"syncedAt":"2026-12-14T00:15:30Z","sessionCount":"2"}',
        '{"ok":true,"syncedAt":"2026-12-14T00:15:30Z"}',
      ];
      for (final body in invalidBodies) {
        expect(
          () => parseHomeSyncAck(body, expectedSessionCount: 2),
          throwsA(isA<HomeSyncException>()),
          reason: '必须拒绝无效回执：$body',
        );
      }

      expect(
        () => parseHomeSyncAck(
          '{"ok":true,"syncedAt":"2026-12-14T00:15:30Z","sessionCount":3}',
          expectedSessionCount: 2,
        ),
        throwsA(
          isA<HomeSyncException>().having(
            (e) => e.code,
            'code',
            HomeSyncErrorCode.countMismatch,
          ),
        ),
      );
    });

    test('响应读取严格限额（拦截超限 Content-Length 与超限分块流）', () async {
      await expectLater(
        readCappedResponseBytes(
          Stream<List<int>>.value(const [1, 2, 3]),
          maxBytes: 16,
          contentLength: 32,
        ),
        throwsA(
          isA<HomeSyncException>().having(
            (e) => e.code,
            'code',
            HomeSyncErrorCode.responseTooLarge,
          ),
        ),
      );

      await expectLater(
        readCappedResponseBytes(
          Stream<List<int>>.fromIterable([
            List<int>.filled(10, 0x61),
            List<int>.filled(10, 0x62),
          ]),
          maxBytes: 16,
        ),
        throwsA(
          isA<HomeSyncException>().having(
            (e) => e.code,
            'code',
            HomeSyncErrorCode.responseTooLarge,
          ),
        ),
      );

      final okBytes = await readCappedResponseBytes(
        Stream<List<int>>.fromIterable([
          utf8.encode('{"ok":'),
          utf8.encode('true}'),
        ]),
        maxBytes: 64,
      );
      expect(utf8.decode(okBytes), '{"ok":true}');
    });
  });

  group('LocalBridgeService.buildHomeSnapshot 快照复用', () {
    test('不开局域网监听即可构建快照，且与现有三个只读接口组装结果一致', () async {
      final repo = PlanRepository(db, Settings(prefs));
      final now = DateTime.now();
      final plan = await db.insertPlan(
        Plan(
          name: '合成同步计划',
          source: 'manual',
          createdAt: fmtDate(now),
          isActive: 1,
        ),
      );
      final dayId = await db.insertPlanDay(
        PlanDay(planId: plan.id!, weekday: now.weekday, title: '推日'),
      );
      await db.insertPlanExercise(
        PlanExercise(
          dayId: dayId,
          name: '卧推',
          orderIdx: 0,
          sets: 3,
          repsMin: 5,
          repsMax: 8,
          restSec: 180,
          kind: 'compound',
          rule: ProgressionRule(repsMin: 5, repsMax: 8, workingSets: 3),
        ),
      );
      final ses = await db.insertSession(
        Session(
          date: fmtDate(now),
          planDayId: dayId,
          planDayTitle: '推日',
          startedAt: now.millisecondsSinceEpoch - 1800000,
          endedAt: now.millisecondsSinceEpoch,
          status: 'done',
          notes: '合成训练备注：肩部热身充分',
        ),
      );
      final seId = await db.insertSessionExercise(
        SessionExercise(
          sessionId: ses.id!,
          name: '卧推',
          orderIdx: 0,
          kind: 'compound',
          rule: ProgressionRule(repsMin: 5, repsMax: 8, workingSets: 3),
        ),
      );
      await db.insertSet(
        SetEntry(
          sessionExerciseId: seId,
          weightKg: 60,
          reps: 8,
          rir: 2,
          kind: SetKind.working,
          doneAt: now.millisecondsSinceEpoch,
          painLevel: 2,
          painArea: PainArea.shoulder,
        ),
      );
      await db.upsertBodyMetric(
        BodyMetric(date: fmtDate(now), weightKg: 71.5, waistCm: 78.0),
      );

      final bridge = LocalBridgeService(
        db: db,
        prefs: prefs,
        planRepo: repo,
        bodyWeightKg: () => 71.5,
      );
      expect(bridge.running, isFalse, reason: '不得开启局域网监听端口');

      final snap = await bridge.buildHomeSnapshot();
      final expectedSessions = await bridge.buildSessionsPayload(limit: 100);
      final expectedSummary = await bridge.buildSummaryMarkdown(weeks: 8);
      final expectedPlan = await bridge.buildTodayPayload();

      expect(snap.keys.toSet(), {'api', 'sessions', 'summary', 'plan'});
      expect(snap['api'], LocalBridgeService.apiVersion);
      expect(snap['sessions'], expectedSessions);
      expect(snap['summary'], expectedSummary);
      expect(snap['plan'], expectedPlan);
      expect(snap.containsKey('prefs'), isFalse);
      expect(snap.containsKey('diagnosticLog'), isFalse);

      final sessionsList = (snap['sessions'] as Map)['sessions'] as List;
      expect((sessionsList.first as Map)['notes'], '合成训练备注：肩部热身充分');
      final firstSet = (((sessionsList.first as Map)['exercises'] as List).first
          as Map)['sets'] as List;
      expect((firstSet.first as Map)['painLevel'], 2);
      expect((firstSet.first as Map)['painArea'], PainArea.shoulder);
      expect(snap['summary'] as String, contains('体重 71.5kg'));
      expect((snap['plan'] as Map)['planName'], '合成同步计划');
      expect(bridge.running, isFalse);
    });

    test('计时组透出 logging 与 durationSec，负重辅助与单组非空私有备注仅在 buildHomeSnapshot 中携带',
        () async {
      final repo = PlanRepository(db, Settings(prefs));
      final now = DateTime.now();
      final ses = await db.insertSession(
        Session(
          date: fmtDate(now),
          planDayTitle: '核心与辅助日',
          startedAt: now.millisecondsSinceEpoch - 1200000,
          endedAt: now.millisecondsSinceEpoch,
          status: 'done',
        ),
      );
      final timedExId = await db.insertSessionExercise(
        SessionExercise(
          sessionId: ses.id!,
          name: '平板支撑',
          orderIdx: 0,
          kind: 'assistance',
          logging: LoggingMode.time,
          rule: ProgressionRule(repsMin: 30, repsMax: 60, workingSets: 2),
        ),
      );
      await db.insertSet(
        SetEntry(
          sessionExerciseId: timedExId,
          weightKg: 0,
          reps: 45,
          durationSec: 45,
          rir: 2,
          kind: SetKind.working,
          doneAt: now.millisecondsSinceEpoch - 600000,
          note: '合成私有备注：核心收紧',
        ),
      );
      await db.insertSet(
        SetEntry(
          sessionExerciseId: timedExId,
          weightKg: 0,
          reps: 35,
          rir: 2,
          kind: SetKind.warmup,
          doneAt: now.millisecondsSinceEpoch - 590000,
          painLevel: 1,
          painArea: PainArea.lowerBack,
          note: '热身私有备注',
        ),
      );
      final assistedExId = await db.insertSessionExercise(
        SessionExercise(
          sessionId: ses.id!,
          name: '辅助引体向上',
          orderIdx: 1,
          kind: 'compound',
          rule: ProgressionRule(repsMin: 6, repsMax: 10, workingSets: 2),
        ),
      );
      await db.insertSet(
        SetEntry(
          sessionExerciseId: assistedExId,
          weightKg: -25,
          reps: 8,
          rir: 2,
          kind: SetKind.working,
          doneAt: now.millisecondsSinceEpoch - 300000,
          note: '   ',
        ),
      );

      final bridge = LocalBridgeService(
        db: db,
        prefs: prefs,
        planRepo: repo,
      );

      final lanSessions = await bridge.buildSessionsPayload(limit: 100);
      final homeSnap = await bridge.buildHomeSnapshot();

      final lanExercises =
          ((lanSessions['sessions'] as List).first as Map)['exercises'] as List;
      final homeExercises =
          (((homeSnap['sessions'] as Map)['sessions'] as List).first
              as Map)['exercises'] as List;

      final lanTimedEx = lanExercises[0] as Map;
      final homeTimedEx = homeExercises[0] as Map;
      expect(lanTimedEx['logging'], LoggingMode.time);
      expect(homeTimedEx['logging'], LoggingMode.time);

      final lanTimedSets = lanTimedEx['sets'] as List;
      final homeTimedSets = homeTimedEx['sets'] as List;
      final lanTimedSet = lanTimedSets[0] as Map;
      final homeTimedSet = homeTimedSets[0] as Map;
      expect(lanTimedSet['durationSec'], 45);
      expect(homeTimedSet['durationSec'], 45);
      expect(lanTimedSet.containsKey('note'), isFalse,
          reason: '局域网明文接口不得新增单组私有备注暴露');
      expect(homeTimedSet['note'], '合成私有备注：核心收紧',
          reason: '显式钉扎家用快照应保留非空单组私有备注');

      // 老计时行（durationSec 为空）按 workout_page 同口径回退 reps，同时热身备注仅进私有快照
      final lanLegacyTimedSet = lanTimedSets[1] as Map;
      final homeLegacyTimedSet = homeTimedSets[1] as Map;
      expect(lanLegacyTimedSet['durationSec'], 35);
      expect(homeLegacyTimedSet['durationSec'], 35);
      expect(lanLegacyTimedSet['kind'], SetKind.warmup);
      expect(lanLegacyTimedSet.containsKey('note'), isFalse);
      expect(homeLegacyTimedSet['note'], '热身私有备注');

      final lanAssistedEx = lanExercises[1] as Map;
      final homeAssistedEx = homeExercises[1] as Map;
      expect(lanAssistedEx['logging'], LoggingMode.reps);
      expect(homeAssistedEx['logging'], LoggingMode.reps);

      final lanAssistedSet = (lanAssistedEx['sets'] as List).first as Map;
      final homeAssistedSet = (homeAssistedEx['sets'] as List).first as Map;
      expect(lanAssistedSet['weightKg'], -25.0);
      expect(homeAssistedSet['weightKg'], -25.0);
      expect(lanAssistedSet.containsKey('durationSec'), isFalse);
      expect(homeAssistedSet.containsKey('durationSec'), isFalse);
      expect(lanAssistedSet.containsKey('note'), isFalse);
      expect(homeAssistedSet.containsKey('note'), isFalse,
          reason: '仅空白的单组备注视为无备注并省略');
    });
  });

  group('HomeSyncService 状态机、失败兜底、忙锁与配置变更取消', () {
    test('无 tun* 隧道网卡时默认关闭失败，不调用传输层并给出 Tailscale 提示', () async {
      final transport = _FakeHomeSyncTransport((_, _, _) async {
        fail('缺少 tun* 网卡时绝不能发起传输');
      });
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(),
        interfaceProbe: () async => [
          HomeSyncInterface(
            name: 'wlan0',
            addresses: [InternetAddress('100.64.1.9')],
          ),
        ],
        transport: transport,
      );
      await service.saveTarget(HomeSyncTarget.tryParse(_validPairingA)!);

      final ok = await service.syncNow();
      expect(ok, isFalse);
      expect(transport.calls, isEmpty);
      expect(service.status, HomeSyncStatus.failed);
      expect(service.errorCode, HomeSyncErrorCode.noTailscaleTunnel);
      expect(service.localizedErrorMessage, contains('Tailscale'));
      expect(service.lastReceipt, isNull);
    });

    test('默认传输在缺少 tun* 网卡时默认关闭失败，不触网', () async {
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(),
        interfaceProbe: () async => const [],
      );
      await service.saveTarget(HomeSyncTarget.tryParse(_validPairingA)!);
      expect(await service.syncNow(), isFalse);
      expect(service.errorCode, HomeSyncErrorCode.noTailscaleTunnel);
      expect(service.lastReceipt, isNull);
    });

    test('仅 200 合法 ACK 才显示成功并持久化回执；后续失败保留上次确认回执', () async {
      var shouldFail = false;
      final transport = _FakeHomeSyncTransport((call, _, _) async {
        if (shouldFail) {
          throw const HomeSyncException(HomeSyncErrorCode.networkUnreachable);
        }
        final decoded =
            jsonDecode(utf8.decode(call.payloadBytes)) as Map<String, dynamic>;
        expect(decoded['api'], 1);
        expect(call.sourceAddress.address, _localTunIp);
        expect(call.target.ip, _validIpA);
        expect(call.target.certSha256, _validFpA);
        return parseHomeSyncAck(
          '{"ok":true,"syncedAt":"2026-12-14T01:02:03Z","sessionCount":2}',
          expectedSessionCount: call.expectedSessionCount,
        );
      });

      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(count: 2),
        interfaceProbe: () async => _tunInterfaces(),
        transport: transport,
      );
      await service.saveTarget(HomeSyncTarget.tryParse(_validPairingA)!);

      expect(await service.syncNow(), isTrue);
      expect(service.status, HomeSyncStatus.succeeded);
      expect(service.lastReceipt?.sessionCount, 2);
      expect(service.lastReceipt?.syncedAtIso, '2026-12-14T01:02:03Z');

      // 重建实例验证偏好持久化（仅公开目标与回执，无密钥）
      final reloaded = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(count: 2),
      );
      expect(reloaded.target?.pairingText, _validPairingA);
      expect(reloaded.lastReceipt?.syncedAtIso, '2026-12-14T01:02:03Z');
      expect(reloaded.lastReceipt?.sessionCount, 2);

      // 再次同步失败：不改写上次确认回执，给出安全 Tailscale 提示
      shouldFail = true;
      expect(await service.syncNow(), isFalse);
      expect(service.status, HomeSyncStatus.failed);
      expect(service.localizedErrorMessage, contains('Tailscale'));
      expect(service.lastReceipt?.syncedAtIso, '2026-12-14T01:02:03Z');
      expect(service.lastReceipt?.sessionCount, 2);
    });

    test('损坏的本地偏好按未配置默认关闭处理', () async {
      await prefs.setString(HomeSyncService.targetIpKey, '192.168.1.1');
      await prefs.setString(HomeSyncService.certSha256Key, _validFpA);
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(),
      );
      expect(service.isConfigured, isFalse);
      expect(service.target, isNull);
    });

    test('并发忙锁拦截重复触发；配置变更取消在途同步并忽略过时回调', () async {
      final firstEntered = Completer<void>();
      final firstCompleter = Completer<HomeSyncReceipt>();
      final secondCompleter = Completer<HomeSyncReceipt>();
      var callIdx = 0;
      final transport = _FakeHomeSyncTransport((call, isCancelled, onCancel) {
        callIdx++;
        onCancel(() {});
        if (callIdx == 1) {
          firstEntered.complete();
          return firstCompleter.future;
        }
        return secondCompleter.future;
      });
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(count: 1),
        interfaceProbe: () async => _tunInterfaces(),
        transport: transport,
      );
      await service.saveTarget(HomeSyncTarget.tryParse(_validPairingA)!);

      final firstRun = service.syncNow();
      expect(service.syncing, isTrue);
      await firstEntered.future;
      // 忙锁期间重复点击直接返回 false，不触发第二次传输
      expect(await service.syncNow(), isFalse);
      expect(transport.calls.length, 1);

      // 在途期间切换到新目标：立即取消旧请求并清旧回执
      await service.saveTarget(HomeSyncTarget.tryParse(_validPairingB)!);
      expect(transport.cancelCount, 1);
      expect(service.syncing, isFalse);
      expect(service.status, HomeSyncStatus.idle);

      // 过时回调迟到完成：不得覆盖新目标状态与回执
      firstCompleter.complete(
        parseHomeSyncAck(
          '{"ok":true,"syncedAt":"2026-12-14T02:00:00Z","sessionCount":1}',
          expectedSessionCount: 1,
        ),
      );
      expect(await firstRun, isFalse);
      expect(service.target?.ip, _validIpB);
      expect(service.lastReceipt, isNull);
      expect(service.status, HomeSyncStatus.idle);

      // 新目标正常发起同步并确认
      final secondRun = service.syncNow();
      expect(service.syncing, isTrue);
      secondCompleter.complete(
        parseHomeSyncAck(
          '{"ok":true,"syncedAt":"2026-12-14T03:00:00Z","sessionCount":1}',
          expectedSessionCount: 1,
        ),
      );
      expect(await secondRun, isTrue);
      expect(service.lastReceipt?.syncedAtIso, '2026-12-14T03:00:00Z');
    });

    testWidgets('有界超时在假时钟下确定性触发并释放忙锁', (tester) async {
      final entered = Completer<void>();
      final hung = Completer<HomeSyncReceipt>();
      final transport = _FakeHomeSyncTransport((_, _, onCancel) {
        onCancel(() {});
        entered.complete();
        return hung.future;
      });
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(count: 1),
        interfaceProbe: () async => _tunInterfaces(),
        transport: transport,
        timeout: const Duration(seconds: 5),
      );
      await service.saveTarget(HomeSyncTarget.tryParse(_validPairingA)!);

      final future = service.syncNow();
      await tester.pump();
      await tester.pump();
      expect(entered.isCompleted, isTrue);
      expect(service.syncing, isTrue);

      await tester.pump(const Duration(seconds: 6));
      expect(await future, isFalse);
      expect(service.syncing, isFalse);
      expect(service.status, HomeSyncStatus.failed);
      expect(service.errorCode, HomeSyncErrorCode.timeout);
      expect(transport.cancelCount, 1);
    });
  });

  group('LocalBridgePage 家用同步配置与局域网入口并存', () {
    Future<void> pumpBridgePage(
      WidgetTester tester, {
      Size size = const Size(412, 915),
      Key? pageKey,
    }) async {
      setSurface(tester, size);
      await tester.pumpWidget(
        AppScope(
          container: container,
          child: MaterialApp(
            theme: AppTheme.dark,
            home: LocalBridgePage(key: pageKey),
          ),
        ),
      );
      await tester.pump();
    }

    testWidgets('家用同步在顶部，局域网开关仍靠前且不隐藏局域网明文风险警告', (tester) async {
      await pumpBridgePage(tester, size: const Size(412, 1600));
      expect(tester.takeException(), isNull);

      final homeSyncRect = tester.getRect(find.byKey(HomeSyncSetupCard.cardKey));
      final lanSwitchRect = tester.getRect(find.text('开启局域网连接'));
      expect(homeSyncRect.top, lessThan(lanSwitchRect.top));

      // 局域网明文 HTTP 与家用 Wi-Fi 风险说明保持可见不折叠
      expect(find.textContaining('明文 HTTP'), findsOneWidget);
      expect(find.textContaining('仅建议在自家的 Wi-Fi'), findsOneWidget);
      expect(find.textContaining('训练记录与备注'), findsOneWidget);
      expect(find.textContaining('疼痛标记'), findsOneWidget);
      expect(find.textContaining('身体数据'), findsOneWidget);
      expect(find.textContaining('当前训练计划'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });

    testWidgets('配对校验、显式确认保存、一键发送回执、失败重试、提醒开关与断开忘记', (tester) async {
      var failNext = false;
      final transport = _FakeHomeSyncTransport((call, _, _) async {
        if (failNext) {
          throw const HomeSyncException(HomeSyncErrorCode.networkUnreachable);
        }
        return parseHomeSyncAck(
          '{"ok":true,"syncedAt":"2026-12-14T04:05:00Z","sessionCount":2}',
          expectedSessionCount: call.expectedSessionCount,
        );
      });
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(count: 2),
        interfaceProbe: () async => _tunInterfaces(),
        transport: transport,
      );
      HomeSyncService.bindForTesting(container.bridge, service);

      await pumpBridgePage(tester, size: const Size(412, 1600));

      // 错误目标被拒且不写偏好
      await tester.enterText(
        find.byKey(HomeSyncSetupCard.pairingInputKey),
        '192.168.1.9#$_validFpA',
      );
      await tester.pump();
      await tester.tap(find.byKey(HomeSyncSetupCard.saveButtonKey));
      await tester.pump();
      expect(find.textContaining('100.64.0.0/10'), findsOneWidget);
      expect(prefs.getString(HomeSyncService.targetIpKey), isNull);

      // 合法配对文本弹出显式确认框，取消不保存
      await tester.enterText(
        find.byKey(HomeSyncSetupCard.pairingInputKey),
        _validPairingA,
      );
      await tester.pump();
      expect(
        find.textContaining('https://$_validIpA:18765/v1/snapshot'),
        findsOneWidget,
      );
      await tester.tap(find.byKey(HomeSyncSetupCard.saveButtonKey));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      expect(find.text('确认保存家用同步目标？'), findsOneWidget);
      expect(find.text(_validFpA), findsOneWidget);

      await tester.tap(find.text('取消'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      expect(service.isConfigured, isFalse);

      // 再次点击并显式确认后保存
      await tester.tap(find.byKey(HomeSyncSetupCard.saveButtonKey));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      await tester.tap(find.byKey(HomeSyncSetupCard.confirmSaveButtonKey));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      expect(service.isConfigured, isTrue);
      expect(prefs.getString(HomeSyncService.targetIpKey), _validIpA);
      expect(prefs.getString(HomeSyncService.certSha256Key), _validFpA);

      // 触控目标尺寸 >= 48dp
      final syncBtnSize =
          tester.getSize(find.byKey(HomeSyncSetupCard.syncNowButtonKey));
      expect(syncBtnSize.height, greaterThanOrEqualTo(48));
      expect(syncBtnSize.width, greaterThanOrEqualTo(48));

      // 手动点击同步一次 → 收到 ACK 后显示确认回执
      await tester.tap(find.byKey(HomeSyncSetupCard.syncNowButtonKey));
      await tester.pump();
      await tester.pump();
      await tester.pump();
      expect(find.textContaining('2 次训练'), findsOneWidget);

      // 下次失败 → 提示 Tailscale 重试且保留上次确认回执
      failNext = true;
      await tester.tap(find.byKey(HomeSyncSetupCard.syncNowButtonKey));
      await tester.pump();
      await tester.pump();
      await tester.pump();
      expect(find.textContaining('Tailscale'), findsWidgets);
      expect(find.textContaining('2 次训练'), findsOneWidget);

      // 页面内可关闭并重新启用首页提醒
      await tester.tap(find.byKey(HomeSyncSetupCard.reminderSwitchKey));
      await tester.pump();
      await tester.pump();
      expect(service.reminderEnabled, isFalse);
      expect(prefs.getBool(HomeSyncService.reminderEnabledKey), isFalse);
      await tester.tap(find.byKey(HomeSyncSetupCard.reminderSwitchKey));
      await tester.pump();
      await tester.pump();
      expect(service.reminderEnabled, isTrue);
      expect(prefs.getBool(HomeSyncService.reminderEnabledKey), isTrue);

      // 断开并忘记 → 确认后清掉偏好与回执
      await tester.tap(find.byKey(HomeSyncSetupCard.disconnectButtonKey));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      await tester.tap(find.byKey(HomeSyncSetupCard.confirmDisconnectButtonKey));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      expect(service.isConfigured, isFalse);
      expect(prefs.getString(HomeSyncService.targetIpKey), isNull);
      expect(prefs.getString(HomeSyncService.lastSyncedAtKey), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });

    testWidgets('窄屏 360 与宽屏 840 在中英文模式下均无布局溢出', (tester) async {
      for (final en in [false, true]) {
        Lang.setResolved(en);
        for (final size in [const Size(360, 800), const Size(840, 1000)]) {
          await pumpBridgePage(
            tester,
            size: size,
            pageKey: ValueKey('bridge-$en-${size.width}'),
          );
          expect(tester.takeException(), isNull,
              reason: 'LocalBridgePage en=$en size=$size 不应溢出');
        }
      }
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });
  });

  group('HomeShell 提醒行为：冷启动/真退后台重现、关闭本次、不重复、不打断训练', () {
    Future<void> pumpShell(
      WidgetTester tester, {
      Size size = const Size(412, 915),
      Key? shellKey,
    }) async {
      setSurface(tester, size);
      await tester.pumpWidget(
        AppScope(
          container: container,
          child: MaterialApp(
            theme: AppTheme.dark,
            home: HomeShell(key: shellKey),
          ),
        ),
      );
      await tester.pump();
    }

    testWidgets('未配置提醒可直达配置页且绝不自动上传；关闭本次后切 Tab 与假切焦点不重复，真后台返回才重现',
        (tester) async {
      var sendCalled = 0;
      final transport = _FakeHomeSyncTransport((_, _, _) async {
        sendCalled++;
        throw const HomeSyncException(HomeSyncErrorCode.unexpected);
      });
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(),
        interfaceProbe: () async => _tunInterfaces(),
        transport: transport,
      );
      HomeSyncService.bindForTesting(container.bridge, service);

      await pumpShell(tester);
      expect(tester.takeException(), isNull);
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsOneWidget);
      expect(find.text('打开 Tailscale，同步一次'), findsOneWidget);
      expect(sendCalled, 0, reason: '冷启动绝不自动上传');

      // 校验触控目标 >= 48dp
      final actionSize =
          tester.getSize(find.byKey(HomeSyncReminderBanner.actionButtonKey));
      final dismissSize =
          tester.getSize(find.byKey(HomeSyncReminderBanner.dismissButtonKey));
      expect(actionSize.height, greaterThanOrEqualTo(48));
      expect(dismissSize.width, greaterThanOrEqualTo(48));
      expect(dismissSize.height, greaterThanOrEqualTo(48));

      // 未配置点击「去配置」进入 LocalBridgePage
      await tester.tap(find.byKey(HomeSyncReminderBanner.actionButtonKey));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
      await tester.pump();
      expect(find.byType(LocalBridgePage), findsOneWidget);
      expect(sendCalled, 0);

      // 返回首页后等路由退场与收尾帧完成，确认关闭按钮可命中后再点击
      Navigator.of(tester.element(find.byType(LocalBridgePage))).pop();
      await tester.pump();
      final dismissBtn = find.byKey(HomeSyncReminderBanner.dismissButtonKey);
      for (var i = 0;
          i < 20 && dismissBtn.hitTestable().evaluate().isEmpty;
          i++) {
        await tester.pump(const Duration(milliseconds: 50));
      }
      await tester.pump();
      expect(find.byType(LocalBridgePage), findsNothing);
      expect(dismissBtn.hitTestable(), findsOneWidget);
      await tester.tap(dismissBtn);
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsNothing);

      // 切换 Tab 再切回「今日」：绝不重复弹出
      await tester.tap(find.text('计划'));
      await tester.pump();
      await tester.tap(find.text('今日'));
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsNothing);

      // 瞬时 inactive -> resumed（如下拉通知栏）：不是真退后台，绝不重复弹出
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsNothing);

      // 真正退后台 paused -> resumed：重新提示一次
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsOneWidget);

      // 再次关闭后，hidden -> resumed 也视为真退后台返回
      await tester.tap(find.byKey(HomeSyncReminderBanner.dismissButtonKey));
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsNothing);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });

    testWidgets('关闭提醒后真退后台也不出现；重新启用后恢复展示', (tester) async {
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(),
      );
      HomeSyncService.bindForTesting(container.bridge, service);

      await pumpShell(tester);
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsOneWidget);

      await service.setReminderEnabled(false);
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsNothing);

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsNothing);

      await service.setReminderEnabled(true);
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });

    testWidgets('训练进行中始终隐藏提醒且退后台返回不打断训练', (tester) async {
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(),
      );
      HomeSyncService.bindForTesting(container.bridge, service);

      // 开启一场进行中的训练会话
      await tester.runAsync(() async {
        final plan = await db.insertPlan(
          Plan(
            name: '合成进行中计划',
            source: 'manual',
            createdAt: '2026-12-14',
            isActive: 1,
          ),
        );
        final dayId = await db.insertPlanDay(
          PlanDay(planId: plan.id!, weekday: 1, title: '推日'),
        );
        final pe = PlanExercise(
          dayId: dayId,
          name: '卧推',
          orderIdx: 0,
          sets: 3,
          repsMin: 5,
          repsMax: 8,
          restSec: 120,
          kind: 'compound',
          rule: ProgressionRule(repsMin: 5, repsMax: 8, workingSets: 3),
        );
        final peId = await db.insertPlanExercise(pe);
        await container.session.startFromDay(
          day: PlanDay(id: dayId, planId: plan.id!, weekday: 1, title: '推日'),
          planExercises: [pe.copyWith(id: peId)],
        );
      });
      expect(container.session.hasActive, isTrue);

      await pumpShell(tester);
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsNothing);

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(find.byKey(HomeSyncReminderBanner.bannerKey), findsNothing);

      container.settings.autoBackupEnabled = false;
      container.settings.trainReminderOn = false;
      container.settings.weeklyRecapReminderOn = false;
      await tester.runAsync(() => container.session.quit());
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });

    testWidgets('已配置提醒一键直发、忙态防连点、ACK 成功更新与失败重试', (tester) async {
      final firstEntered = Completer<void>();
      final firstCall = Completer<HomeSyncReceipt>();
      var callNum = 0;
      final transport = _FakeHomeSyncTransport((call, _, _) {
        callNum++;
        if (callNum == 1) {
          firstEntered.complete();
          return firstCall.future;
        }
        return Future<HomeSyncReceipt>.error(
          const HomeSyncException(HomeSyncErrorCode.noTailscaleTunnel),
        );
      });
      final service = HomeSyncService(
        prefs: prefs,
        snapshotBuilder: () async => _syntheticSnapshot(count: 3),
        interfaceProbe: () async => _tunInterfaces(),
        transport: transport,
      );
      await service.saveTarget(HomeSyncTarget.tryParse(_validPairingA)!);
      HomeSyncService.bindForTesting(container.bridge, service);

      await pumpShell(tester, size: const Size(360, 800));
      expect(tester.takeException(), isNull);
      expect(find.text('同步一次'), findsOneWidget);

      // 一键发送 → 进入忙态，二次点击与并发调用均被锁住
      await tester.tap(find.byKey(HomeSyncReminderBanner.actionButtonKey));
      await tester.pump();
      await tester.pump();
      expect(firstEntered.isCompleted, isTrue);
      expect(service.syncing, isTrue);
      expect(find.text('同步中'), findsOneWidget);
      await tester.tap(find.byKey(HomeSyncReminderBanner.actionButtonKey));
      expect(await service.syncNow(), isFalse);
      await tester.pump();
      expect(transport.calls.length, 1);

      // 返回合法 ACK 后才展示成功回执
      firstCall.complete(
        parseHomeSyncAck(
          '{"ok":true,"syncedAt":"2026-12-14T06:00:00Z","sessionCount":3}',
          expectedSessionCount: 3,
        ),
      );
      await tester.pump();
      await tester.pump();
      await tester.pump();
      expect(find.textContaining('已确认同步'), findsOneWidget);
      expect(find.textContaining('3 次训练'), findsOneWidget);

      // 再次点击失败：切到重试并保留上次确认回执
      await tester.tap(find.byKey(HomeSyncReminderBanner.actionButtonKey));
      await tester.pump();
      await tester.pump();
      await tester.pump();
      expect(find.text('重试'), findsOneWidget);
      expect(find.textContaining('Tailscale'), findsWidgets);
      expect(find.textContaining('3 次训练'), findsOneWidget);

      // 英文与宽屏渲染无异常
      Lang.setResolved(true);
      await pumpShell(
        tester,
        size: const Size(840, 1000),
        shellKey: const ValueKey('shell-en-wide'),
      );
      expect(tester.takeException(), isNull);
      expect(find.text('Open Tailscale & sync once'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump();
    });
  });
}
