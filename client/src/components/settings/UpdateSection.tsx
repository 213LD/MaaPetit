import { replaceHostProxy } from '@/services/configService';
import { flushSaveConfigAsync } from '@/stores/appStore';
import { apiGet, apiPost } from '@/utils/backendApi';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Eye,
  EyeOff,
  AlertCircle,
  AlertTriangle,
  Loader2,
  RefreshCw,
  PackageCheck,
  Bug,
  Info,
  BookOpen,
  ScrollText,
} from 'lucide-react';
import clsx from 'clsx';

import { useAppStore } from '@/stores/appStore';
import { useShallow } from 'zustand/react/shallow';
import {
  checkAndPrepareDownload,
  clearPendingUpdateInfo,
  openMirrorChyanWebsite,
  cancelDownload,
  MIRRORCHYAN_ERROR_CODES,
  isDebugVersion,
  platformHasInstallableUpdate,
} from '@/services/updateService';
import { createProxySettings } from '@/services/proxyService';
import { resolveI18nText } from '@/services/contentResolver';
import { getInterfaceLangKey } from '@/i18n';
import { detectPlatform, isTauri } from '@/utils/paths';
import { InstallErrorAlert, ReleaseNotes, DownloadProgressBar } from '../UpdateInfoCard';
import {
  installMacUpdate, cancelMacUpdate, clearMacInstallFailure,
  startUpdateDownload,
  applyUpdateAndRestart,
  checkForUpdateNow,
  updateStatusTranslationKey,
} from '@/services/silentUpdater';
import { SwitchButton } from '@/components/FormControls';
import { HelpTip } from '@/components/ui/HelpTip';
import { ChangelogModal } from '../ChangelogModal';
import { GithubTokenGuideDialog } from './GithubTokenGuideDialog';

export function UpdateSection() {
  const { t } = useTranslation();
  const {
    projectInterface,
    interfaceTranslations,
    language,
    backendOS,
    mirrorChyanSettings,
    credentialStatus,
    refreshCredentialStatus,
    saveMirrorChyanCdk,
    clearMirrorChyanCdk,
    saveMirrorChyanGithubPat,
    clearMirrorChyanGithubPat,
    setMirrorChyanChannel,
    setMirrorChyanCustomMirrors,
    setMirrorChyanCustomMirrorsOnly,
    proxySettings,
    setProxySettings,
    updateInfo,
    updateCheckLoading,
    setUpdateInfo,
    setUpdateCheckLoading,
    downloadStatus,
    downloadProgress,
    downloadError,
    resetDownloadState,
    installStatus,
    installError,
    installFallbackDir,
  } = useAppStore(
    useShallow((state) => ({
      projectInterface: state.projectInterface,
      interfaceTranslations: state.interfaceTranslations,
      language: state.language,
      backendOS: state.backendOS,
      mirrorChyanSettings: state.mirrorChyanSettings,
      credentialStatus: state.credentialStatus,
      refreshCredentialStatus: state.refreshCredentialStatus,
      saveMirrorChyanCdk: state.saveMirrorChyanCdk,
      clearMirrorChyanCdk: state.clearMirrorChyanCdk,
      saveMirrorChyanGithubPat: state.saveMirrorChyanGithubPat,
      clearMirrorChyanGithubPat: state.clearMirrorChyanGithubPat,
      setMirrorChyanChannel: state.setMirrorChyanChannel,
      setMirrorChyanCustomMirrors: state.setMirrorChyanCustomMirrors,
      setMirrorChyanCustomMirrorsOnly: state.setMirrorChyanCustomMirrorsOnly,
      proxySettings: state.proxySettings,
      setProxySettings: state.setProxySettings,
      updateInfo: state.updateInfo,
      updateCheckLoading: state.updateCheckLoading,
      setUpdateInfo: state.setUpdateInfo,
      setUpdateCheckLoading: state.setUpdateCheckLoading,
      downloadStatus: state.downloadStatus,
      downloadProgress: state.downloadProgress,
      downloadError: state.downloadError,
      resetDownloadState: state.resetDownloadState,
      installStatus: state.installStatus,
      installError: state.installError,
      installFallbackDir: state.installFallbackDir,
    })),
  );

  const [showCdk, setShowCdk] = useState(false);
  const [showGithubPat, setShowGithubPat] = useState(false);
  const cdkInputRef = useRef<HTMLInputElement>(null);
  const [cdkInput, setCdkInput] = useState('');
  const [githubPatInput, setGithubPatInput] = useState('');
  const [savingCdk, setSavingCdk] = useState(false);
  const [savingGithubPat, setSavingGithubPat] = useState(false);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [proxyInput, setProxyInput] = useState(proxySettings?.url || '');
  const [proxyError, setProxyError] = useState(false);
  const [mirrorsInput, setMirrorsInput] = useState(
    (mirrorChyanSettings.customMirrors || []).join('\n'),
  );
  const [mirrorsError, setMirrorsError] = useState<string | null>(null);
  const [checkFailed, setCheckFailed] = useState(false);
  const [showChangelogModal, setShowChangelogModal] = useState(false);
  const closeChangelogModal = useCallback(() => setShowChangelogModal(false), []);
  const [showGithubGuide, setShowGithubGuide] = useState(false);
  const [, setDebugLog] = useState<string[]>([]);

  const addDebugLog = useCallback((msg: string) => {
    setDebugLog((prev) => [...prev, `[${new Date().toLocaleTimeString()}] ${msg}`]);
  }, []);

  const langKey = getInterfaceLangKey(language);
  const translations = interfaceTranslations[langKey];

  const projectName =
    resolveI18nText(projectInterface?.label, translations) || projectInterface?.name || 'MXU';
  const hasMirrorChyan = !!projectInterface?.mirrorchyan_rid;
  const isDesktop = isTauri();
  const cdkConfigured = credentialStatus?.cdkConfigured ?? mirrorChyanSettings.cdkConfigured ?? false;
  const cdkLast4 = credentialStatus?.cdkLast4 ?? mirrorChyanSettings.cdkLast4;
  const githubPatConfigured =
    credentialStatus?.githubPatConfigured ?? mirrorChyanSettings.githubPatConfigured ?? false;
  const githubPatLast4 = credentialStatus?.githubPatLast4 ?? mirrorChyanSettings.githubPatLast4;
  const credentialStoreUnavailable = credentialStatus ? !credentialStatus.available : false;

  // 从操作系统凭据库读取“是否已配置 / 末四位”；不会读取完整凭据。
  useEffect(() => {
    void refreshCredentialStatus();
  }, [refreshCredentialStatus, projectInterface?.name]);

  // Mirror酱下载直连；回退 GitHub 后仍可配置代理。
  const isProxyDisabled = useMemo(() => {
    return downloadStatus === 'downloading' && updateInfo?.downloadSource === 'mirrorchyan';
  }, [downloadStatus, updateInfo?.downloadSource]);

  // 判断是否为调试版本（interface 调试版本，或 MXU 自身开发模式）
  const isDebugMode = useMemo(() => {
    return import.meta.env.DEV || isDebugVersion(projectInterface?.version);
  }, [projectInterface?.version]);

  // 处理代理输入框失焦事件
  const handleProxyBlur = useCallback(() => {
    const trimmed = proxyInput.trim();

    if (trimmed === '') {
      setProxySettings(undefined);
      setProxyError(false);
      return;
    }

    const settings = createProxySettings(trimmed);

    if (settings) {
      setProxySettings(settings);
      setProxyInput(settings.url);
      setProxyError(false);
    } else {
      setProxyError(true);
    }
  }, [proxyInput, setProxySettings]);

  const [proxySaved, setProxySaved] = useState(false);
  const saveHostProxy = async () => {
    const raw = proxyInput.trim();
    const url = createProxySettings(raw)?.url;
    if (raw && !url) { setProxyError(true); return; }
    try {
      await flushSaveConfigAsync();
      await replaceHostProxy(url ?? null);
      setProxyInput('');
      setProxySaved(true);
      setProxyError(false);
    } catch {
      setProxyError(true);
    }
  };

  // 同步 proxySettings 到 proxyInput
  useEffect(() => {
    if (proxySettings?.url && proxySettings.url !== proxyInput) {
      setProxyInput(proxySettings.url);
    }
  }, [proxySettings]);

  // 同步已保存的自定义镜像站到输入框
  useEffect(() => {
    const joined = (mirrorChyanSettings.customMirrors || []).join('\n');
    setMirrorsInput((prev) => (prev.trim() === joined.trim() ? prev : joined));
  }, [mirrorChyanSettings.customMirrors]);

  // 处理自定义镜像站失焦校验与保存
  const handleMirrorsBlur = useCallback(() => {
    const rawTokens = mirrorsInput
      .split(/[\r\n,;\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (rawTokens.length === 0) {
      setMirrorChyanCustomMirrors([]);
      setMirrorsInput('');
      setMirrorsError(null);
      return;
    }
    const valid: string[] = [];
    const invalid: string[] = [];
    for (const token of rawTokens) {
      const normalized = token.replace(/\/+$/, '');
      try {
        const parsed = new URL(normalized);
        if (
          (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
          parsed.hostname &&
          !parsed.search &&
          !parsed.hash
        ) {
          if (!valid.includes(normalized)) valid.push(normalized);
        } else {
          invalid.push(token);
        }
      } catch {
        invalid.push(token);
      }
    }
    if (invalid.length > 0) {
      setMirrorsError(t('extraSettings.customMirrorsInvalid', { url: invalid[0] }));
      return;
    }
    setMirrorChyanCustomMirrors(valid);
    setMirrorsInput(valid.join('\n'));
    setMirrorsError(null);
  }, [mirrorsInput, setMirrorChyanCustomMirrors]);

  // 开始下载
  const startDownload = useCallback((info = useAppStore.getState().updateInfo) => startUpdateDownload(info), []);

  // CDK 首次写入系统凭据库后，沿用原有逻辑尝试切换到 Mirror酱下载。
  const tryMirrorChyanAfterCdkSaved = useCallback(async () => {
    const isDownloadingFromGitHub =
      downloadStatus === 'downloading' && updateInfo?.downloadSource === 'github';
    const isDownloadFailed = downloadStatus === 'failed';
    const hasUpdateButNoUrl = updateInfo?.hasUpdate && !updateInfo?.downloadUrl;
    const isPendingGitHubDownload =
      downloadStatus === 'idle' &&
      updateInfo?.hasUpdate &&
      updateInfo?.downloadUrl &&
      updateInfo?.downloadSource === 'github';
    const noUpdateInfoYet = !updateInfo && downloadStatus === 'idle';

    const shouldTryMirrorChyan =
      projectInterface?.mirrorchyan_rid &&
      (isDownloadingFromGitHub ||
        isDownloadFailed ||
        hasUpdateButNoUrl ||
        isPendingGitHubDownload ||
        noUpdateInfoYet);

    if (!shouldTryMirrorChyan) return;

    if (isDownloadingFromGitHub) {
      addDebugLog('检测到新 CDK，正在停止 GitHub 下载并切换到 Mirror酱...');
      await cancelDownload();
    } else if (isDownloadFailed) {
      addDebugLog('检测到新 CDK，下载之前失败，尝试使用 Mirror酱 重新下载...');
    } else if (isPendingGitHubDownload) {
      addDebugLog('检测到新 CDK，GitHub 下载等待中，切换到 Mirror酱...');
    } else if (noUpdateInfoYet) {
      addDebugLog('检测到新 CDK，尚未获取到更新信息，使用 Mirror酱 检查更新...');
    } else {
      addDebugLog('检测到新 CDK，尝试获取 Mirror酱 下载链接...');
    }

    resetDownloadState();

    setUpdateCheckLoading(true);
    try {
      const result = await checkAndPrepareDownload({
        resourceId: projectInterface!.mirrorchyan_rid!,
        currentVersion: projectInterface!.version || '',
        channel: mirrorChyanSettings.channel,
        userAgent: 'MaaPetit',
        githubUrl: projectInterface!.github,
        proxyUrl: proxySettings?.url,
        projectName: projectInterface!.name,
      });

      if (result) {
        setUpdateInfo(result);
        if (result.hasUpdate && result.downloadUrl && result.downloadSource === 'mirrorchyan') {
          addDebugLog(`已切换到 Mirror酱 下载: ${result.versionName}`);
          await startDownload(result);
        } else if (result.hasUpdate && result.downloadUrl) {
          addDebugLog(`CDK 无效或不匹配，继续使用 ${result.downloadSource} 下载`);
          await startDownload(result);
        } else {
          addDebugLog('无法获取 Mirror酱 下载链接，请检查 CDK');
        }
      }
    } catch (err) {
      addDebugLog(`切换下载源失败: ${err}`);
    } finally {
      setUpdateCheckLoading(false);
    }
  }, [
    downloadStatus,
    updateInfo,
    projectInterface,
    proxySettings,
    mirrorChyanSettings.channel,
    resetDownloadState,
    setUpdateCheckLoading,
    setUpdateInfo,
    startDownload,
    addDebugLog,
  ]);

  const credentialErrorMessage = useCallback((error: unknown) => {
    return error instanceof Error ? error.message : String(error);
  }, []);

  // 保存新 CDK：完整值只发送给 Rust，由操作系统凭据库接管。
  const handleSaveCdk = useCallback(async () => {
    const value = cdkInput.trim();
    if (!value) return;

    const wasConfigured =
      credentialStatus?.cdkConfigured ?? mirrorChyanSettings.cdkConfigured ?? false;

    setSavingCdk(true);
    setCredentialError(null);
    try {
      await saveMirrorChyanCdk(value);
      setCdkInput('');
      if (!wasConfigured) {
        await tryMirrorChyanAfterCdkSaved();
      }
    } catch (error) {
      setCredentialError(t('mirrorChyan.credentialSaveFailed', { error: credentialErrorMessage(error) }));
    } finally {
      setSavingCdk(false);
    }
  }, [
    cdkInput,
    credentialStatus?.cdkConfigured,
    mirrorChyanSettings.cdkConfigured,
    saveMirrorChyanCdk,
    tryMirrorChyanAfterCdkSaved,
    t,
    credentialErrorMessage,
  ]);

  const handleClearCdk = useCallback(async () => {
    setSavingCdk(true);
    setCredentialError(null);
    try {
      await clearMirrorChyanCdk();
      setCdkInput('');
    } catch (error) {
      setCredentialError(t('mirrorChyan.credentialSaveFailed', { error: credentialErrorMessage(error) }));
    } finally {
      setSavingCdk(false);
    }
  }, [clearMirrorChyanCdk, t, credentialErrorMessage]);

  const handleSaveGithubPat = useCallback(async () => {
    const value = githubPatInput.trim();
    if (!value) return;

    setSavingGithubPat(true);
    setCredentialError(null);
    try {
      await saveMirrorChyanGithubPat(value);
      setGithubPatInput('');
    } catch (error) {
      setCredentialError(t('mirrorChyan.credentialSaveFailed', { error: credentialErrorMessage(error) }));
    } finally {
      setSavingGithubPat(false);
    }
  }, [githubPatInput, saveMirrorChyanGithubPat, t, credentialErrorMessage]);

  const handleClearGithubPat = useCallback(async () => {
    setSavingGithubPat(true);
    setCredentialError(null);
    try {
      await clearMirrorChyanGithubPat();
      setGithubPatInput('');
    } catch (error) {
      setCredentialError(t('mirrorChyan.credentialSaveFailed', { error: credentialErrorMessage(error) }));
    } finally {
      setSavingGithubPat(false);
    }
  }, [clearMirrorChyanGithubPat, t, credentialErrorMessage]);

  const handleInstallNow = () => { void applyUpdateAndRestart(); };

  const handleChannelChange = useCallback(async (channel: 'stable' | 'beta') => {
    if (channel === mirrorChyanSettings.channel || installStatus === 'installing') return;
    if (downloadStatus === 'downloading') {
      await cancelDownload().catch(() => {});
    }
    clearPendingUpdateInfo();
    resetDownloadState();
    setUpdateInfo(null);
    setMirrorChyanChannel(channel);
    if (!isDebugMode && isDesktop) {
      void checkForUpdateNow();
    }
  }, [
    mirrorChyanSettings.channel,
    installStatus,
    downloadStatus,
    resetDownloadState,
    setUpdateInfo,
    setMirrorChyanChannel,
    isDebugMode,
    isDesktop,
  ]);

  // 慢速下载引导：本身已在更新分区内，把 CDK 输入框滚进视野即可，不抢焦点
  const handleScrollToCdkInput = useCallback(() => {
    cdkInputRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  // 获取错误码对应的翻译文本
  const errorText = useMemo(() => {
    if (!updateInfo?.errorCode) return null;
    const code = updateInfo.errorCode;

    if (code < 0) {
      return t('mirrorChyan.errors.negative');
    }

    const knownCodes = [1001, 7001, 7002, 7003, 7004, 7005, 8001, 8002, 8003, 8004, 1];
    if (knownCodes.includes(code)) {
      return t(`mirrorChyan.errors.${code}`);
    }

    return t('mirrorChyan.errors.unknown', {
      code,
      message: updateInfo.errorMessage || '',
    });
  }, [updateInfo?.errorCode, updateInfo?.errorMessage, t]);

  // 判断是否为 CDK 相关错误
  const isCdkError = useMemo(() => {
    if (!updateInfo?.errorCode) return false;
    const cdkErrorCodes: number[] = [
      MIRRORCHYAN_ERROR_CODES.KEY_EXPIRED,
      MIRRORCHYAN_ERROR_CODES.KEY_INVALID,
      MIRRORCHYAN_ERROR_CODES.RESOURCE_QUOTA_EXHAUSTED,
      MIRRORCHYAN_ERROR_CODES.KEY_MISMATCHED,
      MIRRORCHYAN_ERROR_CODES.KEY_BLOCKED,
    ];
    return cdkErrorCodes.includes(updateInfo.errorCode);
  }, [updateInfo?.errorCode]);

  const githubErrorText = useMemo(() => {
    const code = updateInfo?.githubError?.code;
    if (code === 'rate_limited') return t('mirrorChyan.githubRateLimited');
    if (code === 'unauthorized') return t('mirrorChyan.githubTokenInvalid');
    return null;
  }, [updateInfo?.githubError?.code, t]);

  // 检查更新
  const handleCheckUpdate = async () => {
    if (installStatus === 'installing' || updateCheckLoading) return;
    clearMacInstallFailure();
    if (!(projectInterface?.mirrorchyan_rid || projectInterface?.github) || !projectInterface?.version) {
      addDebugLog('未配置更新来源或 version，无法检查更新');
      return;
    }

    if (import.meta.env.DEV) {
      addDebugLog('MXU 开发模式，跳过检查更新');
      return;
    }

    setCheckFailed(false);
    setUpdateCheckLoading(true);
    addDebugLog(`开始检查更新... (频道: ${mirrorChyanSettings.channel})`);

    try {
      const result = await checkAndPrepareDownload({
        resourceId: projectInterface.mirrorchyan_rid || '',
        currentVersion: projectInterface.version,
        channel: mirrorChyanSettings.channel,
        userAgent: 'MaaPetit',
        githubUrl: projectInterface.github,
        proxyUrl: proxySettings?.url,
        projectName: projectInterface.name,
      });

      if (result) {
        setUpdateInfo(result);
        if (result.hasUpdate) {
          addDebugLog(`发现新版本: ${result.versionName}`);
          if (result.downloadUrl) {
            addDebugLog(
              `下载来源: ${result.downloadSource === 'github' ? 'GitHub' : 'Mirror酱 CDN'}`,
            );
            startDownload(result);
          } else {
            addDebugLog('无可用下载链接');
          }
        } else if (
          result.githubError?.code === 'rate_limited' ||
          result.githubError?.code === 'unauthorized'
        ) {
          addDebugLog(`GitHub 更新检查失败: ${result.githubError.code}`);
        } else {
          addDebugLog(`当前已是最新版本: ${result.versionName}`);
        }
      } else {
        addDebugLog('检查更新失败');
        setCheckFailed(true);
      }
    } catch (err) {
      addDebugLog(`检查更新出错: ${err}`);
      setCheckFailed(true);
    } finally {
      setUpdateCheckLoading(false);
    }
  };

  if (!(projectInterface?.mirrorchyan_rid || projectInterface?.github)) {
    return null;
  }

  const macUpdating = installStatus === 'installing';
  const currentPlatform = detectPlatform(backendOS || undefined);
  const platformCanInstall = platformHasInstallableUpdate(backendOS || undefined);

  const statusMessage = t(updateStatusTranslationKey(installStatus, downloadStatus, updateInfo), {
    version: updateInfo?.versionName ?? '',
    percent: Math.round(downloadProgress?.progress ?? 0),
  });

  return (
    <section id="section-update" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-bold text-text-primary">{t('mirrorChyan.title')}</h2>
        <button
          type="button"
          data-testid="open-changelog-from-update"
          onClick={() => setShowChangelogModal(true)}
          className="mp-btn mp-btn-sm"
        >
          <ScrollText className="w-3.5 h-3.5" aria-hidden="true" />
          {t('changelog.viewButton')}
        </button>
      </div>

      {/* macOS 需用户主动安装完整应用包 */}
      {isDesktop && !platformCanInstall && (
        <div className="flex flex-wrap items-start gap-2 rounded-[8px] border border-border bg-bg-secondary px-3 py-2 text-xs leading-5 text-text-secondary">
          <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-text-muted" aria-hidden="true" />
          <span className="flex-1 min-w-40">
            {currentPlatform === 'macos'
              ? t('mirrorChyan.platformNoPackageMacOS')
              : t('mirrorChyan.platformNoPackage')}
          </span>
          {currentPlatform === 'macos' && updateInfo?.hasUpdate && (
            <button type="button" disabled={macUpdating || updateCheckLoading} onClick={installMacUpdate}
              className="mp-btn mp-btn-sm mp-btn-primary shrink-0" aria-busy={macUpdating}>
              {macUpdating && <Loader2 className="w-4 h-4 animate-spin" />}
              {t('mirrorChyan.macInstall')} {updateInfo.versionName}
              {macUpdating && downloadProgress && ` · ${Math.floor(downloadProgress.progress)}%`}
            </button>
          )}
          {currentPlatform === 'macos' && macUpdating && downloadProgress && downloadProgress.progress < 100 && (
            <button type="button" className="mp-btn mp-btn-sm shrink-0" onClick={cancelMacUpdate}>
              {t('common.cancel')}
            </button>
          )}
        </div>
      )}

      {/* #166 强制频道自动更新状态卡 */}
      <div className="mp-card">
        {!isDesktop ? <HostUpdate version={projectInterface?.version ?? ''} channel={mirrorChyanSettings.channel} /> : <div className="mp-set-row">
          <div className="mp-set-row-left">
            <div className="flex flex-wrap items-center gap-2">
              <div className="mp-set-row-label">
                <span>{t('silentUpdate.autoUpdate')}</span>
                <HelpTip alwaysVisible content={t('silentUpdate.autoUpdateHint')} />
              </div>
              {downloadStatus === 'completed' && updateInfo?.versionName && (
                <span className="mp-pill mp-pill-accent font-mono">
                  更新已就绪 {updateInfo.versionName}
                </span>
              )}
              {downloadStatus === 'downloading' && (
                <span className="mp-pill mp-pill-accent font-mono tabular-nums">
                  {t('mirrorChyan.downloading')} {Math.round(downloadProgress?.progress ?? 0)}%
                </span>
              )}
            </div>
            <div className="text-xs text-text-secondary" role="status">
              {statusMessage}
            </div>
            {!updateCheckLoading &&
              updateInfo &&
              !updateInfo.hasUpdate &&
              !updateInfo.errorCode &&
              !githubErrorText && (
                <div className="text-xs text-text-muted">
                  {t('mirrorChyan.upToDate', { version: updateInfo.versionName })}
                </div>
              )}
          </div>

          {!isDebugMode && (
            <div className="mp-set-row-right">
              {downloadStatus !== 'downloading' && (
                <button
                  type="button"
                  onClick={handleCheckUpdate}
                  disabled={updateCheckLoading || macUpdating}
                  className="mp-btn mp-btn-sm disabled:opacity-50"
                >
                  {updateCheckLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {updateCheckLoading ? t('mirrorChyan.checking') : t('mirrorChyan.checkUpdate')}
                  </span>
                </button>
              )}
              {downloadStatus === 'completed' && installStatus === 'idle' && (
                <button
                  type="button"
                  onClick={handleInstallNow}
                  className="mp-btn mp-btn-sm mp-btn-primary"
                >
                  <PackageCheck className="w-3.5 h-3.5" />
                  <span>{t('mirrorChyan.installNow')}</span>
                </button>
              )}
            </div>
          )}
        </div>}

        {/* 调试模式提示 */}
        {isDebugMode ? (
          <div className="px-4 py-3 border-t border-border flex items-center gap-2 text-xs text-text-muted">
            <Bug className="w-4 h-4 text-warning shrink-0" />
            <span>{t('mirrorChyan.debugModeNotice')}</span>
          </div>
        ) : (
          hasMirrorChyan && (
            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="mp-set-row-label">
                  <span>{t('mirrorChyan.channel')}</span>
                  <HelpTip
                    alwaysVisible
                    content="正式版注重稳定；公测版可提前体验新图鉴、新算法与实验性修复"
                  />
                </div>
              </div>
              <div className="mp-set-row-right">
                <div className="mp-segmented" role="group" aria-label={t('mirrorChyan.channel')}>
                  <button
                    type="button"
                    disabled={installStatus === 'installing'}
                    onClick={() => void handleChannelChange('stable')}
                    className={clsx(
                      'mp-segmented-item',
                      mirrorChyanSettings.channel === 'stable' && 'is-active',
                    )}
                  >
                    {t('mirrorChyan.channelStable')}
                  </button>
                  <button
                    type="button"
                    disabled={installStatus === 'installing'}
                    onClick={() => void handleChannelChange('beta')}
                    className={clsx(
                      'mp-segmented-item',
                      mirrorChyanSettings.channel === 'beta' && 'is-active',
                    )}
                  >
                    {t('mirrorChyan.channelBeta')}
                  </button>
                </div>
              </div>
            </div>
          )
        )}

        {/* 安装失败 / 凭据异常 / 检查失败 / 下载进度与更新说明 */}
        {(installStatus === 'failed' ||
          credentialError ||
          credentialStoreUnavailable ||
          credentialStatus?.legacyPending ||
          (checkFailed && !updateCheckLoading) ||
          updateInfo?.hasUpdate ||
          (!updateInfo?.hasUpdate && (errorText || githubErrorText))) && (
          <div className="px-4 py-3 border-t border-border bg-bg-canvas space-y-3">
            {installStatus === 'failed' && installError && (currentPlatform === 'macos' ?
              <div role="alert" className="text-xs text-error break-all">{installError}</div> :
              <InstallErrorAlert
                error={installError}
                fallbackDir={installFallbackDir}
                onRedownload={() => {
                  resetDownloadState();
                  void startDownload();
                }}
              />
            )}

            {credentialError && (
              <div className="flex items-start gap-2 text-xs text-error">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{credentialError}</span>
              </div>
            )}
            {credentialStoreUnavailable && (
              <div className="flex items-start gap-2 text-xs text-error">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  {t('mirrorChyan.credentialStoreUnavailable', {
                    error: credentialStatus?.error || t('common.error'),
                  })}
                </span>
              </div>
            )}
            {credentialStatus?.legacyPending && (
              <div className="flex items-start gap-2 text-xs text-warning">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{t('mirrorChyan.credentialLegacyPending')}</span>
              </div>
            )}

            {checkFailed && !updateCheckLoading && (
              <div className="flex items-start gap-2 p-3 rounded-[8px] text-xs bg-error/10 text-error border border-error/25">
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                <div className="space-y-0.5">
                  <p className="font-medium">{t('mirrorChyan.checkFailed')}</p>
                  <p className="opacity-85">{t('mirrorChyan.checkFailedHint')}</p>
                </div>
              </div>
            )}

            {updateInfo?.hasUpdate && (
              <div className="space-y-3 p-3.5 bg-bg-elevated rounded-[8px] border border-border">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold text-text-primary">
                    {t('mirrorChyan.newVersion')}
                  </span>
                  <span className="font-mono text-xs text-accent font-semibold">
                    {updateInfo.versionName}
                  </span>
                  {updateInfo.channel && updateInfo.channel !== 'stable' && (
                    <span className="mp-pill mp-pill-warn">{updateInfo.channel}</span>
                  )}
                </div>

                {updateInfo.releaseNote && (
                  <ReleaseNotes
                    releaseNote={updateInfo.releaseNote}
                    collapsibleTitle
                    maxHeightClass="max-h-32"
                    bgClass="bg-bg-canvas"
                    textSizeClass="text-xs"
                  />
                )}

                {updateInfo.errorCode && errorText && (
                  <div
                    className={clsx(
                      'flex items-start gap-2 p-2.5 rounded-[8px] text-xs',
                      isCdkError ? 'bg-warning/10 text-warning' : 'bg-error/10 text-error',
                    )}
                  >
                    <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>{errorText}</span>
                  </div>
                )}

                {platformCanInstall && !updateInfo.downloadUrl && !updateInfo.errorCode && (
                  <div
                    className={clsx(
                      'flex items-start gap-2 text-xs',
                      updateInfo.githubError?.code === 'rate_limited' ||
                        updateInfo.githubError?.code === 'unauthorized'
                        ? 'text-warning'
                        : 'text-text-muted',
                    )}
                  >
                    <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>
                      {updateInfo.githubError?.code === 'rate_limited'
                        ? t('mirrorChyan.githubRateLimited')
                        : updateInfo.githubError?.code === 'unauthorized'
                          ? t('mirrorChyan.githubTokenInvalid')
                          : t('mirrorChyan.noDownloadUrl')}
                    </span>
                  </div>
                )}

                {updateInfo.downloadUrl && downloadStatus !== 'idle' && (
                  <DownloadProgressBar
                    downloadStatus={downloadStatus}
                    downloadProgress={downloadProgress}
                    downloadError={downloadError}
                    fileSize={updateInfo.fileSize}
                    downloadSource={updateInfo.downloadSource}
                    onInstallClick={handleInstallNow}
                    showActions={installStatus !== 'failed'}
                    onRetryClick={() => {
                      resetDownloadState();
                      startDownload();
                    }}
                    progressBgClass="bg-bg-canvas"
                    onSlowDownloadHintClick={handleScrollToCdkInput}
                  />
                )}

                {platformCanInstall && updateInfo.downloadUrl && downloadStatus === 'idle' && (
                  <div className="flex items-center gap-2 text-xs text-text-muted">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span>{t('mirrorChyan.preparingDownload')}</span>
                  </div>
                )}
              </div>
            )}

            {updateInfo && !updateInfo.hasUpdate && updateInfo.errorCode && errorText && (
              <div
                className={clsx(
                  'flex items-start gap-2 p-3 rounded-[8px] text-xs',
                  isCdkError
                    ? 'bg-warning/10 text-warning border border-warning/25'
                    : 'bg-error/10 text-error border border-error/25',
                )}
              >
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                <div className="space-y-0.5">
                  <p>{errorText}</p>
                  {isCdkError && <p className="opacity-85">{t('mirrorChyan.cdkHint')}</p>}
                </div>
              </div>
            )}

            {updateInfo && !updateInfo.hasUpdate && githubErrorText && (
              <div className="flex items-start gap-2 p-3 rounded-[8px] text-xs bg-warning/10 text-warning border border-warning/25">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                <div className="space-y-0.5">
                  <p>{githubErrorText}</p>
                  <p className="opacity-85">{t('mirrorChyan.checkFailedHint')}</p>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 下载加速、凭据与自定义镜像站 */}
      {(!isDebugMode || !isDesktop) && (
        <div className="mp-card">
          {hasMirrorChyan && (
            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="mp-set-row-label">
                    <span>{t('mirrorChyan.cdk')}</span>
                    <HelpTip
                      alwaysVisible
                      content={`${t('mirrorChyan.serviceName')}${t('mirrorChyan.cdkHintAfterLink', { projectName })}`}
                    />
                  </div>
                  {cdkConfigured && (
                    <span className="mp-pill mp-pill-ok">
                      {cdkLast4
                        ? t('mirrorChyan.cdkSaved', { last4: cdkLast4 })
                        : t('mirrorChyan.credentialConfigured')}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => openMirrorChyanWebsite('maapetit_settings')}
                  className="text-xs text-accent underline underline-offset-2 text-left w-fit hover:text-accent-hover"
                >
                  {t('mirrorChyan.getCdk')}
                </button>
              </div>
              <div className="mp-set-row-right">
                <>
                    <div className="relative w-[220px]">
                      <input
                        ref={cdkInputRef}
                        type={showCdk ? 'text' : 'password'}
                        value={cdkInput}
                        onChange={(e) => setCdkInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleSaveCdk();
                        }}
                        placeholder={
                          cdkConfigured && cdkLast4
                            ? `••••••••••••${cdkLast4}`
                            : t('mirrorChyan.cdkPlaceholder')
                        }
                        autoComplete="off"
                        spellCheck={false}
                        className="mp-input !h-8 w-full pr-8 font-mono text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => setShowCdk(!showCdk)}
                        aria-label={showCdk ? '隐藏' : '显示'}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-text-muted hover:text-text-secondary"
                      >
                        {showCdk ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSaveCdk()}
                      disabled={!cdkInput.trim() || savingCdk}
                      className="mp-btn mp-btn-sm disabled:opacity-45"
                    >
                      {savingCdk && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                      <span>{t('common.save')}</span>
                    </button>
                    {cdkConfigured && (
                      <button
                        type="button"
                        onClick={() => void handleClearCdk()}
                        disabled={savingCdk}
                        className="mp-btn mp-btn-sm mp-btn-ghost text-error hover:text-error disabled:opacity-45"
                      >
                        {t('common.delete')}
                      </button>
                    )}
                  </>
              </div>
            </div>
          )}

          {/* GitHub Token */}
          <div className="mp-set-row">
            <div className="mp-set-row-left">
              <div className="flex flex-wrap items-center gap-2">
                <div className="mp-set-row-label">
                  <span>{t('mirrorChyan.githubToken')}</span>
                  <HelpTip alwaysVisible content={t('mirrorChyan.githubTokenHint')} />
                </div>
                <button
                  type="button"
                  onClick={() => setShowGithubGuide(true)}
                  className="inline-flex items-center gap-1 rounded text-xs text-accent underline underline-offset-2 hover:text-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
                >
                  <BookOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{t('mirrorChyan.githubTokenGuideEntry')}</span>
                </button>
                {githubPatConfigured && (
                  <span className="mp-pill mp-pill-ok">
                    {githubPatLast4
                      ? t('mirrorChyan.githubTokenSaved', { last4: githubPatLast4 })
                      : t('mirrorChyan.credentialConfigured')}
                  </span>
                )}
              </div>
            </div>
            <div className="mp-set-row-right">
              <>
                  <div className="relative w-[220px]">
                    <input
                      type={showGithubPat ? 'text' : 'password'}
                      value={githubPatInput}
                      onChange={(e) => setGithubPatInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleSaveGithubPat();
                      }}
                      placeholder={
                        githubPatConfigured && githubPatLast4
                          ? `••••••••••••${githubPatLast4}`
                          : t('mirrorChyan.githubTokenPlaceholder')
                      }
                      autoComplete="off"
                      spellCheck={false}
                      className="mp-input !h-8 w-full pr-8 font-mono text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => setShowGithubPat(!showGithubPat)}
                      aria-label={showGithubPat ? '隐藏' : '显示'}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-text-muted hover:text-text-secondary"
                    >
                      {showGithubPat ? (
                        <EyeOff className="w-3.5 h-3.5" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleSaveGithubPat()}
                    disabled={!githubPatInput.trim() || savingGithubPat}
                    className="mp-btn mp-btn-sm disabled:opacity-45"
                  >
                    {savingGithubPat && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    <span>{t('common.save')}</span>
                  </button>
                  {githubPatConfigured && (
                    <button
                      type="button"
                      onClick={() => void handleClearGithubPat()}
                      disabled={savingGithubPat}
                      className="mp-btn mp-btn-sm mp-btn-ghost text-error hover:text-error disabled:opacity-45"
                    >
                      {t('common.delete')}
                    </button>
                  )}
                </>
            </div>
          </div>

          {/* 代理设置 */}
          {!isProxyDisabled && (
            <div className="mp-set-row">
              <div className="mp-set-row-left">
                <div className="mp-set-row-label">
                  <span>{t('proxy.title')}</span>
                  <HelpTip alwaysVisible content={t('proxy.urlHint')} />
                </div>
                {proxyError && (
                  <p className="text-xs text-error flex items-center gap-1">
                    <AlertCircle className="w-3 h-3 shrink-0" />
                    <span>{t('proxy.invalid')}</span>
                  </p>
                )}
              </div>
              <div className="mp-set-row-right">
                <input
                  type={isDesktop ? 'text' : 'password'}
                  autoComplete="off"
                  value={proxyInput}
                  onChange={(e) => {
                    setProxySaved(false);
                    setProxyInput(e.target.value);
                    setProxyError(false);
                  }}
                  onBlur={isDesktop ? handleProxyBlur : undefined}
                  placeholder={t('proxy.urlPlaceholder')}
                  className={clsx(
                    'mp-input !h-8 w-[280px] font-mono text-xs',
                    proxyError && '!border-error',
                  )}
                />
                {!isDesktop && <button type="button" className="mp-btn mp-btn-sm" onClick={saveHostProxy}>
                  {proxySaved ? t('transfer.done') : proxyInput.trim() ? t('common.save') : t('common.delete')}
                </button>}
              </div>
            </div>
          )}

          {/* 自定义 GitHub 镜像加速 */}
          {isDesktop && !isProxyDisabled && (
            <>
              <div className="px-4 py-3 border-t border-border space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="mp-set-row-label">
                    <span>{t('extraSettings.customMirrorsTitle')}</span>
                    <HelpTip alwaysVisible content={t('extraSettings.customMirrorsHint')} />
                  </div>
                  {(mirrorChyanSettings.customMirrors?.length ?? 0) > 0 && (
                    <span className="mp-pill mp-pill-neutral">
                      {t('extraSettings.customMirrorsCount', {
                        count: mirrorChyanSettings.customMirrors!.length,
                      })}
                    </span>
                  )}
                </div>
                <textarea
                  rows={2}
                  value={mirrorsInput}
                  onChange={(e) => {
                    setMirrorsInput(e.target.value);
                    setMirrorsError(null);
                  }}
                  onBlur={handleMirrorsBlur}
                  placeholder={t('extraSettings.customMirrorsPlaceholder')}
                  className={clsx(
                    'w-full px-3 py-2 rounded-[8px] bg-bg-elevated border text-xs font-mono text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent resize-y',
                    mirrorsError ? 'border-error' : 'border-border-strong',
                  )}
                />
                {mirrorsError && (
                  <p className="text-xs text-error flex items-center gap-1">
                    <AlertCircle className="w-3 h-3 shrink-0" />
                    <span>{mirrorsError}</span>
                  </p>
                )}
              </div>

              <div className="mp-set-row">
                <div className="mp-set-row-left">
                  <div className="mp-set-row-label">
                    <span>{t('extraSettings.customMirrorsOnly')}</span>
                    <HelpTip alwaysVisible content={t('extraSettings.customMirrorsOnlyHint')} />
                  </div>
                  {mirrorChyanSettings.customMirrorsOnly &&
                    (mirrorChyanSettings.customMirrors?.length ?? 0) === 0 && (
                      <p className="text-xs text-warning flex items-center gap-1">
                        <AlertTriangle className="w-3 h-3 shrink-0" />
                        <span>{t('extraSettings.customMirrorsEmptyWarn')}</span>
                      </p>
                    )}
                </div>
                <div className="mp-set-row-right">
                  <SwitchButton
                    value={!!mirrorChyanSettings.customMirrorsOnly}
                    onChange={(v) => setMirrorChyanCustomMirrorsOnly(v)}
                  />
                </div>
              </div>
            </>
          )}
        </div>
      )}

      <GithubTokenGuideDialog open={showGithubGuide} onClose={() => setShowGithubGuide(false)} />
      {showChangelogModal && <ChangelogModal onClose={closeChangelogModal} />}
    </section>
  );
}

interface ReleaseOffer {
  version: string;
  installable: boolean;
}

/** The host downloads the verified package and chooses its own install location. */
function HostUpdate({ version, channel }: { version: string; channel: string }) {
  const { t } = useTranslation();
  const [offer, setOffer] = useState<ReleaseOffer | null>();
  const [status, setStatus] = useState<'idle' | 'checking' | 'installing' | 'failed'>('idle');
  useEffect(() => { setOffer(undefined); }, [channel]);
  const check = async () => {
    setStatus('checking');
    try {
      setOffer(await apiGet<ReleaseOffer | null>('/updates'));
      setStatus('idle');
    } catch { setStatus('failed'); }
  };
  const install = async () => {
    if (!offer?.installable || !window.confirm(t('mirrorChyan.installNow') + ' · ' + offer.version)) return;
    setStatus('installing');
    try {
      await apiPost('/updates/install', { version: offer.version });
    } catch { setStatus('failed'); }
  };
  const busy = status === 'checking' || status === 'installing';
  return <div className="mp-set-row">
    <div className="mp-set-row-left">
      <div className="mp-set-row-label">{t('mirrorChyan.currentVersion')} · {version}</div>
      <div role="status" className="text-xs text-text-secondary">
        {status === 'failed' ? t('mirrorChyan.checkFailed') :
          status === 'installing' ? t('mirrorChyan.downloading') :
          offer ? t('mirrorChyan.latestVersion') + ' · ' + offer.version :
          offer === null ? t('mirrorChyan.upToDate', { version }) : 'GitHub'}
      </div>
    </div>
    <div className="mp-set-row-right">
      <button type="button" className="mp-btn mp-btn-sm" disabled={busy} onClick={check}>
        {t(status === 'checking' ? 'mirrorChyan.checking' : 'mirrorChyan.checkUpdate')}
      </button>
      {offer?.installable && <button type="button" className="mp-btn mp-btn-sm mp-btn-primary"
        disabled={busy} onClick={install}>{t('mirrorChyan.installNow')}</button>}
    </div>
  </div>;
}
