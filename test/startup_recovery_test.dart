// 冷启动韧性与首启回滚回归测试：
// 1. SQLite exercise_meta 首启播种原子回滚（触发器注入中途失败 → 0 条，清故障重试 → 193 条），
//    非空库不覆盖老用户编辑，并发/重复 init 不重复播种；
// 2. SessionController.restore() 读库异常不吞并、不删活跃会话或偏好，重试可完整恢复；
// 3. LaunchGate 首帧立显、正常流无额外延迟、瞬时故障自动重试一次（清理失败容器观察者、
//    诊断日志连续、无重复初始化/副作用）、持续失败展示中英双语安全重试页（不暴露原始错误、
//    防连点竞态、手动重试恢复真实 BaojiApp 与活跃训练）。
import 'dart:async';

import 'package:baoji_timer/core/app.dart';
import 'package:baoji_timer/db/db.dart';
import 'package:baoji_timer/l10n/lang.dart';
import 'package:baoji_timer/main.dart';
import 'package:baoji_timer/models/models.dart';
import 'package:baoji_timer/presets/exercise_library.dart';
import 'package:baoji_timer/services/session_controller.dart';
import 'package:baoji_timer/ui/launch_gate.dart';
import 'package:baoji_timer/ui/shell.dart';
import 'package:baoji_timer/ui/splash_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

class _FlakyDb extends Db {
  _FlakyDb(
    Database super.raw, {
    this.failActiveSessionCount = 0,
    this.failSetsOfSessionCount = 0,
  }) : super.forTesting();

  int failActiveSessionCount;
  int failSetsOfSessionCount;
  final String errorMessage = 'injected db failure: /data/user/0/baoji_timer.db';

  int seedIfEmptyCalls = 0;

  @override
  Future<bool> seedExerciseMetaIfEmpty(Iterable<ExerciseMeta> metas) {
    seedIfEmptyCalls++;
    return super.seedExerciseMetaIfEmpty(metas);
  }

  @override
  Future<Session?> activeSession() async {
    if (failActiveSessionCount > 0) {
      failActiveSessionCount--;
      throw StateError(errorMessage);
    }
    return super.activeSession();
  }

  @override
  Future<Map<int, List<SetEntry>>> setsOfSession(int sessionId) async {
    if (failSetsOfSessionCount > 0) {
      failSetsOfSessionCount--;
      throw StateError(errorMessage);
    }
    return super.setsOfSession(sessionId);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const failSecondMetaTriggerSql =
      'CREATE TRIGGER fail_second_meta '
      'BEFORE INSERT ON exercise_meta '
      'WHEN (SELECT COUNT(*) FROM exercise_meta)=1 '
      "BEGIN SELECT RAISE(ABORT,'injected'); END;";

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
      const MethodChannel('baoji/training'),
      (call) async => null,
    );
    binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('dexterous.com/flutter_local_notifications'),
      (call) async => null,
    );
    binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('flutter.baseflow.com/permissions/methods'),
      (call) async {
        switch (call.method) {
          case 'requestPermissions':
            return <int>[1];
          case 'checkPermissionStatus':
            return 1;
          default:
            return null;
        }
      },
    );

    final dir = await databaseFactory.getDatabasesPath();
    dbPath = '$dir/startup_recovery_${DateTime.now().microsecondsSinceEpoch}.db';
    rawDb = await databaseFactory.openDatabase(
      dbPath,
      options: OpenDatabaseOptions(
        version: Db.schemaVersion,
        onConfigure: (db) => db.execute('PRAGMA foreign_keys = ON'),
        onCreate: (db, v) => Db.instance.createSchema(db),
      ),
    );
  });

  tearDownAll(() async {
    await rawDb.close();
    await databaseFactory.deleteDatabase(dbPath);
  });

  setUp(() async {
    await rawDb.execute('DROP TRIGGER IF EXISTS fail_second_meta');
    final db = Db.forTesting(rawDb);
    await db.wipeAll();
    await rawDb.delete('exercise_meta');
    Lang.setResolved(false);
  });

  Map<String, Object> basePrefs({bool onboarded = true}) => <String, Object>{
    'onboarded': onboarded,
    'set.autoBackupEnabled': false,
    'set.weeklyRecapOn': false,
    'set.trainRemindOn': false,
  };

  Future<int> seedActiveWorkout(
    Db db,
    SharedPreferences prefs, {
    String exerciseName = '杠铃深蹲',
    double weightKg = 80,
    int reps = 5,
  }) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final (session, exercises) = await db.insertSessionWithExercises(
      Session(
        date: '2026-12-13',
        planDayTitle: '腿日',
        startedAt: now - 60000,
        status: 'active',
      ),
      [
        SessionExercise(
          sessionId: 0,
          name: exerciseName,
          orderIdx: 0,
          kind: 'compound',
          restSec: 180,
          rule: const ProgressionRule(repsMin: 5, repsMax: 8, workingSets: 3),
          targetSets: 3,
          targetRepsMin: 5,
          targetRepsMax: 8,
        ),
      ],
    );
    await db.insertSet(
      SetEntry(
        sessionExerciseId: exercises.first.id!,
        weightKg: weightKg,
        reps: reps,
        rir: 2,
        kind: SetKind.working,
        doneAt: now - 10000,
      ),
    );
    await prefs.setInt('sess.sid', session.id!);
    await prefs.setInt('sess.since', now - 10000);
    await prefs.setInt('sess.phase', 0);
    await prefs.setInt('sess.activeMs', 50000);
    await prefs.setInt('sess.restMs', 0);
    return session.id!;
  }

  Future<void> pumpUntil(
    WidgetTester tester,
    bool Function() predicate, {
    int maxSteps = 200,
    Duration fakeStep = const Duration(milliseconds: 50),
    Duration realStep = const Duration(milliseconds: 10),
    String reason = 'condition not met within bounded pump',
  }) async {
    for (var i = 0; i < maxSteps; i++) {
      if (predicate()) return;
      await tester.runAsync(() => Future<void>.delayed(realStep));
      await tester.pump(fakeStep);
    }
    if (!predicate()) {
      fail(reason);
    }
  }

  void setPhoneSurface(WidgetTester tester) {
    tester.view.physicalSize = const Size(412, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
  }

  group('SQLite 首启播种原子回滚与编辑保护', () {
    test('回归：exercise_meta 插入第 2 条触发 ABORT 时整事务回滚为 0 条，清故障后重试完整写入 193 条', () async {
      SharedPreferences.setMockInitialValues(basePrefs(onboarded: false));
      final prefs = await SharedPreferences.getInstance();

      await rawDb.execute(failSecondMetaTriggerSql);

      final first = AppContainer(prefs: prefs, db: Db.forTesting(rawDb));
      await expectLater(first.init(), throwsA(isA<DatabaseException>()));
      expect(
        await first.db.exerciseMetaCount(),
        0,
        reason: '修复前第 1 条已自动提交残留 1/193 导致重试永远跳过；修复后必须整事务回滚为 0 条',
      );
      first.dispose();

      await rawDb.execute('DROP TRIGGER fail_second_meta');

      final retry = AppContainer(prefs: prefs, db: Db.forTesting(rawDb));
      addTearDown(retry.dispose);
      await retry.init();
      expect(
        await retry.db.exerciseMetaCount(),
        kExerciseLibrary.length,
        reason: '故障解除后重试必须完整写入全部内置动作',
      );
    });

    test('已有动作库时再次启动不覆盖用户编辑，并发与重复 init 不重复播种', () async {
      SharedPreferences.setMockInitialValues(basePrefs());
      final prefs = await SharedPreferences.getInstance();

      final initial = AppContainer(prefs: prefs, db: Db.forTesting(rawDb));
      await initial.init();
      await initial.db.upsertExerciseMeta(
        const ExerciseMeta(
          '杠铃卧推',
          MuscleGroups(main: '肩', secondary: ['核心']),
          true,
          'gym',
          '',
          '固定器械',
        ),
      );
      initial.dispose();

      final flakyDb = _FlakyDb(rawDb);
      final relaunch = AppContainer(prefs: prefs, db: flakyDb);
      addTearDown(relaunch.dispose);

      // 并发调用两次 init + 完成后再调一次：单飞且幂等，不重复播种
      await Future.wait([relaunch.init(), relaunch.init()]);
      await relaunch.init();

      expect(flakyDb.seedIfEmptyCalls, 1, reason: '并发与重复 init 仅检查播种一次');
      final meta = await relaunch.db.exerciseMeta('杠铃卧推');
      expect(meta, isNotNull);
      expect(meta!.muscles.main, '肩', reason: '启动不得覆盖用户改过的主肌群');
      expect(meta.muscles.secondary, ['核心']);
      expect(meta.gear, '固定器械');
      expect(await relaunch.db.exerciseMetaCount(), kExerciseLibrary.length);

      // 模板路径直接调用 seedExerciseLibrary 同样保留已有编辑
      await relaunch.planRepo.seedExerciseLibrary();
      final afterTemplateSeed = await relaunch.db.exerciseMeta('杠铃卧推');
      expect(afterTemplateSeed!.muscles.main, '肩');
    });
  });

  group('SessionController.restore() 失败不吞并活跃会话', () {
    test('读库异常向上抛出且不删改活跃会话/偏好，清故障重试后完整恢复训练', () async {
      SharedPreferences.setMockInitialValues(basePrefs());
      final prefs = await SharedPreferences.getInstance();
      final seedDb = Db.forTesting(rawDb);
      final sid = await seedActiveWorkout(
        seedDb,
        prefs,
        exerciseName: '杠铃深蹲',
        weightKg: 80,
        reps: 5,
      );

      final flakyDb = _FlakyDb(rawDb, failSetsOfSessionCount: 1);
      final container = AppContainer(prefs: prefs, db: flakyDb);
      addTearDown(container.dispose);

      await expectLater(
        container.session.restore(),
        throwsA(isA<StateError>()),
        reason: '活跃会话读取失败必须上抛，不能吞掉异常假装空闲',
      );
      expect(container.session.hasActive, isFalse);
      expect(container.session.phase, WorkoutPhase.idle);

      // 库内活跃会话、已记组与 prefs 心跳均保持原样，未做任何删除或作废
      final persisted = await seedDb.sessionById(sid);
      expect(persisted, isNotNull);
      expect(persisted!.status, 'active');
      expect(prefs.getInt('sess.sid'), sid);

      // 故障解除后重试恢复：原会话与已完成组完整回来
      await container.session.restore();
      expect(container.session.hasActive, isTrue);
      expect(container.session.session?.id, sid);
      expect(container.session.exercises.first.name, '杠铃深蹲');
      expect(container.session.workingSetsDone, 1);
    });
  });

  group('LaunchGate 冷启动韧性、自动重试与安全恢复界面', () {
    testWidgets('正常冷启动首帧即渲染开机画面，无额外延迟进入真实 BaojiApp 且只初始化一次', (tester) async {
      setPhoneSurface(tester);
      SharedPreferences.setMockInitialValues(basePrefs(onboarded: true));

      var createCount = 0;
      var readyCount = 0;

      await tester.pumpWidget(
        LaunchGate(
          installDiagnostics: false,
          createContainer: (prefs, diag) {
            createCount++;
            return AppContainer(
              prefs: prefs,
              db: Db.forTesting(rawDb),
              diagOverride: diag,
            );
          },
          onReady: (_) => readyCount++,
          appBuilder: (_, container, onboarded) => BaojiApp(
            container: container,
            onboarded: onboarded,
            showSplash: false,
          ),
        ),
      );

      // 首帧同步可见，不阻塞等待 prefs/DB
      expect(find.byType(SplashPage), findsOneWidget);

      await pumpUntil(
        tester,
        () =>
            find.byType(HomeShell).evaluate().isNotEmpty &&
            find.byType(CircularProgressIndicator).evaluate().isEmpty,
        reason: '正常冷启动应在开机动画结束后无额外延迟进入 HomeShell',
      );

      expect(find.byType(BaojiApp), findsOneWidget);
      expect(find.byType(HomeShell), findsOneWidget);
      expect(find.byType(SplashPage), findsNothing, reason: '不得重复播第二次开机动画');
      expect(createCount, 1);
      expect(readyCount, 1);

      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    });

    testWidgets('瞬时故障自动重试一次无缝恢复：清理失败容器观察者且诊断日志连续', (tester) async {
      SharedPreferences.setMockInitialValues(basePrefs(onboarded: true));
      final prefsForSeed = await tester.runAsync(SharedPreferences.getInstance);
      final sid = await tester.runAsync(
        () => seedActiveWorkout(
          Db.forTesting(rawDb),
          prefsForSeed!,
          exerciseName: '杠铃卧推',
          weightKg: 60,
          reps: 8,
        ),
      );

      final flakyDb = _FlakyDb(rawDb, failActiveSessionCount: 1);
      final created = <AppContainer>[];
      var readyCount = 0;
      AppContainer? readyContainer;

      await tester.pumpWidget(
        LaunchGate(
          installDiagnostics: false,
          autoRetryDelay: const Duration(milliseconds: 50),
          createContainer: (prefs, diag) {
            final c = AppContainer(
              prefs: prefs,
              db: flakyDb,
              diagOverride: diag,
            );
            created.add(c);
            return c;
          },
          onReady: (c) {
            readyCount++;
            readyContainer = c;
          },
          appBuilder: (_, container, onboarded) => const MaterialApp(
            home: Scaffold(body: Text('READY_AUTO_RETRY')),
          ),
        ),
      );

      expect(find.byType(SplashPage), findsOneWidget);

      await pumpUntil(
        tester,
        () => find.text('READY_AUTO_RETRY').evaluate().isNotEmpty,
        reason: '瞬时启动故障应通过一次自动重试无缝进入应用',
      );

      expect(created.length, 2, reason: '首试失败 + 自动重试 1 次成功');
      expect(readyCount, 1, reason: 'onReady 仅在最终成功时触发一次');
      expect(find.byKey(LaunchGate.retryButtonKey), findsNothing);
      expect(readyContainer!.session.hasActive, isTrue);
      expect(readyContainer!.session.session?.id, sid);

      // 诊断连续性：两次尝试共用同一 DiagnosticLog 且保留首试错误记录
      expect(identical(created[0].diag, created[1].diag), isTrue);
      final entries = readyContainer!.diag.entries;
      expect(
        entries.any(
          (e) => e.tag == 'startup' && e.message.contains('attempt 1 failed'),
        ),
        isTrue,
      );
      expect(
        entries.any(
          (e) => e.tag == 'app' && e.message.contains('launch retry #2'),
        ),
        isTrue,
      );

      // 失败容器的 WidgetsBindingObserver 已被移除：触发生命周期切换只记 1 条
      addTearDown(() {
        TestWidgetsFlutterBinding.instance.handleAppLifecycleStateChanged(
          AppLifecycleState.resumed,
        );
      });
      TestWidgetsFlutterBinding.instance.handleAppLifecycleStateChanged(
        AppLifecycleState.paused,
      );
      final pausedLogs = readyContainer!.diag.entries
          .where((e) => e.tag == 'lifecycle' && e.message == 'paused')
          .length;
      expect(pausedLogs, 1, reason: '失败容器观察者必须已注销，不得产生重复生命周期回调');

      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    });

    testWidgets('prefs 持续失败（中文）：仅自动重试一次、不泄露原始报错、连点重试防竞态、恢复补齐诊断', (
      tester,
    ) async {
      SharedPreferences.setMockInitialValues(basePrefs(onboarded: true));
      final thirdAttempt = Completer<SharedPreferences>();
      var prefsCalls = 0;
      var readyCount = 0;
      AppContainer? readyContainer;

      await tester.pumpWidget(
        LaunchGate(
          installDiagnostics: false,
          autoRetryDelay: const Duration(milliseconds: 50),
          loadPrefs: () {
            prefsCalls++;
            if (prefsCalls <= 2) {
              return Future<SharedPreferences>.error(
                StateError('RAW_PREFS_SECRET /data/user/0/prefs.xml'),
              );
            }
            return thirdAttempt.future;
          },
          createContainer: (prefs, diag) => AppContainer(
            prefs: prefs,
            db: Db.forTesting(rawDb),
            diagOverride: diag,
          ),
          onReady: (c) {
            readyCount++;
            readyContainer = c;
          },
          appBuilder: (_, container, onboarded) => const MaterialApp(
            home: Scaffold(body: Text('READY_AFTER_PREFS_RETRY')),
          ),
        ),
      );

      expect(find.byType(SplashPage), findsOneWidget);

      await pumpUntil(
        tester,
        () => find.byKey(LaunchGate.retryButtonKey).evaluate().isNotEmpty,
        reason: '两次尝试失败后应展示内联安全重试页',
      );

      expect(prefsCalls, 2, reason: '仅允许一次自动重试（共 2 次），不得无限重试');
      await tester.pump(const Duration(milliseconds: 400));
      expect(prefsCalls, 2, reason: '停留在失败页期间不得后台继续重试');

      expect(find.text('启动未完成'), findsOneWidget);
      expect(find.text('重试'), findsOneWidget);
      expect(find.textContaining('RAW_PREFS_SECRET'), findsNothing);
      expect(find.textContaining('/data/user/0'), findsNothing);

      // 模拟用户快速连点重试：第一次进入 retrying 并禁用按钮，第二次不得竞态
      await tester.tap(find.byKey(LaunchGate.retryButtonKey));
      await tester.pump();
      expect(find.text('正在重试…'), findsOneWidget);
      await tester.tap(
        find.byKey(LaunchGate.retryButtonKey),
        warnIfMissed: false,
      );
      await tester.pump();
      expect(prefsCalls, 3, reason: '进行中的手动重试必须防竞态，只发起第 3 次');

      final realPrefs = await tester.runAsync(SharedPreferences.getInstance);
      thirdAttempt.complete(realPrefs!);

      await pumpUntil(
        tester,
        () => find.text('READY_AFTER_PREFS_RETRY').evaluate().isNotEmpty,
        reason: '手动重试成功后应立即进入应用（不重播开机动画）',
      );

      expect(readyCount, 1);
      expect(
        readyContainer!.diag.entries.any(
          (e) => e.tag == 'startup' && e.message.contains('attempt 1 failed'),
        ),
        isTrue,
        reason: 'prefs 恢复后应补写启动早期缓冲的诊断记录',
      );

      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    });

    testWidgets('英文环境启动失败展示英文安全重试页且不暴露原始错误', (tester) async {
      tester.platformDispatcher.localeTestValue = const Locale('en');
      addTearDown(() {
        tester.platformDispatcher.localeTestValue = const Locale('zh');
        Lang.setResolved(false);
      });

      await tester.pumpWidget(
        LaunchGate(
          installDiagnostics: false,
          autoRetryDelay: const Duration(milliseconds: 50),
          loadPrefs: () => Future<SharedPreferences>.error(
            Exception('RAW_EN_STORAGE_EXCEPTION_XYZ'),
          ),
          appBuilder: (_, container, onboarded) => const SizedBox.shrink(),
        ),
      );

      await pumpUntil(
        tester,
        () => find.byKey(LaunchGate.retryButtonKey).evaluate().isNotEmpty,
        reason: '英文环境失败后应展示英文安全重试界面',
      );

      expect(find.text('Unable to start'), findsOneWidget);
      expect(find.text('Retry'), findsOneWidget);
      expect(find.textContaining('RAW_EN_STORAGE_EXCEPTION_XYZ'), findsNothing);

      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    });

    testWidgets('端到端：触发器中断播种 + 活跃训练并存 → 安全重试页 → 清故障点击重试 → 193 动作与活跃会话全部恢复进入真实 BaojiApp', (
      tester,
    ) async {
      setPhoneSurface(tester);
      SharedPreferences.setMockInitialValues(basePrefs(onboarded: true));
      final prefsForSeed = await tester.runAsync(SharedPreferences.getInstance);
      final sid = await tester.runAsync(
        () => seedActiveWorkout(
          Db.forTesting(rawDb),
          prefsForSeed!,
          exerciseName: '杠铃卧推',
          weightKg: 60,
          reps: 8,
        ),
      );
      await tester.runAsync(() => rawDb.execute(failSecondMetaTriggerSql));

      var createCount = 0;
      var readyCount = 0;
      AppContainer? readyContainer;

      await tester.pumpWidget(
        LaunchGate(
          installDiagnostics: false,
          autoRetryDelay: const Duration(milliseconds: 50),
          createContainer: (prefs, diag) {
            createCount++;
            return AppContainer(
              prefs: prefs,
              db: Db.forTesting(rawDb),
              diagOverride: diag,
            );
          },
          onReady: (c) {
            readyCount++;
            readyContainer = c;
          },
          appBuilder: (_, container, onboarded) => BaojiApp(
            container: container,
            onboarded: onboarded,
            showSplash: false,
          ),
        ),
      );

      await pumpUntil(
        tester,
        () => find.byKey(LaunchGate.retryButtonKey).evaluate().isNotEmpty,
        reason: '触发器持续失败两次后应停留在安全重试页',
      );

      expect(createCount, 2);
      expect(readyCount, 0);
      expect(find.textContaining('injected'), findsNothing);

      // 两次失败均已完整回滚，且活跃训练未被删改
      final countDuringFail = await tester.runAsync(
        () => Db.forTesting(rawDb).exerciseMetaCount(),
      );
      final sessionDuringFail = await tester.runAsync(
        () => Db.forTesting(rawDb).sessionById(sid!),
      );
      expect(countDuringFail, 0);
      expect(sessionDuringFail?.status, 'active');

      // 故障解除后点击重试，进入真实 BaojiApp 与 HomeShell
      await tester.runAsync(
        () => rawDb.execute('DROP TRIGGER fail_second_meta'),
      );
      await tester.tap(find.byKey(LaunchGate.retryButtonKey));

      await pumpUntil(
        tester,
        () =>
            find.byType(HomeShell).evaluate().isNotEmpty &&
            find.byType(CircularProgressIndicator).evaluate().isEmpty,
        reason: '清故障后点击重试应恢复进入真实 HomeShell',
      );

      expect(find.byType(BaojiApp), findsOneWidget);
      expect(find.byType(HomeShell), findsOneWidget);
      expect(createCount, 3);
      expect(readyCount, 1);

      final countAfterRetry = await tester.runAsync(
        () => Db.forTesting(rawDb).exerciseMetaCount(),
      );
      expect(countAfterRetry, kExerciseLibrary.length);
      expect(readyContainer!.session.hasActive, isTrue);
      expect(readyContainer!.session.session?.id, sid);
      expect(readyContainer!.session.exercises.first.name, '杠铃卧推');
      expect(readyContainer!.session.workingSetsDone, 1);

      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    });
  });
}
