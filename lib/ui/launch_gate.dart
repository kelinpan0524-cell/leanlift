import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/app.dart';
import '../l10n/lang.dart';
import '../services/diagnostic_log.dart';
import 'splash_page.dart';
import 'theme.dart';

typedef LaunchPrefsLoader = Future<SharedPreferences> Function();
typedef LaunchContainerFactory = AppContainer Function(
  SharedPreferences prefs,
  DiagnosticLog diag,
);
typedef LaunchReadyCallback = void Function(AppContainer container);
typedef LaunchAppBuilder = Widget Function(
  BuildContext context,
  AppContainer container,
  bool onboarded,
);

AppContainer _defaultCreateContainer(
  SharedPreferences prefs,
  DiagnosticLog diag,
) =>
    AppContainer(prefs: prefs, diagOverride: diag);

void _noopReady(AppContainer _) {}

enum _LaunchStage { launching, failed, retrying, ready }

/// 冷启动韧性门禁：
/// - 首帧立即渲染开机画面，不再在 `runApp()` 前阻塞等待 prefs/SQLite；
/// - 正常启动与开机动画并行，零额外延迟无缝进入主应用；
/// - 瞬时启动故障自动静默重试一次（单飞防竞态、复用诊断日志、清理失败容器观察者）；
/// - 持续失败时展示中英双语安全重试页（不暴露原始错误、不删用户数据）。
class LaunchGate extends StatefulWidget {
  const LaunchGate({
    super.key,
    required this.appBuilder,
    this.loadPrefs = SharedPreferences.getInstance,
    this.createContainer = _defaultCreateContainer,
    this.onReady = _noopReady,
    this.installDiagnostics = true,
    this.autoRetryDelay = const Duration(milliseconds: 250),
  });

  static const Key retryButtonKey = ValueKey<String>('startup_retry_button');

  final LaunchAppBuilder appBuilder;
  final LaunchPrefsLoader loadPrefs;
  final LaunchContainerFactory createContainer;
  final LaunchReadyCallback onReady;
  final bool installDiagnostics;
  final Duration autoRetryDelay;

  @override
  State<LaunchGate> createState() => _LaunchGateState();
}

class _LaunchGateState extends State<LaunchGate> {
  _LaunchStage _stage = _LaunchStage.launching;
  bool _splashDone = false;
  bool _inFlight = false;
  bool _autoRetryUsed = false;
  bool _readyNotified = false;
  bool _disposed = false;
  int _attemptCount = 0;

  SharedPreferences? _prefs;
  DiagnosticLog? _diag;
  final List<({String tag, String message})> _pendingDiag = [];
  LangPref _launchLangPref = LangPref.system;

  AppContainer? _activeAttemptContainer;
  AppContainer? _container;
  bool _onboarded = false;

  @override
  void initState() {
    super.initState();
    _syncLang();
    unawaited(
      Future<void>.microtask(() => _runLaunchCycle(allowAutoRetry: true)),
    );
  }

  @override
  void dispose() {
    _disposed = true;
    final inFlight = _activeAttemptContainer;
    _activeAttemptContainer = null;
    if (inFlight != null && !identical(inFlight, _container)) {
      inFlight.dispose();
    }
    _container?.dispose();
    _container = null;
    super.dispose();
  }

  LangPref _readLangPref(SharedPreferences? prefs) {
    if (prefs == null) return LangPref.system;
    try {
      return switch (prefs.getString('set.lang')) {
        'zh' => LangPref.zh,
        'en' => LangPref.en,
        _ => LangPref.system,
      };
    } catch (_) {
      return LangPref.system;
    }
  }

  void _syncLang([SharedPreferences? prefs]) {
    if (prefs != null) {
      _launchLangPref = _readLangPref(prefs);
    }
    final systemLocale = WidgetsBinding.instance.platformDispatcher.locale;
    Lang.setResolved(Lang.resolve(_launchLangPref, systemLocale) == 'en');
  }

  DiagnosticLog _ensureDiag(SharedPreferences prefs) {
    var diag = _diag;
    if (diag == null) {
      diag = DiagnosticLog(prefs);
      if (widget.installDiagnostics) {
        diag.install();
      }
      _diag = diag;
    }
    if (_pendingDiag.isNotEmpty) {
      for (final item in _pendingDiag) {
        diag.log(item.tag, item.message);
      }
      _pendingDiag.clear();
    }
    return diag;
  }

  void _recordDiag(String tag, String message) {
    final diag = _diag;
    if (diag != null) {
      diag.log(tag, message);
    } else {
      _pendingDiag.add((tag: tag, message: message));
    }
  }

  void _recordDiagError(
    String tag,
    String context,
    Object error,
    StackTrace stack,
  ) {
    final diag = _diag;
    if (diag != null) {
      diag.logError(tag, '$context: $error', stack);
    } else {
      final top = stack.toString().split('\n').take(6).join('\n');
      _pendingDiag.add((tag: tag, message: '$context: $error\n$top'));
    }
  }

  void _onSplashDone() {
    if (_disposed || !mounted || _splashDone) return;
    setState(() {
      _splashDone = true;
      if (_container != null && _stage == _LaunchStage.launching) {
        _stage = _LaunchStage.ready;
      }
    });
  }

  void _onRetryPressed() {
    if (_inFlight || _disposed || _stage != _LaunchStage.failed) return;
    setState(() {
      _stage = _LaunchStage.retrying;
    });
    unawaited(_runLaunchCycle(allowAutoRetry: false));
  }

  Future<void> _runLaunchCycle({required bool allowAutoRetry}) async {
    if (_inFlight || _disposed || _stage == _LaunchStage.ready) return;
    _inFlight = true;
    try {
      while (!_disposed && mounted) {
        _attemptCount++;
        final attempt = _attemptCount;
        final ok = await _trySingleAttempt(attempt);
        if (ok || _disposed || !mounted) return;
        if (allowAutoRetry && !_autoRetryUsed) {
          _autoRetryUsed = true;
          _recordDiag(
            'startup',
            'scheduling automatic retry after attempt $attempt',
          );
          if (widget.autoRetryDelay > Duration.zero) {
            await Future<void>.delayed(widget.autoRetryDelay);
          } else {
            await Future<void>.value();
          }
          if (_disposed || !mounted) return;
          continue;
        }
        setState(() {
          _splashDone = true;
          _stage = _LaunchStage.failed;
        });
        return;
      }
    } finally {
      _inFlight = false;
    }
  }

  Future<bool> _trySingleAttempt(int attempt) async {
    AppContainer? container;
    try {
      final prefs = _prefs ?? await Future<SharedPreferences>.sync(widget.loadPrefs);
      if (_disposed || !mounted) return false;
      _prefs = prefs;
      _syncLang(prefs);

      final diag = _ensureDiag(prefs);
      diag.log('app', attempt == 1 ? 'launch' : 'launch retry #$attempt');

      container = widget.createContainer(prefs, diag);
      _activeAttemptContainer = container;
      await container.init();

      if (_disposed || !mounted) {
        container.dispose();
        return false;
      }

      final onboarded = prefs.get('onboarded') == true;
      _container = container;
      _onboarded = onboarded;
      _activeAttemptContainer = null;
      container = null;

      if (!_readyNotified) {
        _readyNotified = true;
        try {
          widget.onReady(_container!);
        } catch (error, stack) {
          _recordDiagError('startup', 'onReady failed', error, stack);
        }
      }

      if (_splashDone) {
        setState(() {
          _stage = _LaunchStage.ready;
        });
      }
      return true;
    } catch (error, stack) {
      _recordDiagError('startup', 'attempt $attempt failed', error, stack);
      if (identical(_activeAttemptContainer, container)) {
        _activeAttemptContainer = null;
      }
      container?.dispose();
      return false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final ready = _container;
    if (_stage == _LaunchStage.ready && ready != null) {
      return widget.appBuilder(context, ready, _onboarded);
    }
    _syncLang();
    final locale = switch (_launchLangPref) {
      LangPref.zh => const Locale('zh'),
      LangPref.en => const Locale('en'),
      LangPref.system => null,
    };
    return MaterialApp(
      key: const ValueKey<String>('launch_gate_app'),
      title: tx('薄肌训练计时器', en: 'Baoji Timer'),
      debugShowCheckedModeBanner: false,
      theme: AppTheme.dark,
      locale: locale,
      supportedLocales: const [Locale('zh'), Locale('en')],
      localizationsDelegates: const [
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      builder: (context, child) {
        _syncLang();
        return child!;
      },
      home: _stage == _LaunchStage.launching
          ? SplashPage(
              key: const ValueKey<String>('launch_splash'),
              onDone: _onSplashDone,
            )
          : _LaunchFailureView(
              retrying: _stage == _LaunchStage.retrying,
              onRetry: _onRetryPressed,
            ),
    );
  }
}

class _LaunchFailureView extends StatelessWidget {
  const _LaunchFailureView({
    required this.retrying,
    required this.onRetry,
  });

  final bool retrying;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AppTheme.bg,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Container(
                padding: const EdgeInsets.all(24),
                decoration: BoxDecoration(
                  color: AppTheme.card,
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(color: const Color(0x0FFFFFFF)),
                ),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const Icon(
                      Icons.error_outline_rounded,
                      size: 44,
                      color: AppTheme.warn,
                    ),
                    const SizedBox(height: 16),
                    Text(
                      tx('启动未完成', en: 'Unable to start'),
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                        fontSize: 20,
                        fontWeight: FontWeight.w700,
                        color: AppTheme.text,
                      ),
                    ),
                    const SizedBox(height: 10),
                    Text(
                      tx(
                        '读取本地设置或训练数据时遇到问题，你的训练记录不会被删除。请点击重试；若仍无法打开，可关闭后重新打开应用。',
                        en: 'Something went wrong while loading local settings or workout data. Your workout records were not deleted. Tap Retry, or reopen the app if this persists.',
                      ),
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                        fontSize: 14,
                        height: 1.5,
                        color: AppTheme.textDim,
                      ),
                    ),
                    const SizedBox(height: 24),
                    FilledButton(
                      key: LaunchGate.retryButtonKey,
                      onPressed: retrying ? null : onRetry,
                      child: Text(
                        retrying
                            ? tx('正在重试…', en: 'Retrying...')
                            : tx('重试', en: 'Retry'),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
