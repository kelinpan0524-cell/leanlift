import 'package:flutter/material.dart';

import '../core/app.dart';
import '../l10n/lang.dart';
import '../services/home_sync.dart';
import 'history_page.dart';
import 'home_page.dart';
import 'local_bridge_page.dart';
import 'plan_page.dart';
import 'settings_page.dart';
import 'stats_page.dart';
import 'theme.dart';
import 'widgets/common.dart';
import 'widgets/home_sync_widgets.dart';

/// 主框架：底部导航（今日 / 计划 / 历史 / 数据 / 设置）。
class HomeShell extends StatefulWidget {
  const HomeShell({super.key});

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> with WidgetsBindingObserver {
  int _index = 0;
  AppContainer? _container;
  HomeSyncService? _homeSync;
  Listenable? _reminderListenable;

  static const _pages = <Widget>[
    HomePage(),
    PlanPage(),
    HistoryPage(),
    StatsPage(),
    SettingsPage(),
  ];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final c = app(context);
    if (!identical(_container, c)) {
      _container = c;
      final sync = HomeSyncService.forBridge(c.bridge);
      _homeSync = sync;
      _reminderListenable = Listenable.merge([sync, c.session]);
      sync.onColdOpen(workoutActive: c.session.hasActive);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final c = _container;
    final sync = _homeSync;
    if (c == null || sync == null) return;
    sync.handleAppLifecycle(state, workoutActive: c.session.hasActive);
  }

  void _openHomeSyncSetup() {
    Navigator.of(context).push(
      MaterialPageRoute<void>(builder: (_) => const LocalBridgePage()),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = app(context);
    final s = c.settings;
    final sync = _homeSync ?? HomeSyncService.forBridge(c.bridge);
    final listenable =
        _reminderListenable ?? Listenable.merge([sync, c.session]);
    return Scaffold(
      backgroundColor: AppTheme.bg,
      // 条件渲染（非 IndexedStack）：切 tab 时页面重建并重新查询，
      // 保证训练/装计划后返回对应页面能看到最新数据。
      body: SafeArea(
        top: true,
        bottom: false,
        child: Column(
          children: [
            ListenableBuilder(
              listenable: listenable,
              builder: (context, _) => HomeSyncReminderBanner(
                service: sync,
                workoutActive: c.session.hasActive,
                onOpenSetup: _openHomeSyncSetup,
              ),
            ),
            Expanded(child: _pages[_index]),
          ],
        ),
      ),
      bottomNavigationBar: AnimatedBuilder(
        // 设置入口红点：启动静默检查发现新版时点亮（只提示，不弹窗）
        animation: s,
        builder: (context, _) {
          final hasUpdate = s.pendingUpdate != null;
          return NavigationBar(
            selectedIndex: _index,
            height: 68,
            onDestinationSelected: (i) => setState(() => _index = i),
            destinations: [
              NavigationDestination(
                  icon: const Icon(Icons.today_outlined),
                  selectedIcon: const Icon(Icons.today),
                  label: tx('今日', en: 'Today')),
              NavigationDestination(
                  icon: const Icon(Icons.calendar_view_week_outlined),
                  selectedIcon: const Icon(Icons.calendar_view_week),
                  label: tx('计划', en: 'Plan')),
              NavigationDestination(
                  icon: const Icon(Icons.history_outlined),
                  selectedIcon: const Icon(Icons.history),
                  label: tx('历史', en: 'History')),
              NavigationDestination(
                  icon: const Icon(Icons.insights_outlined),
                  selectedIcon: const Icon(Icons.insights),
                  label: tx('数据', en: 'Stats')),
              NavigationDestination(
                icon: _badge(hasUpdate, Icons.settings_outlined),
                selectedIcon: _badge(hasUpdate, Icons.settings),
                label: tx('设置', en: 'Settings'),
              ),
            ],
          );
        },
      ),
    );
  }

  Widget _badge(bool visible, IconData icon) => Badge(
        isLabelVisible: visible,
        child: Icon(icon),
      );
}
