import 'package:flutter/material.dart';

import '../core/app.dart';
import '../engine/engine.dart';
import '../engine/superset.dart';
import '../engine/today_plan_edit.dart';
import '../l10n/lang.dart';
import '../l10n/names.dart';
import '../services/weight_prompt.dart';
import 'ai_coach_page.dart';
import 'schedule_views.dart';
import 'settings_subpages.dart';
import 'theme.dart';
import 'today_edit_sheet.dart';
import 'weight_prompt_sheet.dart';
import 'weekly_recap_page.dart';
import 'widgets/common.dart';
import 'workout_page.dart';

/// 首页（今日）：训练进度、今日计划卡、AI 教练入口、上次小结。
class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  bool _loading = true;
  List<Session> _doneThisWeek = [];
  Session? _lastSession;
  SessionStats? _lastStats;
  PlanDay? _todayDay; // 今天该练什么（排程解析：覆盖行 > 循环 > 星期模板）

  @override
  void initState() {
    super.initState();
    // initState 里不能同步读 InheritedWidget，延后一帧再加载
    WidgetsBinding.instance.addPostFrameCallback((_) => _refresh());
  }

  Future<void> _refresh() async {
    final c = app(context);
    await c.planRepo.reload();
    final now = DateTime.now();
    final monday = mondayOf(now);
    final done = await c.db.sessionsBetween(fmtDate(monday), fmtDate(now));
    final last = await c.db.recentSessions(limit: 1);
    SessionStats? stats;
    if (last.isNotEmpty) {
      final ses = await c.db.sessionExercises(last.first.id!);
      final map = await c.db.setsOfSession(last.first.id!);
      // 容量口径与统计页一致：自重动作按 系数×体重 折算（评审拉齐）
      stats = sessionStatsFrom(map, ses, bodyWeightKg: c.settings.bodyWeightKg);
    }
    final today = await c.planRepo.dayForDate(DateTime.now());
    if (!mounted) return;
    setState(() {
      _doneThisWeek = done;
      _lastSession = last.isEmpty ? null : last.first;
      _lastStats = stats;
      _todayDay = today;
      _loading = false;
    });
    _maybeShowAutoShiftNotice(c);
  }

  /// 自动顺延提示（2026-10-04）：启动时扫描到错过的训练日并已顺延，
  /// 这里弹一次提示后清空。训练进行中不弹（不打断红线），提示留到
  /// 下次进首页/下拉刷新再弹。
  void _maybeShowAutoShiftNotice(AppContainer c) {
    final missed = c.pendingAutoShiftDates;
    if (missed.isEmpty) return;
    if (c.session.hasActive) return;
    c.pendingAutoShiftDates = const [];
    final dates = missed.map((d) => '${d.month}/${d.day}').join('、');
    final msg = missed.length == 1
        ? tx('${missed.first.month}/${missed.first.day} 未训练，计划已自动顺延一天',
            en:
                'No workout on ${missed.first.month}/${missed.first.day} — the plan shifted one day later')
        : tx('$dates 共 ${missed.length} 天未训练，计划已自动顺延 ${missed.length} 天',
            en:
                'No workout on $dates — the plan shifted ${missed.length} days later');
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(
        content: Text(msg),
        behavior: SnackBarBehavior.floating,
        duration: const Duration(seconds: 6),
      ));
  }

  @override
  Widget build(BuildContext context) {
    final c = app(context);
    if (_loading) {
      return const Center(child: CircularProgressIndicator());
    }
    final repo = c.planRepo;
    final today = DateTime.now();
    final day = _todayDay;
    final active = c.session.hasActive;
    final planName = repo.activePlan?.name;

    return RefreshIndicator(
      onRefresh: _refresh,
      color: AppTheme.primary,
      child: ListView(
        // SectionCard 自身已带 horizontal: 16 的 Card 外边距；这里不再叠加 16dp，
        // 让今日主卡、周打卡条与次级入口全页统一对齐到 16dp 边缘。
        padding: const EdgeInsets.fromLTRB(0, 8, 0, 24),
        children: [
          _weekDots(today),
          const SizedBox(height: 10),
          if (repo.activePlan == null)
            _noPlanCard(c)
          else ...[
            if (planName != null && planName.isNotEmpty)
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 0, 20, 2),
                child: Text(
                  dname(planName),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    color: AppTheme.textDim,
                    fontSize: 12.5,
                  ),
                ),
              ),
            _todayCard(c, active, day),
          ],
          if (_lastSession != null) _lastSummaryCard(c),
          const SizedBox(height: 6),
          _weeklyRecapEntry(context),
          // AI 教练与未配置提示放在今日训练下方：开练主操作永远在首屏最前面。
          c.settings.aiConfigured
              ? _aiCoachCard(context)
              : _aiCoachHint(context),
        ],
      ),
    );
  }

  /// AI 教练入口卡：保留紫罗兰语义识别，去掉装饰光晕，放在今日主操作下方。
  Widget _aiCoachCard(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
      child: Material(
        color: AppTheme.card,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: BorderSide(color: AppTheme.violet.withValues(alpha: 0.28)),
        ),
        child: InkWell(
          borderRadius: BorderRadius.circular(16),
          onTap: () => Navigator.of(context).push(
            MaterialPageRoute(builder: (_) => const AiCoachPage()),
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
            child: Row(children: [
              Container(
                width: 28,
                height: 28,
                decoration: BoxDecoration(
                  color: AppTheme.violet.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: const Icon(
                  Icons.smart_toy_outlined,
                  size: 16,
                  color: AppTheme.violetSoft,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(tx('AI 教练', en: 'AI Coach'),
                        style: const TextStyle(
                            fontSize: 15, fontWeight: FontWeight.w700)),
                    const SizedBox(height: 2),
                    Text(
                        tx('问训练数据 · 一句话排计划，一键存入 App',
                            en: 'Ask your training data · build a plan in one sentence, save it in one tap'),
                        style: const TextStyle(
                            color: AppTheme.textDim, fontSize: 12)),
                  ],
                ),
              ),
              const Icon(Icons.chevron_right, color: AppTheme.textDim),
            ]),
          ),
        ),
      ),
    );
  }

  /// 未配置 AI 时的降级入口：安静的一行低优先级设置提示，不与今日开练争首屏。
  Widget _aiCoachHint(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 2),
      child: InkWell(
        borderRadius: BorderRadius.circular(12),
        onTap: () async {
          await Navigator.of(context).push(
            MaterialPageRoute(builder: (_) => const AiSettingsPage()),
          );
          if (mounted) setState(() {});
        },
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            child: Row(children: [
              const Icon(Icons.smart_toy_outlined,
                  size: 18, color: AppTheme.textDim),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                    tx('AI 教练 · 未配置，点此设置',
                        en: 'AI Coach · not set up, tap to configure'),
                    style: const TextStyle(
                        color: AppTheme.textDim, fontSize: 13.5)),
              ),
              const Icon(Icons.chevron_right,
                  size: 18, color: AppTheme.textDim),
            ]),
          ),
        ),
      ),
    );
  }

  Widget _weekDots(DateTime today) {
    final monday = mondayOf(today);
    final doneDates = _doneThisWeek.map((s) => s.date).toSet();
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: List.generate(7, (i) {
          final d = monday.add(Duration(days: i));
          final label = ['一', '二', '三', '四', '五', '六', '日'][i];
          final isToday = d.weekday == today.weekday;
          final done = doneDates.contains(fmtDate(d));
          return Column(
            children: [
              Text(
                tx('周$label',
                    en: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][i]),
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: isToday ? FontWeight.w700 : FontWeight.w500,
                  color: isToday
                      ? (done ? AppTheme.primary : AppTheme.text)
                      : AppTheme.textDim,
                ),
              ),
              const SizedBox(height: 6),
              Container(
                width: 22,
                height: 22,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: done
                      ? AppTheme.primary
                      : (isToday ? AppTheme.cardHi : AppTheme.card),
                  border: isToday
                      ? Border.all(
                          color: done ? AppTheme.text : AppTheme.accent,
                          width: 1.5,
                        )
                      : Border.all(
                          color: done
                              ? AppTheme.primary
                              : const Color(0x14FFFFFF),
                        ),
                ),
                child: done
                    ? const Icon(
                        Icons.check_rounded,
                        size: 14,
                        color: Color(0xFF06220F),
                      )
                    : (isToday
                        ? Center(
                            child: Container(
                              width: 6,
                              height: 6,
                              decoration: const BoxDecoration(
                                shape: BoxShape.circle,
                                color: AppTheme.accent,
                              ),
                            ),
                          )
                        : null),
              ),
            ],
          );
        }),
      ),
    );
  }

  Widget _noPlanCard(AppContainer c) {
    return SectionCard(
      title: tx('还没有训练计划', en: 'No Workout Plan Yet'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
              tx('用内置薄肌计划开练，或粘贴自己的计划让 AI 拆解。',
                  en: 'Start with the built-in Baoji Plan, or paste your own plan for AI to parse.'),
              style: const TextStyle(color: AppTheme.textDim)),
          const SizedBox(height: 16),
          FilledButton(
            onPressed: () async {
              final messenger = ScaffoldMessenger.of(context);
              await c.planRepo.installBaojiPlan();
              await _syncLarkDays(c);
              if (mounted) {
                messenger.showSnackBar(SnackBar(
                    content: Text(tx('薄肌计划已就绪', en: 'Baoji Plan is ready')),
                    backgroundColor: AppTheme.cardHi,
                    behavior: SnackBarBehavior.floating));
                _refresh();
              }
            },
            child: Text(tx('一键安装薄肌计划', en: 'Install Baoji Plan')),
          ),
          const SizedBox(height: 8),
          OutlinedButton(
            onPressed: () {
              DefaultTabController.maybeOf(context)?.animateTo(1);
            },
            child: Text(tx('去计划页导入', en: 'Import on Plan page')),
          ),
        ],
      ),
    );
  }

  Widget _todayCard(AppContainer c, bool active, PlanDay? day) {
    if (active) {
      final s = c.session;
      return SectionCard(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(children: [
              Container(
                width: 10, height: 10,
                decoration: const BoxDecoration(
                    color: AppTheme.primary, shape: BoxShape.circle),
              ),
              const SizedBox(width: 8),
              Text(tx('训练进行中', en: 'Workout in Progress'),
                  style: const TextStyle(
                      fontSize: 18, fontWeight: FontWeight.w700)),
            ]),
            const SizedBox(height: 8),
            Text(
                tx(
                    '${dname(s.session!.planDayTitle)} · 第 ${s.curExIdx + 1}/${s.exercises.length} 个动作',
                    en: '${dname(s.session!.planDayTitle)} · Exercise ${s.curExIdx + 1}/${s.exercises.length}'),
                style: const TextStyle(color: AppTheme.textDim)),
            const SizedBox(height: 16),
            BigButton(
              label: tx('继续训练', en: 'Resume Workout'),
              height: 72,
              onPressed: () => _openWorkout(context),
            ),
          ],
        ),
      );
    }
    if (day == null) {
      return SectionCard(
        title: tx('今天是休息日', en: 'Rest Day Today'),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
                tx('恢复也是训练的一部分。想加练或看看本周安排：',
                    en: 'Recovery is part of training. Want an extra session or to check this week:'),
                style: const TextStyle(color: AppTheme.textDim)),
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () =>
                        DefaultTabController.maybeOf(context)?.animateTo(1),
                    child: Text(tx('查看计划', en: 'View Plan')),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: OutlinedButton(
                    onPressed: _starting ? null : () => _pickExtraDay(context),
                    child: Text(tx('今天加练', en: 'Extra Workout Today')),
                  ),
                ),
              ],
            ),
          ],
        ),
      );
    }
    // 今天该练的内容今天已经练完：不再摆「开始训练」引导重练同一份
    // 计划（2026-09-27 Arono 反馈），换成完成态 + 加练入口。
    final todayStr = fmtDate(DateTime.now());
    final trainedToday = _doneThisWeek.any(
        (s) => s.date == todayStr && s.planDayTitle == day.title);
    if (trainedToday) {
      return SectionCard(
        title: tx('今天已练完', en: 'Done for Today'),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.check_circle,
                    color: AppTheme.primary, size: 26),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(dname(day.title),
                      style: const TextStyle(
                          fontSize: 22, fontWeight: FontWeight.w800)),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
                tx('今天的训练已完成，好好休息。还想动一动可以加练：',
                    en: 'Today is in the books. Rest up — or add an extra session if you still feel fresh:'),
                style: const TextStyle(color: AppTheme.textDim)),
            const SizedBox(height: 16),
            BigButton(
              label: tx('今天加练', en: 'Extra Workout Today'),
              height: 64,
              onPressed:
                  _starting ? null : () => _pickExtraDay(context),
            ),
          ],
        ),
      );
    }
    final exs = c.planRepo.exercisesByDayId[day.id] ?? [];
    return SectionCard(
      title: tx('今天该练', en: "Today's Workout"),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(dname(day.title),
              style: const TextStyle(
                  fontSize: 24, fontWeight: FontWeight.w800, height: 1.15)),
          const SizedBox(height: 4),
          Text(
              tx('${exs.length} 个动作 · 约 ${_estimateMin(exs)} 分钟',
                  en: '${exs.length} exercises · ~${_estimateMin(exs)} min'),
              style: const TextStyle(
                color: AppTheme.textDim,
                fontSize: 13.5,
                fontFeatures: [FontFeature.tabularFigures()],
              )),
          const SizedBox(height: 10),
          ...exs.asMap().entries.map((entry) {
                final i = entry.key;
                final e = entry.value;
                // 超级组成员行加 ⇄ 前缀（同标记相邻成组才显示，与训练引擎同口径）
                final grouped = supersetMembersOf(
                        i, [for (final x in exs) x.supersetTag]) !=
                    null;
                return Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          '${grouped ? '⇄ ' : ''}${exname(e.name)}',
                          style: const TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w500,
                            color: AppTheme.text,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Text(
                        '${e.sets}×${e.repsMin}-${e.repsMax}',
                        style: const TextStyle(
                          fontSize: 14,
                          color: AppTheme.textDim,
                          fontFeatures: [FontFeature.tabularFigures()],
                        ),
                      ),
                    ],
                  ),
                );
              }),
          const SizedBox(height: 16),
          BigButton(
            label: tx('开始训练', en: 'Start Workout'),
            height: 76,
            onPressed: (exs.isEmpty || _starting)
                ? null
                : () => _start(context, day, exs),
          ),
          // 「只有 20 分钟」（P2-D）：忙的时候练一点，而不是整场放弃。
          const SizedBox(height: 10),
          SizedBox(
            width: double.infinity,
            child: OutlinedButton.icon(
              onPressed: (exs.isEmpty || _starting)
                  ? null
                  : () => _startShort(context, day, exs),
              icon: const Icon(Icons.timer_outlined, size: 18),
              label: Text(tx('只有 20 分钟', en: 'Only 20 minutes')),
              style: OutlinedButton.styleFrom(
                minimumSize: const Size.fromHeight(50),
                side: const BorderSide(color: Color(0x24FFFFFF)),
              ),
            ),
          ),
          const SizedBox(height: 6),
          _shortSessionHint(exs),
          // 今天不练的出口（2026-09-29）：休息并把之后所有训练推一天。
          Align(
            child: TextButton(
              onPressed: () => _shiftToday(context),
              style: TextButton.styleFrom(
                minimumSize: const Size(48, 44),
                padding:
                    const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
              ),
              child: Text(
                  tx('今天休息？之后全部顺延一天',
                      en: 'Rest today? Shift all later by one'),
                  style: const TextStyle(
                      fontSize: 13, color: AppTheme.textDim)),
            ),
          ),
        ],
      ),
    );
  }

  /// 今天休息 + 全计划顺延一天（与计划页日期弹层共用交互流）。
  Future<void> _shiftToday(BuildContext context) async {
    final c = app(context);
    final plan = c.planRepo.activePlan;
    if (plan?.id == null) return;
    await showShiftAllDayFlow(
      context: context,
      plan: plan!,
      d: DateTime.now(),
      onChanged: () async {
        await _refresh();
        await _syncLarkDays(c);
      },
    );
  }

  int _estimateMin(List<PlanExercise> exs) {
    // 超级组（v9）按轮次估：一轮 = 成员各一组（各约 45s）+ 轮末完整休息
    //（= 最后成员的休息秒数，成员间的转换休息短、已并入轮内不再单算）；
    // 非成员沿用每组「休息+45s」。比逐动作各自累计更贴近真实用时。
    final tags = [for (final e in exs) e.supersetTag];
    var sec = 0;
    var i = 0;
    while (i < exs.length) {
      final t = tags[i];
      var j = i + 1;
      if (t.isNotEmpty) {
        while (j < exs.length && tags[j] == t) {
          j++;
        }
      }
      if (j - i >= 2) {
        final members = exs.sublist(i, j);
        final rounds =
            members.map((m) => m.sets).reduce((a, b) => a > b ? a : b);
        sec += rounds * (members.length * 45 + members.last.restSec);
      } else {
        sec += exs[i].sets * (exs[i].restSec + 45);
      }
      i = j;
    }
    return (sec / 60).ceil();
  }

  /// 「只有 20 分钟」入口下方的小字：说明精简规则、会跳过哪些动作、
  /// 多余组数不练。文案里的动作名走 exname（英文界面同步翻译）。
  Widget _shortSessionHint(List<PlanExercise> exs) {
    final short = shortSessionPlan(exs);
    if (short.isEmpty) return const SizedBox.shrink();
    final dropped = shortSessionDroppedNames(exs);
    final setCut = exs.any((e) => e.sets > kShortSessionSets);
    String? detail;
    if (dropped.isNotEmpty) {
      final names = dropped.map(exname).join(tx('、', en: ', '));
      detail = tx(
          '跳过：$names${setCut ? '；多出的组数不练' : ''}',
          en:
              'Skip: $names${setCut ? '; extra sets are dropped' : ''}');
    } else if (setCut) {
      detail = tx('多出的组数不练', en: 'Extra sets are dropped');
    }
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          // 数字全部从常量生成（kShortSession*）：改精简口径只动
          // today_plan_edit.dart 一处，文案不会各说各话。
          // 「最多 2 组」：组数取 min(原组数, 2)，原 1 组的动作不放大。
          Text(
              tx(
                  '复合优先保留 ${short.length} 个动作 · 每个最多 $kShortSessionSets 组 · 组间休 $kShortSessionRestSec 秒',
                  en:
                      'Keep ${short.length} exercises (compound first) · up to $kShortSessionSets sets each · ${kShortSessionRestSec}s rest'),
              style: const TextStyle(color: AppTheme.textDim, fontSize: 12)),
          if (detail != null) ...[
            const SizedBox(height: 2),
            Text(detail,
                style:
                    const TextStyle(color: AppTheme.textDim, fontSize: 12)),
          ],
        ],
      ),
    );
  }

  /// 本地周复盘入口（P1-E1）：不配 AI Key 也能看「这周练得怎么样、
  /// 下周做什么」。低调一行，不与训练主操作抢视觉。
  Widget _weeklyRecapEntry(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
      child: Material(
        color: AppTheme.card,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
          side: const BorderSide(color: Color(0x0FFFFFFF)),
        ),
        child: InkWell(
          borderRadius: BorderRadius.circular(16),
          onTap: () => Navigator.of(context).push(
            MaterialPageRoute(builder: (_) => const WeeklyRecapPage()),
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
            child: Row(children: [
              Container(
                width: 28,
                height: 28,
                decoration: BoxDecoration(
                  color: AppTheme.primary.withValues(alpha: 0.14),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: const Icon(Icons.assessment_outlined,
                    size: 16, color: AppTheme.primary),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(tx('本周复盘', en: 'Weekly Recap'),
                        style: const TextStyle(
                            fontSize: 15, fontWeight: FontWeight.w700)),
                    const SizedBox(height: 2),
                    Text(
                        tx('这周练得怎么样、下周做什么',
                            en: 'How this week went and what to do next'),
                        style: const TextStyle(
                            color: AppTheme.textDim, fontSize: 12)),
                  ],
                ),
              ),
              const Icon(Icons.chevron_right, color: AppTheme.textDim),
            ]),
          ),
        ),
      ),
    );
  }

  Widget _lastSummaryCard(AppContainer c) {
    final s = _lastSession!;
    final st = _lastStats!;
    return SectionCard(
      title: tx('上次训练', en: 'Last Workout'),
      trailing: Text(
        s.date,
        style: const TextStyle(
          color: AppTheme.textDim,
          fontSize: 13,
          fontFeatures: [FontFeature.tabularFigures()],
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(dname(s.planDayTitle),
              style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w600)),
          const SizedBox(height: 6),
          Text(
              tx(
                  '总容量 ${fmtVolume(st.volume)} · ${st.workingSets} 个正式组 · ${s.durationMin} 分钟',
                  en: 'Total volume ${fmtVolume(st.volume)} · ${st.workingSets} working sets · ${s.durationMin} min'),
              style: const TextStyle(
                color: AppTheme.textDim,
                fontSize: 13.5,
                fontFeatures: [FontFeature.tabularFigures()],
              )),
        ],
      ),
    );
  }

  Future<void> _start(BuildContext context, PlanDay day, List<PlanExercise> exs) async {
    if (_starting) return; // 双击第二击直接忽略（禁用态靠 setState 重建才真实生效）
    final c = app(context);
    if (c.session.hasActive) {
      // 已有进行中的会话：直接继续，防止双击产生孤儿会话
      await _openWorkout(context);
      return;
    }
    setState(() => _starting = true);
    try {
      // 开练前编辑（2026-10-07）：对「今天练什么」做临时调整（增删/换动作、
      // 拖拽排序、改组次），只影响今天、不写回长期计划。null = 取消不开练
      //（return 在 try 内，finally 复位 _starting 回首页）。加练路径
      // _pickExtraDay 汇入本方法，自动获得同能力。
      final edited = await showTodayEditSheet(context, day: day, initial: exs);
      if (edited == null || edited.isEmpty || !context.mounted) return;
      // 开练前顺手记体重（2026-10 开场设置）：开关开且今天还没记过 →
      // 弹底部面板（预填上次体重，训练会话创建之前、不碰训练中禁弹窗红线）。
      // 滑掉 = 取消不开练（与开练前编辑的取消语义一致）；「跳过/保存」= 放行。
      final metrics = await c.db.bodyMetrics();
      final last = metrics.isEmpty ? null : metrics.last;
      if (shouldAskWeightOnStart(
        enabled: c.settings.askWeightOnStart,
        lastMetricDate: last?.date,
        today: fmtDate(DateTime.now()),
      )) {
        if (!context.mounted) return;
        final preset = last?.weightKg ??
            (c.settings.bodyWeightKg > 0 ? c.settings.bodyWeightKg : null);
        final go = await showWeightPromptSheet(context, presetKg: preset);
        if (go != true || !context.mounted) return;
      }
      await c.planRepo.refreshRecommendations(edited);
      await c.session.startFromDay(day: day, planExercises: edited);
      if (!context.mounted) return;
      await _openWorkout(context);
    } finally {
      if (mounted) {
        setState(() => _starting = false);
      } else {
        _starting = false;
      }
    }
  }

  bool _starting = false;

  /// 「只有 20 分钟」开练（P2-D）：生成精简清单后复用 [_start] 的完整
  /// 开始流程（开练前确认 → 体重提醒 → refreshRecommendations →
  /// startFromDay → 打开训练页）。会话挂在今天的计划日上，历史/统计
  /// 照常保存，「今天已练完」也随之点亮；长期计划模板不动。
  Future<void> _startShort(
      BuildContext context, PlanDay day, List<PlanExercise> exs) async {
    final short = shortSessionPlan(exs);
    if (short.isEmpty) return;
    await _start(context, day, short);
  }

  /// 休息日临时加练：弹出计划里有动作的训练日让用户挑一个开练。
  Future<void> _pickExtraDay(BuildContext context) async {
    final c = app(context);
    final plan = c.planRepo.activePlan;
    if (plan == null) return;
    final days = await c.db.planDays(plan.id!);
    final exByDay =
        await c.db.daysExercisesMap(days.map((d) => d.id!).toList());
    final trainable = [
      for (final d in days)
        if ((exByDay[d.id] ?? const <PlanExercise>[]).isNotEmpty) d,
    ];
    if (!context.mounted) return;
    if (trainable.isEmpty) {
      toast(
          context,
          tx('当前计划还没有编排动作，先去计划页添加',
              en: 'No exercises in this plan yet. Add some on the Plan page first.'));
      return;
    }
    await showModalBottomSheet<void>(
      context: context,
      backgroundColor: AppTheme.card,
      shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(top: Radius.circular(20))),
      builder: (ctx) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          padding: const EdgeInsets.fromLTRB(16, 16, 16, 16),
          children: [
            Text(tx('加练哪一天的内容？', en: 'Pick a Day to Train'),
                style: const TextStyle(
                    fontSize: 18, fontWeight: FontWeight.w700)),
            const SizedBox(height: 4),
            Text(
                tx('加练按该日的完整动作清单开练，记录照常保存。',
                    en: 'Extra sessions run the full exercise list of that day and are saved as usual.'),
                style: const TextStyle(
                    color: AppTheme.textDim, fontSize: 12)),
            const SizedBox(height: 8),
            for (final d in trainable)
              ListTile(
                leading: const Icon(Icons.fitness_center,
                    color: AppTheme.primary),
                title: Text(dname(d.title)),
                subtitle: Text(
                    tx(
                        '${(exByDay[d.id] ?? const <PlanExercise>[]).length} 个动作',
                        en: '${(exByDay[d.id] ?? const <PlanExercise>[]).length} exercises'),
                    style: const TextStyle(fontSize: 12)),
                onTap: () {
                  Navigator.pop(ctx);
                  _start(context, d, exByDay[d.id!]!);
                },
              ),
          ],
        ),
      ),
    );
  }

  /// 激活计划的未来训练日写入飞书日历（安装/导入计划后调用）。
  Future<void> _syncLarkDays(AppContainer c) async {
    final planId = c.planRepo.activePlan?.id;
    if (planId == null) return;
    final specs = await c.planRepo.larkSpecsForPlan(planId);
    await c.lark.syncUpcomingDays(days: specs);
  }

  Future<void> _openWorkout(BuildContext context) async {
    await Navigator.of(context).push(MaterialPageRoute(
      fullscreenDialog: true,
      builder: (_) => const WorkoutPage(),
    ));
    if (mounted) _refresh();
  }
}
