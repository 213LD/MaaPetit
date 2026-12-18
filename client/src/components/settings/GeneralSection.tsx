import { ConfigTransfer } from './ConfigTransfer';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Eye, EyeOff } from 'lucide-react';
import clsx from 'clsx';

import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import { isTelemetryBlockedByBuild } from '@/services/telemetryService';
import { defaultAddTaskPanelHeight, defaultWindowSize } from '@/types/config';
import { isTauri, isWindowsOS } from '@/utils/paths';
import { SwitchButton } from '@/components/FormControls';
import { DesktopOnlyWrapper } from '@/components/ui/DesktopOnlyWrapper';
import { HelpTip } from '@/components/ui/HelpTip';
import { SelectDropdown } from '@/components/ui/SelectDropdown';

export function GeneralSection() {
  const { t } = useTranslation();
  const {
    showOptionPreview,
    setShowOptionPreview,
    confirmBeforeDelete,
    setConfirmBeforeDelete,
    multiAccountStats,
    setMultiAccountStats,
    interfaceMotionEnabled,
    setInterfaceMotionEnabled,
    minimizeToTray,
    setMinimizeToTray,
    releaseWindowWhenIdle,
    setReleaseWindowWhenIdle,
    hdrCaptureMode,
    hdrBrightness,
    setHdrCaptureMode,
    setHdrBrightness,
    fishingOverlay,
    fishingOverlayPreview,
    setFishingOverlay,
    setFishingOverlayPreview,
    bumpFishingOverlayPreviewReset,
    resetFishingOverlayPosition,
    minimapSettings,
    updateMinimapSettings,
    setRightPanelWidth,
    setRightPanelCollapsed,
    setAddTaskPanelHeight,
    instances,
    autoStartInstanceId,
    setAutoStartInstanceId,
    autoRunOnLaunch,
    setAutoRunOnLaunch,
    autoStartRemovedInstanceName,
    autoClearLogsOnLaunch,
    setAutoClearLogsOnLaunch,
    helpImproveSoftware,
    helpImproveUsageTelemetry,
    helpImproveCoastalSamples,
    setHelpImproveSoftware,
    setHelpImproveUsageTelemetry,
    setHelpImproveCoastalSamples,
    setAllHelpImprove,
    projectInterface,
    backendOS,
  } = useAppStore(
    useShallow((state) => ({
      showOptionPreview: state.showOptionPreview,
      setShowOptionPreview: state.setShowOptionPreview,
      confirmBeforeDelete: state.confirmBeforeDelete,
      setConfirmBeforeDelete: state.setConfirmBeforeDelete,
      multiAccountStats: state.multiAccountStats,
      setMultiAccountStats: state.setMultiAccountStats,
      interfaceMotionEnabled: state.interfaceMotionEnabled,
      setInterfaceMotionEnabled: state.setInterfaceMotionEnabled,
      minimizeToTray: state.minimizeToTray,
      setMinimizeToTray: state.setMinimizeToTray,
      releaseWindowWhenIdle: state.releaseWindowWhenIdle,
      setReleaseWindowWhenIdle: state.setReleaseWindowWhenIdle,
      hdrCaptureMode: state.hdrCaptureMode,
      hdrBrightness: state.hdrBrightness,
      setHdrCaptureMode: state.setHdrCaptureMode,
      setHdrBrightness: state.setHdrBrightness,
      fishingOverlay: state.fishingOverlay,
      fishingOverlayPreview: state.fishingOverlayPreview,
      setFishingOverlay: state.setFishingOverlay,
      setFishingOverlayPreview: state.setFishingOverlayPreview,
      bumpFishingOverlayPreviewReset: state.bumpFishingOverlayPreviewReset,
      resetFishingOverlayPosition: state.resetFishingOverlayPosition,
      minimapSettings: state.minimapSettings,
      updateMinimapSettings: state.updateMinimapSettings,
      setRightPanelWidth: state.setRightPanelWidth,
      setRightPanelCollapsed: state.setRightPanelCollapsed,
      setAddTaskPanelHeight: state.setAddTaskPanelHeight,
      instances: state.instances,
      autoStartInstanceId: state.autoStartInstanceId,
      setAutoStartInstanceId: state.setAutoStartInstanceId,
      autoRunOnLaunch: state.autoRunOnLaunch,
      setAutoRunOnLaunch: state.setAutoRunOnLaunch,
      autoStartRemovedInstanceName: state.autoStartRemovedInstanceName,
      autoClearLogsOnLaunch: state.autoClearLogsOnLaunch,
      setAutoClearLogsOnLaunch: state.setAutoClearLogsOnLaunch,
      helpImproveSoftware: state.helpImproveSoftware,
      helpImproveUsageTelemetry: state.helpImproveUsageTelemetry,
      helpImproveCoastalSamples: state.helpImproveCoastalSamples,
      setHelpImproveSoftware: state.setHelpImproveSoftware,
      setHelpImproveUsageTelemetry: state.setHelpImproveUsageTelemetry,
      setHelpImproveCoastalSamples: state.setHelpImproveCoastalSamples,
      setAllHelpImprove: state.setAllHelpImprove,
      projectInterface: state.projectInterface,
      backendOS: state.backendOS,
    })),
  );

  // 离开设置页时自动结束临时桌面预览，避免遗忘导致悬浮窗常驻在桌面
  useEffect(() => {
    return () => {
      setFishingOverlayPreview(false);
    };
  }, [setFishingOverlayPreview]);

  // 调试 / 开发版本禁用遥测开关（不可开启）
  const telemetryBlocked = isTelemetryBlockedByBuild(projectInterface);
  const anyTelemetryEnabled =
    !telemetryBlocked &&
    (helpImproveSoftware || helpImproveUsageTelemetry || helpImproveCoastalSamples);

  // 开机自启动状态（直接从 Tauri 插件查询，不走 store）
  const [autoStartEnabled, setAutoStartEnabled] = useState(false);
  const [autoStartLoading, setAutoStartLoading] = useState(false);
  const isWindowsRef = useRef(false);

  useEffect(() => {
    if (!isTauri()) return;
    import('@tauri-apps/api/core').then(({ invoke: tauriInvoke }) => {
      tauriInvoke<string>('get_os')
        .then((os) => {
          isWindowsRef.current = os === 'windows';
          if (isWindowsRef.current) {
            tauriInvoke<boolean>('autostart_is_enabled', { suffix: projectInterface?.name })
              .then(setAutoStartEnabled)
              .catch(() => {});
          } else {
            import('@tauri-apps/plugin-autostart').then(({ isEnabled }) => {
              isEnabled()
                .then(setAutoStartEnabled)
                .catch(() => {});
            });
          }
        })
        .catch(() => {});
    });
  }, [projectInterface?.name]);

  const handleAutoStartToggle = useCallback(
    async (enabled: boolean) => {
      if (!isTauri()) return;
      setAutoStartLoading(true);
      try {
        if (isWindowsRef.current) {
          const { invoke } = await import('@tauri-apps/api/core');
          await invoke(enabled ? 'autostart_enable' : 'autostart_disable', {
            suffix: projectInterface?.name,
          });
        } else {
          const { enable, disable } = await import('@tauri-apps/plugin-autostart');
          if (enabled) {
            await enable();
          } else {
            await disable();
          }
        }
        setAutoStartEnabled(enabled);
      } catch {
        // 恢复原状
      } finally {
        setAutoStartLoading(false);
      }
    },
    [projectInterface?.name],
  );

  const handleResetWindowLayout = useCallback(async () => {
    if (!isTauri()) return;

    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const { LogicalSize } = await import('@tauri-apps/api/dpi');
      const currentWindow = getCurrentWindow();

      await currentWindow.setSize(
        new LogicalSize(defaultWindowSize.width, defaultWindowSize.height),
      );

      await currentWindow.center();
      useAppStore.getState().setWindowPosition(undefined);

      setRightPanelWidth(320);
      setRightPanelCollapsed(false);
      setAddTaskPanelHeight(defaultAddTaskPanelHeight);
    } catch {
      // ignore
    }
  }, [setRightPanelWidth, setRightPanelCollapsed, setAddTaskPanelHeight]);

  // 构建下拉选项列表
  const dropdownOptions = [
    { value: '', label: t('settings.autoStartInstanceNone') },
    ...instances.map((inst) => ({ value: inst.id, label: inst.name })),
  ];

  return (
    <section id="section-general" className="space-y-4">
      <h2 className="text-base font-bold text-text-primary">{t('settings.general')}</h2>

      <ConfigTransfer />
      {/* 启动、托盘与交互 */}
      <div className="mp-card">

          <div>
            {isTauri() && (
              <div className="mp-set-row">
                <div className="mp-set-row-left">
                  <div className="mp-set-row-label">
                    <span>{t('settings.autoStart')}</span>
                    <HelpTip alwaysVisible content={t('settings.autoStartHint')} />
                  </div>
                </div>
                <div className="mp-set-row-right">
                  <SwitchButton
                    value={autoStartEnabled}
                    onChange={handleAutoStartToggle}
                    disabled={autoStartLoading}
                  />
                </div>
              </div>
            )}

            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="mp-set-row-label">
                  <span>{t('settings.autoStartInstance')}</span>
                  <HelpTip alwaysVisible content={t('settings.autoStartInstanceHint')} />
                </div>
                {autoStartRemovedInstanceName && (
                  <div className="flex items-center gap-1.5 mt-1 text-xs text-error">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {t('settings.autoStartInstanceRemoved', {
                        name: autoStartRemovedInstanceName,
                      })}
                    </span>
                  </div>
                )}
              </div>
              <div className="mp-set-row-right">
                <SelectDropdown
                  ariaLabel={t('settings.autoStartInstance')}
                  value={autoStartInstanceId ?? ''}
                  onChange={(val) => setAutoStartInstanceId(val || undefined)}
                  className="w-[180px]"
                  triggerClassName="!h-8 text-[13px]"
                  minMenuWidth={180}
                  options={dropdownOptions}
                />
              </div>
            </div>

            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div
                  className={clsx(
                    'mp-set-row-label',
                    !autoStartInstanceId && '!text-text-muted',
                  )}
                >
                  <span>{t('settings.autoRunOnLaunch')}</span>
                  <HelpTip alwaysVisible content={t('settings.autoRunOnLaunchHint')} />
                </div>
              </div>
              <div className="mp-set-row-right">
                <SwitchButton
                  value={autoRunOnLaunch}
                  onChange={(v) => setAutoRunOnLaunch(v)}
                  disabled={!autoStartInstanceId}
                />
              </div>
            </div>

            {isTauri() && (<div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="mp-set-row-label">
                  <span>{t('settings.minimizeToTray')}</span>
                  <HelpTip alwaysVisible content={t('settings.minimizeToTrayHint')} />
                </div>
              </div>
              <div className="mp-set-row-right">
                <SwitchButton value={minimizeToTray} onChange={(v) => setMinimizeToTray(v)} />
              </div>
            </div>)}

            {/* 截图捕获导致掉帧的问题只在 Windows 上出现 */}
            {isWindowsOS(backendOS) && (
              <div className="mp-set-row">
                <div className="mp-set-row-left">
                  <div className="mp-set-row-label">
                    <span>{t('settings.releaseWindowWhenIdle')}</span>
                    <HelpTip alwaysVisible content={t('settings.releaseWindowWhenIdleHint')} />
                  </div>
                </div>
                <div className="mp-set-row-right">
                  <SwitchButton
                    value={releaseWindowWhenIdle}
                    onChange={(v) => setReleaseWindowWhenIdle(v)}
                  />
                </div>
              </div>
            )}
          </div>


        <div className="mp-set-row border-t border-border">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.showOptionPreview')}</span>
              <HelpTip alwaysVisible content={t('settings.showOptionPreviewHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton value={showOptionPreview} onChange={(v) => setShowOptionPreview(v)} />
          </div>
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.interfaceMotionEnabled')}</span>
              <HelpTip alwaysVisible content={t('settings.interfaceMotionEnabledHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={interfaceMotionEnabled}
              onChange={setInterfaceMotionEnabled}
              ariaLabel={t('settings.interfaceMotionEnabled')}
            />
          </div>
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.autoClearLogsOnLaunch')}</span>
              <HelpTip alwaysVisible content={t('settings.autoClearLogsOnLaunchHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={autoClearLogsOnLaunch}
              onChange={(v) => setAutoClearLogsOnLaunch(v)}
            />
          </div>
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.confirmBeforeDelete')}</span>
              <HelpTip alwaysVisible content={t('settings.confirmBeforeDeleteHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={confirmBeforeDelete}
              onChange={(v) => setConfirmBeforeDelete(v)}
            />
          </div>
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.multiAccountStats')}</span>
              <HelpTip alwaysVisible content={t('settings.multiAccountStatsHint')} />
            </div>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={multiAccountStats}
              onChange={(v) => setMultiAccountStats(v)}
              ariaLabel={t('settings.multiAccountStats')}
            />
          </div>
        </div>
      </div>

      {/* 帮助改进软件（支持一键关闭全部，也可分项独立开关） */}
      <div className="mp-card">
        <div className="mp-card-head flex items-center justify-between gap-3">
          <div className="inline-flex items-center gap-1 min-w-0">
            <h3 className="mp-card-title">{t('settings.helpImproveSoftware')}</h3>
            <HelpTip
              alwaysVisible
              content={
                telemetryBlocked
                  ? t('settings.helpImproveSoftwareDisabledHint')
                  : t('settings.helpImproveCardHint')
              }
            />
          </div>
          {!telemetryBlocked && (
            <button
              type="button"
              onClick={() => setAllHelpImprove(!anyTelemetryEnabled)}
              className={clsx(
                'mp-btn mp-btn-sm shrink-0',
                anyTelemetryEnabled
                  ? 'mp-btn-ghost text-text-secondary hover:text-error'
                  : 'mp-btn-ghost text-accent',
              )}
            >
              {anyTelemetryEnabled
                ? t('settings.helpImproveDisableAll')
                : t('settings.helpImproveEnableAll')}
            </button>
          )}
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.helpImproveDiagnostics')}</span>
            </div>
            <p className="text-xs text-text-muted mt-0.5 leading-relaxed">
              {t('settings.helpImproveDiagnosticsHint')}
            </p>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={telemetryBlocked ? false : helpImproveSoftware}
              disabled={telemetryBlocked}
              onChange={(v) => setHelpImproveSoftware(v)}
            />
          </div>
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.helpImproveUsageTelemetry')}</span>
            </div>
            <p className="text-xs text-text-muted mt-0.5 leading-relaxed">
              {t('settings.helpImproveUsageTelemetryHint')}
            </p>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={telemetryBlocked ? false : helpImproveUsageTelemetry}
              disabled={telemetryBlocked}
              onChange={(v) => setHelpImproveUsageTelemetry(v)}
            />
          </div>
        </div>

        <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="mp-set-row-label">
              <span>{t('settings.helpImproveCoastalSamples')}</span>
            </div>
            <p className="text-xs text-text-muted mt-0.5 leading-relaxed">
              {t('settings.helpImproveCoastalSamplesHint')}
            </p>
          </div>
          <div className="mp-set-row-right">
            <SwitchButton
              value={telemetryBlocked ? false : helpImproveCoastalSamples}
              disabled={telemetryBlocked}
              onChange={(v) => setHelpImproveCoastalSamples(v)}
            />
          </div>
        </div>
      </div>

      {/* Windows HDR、钓鱼数据悬浮窗与窗口布局 */}
      {(isTauri() || isWindowsOS(backendOS)) && (
      <div className="mp-card">
          {/* HDR 截取与色调映射只在 Windows WGC 采集链路上存在，
              非 Windows 平台显示这两个开关只会让人以为打开了什么。 */}
          {isWindowsOS(backendOS) && (
            <>
              <div className="mp-set-row">
                <div className="mp-set-row-left">
                  <div className="mp-set-row-label">
                    <span>{t('settings.hdrCapture')}</span>
                    <HelpTip
                      alwaysVisible
                      content={`${t('settings.hdrCaptureHint')} ${t('settings.hdrModeReconnectHint')}`}
                    />
                  </div>
                </div>
                <div className="mp-set-row-right">
                  <div className="mp-segmented" role="group" aria-label={t('settings.hdrCapture')}>
                    {(
                      [
                        { value: 'auto', label: t('settings.hdrModeAuto') },
                        { value: 'force', label: t('settings.hdrModeForce') },
                        { value: 'off', label: t('settings.hdrModeOff') },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={hdrCaptureMode === opt.value}
                        onClick={() => setHdrCaptureMode(opt.value)}
                        className={clsx(
                          'mp-segmented-item',
                          hdrCaptureMode === opt.value && 'is-active',
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className={clsx('mp-set-row', hdrCaptureMode === 'off' && 'opacity-50')}>
                <div className="mp-set-row-left">
                  <label
                    htmlFor="hdr-brightness-slider"
                    className="mp-set-row-label"
                  >
                    <span>{t('settings.hdrBrightness')}</span>
                    <HelpTip alwaysVisible content={t('settings.hdrBrightnessHint')} />
                  </label>
                </div>
                <div className="mp-set-row-right">
                  <input
                    id="hdr-brightness-slider"
                    type="range"
                    min={50}
                    max={150}
                    step={5}
                    value={hdrBrightness}
                    disabled={hdrCaptureMode === 'off'}
                    onChange={(e) => setHdrBrightness(Number(e.target.value))}
                    className="w-[150px] accent-accent cursor-pointer disabled:cursor-not-allowed"
                  />
                  <span className="w-10 text-right text-xs font-mono font-semibold text-text-secondary tabular-nums">
                    {hdrBrightness}%
                  </span>
                  <button
                    type="button"
                    disabled={hdrCaptureMode === 'off' || hdrBrightness === 100}
                    onClick={() => setHdrBrightness(100)}
                    className="mp-btn mp-btn-sm mp-btn-ghost disabled:opacity-40"
                  >
                    {t('common.reset')}
                  </button>
                </div>
              </div>
            </>
          )}

        <DesktopOnlyWrapper embedded>
          {/* 钓鱼数据悬浮窗（#183 Windows 桌面端专属，与调试悬浮窗保持一致平台边界） */}
          {isWindowsOS(backendOS) && (
            <>
              <div className="mp-set-row">
                <div className="mp-set-row-left">
                  <div className="mp-set-row-label">
                    <span>{t('settings.fishingOverlay')}</span>
                    <HelpTip alwaysVisible content={t('settings.fishingOverlayHint')} />
                  </div>
                </div>
                <div className="mp-set-row-right">
                  <SwitchButton
                    value={fishingOverlay.enabled}
                    onChange={(v) => setFishingOverlay({ enabled: v })}
                  />
                </div>
              </div>

              {fishingOverlay.enabled && (
            <div className="px-4 py-4 border-t border-border bg-bg-canvas space-y-4">
              {/* 0. 悬浮窗 UI 样式切换下拉框（保留原版，切换灵动岛） */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="font-semibold text-text-primary">
                      {t('settings.fishingOverlayUiMode')}
                    </span>
                    <HelpTip alwaysVisible content={t('settings.fishingOverlayUiModeHint')} />
                  </div>
                </div>
                <SelectDropdown
                  ariaLabel={t('settings.fishingOverlayUiMode')}
                  value={fishingOverlay.uiMode}
                  onChange={(val) => {
                    const nextMode = val === 'dynamic-island' ? 'dynamic-island' : 'classic';
                    const patch: Partial<typeof fishingOverlay> = { uiMode: nextMode };
                    if (nextMode === 'dynamic-island' && fishingOverlay.position === 'top-right') {
                      patch.position = 'top-center';
                      patch.customX = undefined;
                      patch.customY = undefined;
                    }
                    setFishingOverlay(patch);
                    if (fishingOverlayPreview) {
                      bumpFishingOverlayPreviewReset();
                    }
                  }}
                  className="w-[216px]"
                  triggerClassName="!h-8 text-[12.5px]"
                  minMenuWidth={216}
                  options={[
                    { value: 'classic', label: t('settings.fishingOverlayUiClassic') },
                    { value: 'dynamic-island', label: t('settings.fishingOverlayUiIsland') },
                  ]}
                />
              </div>

              {/* 灵动岛专属外观与交互设置 */}
              {fishingOverlay.uiMode === 'dynamic-island' && (
                <div className="rounded-xl border border-border bg-bg-elevated/70 p-3.5 space-y-3.5">
                  {/* 灵动岛主题 */}
                  <div className="space-y-2">
                    <span className="text-xs font-semibold text-text-primary block">
                      {t('settings.fishingIslandTheme')}
                    </span>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {(
                        [
                          { value: 'dark', label: t('settings.fishingIslandThemeDark') },
                          { value: 'light', label: t('settings.fishingIslandThemeLight') },
                          { value: 'aurora', label: t('settings.fishingIslandThemeAurora') },
                          { value: 'system', label: t('settings.fishingIslandThemeSystem') },
                        ] as const
                      ).map((opt) => {
                        const active = fishingOverlay.islandTheme === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setFishingOverlay({ islandTheme: opt.value })}
                            className={clsx(
                              'px-2.5 py-1.5 text-xs font-medium rounded-[8px] border transition-colors text-center',
                              active
                                ? 'bg-[var(--mp-selected-bg)] border-accent text-accent font-semibold'
                                : 'bg-bg-elevated border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                            )}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* 收缩 / 唤醒方式 */}
                  <div className="pt-3 border-t border-border space-y-2">
                    <span className="text-xs font-semibold text-text-primary block">
                      {t('settings.fishingIslandCollapseMode')}
                    </span>
                    <div className="grid grid-cols-1 gap-1.5">
                      {(
                        [
                          {
                            value: 'auto-dot',
                            label: t('settings.fishingIslandCollapseAutoDot'),
                          },
                          {
                            value: 'hover-only',
                            label: t('settings.fishingIslandCollapseHoverOnly'),
                          },
                          {
                            value: 'never',
                            label: t('settings.fishingIslandCollapseNever'),
                          },
                        ] as const
                      ).map((opt) => {
                        const active = fishingOverlay.islandCollapseMode === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setFishingOverlay({ islandCollapseMode: opt.value })}
                            className={clsx(
                              'px-2.5 py-1.5 text-xs font-medium rounded-[8px] border transition-colors text-left',
                              active
                                ? 'bg-[var(--mp-selected-bg)] border-accent text-accent font-semibold'
                                : 'bg-bg-elevated border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                            )}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>

                    {fishingOverlay.islandCollapseMode === 'auto-dot' && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1.5">
                        <span className="text-[11px] text-text-secondary">
                          {t('settings.fishingIslandAutoCollapseSec')}
                        </span>
                        <div className="flex items-center gap-1.5">
                          {([5, 10, 15, 30, 60] as const).map((sec) => {
                            const active = fishingOverlay.islandAutoCollapseSec === sec;
                            return (
                              <button
                                key={sec}
                                type="button"
                                onClick={() => setFishingOverlay({ islandAutoCollapseSec: sec })}
                                className={clsx(
                                  'px-2 py-1 text-[11px] font-medium rounded-[7px] border tabular-nums transition-colors',
                                  active
                                    ? 'bg-[var(--mp-selected-bg)] border-accent text-accent font-semibold'
                                    : 'bg-bg-elevated border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                                )}
                              >
                                {sec}s
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 自动化自动展开 & 稀有鱼灵动微通知 */}
                  <div className="pt-3 border-t border-border space-y-2.5">
                    <div className="flex items-center justify-between gap-3 text-xs">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-text-primary">
                          {t('settings.fishingIslandAutoExpand')}
                        </span>
                        <HelpTip alwaysVisible content={t('settings.fishingIslandAutoExpandHint')} />
                      </div>
                      <SwitchButton
                        ariaLabel={t('settings.fishingIslandAutoExpand')}
                        value={fishingOverlay.islandAutoExpandOnFishing}
                        onChange={(v) => setFishingOverlay({ islandAutoExpandOnFishing: v })}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3 text-xs">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-text-primary">
                          {t('settings.fishingIslandRareToast')}
                        </span>
                        <HelpTip alwaysVisible content={t('settings.fishingIslandRareToastHint')} />
                      </div>
                      <SwitchButton
                        ariaLabel={t('settings.fishingIslandRareToast')}
                        value={fishingOverlay.islandRareCatchToast}
                        onChange={(v) => setFishingOverlay({ islandRareCatchToast: v })}
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="flex items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-text-primary">
                    {t('settings.overlayAntiCapture')}
                  </span>
                  <HelpTip alwaysVisible content={t('settings.overlayAntiCaptureHint')} />
                </div>
                <SwitchButton
                  ariaLabel={t('settings.overlayAntiCapture')}
                  value={fishingOverlay.antiCapture}
                  onChange={(v) => setFishingOverlay({ antiCapture: v })}
                />
              </div>

              {/* 1. 显示时机 */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-text-primary">
                    {t('settings.fishingOverlayShowMode')}
                  </span>
                  <div className="mp-segmented">
                    {(
                      [
                        { value: 'fishing', label: t('settings.fishingOverlayShowWhenFishing') },
                        { value: 'always', label: t('settings.fishingOverlayShowAlways') },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setFishingOverlay({ showMode: opt.value })}
                        className={clsx(
                          'mp-segmented-item',
                          fishingOverlay.showMode === opt.value && 'is-active',
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] leading-relaxed text-text-secondary">
                    {fishingOverlay.placementMode === 'desktop'
                      ? t('settings.fishingOverlayDesktopOnlyHint')
                      : t('settings.fishingOverlayGameOnlyHint')}
                  </p>
                  <button
                    type="button"
                    onClick={() => setFishingOverlayPreview(!fishingOverlayPreview)}
                    className={clsx(
                      'mp-btn mp-btn-sm shrink-0',
                      fishingOverlayPreview
                        ? 'border-accent bg-[var(--mp-selected-bg)] text-accent'
                        : 'mp-btn-ghost',
                    )}
                  >
                    {fishingOverlayPreview ? (
                      <EyeOff className="w-3.5 h-3.5" />
                    ) : (
                      <Eye className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {fishingOverlayPreview
                        ? t('settings.fishingOverlayStopPreview')
                        : t('settings.fishingOverlayStartPreview')}
                    </span>
                  </button>
                </div>
              </div>

              {/* 2. 放置区域（跟随游戏画面 / 电脑桌面自定义）与位置预设 */}
              <div className="pt-3 border-t border-border space-y-3">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-1.5 text-xs">
                      <span className="font-semibold text-text-primary">
                        {t('settings.fishingOverlayPlacementMode')}
                      </span>
                      <HelpTip
                        alwaysVisible
                        content={t('settings.fishingOverlayPlacementModeHint')}
                      />
                    </div>
                    <div
                      className="mp-segmented"
                      role="group"
                      aria-label={t('settings.fishingOverlayPlacementMode')}
                    >
                      {(
                        [
                          {
                            value: 'game',
                            label: t('settings.fishingOverlayPlacementGame'),
                          },
                          {
                            value: 'desktop',
                            label: t('settings.fishingOverlayPlacementDesktop'),
                          },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          aria-pressed={fishingOverlay.placementMode === opt.value}
                          onClick={() => {
                            if (fishingOverlay.placementMode === opt.value) return;
                            const defaultPos =
                              fishingOverlay.uiMode === 'dynamic-island'
                                ? 'top-center'
                                : 'top-right';
                            if (opt.value === 'desktop') {
                              const hasDesktopCustom =
                                fishingOverlay.desktopCustomX !== undefined &&
                                fishingOverlay.desktopCustomY !== undefined;
                              setFishingOverlay({
                                placementMode: 'desktop',
                                position: hasDesktopCustom
                                  ? 'custom'
                                  : fishingOverlay.position === 'custom'
                                    ? defaultPos
                                    : fishingOverlay.position,
                              });
                            } else {
                              const hasGameCustom =
                                fishingOverlay.customX !== undefined &&
                                fishingOverlay.customY !== undefined;
                              setFishingOverlay({
                                placementMode: 'game',
                                position: hasGameCustom
                                  ? 'custom'
                                  : fishingOverlay.position === 'custom'
                                    ? defaultPos
                                    : fishingOverlay.position,
                              });
                            }
                            if (fishingOverlayPreview) {
                              bumpFishingOverlayPreviewReset();
                            }
                          }}
                          className={clsx(
                            'mp-segmented-item',
                            fishingOverlay.placementMode === opt.value && 'is-active',
                          )}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  {fishingOverlay.placementMode === 'desktop' && (
                    <p className="text-[11px] leading-relaxed text-text-secondary">
                      {t('settings.fishingOverlayDesktopDragTip')}
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-text-primary">
                      {fishingOverlay.placementMode === 'desktop'
                        ? t('settings.fishingOverlayDesktopPosition')
                        : t('settings.fishingOverlayPosition')}
                    </span>
                    {fishingOverlay.position === 'custom' && (
                      <button
                        type="button"
                        onClick={() => resetFishingOverlayPosition()}
                        className="mp-btn mp-btn-sm mp-btn-ghost"
                      >
                        {t('settings.fishingOverlayResetPos')}
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        { value: 'top-left', label: t('settings.fishingOverlayPosTopLeft') },
                        { value: 'top-center', label: t('settings.fishingOverlayPosTopCenter') },
                        { value: 'top-right', label: t('settings.fishingOverlayPosTopRight') },
                        { value: 'bottom-left', label: t('settings.fishingOverlayPosBottomLeft') },
                        {
                          value: 'bottom-center',
                          label: t('settings.fishingOverlayPosBottomCenter'),
                        },
                        {
                          value: 'bottom-right',
                          label: t('settings.fishingOverlayPosBottomRight'),
                        },
                      ] as const
                    ).map((opt) => {
                      const active = fishingOverlay.position === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => {
                            setFishingOverlay({
                              position: opt.value,
                              ...(fishingOverlay.placementMode === 'desktop'
                                ? { desktopCustomX: undefined, desktopCustomY: undefined }
                                : { customX: undefined, customY: undefined }),
                            });
                            if (fishingOverlayPreview) {
                              bumpFishingOverlayPreviewReset();
                            }
                          }}
                          className={clsx(
                            'px-2.5 py-1.5 text-xs font-medium rounded-[8px] border transition-colors text-center',
                            active
                              ? 'bg-[var(--mp-selected-bg)] border-accent text-accent font-semibold'
                              : 'bg-bg-elevated border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                          )}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                  {fishingOverlay.position === 'custom' && (
                    <p className="text-xs text-accent">
                      {fishingOverlay.placementMode === 'desktop'
                        ? t('settings.fishingOverlayPosDesktopCustom', {
                            x: fishingOverlay.desktopCustomX ?? 0,
                            y: fishingOverlay.desktopCustomY ?? 0,
                          })
                        : t('settings.fishingOverlayPosCustom', {
                            x: fishingOverlay.customX ?? 0,
                            y: fishingOverlay.customY ?? 0,
                          })}
                    </p>
                  )}
                </div>
              </div>

              {/* 3 & 4. 默认展开形态（仅原版） & 鼠标穿透交互 */}
              <div
                className={clsx(
                  'grid grid-cols-1 gap-3 pt-3 border-t border-border',
                  fishingOverlay.uiMode === 'classic' && 'sm:grid-cols-2',
                )}
              >
                {fishingOverlay.uiMode === 'classic' && (
                  <div className="space-y-2">
                    <span className="text-xs font-semibold text-text-primary block">
                      {t('settings.fishingOverlayDefaultState')}
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      {(
                        [
                          { value: false, label: t('settings.fishingOverlayExpanded') },
                          { value: true, label: t('settings.fishingOverlayCollapsed') },
                        ] as const
                      ).map((opt) => {
                        const active = fishingOverlay.collapsed === opt.value;
                        return (
                          <button
                            key={String(opt.value)}
                            type="button"
                            onClick={() => setFishingOverlay({ collapsed: opt.value })}
                            className={clsx(
                              'px-2.5 py-1.5 text-xs font-medium rounded-[8px] border transition-colors text-center',
                              active
                                ? 'bg-[var(--mp-selected-bg)] border-accent text-accent font-semibold'
                                : 'bg-bg-elevated border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                            )}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <span className="text-xs font-semibold text-text-primary block">
                    {t('settings.fishingOverlayClickThrough')}
                  </span>
                  <div className="grid grid-cols-1 gap-1.5">
                    {(
                      [
                        { value: false, label: t('settings.fishingOverlaySmartHeader') },
                        { value: true, label: t('settings.fishingOverlayLockThrough') },
                      ] as const
                    ).map((opt) => {
                      const active = fishingOverlay.clickThroughLocked === opt.value;
                      return (
                        <button
                          key={String(opt.value)}
                          type="button"
                          onClick={() => setFishingOverlay({ clickThroughLocked: opt.value })}
                          className={clsx(
                            'px-2.5 py-1.5 text-xs font-medium rounded-[8px] border transition-colors text-left',
                            active
                              ? 'bg-[var(--mp-selected-bg)] border-accent text-accent font-semibold'
                              : 'bg-bg-elevated border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary',
                          )}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* 5. 背景不透明度 */}
              <div className="pt-3 border-t border-border flex flex-wrap items-center justify-between gap-3">
                <label
                  htmlFor="fishing-overlay-opacity-slider"
                  className="inline-flex items-center gap-1 text-xs font-semibold text-text-primary"
                >
                  <span>
                    {fishingOverlay.uiMode === 'dynamic-island'
                      ? t('settings.fishingIslandOpacity')
                      : t('settings.fishingOverlayOpacity')}
                  </span>
                  <HelpTip alwaysVisible content={t('settings.fishingOverlayOpacityHint')} />
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="fishing-overlay-opacity-slider"
                    type="range"
                    min={45}
                    max={95}
                    step={1}
                    value={fishingOverlay.opacity}
                    onChange={(e) => setFishingOverlay({ opacity: Number(e.target.value) })}
                    className="w-[150px] accent-accent cursor-pointer"
                  />
                  <span className="w-10 text-right text-xs font-mono font-semibold text-text-secondary tabular-nums">
                    {fishingOverlay.opacity}%
                  </span>
                  <button
                    type="button"
                    disabled={fishingOverlay.opacity === 84}
                    onClick={() => setFishingOverlay({ opacity: 84 })}
                    className="mp-btn mp-btn-sm mp-btn-ghost disabled:opacity-40"
                  >
                    {t('common.reset')}
                  </button>
                </div>
              </div>
            </div>
              )}
            </>
          )}

          {/* 寻路实时悬浮小地图自动弹出 */}
          <div className="mp-set-row">
            <div className="mp-set-row-left">
              <div className="mp-set-row-label">
                <span>{t('minimap.autoShowLabel')}</span>
                <HelpTip alwaysVisible content={t('minimap.autoShowHint')} />
              </div>
            </div>
            <div className="mp-set-row-right">
              <SwitchButton
                value={Boolean(minimapSettings.autoShow)}
                onChange={(v) => updateMinimapSettings({ autoShow: v })}
              />
            </div>
          </div>

          {/* 重置窗口布局 */}
          {isTauri() && (
            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="mp-set-row-label">
                  <span>{t('settings.resetWindowLayout')}</span>
                  <HelpTip alwaysVisible content={t('settings.resetWindowLayoutHint')} />
                </div>
              </div>
              <div className="mp-set-row-right">
                <button
                  type="button"
                  onClick={handleResetWindowLayout}
                  className="mp-btn mp-btn-sm"
                >
                  {t('settings.resetWindowLayout')}
                </button>
              </div>
            </div>
          )}
        </DesktopOnlyWrapper>
      </div>
      )}
    </section>
  );
}
