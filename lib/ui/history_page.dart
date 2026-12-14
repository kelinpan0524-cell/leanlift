import 'package:flutter/material.dart';

import '../engine/engine.dart';
import '../engine/superset.dart';
import '../engine/weight_unit.dart' show WeightUnits, fmtVal, lbToKg, unitLabel;
import '../l10n/lang.dart';
import '../l10n/names.dart';
import 'heart_rate_page.dart';
import 'theme.dart';
import 'widgets/common.dart';

/// 日历表头星期缩写（仅展示用；中文单字为键）。
const _weekdayEn = {
  '一': 'Mon',
  '二': 'Tue',
  '三': 'Wed',
  '四': 'Thu',
  '五': 'Fri',
  '六': 'Sat',
  '日': 'Sun',
};

IconData _impressionIcon(int v) => switch (v) {
      1 => Icons.sentiment_dissatisfied,
      3 => Icons.sentiment_satisfied_alt,
      _ => Icons.sentiment_neutral,
    };

Color _impressionColor(int v) => switch (v) {
      1 => AppTheme.warn,
      3 => AppTheme.primary,
      _ => AppTheme.textDim,
    };

/// 历史页：月历 + 当日训练明细。
class HistoryPage extends StatefulWidget {
  const HistoryPage({super.key});

  @override
  State<HistoryPage> createState() => _HistoryPageState();
}

class _HistoryPageState extends State<HistoryPage> {
  DateTime _month = DateTime(DateTime.now().year, DateTime.now().month, 1);
  Map<String, List<Session>> _byDate = {};
  bool _loading = true;
  String? _selected;
  bool _showAllDates = false;
  // 明细 future 按 session id 缓存：点日期切换不再重查全部卡片
  final Map<int, Future<List<Widget>>> _detailFutures = {};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
  }

  Future<void> _load() async {
    final c = app(context);
    final first = _month;
    final last = DateTime(_month.year, _month.month + 1, 0);
    final sessions = await c.db.sessionsBetween(fmtDate(first), fmtDate(last));
    final map = <String, List<Session>>{};
    for (final s in sessions) {
      map.putIfAbsent(s.date, () => []).add(s);
    }
    if (!mounted) return;
    setState(() {
      _byDate = map;
      _detailFutures.clear();
      _loading = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return const Center(child: CircularProgressIndicator());
    }
    final daysInMonth = DateTime(_month.year, _month.month + 1, 0).day;
    final firstWeekday = DateTime(_month.year, _month.month, 1).weekday;
    final today = fmtDate(DateTime.now());

    return ListView(
      // Card / SectionCard 自身已带 horizontal: 16 外边距；这里不再叠加，
      // 给 7 列月历格子留出更宽裕的单手触控宽度，并与下方明细卡边缘对齐。
      padding: const EdgeInsets.fromLTRB(0, 8, 0, 24),
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              IconButton(
                tooltip: tx('上个月', en: 'Previous month'),
                constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                onPressed: () {
                  setState(() {
                    _month = DateTime(_month.year, _month.month - 1, 1);
                    _selected = null; // 切月清空选中，避免跨月残留
                    _loading = true;
                  });
                  _load();
                },
                icon: const Icon(Icons.chevron_left),
              ),
              const SizedBox(width: 8),
              Text(
                tx('${_month.year} 年 ${_month.month} 月',
                    en: '${_month.year}-${_month.month}'),
                style: const TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                  fontFeatures: [FontFeature.tabularFigures()],
                ),
              ),
              const SizedBox(width: 8),
              IconButton(
                tooltip: tx('下个月', en: 'Next month'),
                constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                onPressed: () {
                  setState(() {
                    _month = DateTime(_month.year, _month.month + 1, 1);
                    _selected = null;
                    _loading = true;
                  });
                  _load();
                },
                icon: const Icon(Icons.chevron_right),
              ),
            ],
          ),
        ),
        const SizedBox(height: 4),
        Card(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(10, 12, 10, 10),
            child: Column(
              children: [
                Row(
                  children: [
                    for (final w in ['一', '二', '三', '四', '五', '六', '日'])
                      Expanded(
                        child: Center(
                          child: Text(
                            tx('周$w', en: _weekdayEn[w]),
                            style: const TextStyle(
                              color: AppTheme.textDim,
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
                const SizedBox(height: 8),
                ..._calendarRows(daysInMonth, firstWeekday, today),
                const SizedBox(height: 10),
                Wrap(
                  alignment: WrapAlignment.center,
                  spacing: 14,
                  runSpacing: 4,
                  children: [
                    _calendarLegendItem(
                      label: tx('已练', en: 'Trained'),
                      swatch: Container(
                        width: 8,
                        height: 8,
                        decoration: const BoxDecoration(
                          shape: BoxShape.circle,
                          color: AppTheme.primary,
                        ),
                      ),
                    ),
                    _calendarLegendItem(
                      label: tx('今天', en: 'Today'),
                      swatch: Container(
                        width: 9,
                        height: 9,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          border: Border.all(
                            color: AppTheme.accent,
                            width: 1.5,
                          ),
                        ),
                      ),
                    ),
                    _calendarLegendItem(
                      label: tx('已选', en: 'Selected'),
                      swatch: Container(
                        width: 9,
                        height: 9,
                        decoration: BoxDecoration(
                          color: AppTheme.primary,
                          borderRadius: BorderRadius.circular(3),
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 6),
                Text(
                  tx('点日期看当天明细 · 长按下方训练卡可删除误记的记录',
                      en: 'Tap a date for details · Long-press a workout card below to delete it'),
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: AppTheme.textDim, fontSize: 12),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 8),
        ..._dayDetailSections(),
      ],
    );
  }

  Widget _calendarLegendItem({required String label, required Widget swatch}) {
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        swatch,
        const SizedBox(width: 5),
        Text(
          label,
          style: const TextStyle(color: AppTheme.textDim, fontSize: 11.5),
        ),
      ],
    );
  }

  List<Widget> _calendarRows(int daysInMonth, int firstWeekday, String today) {
    final rows = <Widget>[];
    var cell = 1 - (firstWeekday - 1);
    while (cell <= daysInMonth) {
      final cells = <Widget>[];
      for (var i = 0; i < 7; i++, cell++) {
        if (cell < 1 || cell > daysInMonth) {
          cells.add(const Expanded(child: SizedBox(height: 48)));
          continue;
        }
        final d = fmtDate(DateTime(_month.year, _month.month, cell));
        final has = _byDate.containsKey(d);
        final isToday = d == today;
        final isSelected = _selected == d;
        final Color? fillColor = isSelected
            ? AppTheme.primary
            : (has
                ? AppTheme.primary.withValues(alpha: 0.16)
                : (isToday ? AppTheme.cardHi : null));
        final BoxBorder? border = isSelected && isToday
            ? Border.all(color: AppTheme.text, width: 2)
            : (isToday
                ? Border.all(color: AppTheme.accent, width: 1.5)
                : (has && !isSelected
                    ? Border.all(
                        color: AppTheme.primary.withValues(alpha: 0.4),
                        width: 1,
                      )
                    : null));
        final Color numColor = isSelected
            ? const Color(0xFF06220F)
            : (has
                ? AppTheme.primary
                : (isToday
                    ? AppTheme.text
                    : AppTheme.textDim.withValues(alpha: 0.72)));
        final Color? dotColor = isSelected
            ? const Color(0xFF06220F)
            : (has ? AppTheme.primary : (isToday ? AppTheme.accent : null));

        cells.add(
          Expanded(
            child: Padding(
              padding: const EdgeInsets.all(2),
              child: Semantics(
                button: has,
                selected: isSelected,
                label: tx(
                  '$d${isToday ? '，今天' : ''}${has ? '，有训练记录' : ''}',
                  en: '$d${isToday ? ', today' : ''}${has ? ', workout logged' : ''}',
                ),
                child: Material(
                  color: fillColor ?? Colors.transparent,
                  borderRadius: BorderRadius.circular(10),
                  child: InkWell(
                    borderRadius: BorderRadius.circular(10),
                    onTap: has ? () => _selectDate(d) : null,
                    child: Container(
                      constraints: const BoxConstraints(minHeight: 48),
                      padding: const EdgeInsets.symmetric(vertical: 4),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(10),
                        border: border,
                      ),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Text(
                            '$cell',
                            style: TextStyle(
                              fontSize: 14,
                              color: numColor,
                              fontWeight: isSelected || isToday
                                  ? FontWeight.w800
                                  : (has ? FontWeight.w700 : FontWeight.w400),
                              fontFeatures: const [
                                FontFeature.tabularFigures(),
                              ],
                            ),
                          ),
                          const SizedBox(height: 3),
                          if (dotColor != null)
                            Container(
                              width: 4,
                              height: 4,
                              decoration: BoxDecoration(
                                shape: BoxShape.circle,
                                color: dotColor,
                              ),
                            )
                          else
                            const SizedBox(height: 4),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      }
      rows.add(Row(children: cells));
    }
    return rows;
  }

  void _selectDate(String d) {
    setState(() => _selected = _selected == d ? null : d);
  }

  List<Widget> _dayDetailSections() {
    final dates = (_selected != null) ? [_selected!] : _byDate.keys.toList()
      ..sort((a, b) => b.compareTo(a));
    final out = <Widget>[];
    if (_selected != null) {
      out.add(
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 0, 12, 2),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  tx('已选 $_selected', en: 'Selected $_selected'),
                  style: const TextStyle(
                    color: AppTheme.textDim,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    fontFeatures: [FontFeature.tabularFigures()],
                  ),
                ),
              ),
              TextButton(
                onPressed: () => setState(() => _selected = null),
                style: TextButton.styleFrom(
                  minimumSize: const Size(48, 40),
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                ),
                child: Text(tx('查看本月全部', en: 'Show all month')),
              ),
            ],
          ),
        ),
      );
    }
    final visibleDates = _selected != null
        ? dates.take(1)
        : (_showAllDates ? dates : dates.take(10));
    for (final date in visibleDates) {
      final sessions = _byDate[date];
      if (sessions == null) continue;
      for (final s in sessions) {
        out.add(_sessionCard(s));
      }
    }
    if (_selected == null && !_showAllDates && dates.length > 10) {
      out.add(
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
          child: SizedBox(
            width: double.infinity,
            child: OutlinedButton(
              onPressed: () => setState(() => _showAllDates = true),
              child: Text(
                tx('展开其余 ${dates.length - 10} 天',
                    en: 'Show ${dates.length - 10} more days'),
              ),
            ),
          ),
        ),
      );
    }
    if (out.isEmpty) {
      out.add(
        SectionCard(
          padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
          child: SizedBox(
            width: double.infinity,
            child: Column(
              children: [
                const Icon(
                  Icons.calendar_today_outlined,
                  size: 26,
                  color: AppTheme.textDim,
                ),
                const SizedBox(height: 10),
                Text(
                  tx('本月还没有训练记录', en: 'No workouts logged this month yet'),
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    color: AppTheme.text,
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 6),
                Text(
                  tx(
                    '在「今日」完成一次训练后，记录会自动出现在这里；也可以点上方箭头翻看前几个月。',
                    en: 'Completed workouts from Today appear here automatically, or use the arrows above to browse earlier months.',
                  ),
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    color: AppTheme.textDim,
                    fontSize: 13,
                    height: 1.45,
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }
    return out;
  }

  Widget _sessionCard(Session s) {
    return FutureBuilder<List<Widget>>(
      future: _detailFutures.putIfAbsent(s.id!, () => _sessionDetailWidgets(s)),
      builder: (context, snap) {
        return SectionCard(
          // 标题只放日期（定长不折行）：日期+计划题拆两行后，
          // 长标题不会再把「2026-09-26」从中间折断（2026-09-26 Arono）
          title: s.date,
          trailing: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              // 主观自评（v8 起总结页可选填）：一眼看出那天的状态
              if (s.impression != null)
                Icon(
                  _impressionIcon(s.impression!),
                  size: 16,
                  color: _impressionColor(s.impression!),
                ),
              if (s.impression != null) const SizedBox(width: 4),
              Text(
                s.status == 'quit'
                    ? tx('已中断', en: 'Interrupted')
                    : tx('${s.durationMin} 分钟', en: '${s.durationMin} min'),
                style: const TextStyle(color: AppTheme.textDim, fontSize: 13),
              ),
            ],
          ),
          // 长按删除误开的训练（配合训练页"放弃本次"，P1-12）；
          // 读屏语义：标签完整朗读 + "双击并按住"提示作为长按的替代路径
          semanticsLabel: tx(
              '${s.date} ${dname(s.planDayTitle)} 的训练记录${s.status == 'quit' ? '，已中断' : ''}',
              en: 'Workout record: ${s.date} ${dname(s.planDayTitle)}${s.status == 'quit' ? ' (interrupted)' : ''}'),
          longPressHint: tx('双击并按住，删除这条训练记录',
              en: 'Double-tap and hold to delete this workout record'),
          onLongPress: () => _deleteSession(s),
          child: snap.hasData
              ? Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: snap.data!,
                )
              : const Padding(
                  padding: EdgeInsets.all(8),
                  child: SizedBox(
                    height: 20,
                    width: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
        );
      },
    );
  }

  /// 长按删除单次训练记录（含全部组记录，不可恢复）。
  Future<void> _deleteSession(Session s) async {
    final ok = await confirmDialog(
      context,
      tx('删除这次训练？', en: 'Delete This Workout?'),
      tx(
          '${s.date} · ${dname(s.planDayTitle)} 的全部记录将被删除，用于清理误开的训练。此操作无法撤销。',
          en: 'All records of ${s.date} · ${dname(s.planDayTitle)} will be deleted, to clean up a workout started by mistake. This cannot be undone.'),
      okLabel: tx('删除', en: 'Delete'),
    );
    if (!ok || !mounted) return;
    final c = app(context);
    await c.db.deleteSession(s.id!);
    _detailFutures.remove(s.id!);
    await _load();
    if (mounted) toast(context, tx('已删除', en: 'Deleted'));
  }

  Future<List<Widget>> _sessionDetailWidgets(Session s) async {
    final c = app(context);
    final ses = await c.db.sessionExercises(s.id!);
    final map = await c.db.setsOfSession(s.id!);
    final widgets = buildSessionDetailRows(
      s,
      ses,
      map,
      bodyWeightKg: c.settings.bodyWeightKg,
      onTapSet: (ex, set) => _showEditSetSheet(s, ex, set),
    );
    // 心率曲线（2026-10-17）：该场训练连过心率设备才有采样，
    // 附在明细行末尾（与总结页同一条曲线块，无 AI 按钮）。
    final hr = await c.db.hrSamplesOfSession(s.id!);
    if (hr.length >= 2) {
      widgets.add(
        Padding(
          padding: const EdgeInsets.only(top: 10),
          child: HrChartBlock(points: hr),
        ),
      );
    }
    return widgets;
  }

  Future<void> _showEditSetSheet(
    Session s,
    SessionExercise se,
    SetEntry set,
  ) async {
    final changed = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      backgroundColor: AppTheme.card,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (_) => _EditSetSheet(se: se, set: set),
    );
    if (changed == true && mounted) {
      if (s.id != null) _detailFutures.remove(s.id!);
      await _load();
      if (mounted) toast(context, tx('记录已更新', en: 'Set updated'));
    }
  }
}

class _EditSetSheet extends StatefulWidget {
  const _EditSetSheet({
    required this.se,
    required this.set,
  });

  final SessionExercise se;
  final SetEntry set;

  @override
  State<_EditSetSheet> createState() => _EditSetSheetState();
}

class _EditSetSheetState extends State<_EditSetSheet> {
  late final bool _timed;
  late final String _initWeightText;
  late final TextEditingController _weightCtrl;
  late final TextEditingController _repsCtrl;
  late String _kind;
  int? _rir;
  String? _err;

  @override
  void initState() {
    super.initState();
    _timed = isTimedLogging(widget.se.logging);
    _initWeightText = fmtVal(widget.set.weightKg);
    _weightCtrl = TextEditingController(text: _initWeightText);
    _repsCtrl = TextEditingController(
      text: '${_timed ? (widget.set.durationSec ?? widget.set.reps) : widget.set.reps}',
    );
    _kind = widget.set.kind;
    _rir = widget.set.rirRecorded ? widget.set.rir : null;
  }

  @override
  void dispose() {
    _weightCtrl.dispose();
    _repsCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final se = widget.se;
    final set = widget.set;
    return Padding(
      padding: EdgeInsets.fromLTRB(
        20,
        16,
        20,
        MediaQuery.viewInsetsOf(context).bottom + 20,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              tx('编辑记录 · ${exname(se.name)}',
                  en: 'Edit Set · ${exname(se.name)}'),
              style: const TextStyle(
                  fontSize: 17, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _weightCtrl,
              keyboardType: const TextInputType.numberWithOptions(
                  decimal: true, signed: true),
              decoration: InputDecoration(
                labelText: tx('重量（${unitLabel()}，0=自重，负数为辅助配重）',
                    en: 'Weight (${unitLabel()}, 0=BW, negative=assisted)'),
                errorText: _err,
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _repsCtrl,
              keyboardType: TextInputType.number,
              decoration: InputDecoration(
                labelText: _timed
                    ? tx('时长（秒）', en: 'Duration (s)')
                    : tx('次数', en: 'Reps'),
              ),
            ),
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              children: [
                for (final k in [
                  (SetKind.warmup, tx('热身', en: 'Warm-up')),
                  (SetKind.working, tx('正式', en: 'Working')),
                  (SetKind.failure, tx('力竭', en: 'Failure')),
                ])
                  ChoiceChip(
                    label: Text(k.$2),
                    selected: _kind == k.$1,
                    onSelected: (_) => setState(() => _kind = k.$1),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            Wrap(
              spacing: 6,
              children: [
                ChoiceChip(
                  label: Text(tx('余力未记', en: 'RIR —')),
                  selected: _rir == null,
                  onSelected: (_) => setState(() => _rir = null),
                ),
                for (var v = 0; v <= 5; v++)
                  ChoiceChip(
                    label: Text('RIR $v'),
                    selected: _rir == v,
                    onSelected: (_) => setState(() => _rir = v),
                  ),
              ],
            ),
            const SizedBox(height: 14),
            Row(
              children: [
                TextButton.icon(
                  style: TextButton.styleFrom(
                      foregroundColor: AppTheme.danger),
                  icon: const Icon(Icons.delete_outline, size: 18),
                  label: Text(tx('删除本组', en: 'Delete set')),
                  onPressed: set.id == null
                      ? null
                      : () async {
                          final db = app(context).db;
                          final nav = Navigator.of(context);
                          final ok = await confirmDialog(
                            context,
                            tx('删除这组记录？', en: 'Delete this set?'),
                            tx('删除后无法恢复。',
                                en: 'This cannot be undone.'),
                            okLabel: tx('删除', en: 'Delete'),
                          );
                          if (!ok || !mounted) return;
                          await db.deleteSet(set.id!);
                          if (mounted) nav.pop(true);
                        },
                ),
                const Spacer(),
                FilledButton(
                  onPressed: () async {
                    final rawW = double.tryParse(
                        _weightCtrl.text.trim().replaceAll(',', '.'));
                    final rawR = int.tryParse(_repsCtrl.text.trim());
                    if (rawW == null || rawR == null || rawR <= 0) {
                      setState(() {
                        _err = tx('请输入有效重量与正整数次数/秒数',
                            en: 'Enter a valid weight and positive reps/seconds');
                      });
                      return;
                    }
                    final db = app(context).db;
                    final nav = Navigator.of(context);
                    final wKg = _weightCtrl.text.trim() == _initWeightText
                        ? set.weightKg
                        : (WeightUnits.isLb ? lbToKg(rawW) : rawW);
                    await db.updateSet(SetEntry(
                      id: set.id,
                      sessionExerciseId: set.sessionExerciseId,
                      weightKg: wKg,
                      reps: rawR,
                      rir: _rir ?? 2,
                      kind: _kind,
                      doneAt: set.doneAt,
                      note: set.note,
                      targetWeightKg: set.targetWeightKg,
                      targetReps: set.targetReps,
                      isExtra: set.isExtra,
                      durationSec: _timed ? rawR : set.durationSec,
                      rirRecorded: _rir != null,
                      painLevel: set.painLevel,
                      painArea: set.painArea,
                    ));
                    if (mounted) nav.pop(true);
                  },
                  child: Text(tx('保存', en: 'Save')),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// 单次训练的明细行（2026-09-26 Arono：历史卡排版改格子）。
/// 顶层公开函数便于直接单测：传查好的数据，返回纯布局行。
/// 结构 = 计划标题行 + 训练/休息行（新记录才有）+ 每动作一张
/// 「组 | 重量 kg | 次数 | 余力」小表 + 备注行。
List<Widget> buildSessionDetailRows(
  Session s,
  List<SessionExercise> ses,
  Map<int, List<SetEntry>> map, {
  required double bodyWeightKg,
  void Function(SessionExercise ex, SetEntry set)? onTapSet,
}) {
  final widgets = <Widget>[];
  // 计划标题（日期下方第一行，加粗）：标题位只放日期后挪到这里
  widgets.add(
    Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Text(
        dname(s.planDayTitle),
        style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
      ),
    ),
  );
  // 训练/休息净时长（新版本记录才有；老记录 rest/active 为 0 不显示）
  if (s.restMs > 0 || s.activeMs > 0) {
    widgets.add(
      Padding(
        padding: const EdgeInsets.only(bottom: 4),
        child: Text(
          tx(
            '训练 ${((s.activeMs) / 60000).ceil()} 分 · 休息 ${((s.restMs) / 60000).ceil()} 分'
            '${s.restMs + s.activeMs > 0 ? '（休息占 ${(s.restMs * 100 / (s.restMs + s.activeMs)).round()}%）' : ''}',
            en: 'Workout ${((s.activeMs) / 60000).ceil()} min · Rest ${((s.restMs) / 60000).ceil()} min'
                '${s.restMs + s.activeMs > 0 ? ' (rest ${(s.restMs * 100 / (s.restMs + s.activeMs)).round()}%)' : ''}',
          ),
          style: const TextStyle(color: AppTheme.textDim, fontSize: 13),
        ),
      ),
    );
  }
  // 超级组成员行加 ⇄ 前缀（v9，与轮转引擎同口径：同 tag 相邻成组）
  final tags = [for (final se in ses) se.supersetTag];
  for (var k = 0; k < ses.length; k++) {
    final se = ses[k];
    final sets = map[se.id!] ?? [];
    if (sets.isEmpty) continue;
    // 记录形态（v14）：计时动作次数列改时长口径；单侧动作给每边均分
    final timed = isTimedLogging(se.logging);
    final perSide = isPerSideLogging(se.logging);
    // 加练组数（v12，2026-10-08）：「计划目标 3 组」下挂 4 行时，
    // 多出来的那行要有解释——有加练就单列一行灰字。
    final extraCount = sets.where((x) => x.isExtra).length;
    // 疼痛标记（P2-B）：有标记才多一列，没标记的历史不挤占宽度。
    final painSets = sets.where((x) => x.hasPain).toList();
    final painByKey = <String, int>{};
    for (final x in painSets) {
      final k = '${x.painArea}\u0000${x.painLevel}';
      painByKey[k] = (painByKey[k] ?? 0) + 1;
    }
    final painParts = painByKey.entries.map((e) {
      final p = e.key.split('\u0000');
      return tx(
        '${painname(p[0])} ${p[1]} 级 ×${e.value} 组',
        en: '${painname(p[0])} Lv${p[1]} ×${e.value} set${e.value > 1 ? 's' : ''}',
      );
    }).toList();
    // 每个动作一张小表（别再一条长文字流）：列 = 组 | 重量 kg | 次数 | 余力；
    // 余力列头写明含义，不再用 "R2" 缩写。热身=热 / 力竭=竭。
    widgets.add(
      Padding(
        padding: const EdgeInsets.symmetric(vertical: 6),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '${supersetMembersOf(k, tags) != null ? '⇄ ' : ''}${exname(se.name)}',
              style:
                  const TextStyle(fontSize: 15, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 4),
            // 「目标 vs 实际」行（wger 的 target 快照思路）：
            // 新记录（v8+）显示完成当时引擎给的处方（推荐重量 × 链目标次数），
            // 老记录回退显示动作行上的模板目标快照（v6 起有），再老回退规则参数。
            Builder(builder: (_) {
              final snap = sets
                  .where((x) => x.targetWeightKg != null || x.targetReps != null)
                  .toList();
              final String line;
              if (snap.isNotEmpty) {
                final t = snap.first;
                final w = t.targetWeightKg;
                // 计时动作目标口径是秒（v14），不再出现「目标 N 次」
                line = timed
                    ? tx('目标 ${t.targetReps} 秒',
                        en: 'Target ${t.targetReps}s')
                    : tx(
                        '目标 ${w == null ? '' : '${fmtWt(w)} × '}${t.targetReps} 次',
                        en: 'Target ${w == null ? '' : '${fmtWt(w)} × '}${t.targetReps} reps',
                      );
              } else {
                final tSets =
                    se.targetSets > 0 ? se.targetSets : se.rule.workingSets;
                final tMin =
                    se.targetRepsMin > 0 ? se.targetRepsMin : se.rule.repsMin;
                final tMax =
                    se.targetRepsMax > 0 ? se.targetRepsMax : se.rule.repsMax;
                line = timed
                    ? tx('计划目标 $tSets 组 × $tMin-$tMax 秒',
                        en: 'Target $tSets sets × $tMin-$tMax s')
                    : tx('计划目标 $tSets 组 × $tMin-$tMax 次',
                        en: 'Target $tSets sets × $tMin-$tMax reps');
              }
              return Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Text(
                  line,
                  style:
                      const TextStyle(color: AppTheme.textDim, fontSize: 12),
                ),
              );
            }),
            // 有加练：紧跟「目标 vs 实际」行下面单列一行灰字说明
            if (extraCount > 0)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Text(
                  tx('含加练 $extraCount 组',
                      en: 'Includes $extraCount extra set(s)'),
                  style:
                      const TextStyle(color: AppTheme.textDim, fontSize: 12),
                ),
              ),
            // 疼痛摘要（P2-B）：一行暖色小字，部位/等级/组数一目了然；
            // 没标记的动作完全不占位（历史页不被健康数据挤满）。
            if (painParts.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Row(
                  children: [
                    const Icon(Icons.healing, size: 14, color: AppTheme.warn),
                    const SizedBox(width: 4),
                    Expanded(
                      child: Text(
                        tx('疼痛：${painParts.join('、')}',
                            en: 'Pain: ${painParts.join(', ')}'),
                        style: const TextStyle(
                            color: AppTheme.warn, fontSize: 12),
                      ),
                    ),
                  ],
                ),
              ),
            Table(
              border: const TableBorder(
                horizontalInside: BorderSide(color: AppTheme.cardHi, width: 1),
              ),
              // 加练组号带「（加练）」括注，第一列放宽（34↔64），无加练维持原宽
              columnWidths: {
                0: FixedColumnWidth(extraCount > 0 ? 64 : 34),
                1: const FlexColumnWidth(3),
                2: const FlexColumnWidth(3),
                3: const FlexColumnWidth(3),
                // 有疼痛标记才加第五列（只在该动作有标记时出现）
                if (painSets.isNotEmpty) 4: const FlexColumnWidth(4),
              },
              children: [
                TableRow(
                  children: [
                    for (final h in [
                      tx('组', en: 'Set'),
                      tx('重量 ${unitLabel()}', en: 'Weight ${unitLabel()}'),
                      // 计时动作次数列头换「时长」（v14）
                      timed ? tx('时长', en: 'Time') : tx('次数', en: 'Reps'),
                      tx('余力', en: 'RIR'),
                      if (painSets.isNotEmpty) tx('疼痛', en: 'Pain'),
                    ])
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 4),
                        child: Text(
                          h,
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                              color: AppTheme.textDim, fontSize: 12),
                        ),
                      ),
                  ],
                ),
                for (var i = 0; i < sets.length; i++)
                  TableRow(
                    children: [
                      for (final cell in [
                        sets[i].isExtra
                            ? tx('${i + 1}（加练）', en: '${i + 1} (+)')
                            : '${i + 1}',
                        fmtKgDisp(sets[i].weightKg),
                        // 次数列按记录形态（v14）：计时→「45s」（durationSec
                        // 优先）、单侧→「总 16 次（每边 8）」、其余原样
                        timed
                            ? '${sets[i].durationSec ?? sets[i].reps}s'
                            : perSide
                                ? tx(
                                    '总 ${sets[i].reps} 次（每边 ${sets[i].reps ~/ 2}）',
                                    en: 'Total ${sets[i].reps} (${sets[i].reps ~/ 2}/side)',
                                  )
                                : '${sets[i].reps}',
                        sets[i].kind == SetKind.warmup
                            ? tx('热', en: 'W')
                            : sets[i].kind == SetKind.failure
                                ? tx('竭', en: 'F')
                                // 余力真实性（P0-C）：没点过余力的组不再显示
                                // 计划默认值，避免把填充值当观测。
                                : sets[i].rirRecorded
                                    ? '${sets[i].rir}'
                                    : tx('未记', en: '—'),
                        if (painSets.isNotEmpty)
                          sets[i].hasPain
                              ? tx(
                                  '${painname(sets[i].painArea)} ${sets[i].painLevel} 级',
                                  en: '${painname(sets[i].painArea)} Lv${sets[i].painLevel}',
                                )
                              : '—',
                      ])
                        if (onTapSet == null)
                          Padding(
                            padding: const EdgeInsets.symmetric(vertical: 4),
                            child: Text(
                              cell,
                              textAlign: TextAlign.center,
                              style: const TextStyle(
                                fontSize: 13,
                                fontFeatures: [FontFeature.tabularFigures()],
                              ),
                            ),
                          )
                        else
                          GestureDetector(
                            behavior: HitTestBehavior.opaque,
                            onTap: () => onTapSet(se, sets[i]),
                            child: Padding(
                              padding: const EdgeInsets.symmetric(vertical: 7),
                              child: Text(
                                cell,
                                textAlign: TextAlign.center,
                                style: const TextStyle(
                                  fontSize: 13,
                                  fontFeatures: [FontFeature.tabularFigures()],
                                ),
                              ),
                            ),
                          ),
                    ],
                  ),
              ],
            ),
          ],
        ),
      ),
    );
    // 单组备注逐条带出（记了就要看得到）
    final noted = sets.where((x) => x.note.trim().isNotEmpty).toList();
    if (noted.isNotEmpty) {
      widgets.add(
        Padding(
          padding: const EdgeInsets.only(left: 14, bottom: 2),
          child: Text(
            tx(
              '备注：${noted.map((x) => '${fmtWt(x.weightKg)}：${x.note.trim()}').join('；')}',
              en: 'Notes: ${noted.map((x) => '${fmtWt(x.weightKg)}: ${x.note.trim()}').join('; ')}',
            ),
            style: const TextStyle(color: AppTheme.textDim, fontSize: 13),
          ),
        ),
      );
    }
  }
  return widgets;
}
