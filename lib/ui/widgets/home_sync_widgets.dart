import 'dart:async';

import 'package:flutter/material.dart';

import '../../l10n/lang.dart';
import '../../services/home_sync.dart';
import '../theme.dart';
import 'common.dart';

/// 首页顶部紧凑非模态同步提醒：
/// - 仅在冷启动或真正退到后台再返回时出现一次（由 [HomeSyncService] 控制）；
/// - 可关闭本次访问、可随时在设置页关闭或重新启用；
/// - 训练进行中由 [HomeSyncService.shouldShowReminder] 自动隐藏，绝不打断训练；
/// - 永不自动上传：未配置时引导去配置页，已配置时一键手动发送并展示确认回执或重试提示。
class HomeSyncReminderBanner extends StatelessWidget {
  const HomeSyncReminderBanner({
    super.key,
    required this.service,
    required this.workoutActive,
    required this.onOpenSetup,
  });

  static const Key bannerKey = Key('homeSyncReminderBanner');
  static const Key actionButtonKey = Key('homeSyncReminderAction');
  static const Key settingsButtonKey = Key('homeSyncReminderSettings');
  static const Key dismissButtonKey = Key('homeSyncReminderDismiss');

  final HomeSyncService service;
  final bool workoutActive;
  final VoidCallback onOpenSetup;

  @override
  Widget build(BuildContext context) {
    if (!service.shouldShowReminder(workoutActive: workoutActive)) {
      return const SizedBox.shrink();
    }

    final configured = service.isConfigured;
    final status = service.status;
    final receipt = service.lastReceipt;
    final borderColor = switch (status) {
      HomeSyncStatus.failed => AppTheme.warn.withValues(alpha: 0.45),
      HomeSyncStatus.succeeded => AppTheme.primary.withValues(alpha: 0.35),
      _ => const Color(0x18FFFFFF),
    };
    final iconData = switch (status) {
      HomeSyncStatus.syncing => Icons.sync,
      HomeSyncStatus.succeeded => Icons.check_circle_outline,
      HomeSyncStatus.failed => Icons.warning_amber_rounded,
      HomeSyncStatus.idle => Icons.lock_outline,
    };
    final iconColor = switch (status) {
      HomeSyncStatus.succeeded => AppTheme.primary,
      HomeSyncStatus.failed => AppTheme.warn,
      _ => AppTheme.accent,
    };

    final title = status == HomeSyncStatus.syncing
        ? tx('正在经 Tailscale 同步…', en: 'Syncing via Tailscale…')
        : tx('打开 Tailscale，同步一次', en: 'Open Tailscale & sync once');
    final (statusLine, statusColor) = _statusPresentation(
      configured: configured,
      status: status,
      receipt: receipt,
    );

    final Widget primaryButton = _buildPrimaryButton(
      configured: configured,
      status: status,
    );
    final Widget dismissButton = IconButton(
      key: dismissButtonKey,
      onPressed: service.dismissReminderForVisit,
      icon: const Icon(Icons.close, size: 18, color: AppTheme.textDim),
      tooltip: tx('本次关闭', en: 'Dismiss for this visit'),
      padding: EdgeInsets.zero,
      constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
      style: IconButton.styleFrom(
        minimumSize: const Size(48, 48),
        tapTargetSize: MaterialTapTargetSize.padded,
      ),
    );

    final textBlock = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(
          title,
          maxLines: 2,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(
            color: AppTheme.text,
            fontSize: 13,
            fontWeight: FontWeight.w700,
            height: 1.2,
          ),
        ),
        const SizedBox(height: 1),
        Text(
          statusLine,
          maxLines: status == HomeSyncStatus.failed ? 2 : 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
            color: statusColor,
            fontSize: 11.5,
            height: 1.25,
          ),
        ),
        if (status == HomeSyncStatus.failed && receipt != null) ...[
          const SizedBox(height: 1),
          Text(
            tx(
              '上次确认：${formatHomeSyncReceiptTime(receipt.syncedAt)} · ${receipt.sessionCount} 次训练',
              en: 'Last confirmed: ${formatHomeSyncReceiptTime(receipt.syncedAt)} · ${receipt.sessionCount} sessions',
            ),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(
              color: AppTheme.textDim,
              fontSize: 11,
              height: 1.25,
              fontFeatures: [FontFeature.tabularFigures()],
            ),
          ),
        ],
      ],
    );

    final iconBadge = Icon(iconData, size: 18, color: iconColor);

    return Padding(
      key: bannerKey,
      padding: const EdgeInsets.fromLTRB(16, 6, 16, 2),
      child: Material(
        color: AppTheme.card,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
          side: BorderSide(color: borderColor),
        ),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(10, 4, 2, 4),
          child: LayoutBuilder(
            builder: (context, constraints) {
              final scaledFont = MediaQuery.textScalerOf(context).scale(14);
              // 常规手机单行紧凑收纳（一操作 + 一关闭），不抢占首屏；
              // 仅极窄屏或超大字号才折到第二行防挤压。
              final singleRow =
                  constraints.maxWidth >= 300 && scaledFont <= 17.5;
              if (singleRow) {
                return Row(
                  children: [
                    iconBadge,
                    const SizedBox(width: 8),
                    Expanded(child: textBlock),
                    const SizedBox(width: 6),
                    primaryButton,
                    dismissButton,
                  ],
                );
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.center,
                    children: [
                      iconBadge,
                      const SizedBox(width: 8),
                      Expanded(child: textBlock),
                      dismissButton,
                    ],
                  ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(26, 2, 8, 4),
                    child: primaryButton,
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }

  (String, Color) _statusPresentation({
    required bool configured,
    required HomeSyncStatus status,
    required HomeSyncReceipt? receipt,
  }) {
    if (!configured) {
      return (
        tx('尚未配置家用目标（仅手动发送）', en: 'Home target not set (manual only)'),
        AppTheme.textDim,
      );
    }
    final ip = service.target!.ip;
    switch (status) {
      case HomeSyncStatus.syncing:
        return (
          tx('目标 $ip · 保持 Tailscale 开启',
              en: 'Target $ip · keep Tailscale on'),
          AppTheme.accent,
        );
      case HomeSyncStatus.succeeded:
        if (receipt != null) {
          return (
            tx(
              '已确认同步 · ${receipt.sessionCount} 次训练 · ${formatHomeSyncReceiptTime(receipt.syncedAt)}',
              en: 'Confirmed · ${receipt.sessionCount} sessions · ${formatHomeSyncReceiptTime(receipt.syncedAt)}',
            ),
            AppTheme.primary,
          );
        }
        return (
          tx('目标 $ip · 已就绪', en: 'Target $ip · ready'),
          AppTheme.textDim,
        );
      case HomeSyncStatus.failed:
        return (
          service.localizedErrorMessage ??
              tx('同步未完成，请先打开 Tailscale 后重试',
                  en: 'Sync failed. Open Tailscale and retry.'),
          AppTheme.warn,
        );
      case HomeSyncStatus.idle:
        if (receipt != null) {
          return (
            tx(
              '上次确认 ${formatHomeSyncReceiptTime(receipt.syncedAt)}（${receipt.sessionCount} 次）',
              en: 'Last confirmed ${formatHomeSyncReceiptTime(receipt.syncedAt)} (${receipt.sessionCount})',
            ),
            AppTheme.textDim,
          );
        }
        return (
          tx('目标 $ip · 仅手动发送', en: 'Target $ip · manual only'),
          AppTheme.textDim,
        );
    }
  }

  Widget _buildPrimaryButton({
    required bool configured,
    required HomeSyncStatus status,
  }) {
    const compactPadding = EdgeInsets.symmetric(horizontal: 10, vertical: 0);
    const compactTextStyle = TextStyle(
      fontSize: 12.5,
      fontWeight: FontWeight.w700,
      fontFamily: 'Roboto',
    );
    final compactShape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(10),
    );

    if (!configured) {
      return FilledButton(
        key: actionButtonKey,
        onPressed: onOpenSetup,
        style: FilledButton.styleFrom(
          backgroundColor: AppTheme.cardHi,
          foregroundColor: AppTheme.text,
          minimumSize: const Size(48, 48),
          tapTargetSize: MaterialTapTargetSize.padded,
          padding: compactPadding,
          textStyle: compactTextStyle,
          shape: compactShape,
        ),
        child: Text(tx('去配置', en: 'Set up'), maxLines: 1, softWrap: false),
      );
    }

    if (status == HomeSyncStatus.syncing) {
      return FilledButton(
        key: actionButtonKey,
        onPressed: null,
        style: FilledButton.styleFrom(
          minimumSize: const Size(48, 48),
          tapTargetSize: MaterialTapTargetSize.padded,
          padding: compactPadding,
          textStyle: compactTextStyle,
          shape: compactShape,
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            const SizedBox(
              width: 12,
              height: 12,
              child: CircularProgressIndicator(strokeWidth: 2),
            ),
            const SizedBox(width: 6),
            Text(tx('同步中', en: 'Syncing'), maxLines: 1, softWrap: false),
          ],
        ),
      );
    }

    final isFailed = status == HomeSyncStatus.failed;
    return FilledButton(
      key: actionButtonKey,
      onPressed: () {
        unawaited(service.syncNow());
      },
      style: FilledButton.styleFrom(
        backgroundColor: isFailed ? AppTheme.warn : AppTheme.primary,
        foregroundColor:
            isFailed ? const Color(0xFF1F1600) : const Color(0xFF06220F),
        minimumSize: const Size(48, 48),
        tapTargetSize: MaterialTapTargetSize.padded,
        padding: compactPadding,
        textStyle: compactTextStyle,
        shape: compactShape,
      ),
      child: Text(
        isFailed ? tx('重试', en: 'Retry') : tx('同步一次', en: 'Sync once'),
        maxLines: 1,
        softWrap: false,
      ),
    );
  }
}

/// 局域网连接页顶部的「家用私有同步（Tailscale）」配置与发送卡片。
///
/// 独立于下方局域网 HTTP 监听桥：
/// - 配对文本仅含公开信息 `IP#64位小写SHA-256`，严格限制单个规范 Tailscale IPv4；
/// - 保存前展示精确目标与数据范围（训练备注、疼痛、身体数据、计划），显式确认后才落盘；
/// - 随时可断开并忘记，随时可关闭或重开首页同步提醒。
class HomeSyncSetupCard extends StatefulWidget {
  const HomeSyncSetupCard({
    super.key,
    required this.service,
  });

  static const Key cardKey = Key('homeSyncSetupCard');
  static const Key pairingInputKey = Key('homeSyncPairingInput');
  static const Key saveButtonKey = Key('homeSyncSaveButton');
  static const Key confirmSaveButtonKey = Key('homeSyncConfirmSaveButton');
  static const Key syncNowButtonKey = Key('homeSyncSyncNowButton');
  static const Key editButtonKey = Key('homeSyncEditButton');
  static const Key disconnectButtonKey = Key('homeSyncDisconnectButton');
  static const Key confirmDisconnectButtonKey =
      Key('homeSyncConfirmDisconnectButton');
  static const Key reminderSwitchKey = Key('homeSyncReminderSwitch');

  final HomeSyncService service;

  @override
  State<HomeSyncSetupCard> createState() => _HomeSyncSetupCardState();
}

class _HomeSyncSetupCardState extends State<HomeSyncSetupCard> {
  final TextEditingController _inputCtrl = TextEditingController();
  bool _editing = false;
  String? _validationError;

  @override
  void dispose() {
    _inputCtrl.dispose();
    super.dispose();
  }

  Future<void> _reviewAndSave() async {
    final result = HomeSyncTarget.parseWithReason(_inputCtrl.text);
    if (!result.isValid) {
      setState(() {
        _validationError = result.localizedError;
      });
      return;
    }
    final target = result.target!;
    setState(() => _validationError = null);

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: AppTheme.card,
        title: Text(tx('确认保存家用同步目标？', en: 'Confirm home sync target?')),
        content: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                tx('接收地址（固定 HTTPS 18765）',
                    en: 'Receiver endpoint (fixed HTTPS 18765)'),
                style: const TextStyle(color: AppTheme.textDim, fontSize: 12),
              ),
              const SizedBox(height: 4),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: AppTheme.bgDeep,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Text(
                  target.endpointDisplay,
                  style: const TextStyle(
                    color: AppTheme.accent,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              const SizedBox(height: 12),
              Text(
                tx('家庭端叶证书 SHA-256 指纹', en: 'Home TLS leaf cert SHA-256'),
                style: const TextStyle(color: AppTheme.textDim, fontSize: 12),
              ),
              const SizedBox(height: 4),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: AppTheme.bgDeep,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Text(
                  target.certSha256,
                  style: const TextStyle(
                    color: AppTheme.text,
                    fontSize: 12,
                    height: 1.4,
                  ),
                ),
              ),
              const SizedBox(height: 12),
              Text(
                tx(
                  '发送范围：仅在你手动点击同步时发送训练记录与备注、疼痛标记、身体数据、当前训练计划（不含应用设置与诊断日志）。不自动后台上传，不存密钥，仅经本机已开启的 Tailscale 加密隧道直连。',
                  en: 'Data scope: sent only when you tap sync — workout records & training notes, pain logs, body stats, and current plan (excludes app settings and diagnostic logs). No automatic upload, no stored secrets, and sent only over an active Tailscale encrypted tunnel.',
                ),
                style: const TextStyle(
                  color: AppTheme.textDim,
                  fontSize: 12.5,
                  height: 1.45,
                ),
              ),
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            style: TextButton.styleFrom(
              foregroundColor: AppTheme.textDim,
              minimumSize: const Size(48, 48),
              tapTargetSize: MaterialTapTargetSize.padded,
            ),
            child: Text(tx('取消', en: 'Cancel')),
          ),
          FilledButton(
            key: HomeSyncSetupCard.confirmSaveButtonKey,
            onPressed: () => Navigator.pop(ctx, true),
            style: FilledButton.styleFrom(
              minimumSize: const Size(48, 48),
              tapTargetSize: MaterialTapTargetSize.padded,
              padding: const EdgeInsets.symmetric(horizontal: 16),
              textStyle: const TextStyle(
                fontSize: 14,
                fontWeight: FontWeight.w700,
                fontFamily: 'Roboto',
              ),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
            child: Text(tx('确认并启用', en: 'Confirm & save')),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    await widget.service.saveTarget(target);
    if (!mounted) return;
    setState(() {
      _editing = false;
      _validationError = null;
    });
    toast(context, tx('已保存家用同步目标', en: 'Home sync target saved'));
  }

  Future<void> _confirmDisconnect() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        backgroundColor: AppTheme.card,
        title: Text(tx('断开并忘记家用目标？', en: 'Disconnect and forget home target?')),
        content: Text(
          tx(
            '将从本机偏好中清除已保存的家用地址、证书指纹和上次确认回执，不会影响手机上的训练数据。',
            en: 'Clears the saved home address, certificate fingerprint, and last receipt from local preferences. Your workout data on this phone stays untouched.',
          ),
          style: const TextStyle(color: AppTheme.textDim, height: 1.45),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx, false),
            style: TextButton.styleFrom(
              foregroundColor: AppTheme.textDim,
              minimumSize: const Size(48, 48),
              tapTargetSize: MaterialTapTargetSize.padded,
            ),
            child: Text(tx('取消', en: 'Cancel')),
          ),
          TextButton(
            key: HomeSyncSetupCard.confirmDisconnectButtonKey,
            onPressed: () => Navigator.pop(ctx, true),
            style: TextButton.styleFrom(
              foregroundColor: AppTheme.danger,
              minimumSize: const Size(48, 48),
              tapTargetSize: MaterialTapTargetSize.padded,
            ),
            child: Text(tx('确认忘记', en: 'Forget')),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    await widget.service.disconnect();
    if (!mounted) return;
    _inputCtrl.clear();
    setState(() {
      _editing = false;
      _validationError = null;
    });
    toast(context, tx('已清除家用同步配置', en: 'Home sync target cleared'));
  }

  @override
  Widget build(BuildContext context) {
    final service = widget.service;
    return ListenableBuilder(
      listenable: service,
      builder: (context, _) {
        final target = service.target;
        final configured = target != null;
        final showForm = !configured || _editing;

        return KeyedSubtree(
          key: HomeSyncSetupCard.cardKey,
          child: SectionCard(
            title: tx('家用私有同步（Tailscale）', en: 'Private Home Sync (Tailscale)'),
            icon: Icons.lock_outline,
            iconColor: AppTheme.accent,
            trailing: _statusBadge(service),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  tx(
                    '独立于局域网连接：不开手机监听端口，不走公网或代理，不存密钥，仅在你手动点击时经已开启的 Tailscale 加密隧道发送一次只读快照。',
                    en: 'Independent of the LAN bridge: never opens a phone listener, never uses public internet or proxies, stores no secrets, and sends one read-only snapshot over an active Tailscale encrypted tunnel only when you tap.',
                  ),
                  style: const TextStyle(
                    color: AppTheme.textDim,
                    fontSize: 12.5,
                    height: 1.45,
                  ),
                ),
                const SizedBox(height: 8),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: AppTheme.bgDeep,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(
                    tx(
                      '同步范围：训练记录与备注、疼痛标记、身体数据、当前训练计划（不含应用设置与诊断日志，不写本地文件）。',
                      en: 'Data scope: workout records & training notes, pain logs, body stats, and current plan (no app settings, diagnostic logs, or disk exports).',
                    ),
                    style: const TextStyle(
                      color: AppTheme.textDim,
                      fontSize: 12,
                      height: 1.4,
                    ),
                  ),
                ),
                const SizedBox(height: 12),
                if (showForm)
                  _buildSetupForm(configured: configured)
                else
                  _buildConfiguredBody(service, target),
                const Divider(height: 20, color: AppTheme.cardHi),
                SwitchListTile(
                  key: HomeSyncSetupCard.reminderSwitchKey,
                  contentPadding: EdgeInsets.zero,
                  value: service.reminderEnabled,
                  onChanged: (on) {
                    unawaited(service.setReminderEnabled(on));
                  },
                  activeThumbColor: AppTheme.primary,
                  title: Text(
                    tx('首页同步提醒', en: 'Home sync reminder'),
                    style: const TextStyle(
                      color: AppTheme.text,
                      fontSize: 14.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  subtitle: Text(
                    tx('冷启动或从后台返回时提示一次，训练中自动隐藏',
                        en: 'Shows once on cold open or resume; hidden during workouts'),
                    style: const TextStyle(
                      color: AppTheme.textDim,
                      fontSize: 12,
                    ),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _statusBadge(HomeSyncService service) {
    final (String label, Color color) = switch ((
      service.isConfigured,
      service.status,
    )) {
      (_, HomeSyncStatus.syncing) => (
          tx('同步中', en: 'Syncing'),
          AppTheme.accent,
        ),
      (false, _) => (tx('未配置', en: 'Not set'), AppTheme.textDim),
      (true, HomeSyncStatus.failed) => (
          tx('待重试', en: 'Retry'),
          AppTheme.warn,
        ),
      (true, _) => (tx('已配对', en: 'Paired'), AppTheme.primary),
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        label,
        style: TextStyle(
          color: color,
          fontSize: 11.5,
          fontWeight: FontWeight.w700,
        ),
      ),
    );
  }

  Widget _buildSetupForm({required bool configured}) {
    final preview = HomeSyncTarget.tryParse(_inputCtrl.text);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          tx('公开配对文本（Tailscale IP#64位小写SHA-256）',
              en: 'Public pairing text (Tailscale IP#64-char lowercase SHA-256)'),
          style: const TextStyle(
            color: AppTheme.text,
            fontSize: 13,
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(height: 6),
        TextField(
          key: HomeSyncSetupCard.pairingInputKey,
          controller: _inputCtrl,
          autocorrect: false,
          enableSuggestions: false,
          minLines: 1,
          maxLines: 3,
          style: const TextStyle(color: AppTheme.text, fontSize: 13),
          decoration: InputDecoration(
            filled: true,
            fillColor: AppTheme.bgDeep,
            hintText: '100.64.x.x#<64 lowercase hex sha256>',
            hintStyle: const TextStyle(color: AppTheme.textDim, fontSize: 12.5),
            contentPadding:
                const EdgeInsets.symmetric(horizontal: 12, vertical: 14),
          ),
          onChanged: (_) {
            setState(() {
              _validationError = null;
            });
          },
        ),
        if (preview != null) ...[
          const SizedBox(height: 8),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: AppTheme.primary.withValues(alpha: 0.08),
              borderRadius: BorderRadius.circular(10),
              border: Border.all(
                color: AppTheme.primary.withValues(alpha: 0.25),
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  tx('待确认目标：${preview.endpointDisplay}',
                      en: 'Target to confirm: ${preview.endpointDisplay}'),
                  style: const TextStyle(
                    color: AppTheme.primary,
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  tx('证书指纹：${preview.shortFingerprint}',
                      en: 'Cert SHA-256: ${preview.shortFingerprint}'),
                  style: const TextStyle(
                    color: AppTheme.textDim,
                    fontSize: 11.5,
                  ),
                ),
              ],
            ),
          ),
        ],
        if (_validationError != null) ...[
          const SizedBox(height: 8),
          Text(
            _validationError!,
            style: const TextStyle(
              color: AppTheme.danger,
              fontSize: 12.5,
              height: 1.4,
            ),
          ),
        ],
        const SizedBox(height: 10),
        LayoutBuilder(
          builder: (context, constraints) {
            final saveBtn = FilledButton(
              key: HomeSyncSetupCard.saveButtonKey,
              onPressed: _reviewAndSave,
              style: FilledButton.styleFrom(
                minimumSize: const Size(48, 48),
                tapTargetSize: MaterialTapTargetSize.padded,
                padding: const EdgeInsets.symmetric(horizontal: 16),
                textStyle: const TextStyle(
                  fontSize: 14.5,
                  fontWeight: FontWeight.w700,
                  fontFamily: 'Roboto',
                ),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
              child: Text(tx('核对并保存', en: 'Review & save')),
            );
            final cancelBtn = configured
                ? TextButton(
                    onPressed: () {
                      setState(() {
                        _editing = false;
                        _validationError = null;
                      });
                    },
                    style: TextButton.styleFrom(
                      foregroundColor: AppTheme.textDim,
                      minimumSize: const Size(48, 48),
                      tapTargetSize: MaterialTapTargetSize.padded,
                    ),
                    child: Text(tx('取消修改', en: 'Cancel edit')),
                  )
                : null;
            if (constraints.maxWidth >= 520) {
              return Wrap(
                spacing: 8,
                runSpacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  saveBtn,
                  ?cancelBtn,
                ],
              );
            }
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                saveBtn,
                if (cancelBtn != null) ...[
                  const SizedBox(height: 6),
                  Align(
                    alignment: Alignment.centerLeft,
                    child: cancelBtn,
                  ),
                ],
              ],
            );
          },
        ),
      ],
    );
  }

  Widget _buildConfiguredBody(HomeSyncService service, HomeSyncTarget target) {
    final receipt = service.lastReceipt;
    final failed = service.status == HomeSyncStatus.failed;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(
            color: AppTheme.bgDeep,
            borderRadius: BorderRadius.circular(10),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                tx('接收地址：${target.endpointDisplay}',
                    en: 'Endpoint: ${target.endpointDisplay}'),
                style: const TextStyle(
                  color: AppTheme.text,
                  fontSize: 12.5,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                tx('证书指纹：${target.shortFingerprint}',
                    en: 'Cert SHA-256: ${target.shortFingerprint}'),
                style: const TextStyle(color: AppTheme.textDim, fontSize: 12),
              ),
              const SizedBox(height: 4),
              Text(
                receipt != null
                    ? tx(
                        '上次已确认：${formatHomeSyncReceiptTime(receipt.syncedAt)} · ${receipt.sessionCount} 次训练',
                        en: 'Last confirmed: ${formatHomeSyncReceiptTime(receipt.syncedAt)} · ${receipt.sessionCount} sessions',
                      )
                    : tx('尚未收到家用端确认回执',
                        en: 'No confirmed receipt from home yet'),
                style: TextStyle(
                  color: receipt != null ? AppTheme.primary : AppTheme.textDim,
                  fontSize: 12,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ],
          ),
        ),
        if (failed && service.localizedErrorMessage != null) ...[
          const SizedBox(height: 8),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: AppTheme.warn.withValues(alpha: 0.12),
              borderRadius: BorderRadius.circular(10),
            ),
            child: Text(
              service.localizedErrorMessage!,
              style: const TextStyle(
                color: AppTheme.warn,
                fontSize: 12.5,
                height: 1.4,
              ),
            ),
          ),
        ],
        const SizedBox(height: 12),
        LayoutBuilder(
          builder: (context, constraints) {
            final syncBtn = FilledButton(
              key: HomeSyncSetupCard.syncNowButtonKey,
              onPressed: service.syncing
                  ? null
                  : () {
                      unawaited(service.syncNow());
                    },
              style: FilledButton.styleFrom(
                backgroundColor: failed ? AppTheme.warn : AppTheme.primary,
                foregroundColor:
                    failed ? const Color(0xFF1F1600) : const Color(0xFF06220F),
                minimumSize: const Size(48, 48),
                tapTargetSize: MaterialTapTargetSize.padded,
                padding:
                    const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                textStyle: const TextStyle(
                  fontSize: 14.5,
                  fontWeight: FontWeight.w700,
                  fontFamily: 'Roboto',
                ),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
              child: service.syncing
                  ? Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const SizedBox(
                          width: 14,
                          height: 14,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                        const SizedBox(width: 8),
                        Text(tx('同步中…', en: 'Syncing…')),
                      ],
                    )
                  : Text(
                      failed
                          ? tx('打开 Tailscale，重试同步',
                              en: 'Open Tailscale & retry')
                          : tx('打开 Tailscale，同步一次',
                              en: 'Open Tailscale & sync once'),
                    ),
            );
            final editBtn = OutlinedButton(
              key: HomeSyncSetupCard.editButtonKey,
              onPressed: () {
                _inputCtrl.text = target.pairingText;
                setState(() {
                  _editing = true;
                  _validationError = null;
                });
              },
              style: OutlinedButton.styleFrom(
                minimumSize: const Size(48, 48),
                tapTargetSize: MaterialTapTargetSize.padded,
                padding: const EdgeInsets.symmetric(horizontal: 14),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
              child: Text(tx('更改目标', en: 'Change target')),
            );
            final disconnectBtn = TextButton(
              key: HomeSyncSetupCard.disconnectButtonKey,
              onPressed: _confirmDisconnect,
              style: TextButton.styleFrom(
                foregroundColor: AppTheme.danger,
                minimumSize: const Size(48, 48),
                tapTargetSize: MaterialTapTargetSize.padded,
                padding: const EdgeInsets.symmetric(horizontal: 12),
              ),
              child: Text(tx('断开并忘记', en: 'Disconnect & forget')),
            );
            if (constraints.maxWidth >= 520) {
              return Wrap(
                spacing: 8,
                runSpacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [syncBtn, editBtn, disconnectBtn],
              );
            }
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                syncBtn,
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [editBtn, disconnectBtn],
                ),
              ],
            );
          },
        ),
      ],
    );
  }
}
