/**
 * 版本信息、更新检查与自动下载
 *
 * 检查、下载、安装都在主进程做，这里只负责调用、缓存状态、把进度暴露给状态栏和关于页共用。
 * 流程：启动后台检查 → 有新版本就自动下载 → 状态栏/关于页显示进度 → 下完点「重启并安装」。
 */

import { ref, readonly, computed } from 'vue';

import type { UpdateCheckResult } from '@shared/types/electron-api';
import type { PendingInstall, UpdateDownloadResult, UpdateProgress } from '@shared/update-install';

/** 安装/提权失败统一交给一个弹窗处理，避免各处各写一套提示 */
export interface UpdateFailure {
  reason: 'pending' | 'install';
  error?: string;
  version?: string;
  at: string;
}

// 放在模块里：状态栏、关于页读同一份，避免各自查一次、各自订阅一次
const currentVersion = ref('');
const checking = ref(false);
const lastResult = ref<UpdateCheckResult | null>(null);
const dismissedVersion = ref('');
const progress = ref<UpdateProgress>({ phase: 'idle' });
const pendingInstall = ref<PendingInstall | null>(null);
const installMode = ref<'install' | 'download-only'>('install');
/** 装在 Program Files 这类目录时，点安装后会弹系统授权窗口 */
const needsElevation = ref(false);
/** 点击安装时主进程直接拒绝/中继没起来；成功启动安装时清掉 */
const installFailure = ref<UpdateFailure | null>(null);

/** 进度订阅只挂一次，重复挂会收到多份同样的推送 */
let subscribed = false;

const IDLE_PROGRESS: UpdateProgress = { phase: 'idle' };

export function useUpdate() {
  /**
   * 检查 Electron API 是否可用
   */
  const isElectronAvailable = (): boolean => {
    return typeof window !== 'undefined' && !!window.electronAPI;
  };

  /**
   * 获取当前应用版本
   */
  const getCurrentVersion = async (): Promise<string> => {
    if (isElectronAvailable()) {
      try {
        return await window.electronAPI.app.getVersion();
      } catch (error) {
        console.error('获取版本失败:', error);
        return '0.0.0';
      }
    }

    // 在非 Electron 环境中，使用编译时注入的版本号
    try {
      return typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.0.0';
    } catch (error) {
      console.error('获取版本失败:', error);
      return '0.0.0';
    }
  };

  /**
   * 获取应用路径
   */
  const getAppPath = async (name: string): Promise<string> => {
    if (!isElectronAvailable()) {
      throw new Error('Electron API 不可用');
    }

    return await window.electronAPI.app.getPath(name);
  };

  /**
   * 初始化版本信息
   */
  const initVersion = async () => {
    try {
      currentVersion.value = await getCurrentVersion();
    } catch (error) {
      console.error('获取版本失败:', error);
      currentVersion.value = '0.0.0';
    }
  };

  /** 订阅主进程的下载进度（幂等） */
  const ensureSubscribed = () => {
    if (subscribed || !isElectronAvailable()) return;
    const api = window.electronAPI?.app;
    if (typeof api?.onUpdateProgress !== 'function') return;
    api.onUpdateProgress((next) => {
      progress.value = next;
    });
    subscribed = true;
  };

  /**
   * 拉一次当前进度与「上次安装是否失败」。
   * 应用刚启动时进度是主进程里的内存状态，界面刷新后要靠这个补上。
   */
  const refreshUpdateState = async () => {
    ensureSubscribed();
    if (!isElectronAvailable()) return;
    try {
      const state = await window.electronAPI.app.getUpdateState();
      progress.value = state?.progress ?? IDLE_PROGRESS;
      pendingInstall.value = state?.pendingInstall ?? null;
      installMode.value = state?.installMode ?? 'install';
      needsElevation.value = state?.needsElevation ?? false;
    } catch (error) {
      console.error('读取更新状态失败:', error);
    }
  };

  /**
   * 检查是否有新版本。失败也返回结果对象（status: 'error'），不抛异常，
   * 调用方按 status 分支即可。
   */
  const checkForUpdate = async (): Promise<UpdateCheckResult> => {
    if (!isElectronAvailable()) {
      const result: UpdateCheckResult = {
        status: 'error',
        currentVersion: currentVersion.value || '0.0.0',
        error: '当前环境不支持检查更新',
      };
      lastResult.value = result;
      return result;
    }

    checking.value = true;
    try {
      const result = await window.electronAPI.app.checkUpdate();
      lastResult.value = result;
      return result;
    } catch (error) {
      const result: UpdateCheckResult = {
        status: 'error',
        currentVersion: currentVersion.value || '0.0.0',
        error: error instanceof Error ? error.message : String(error),
      };
      lastResult.value = result;
      return result;
    } finally {
      checking.value = false;
    }
  };

  /**
   * 启动时的静默检查：只有「确实有新版本」且用户没对这个版本点过「稍后再说」时才返回 true。
   * 网络失败、已是最新都安静地返回 false，不打扰用户。
   */
  const checkOnStartup = async (): Promise<boolean> => {
    const result = await checkForUpdate();
    if (result.status !== 'update-available' || !result.latestVersion) return false;

    try {
      dismissedVersion.value = await window.electronAPI.app.getDismissedVersion();
    } catch {
      dismissedVersion.value = '';
    }

    return dismissedVersion.value !== result.latestVersion;
  };

  /**
   * 下载最新安装包。主进程会复用进行中的任务，重复点不会下两份。
   */
  const startDownload = async (): Promise<UpdateDownloadResult> => {
    ensureSubscribed();
    if (!isElectronAvailable()) {
      return { success: false, phase: 'error', error: '当前环境不支持下载更新' };
    }
    try {
      const result = await window.electronAPI.app.downloadUpdate();
      if (!result.success && result.error) {
        progress.value = { ...progress.value, phase: 'error', error: result.error };
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      progress.value = { ...progress.value, phase: 'error', error: message };
      return { success: false, phase: 'error', error: message };
    }
  };

  /** 取消下载 */
  const cancelDownload = async (): Promise<void> => {
    if (!isElectronAvailable()) return;
    try {
      await window.electronAPI.app.cancelUpdate();
      progress.value = IDLE_PROGRESS;
    } catch (error) {
      console.error('取消下载失败:', error);
    }
  };

  /** 主进程没给原因时的通用文案，由界面的 i18n 提供 */
  const tFallbackInstallError = (): string => '自动更新失败，请打开下载页面手动安装';

  /**
   * 静默安装：调用成功后应用会自己退出并重启，所以不要等它返回再跳转页面。
   * 失败时不在这里弹提示，统一由 updateFailure 驱动的兜底弹窗处理。
   */
  const installNow = async (): Promise<{ started: boolean; error?: string; needsElevation?: boolean }> => {
    if (!isElectronAvailable()) {
      const failure: UpdateFailure = { reason: 'install', error: '当前环境不支持自动安装', at: new Date().toISOString() };
      installFailure.value = failure;
      return { started: false, error: failure.error };
    }
    try {
      const result = await window.electronAPI.app.installUpdate();
      if (result?.started) {
        installFailure.value = null;
        progress.value = { ...progress.value, phase: 'installing' };
      } else {
        const error = result?.error || tFallbackInstallError();
        installFailure.value = {
          reason: 'install',
          error,
          version: progress.value.version || '',
          at: new Date().toISOString()
        };
        progress.value = { ...progress.value, phase: 'error', error };
      }
      return result ?? { started: false };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      installFailure.value = { reason: 'install', error: message, at: new Date().toISOString() };
      progress.value = { ...progress.value, phase: 'error', error: message };
      return { started: false, error: message };
    }
  };

  /** 用户点「稍后再说」：记下版本号，之后启动不再提示同一版 */
  const dismissUpdate = async (version: string) => {
    dismissedVersion.value = version;
    if (!isElectronAvailable()) return;
    try {
      await window.electronAPI.app.dismissUpdate(version);
    } catch (error) {
      console.error('记录忽略版本失败:', error);
    }
  };

  /** 有可用的新版本（供状态栏和关于页判断） */
  const hasUpdate = computed(() => lastResult.value?.status === 'update-available');

  /** 正在下载（含校验阶段，都算「进行中」） */
  const downloading = computed(() => progress.value.phase === 'downloading' || progress.value.phase === 'verifying');

  /** 下完能不能自己装（便携版/开发态不行） */
  const canAutoInstall = computed(() => installMode.value === 'install');

  /** 下载完成，可以安装 */
  const readyToInstall = computed(() => progress.value.phase === 'ready' && !!progress.value.filePath);

  /** 下载失败 */
  const downloadFailed = computed(() => progress.value.phase === 'error');

  /**
   * 需要统一兜底弹窗的失败：优先显示本次点击安装的失败，
   * 否则显示上次安装没生效（UAC 被取消、安装器被拦截等，只能等重启后从记录里发现）。
   */
  const updateFailure = computed<UpdateFailure | null>(() => {
    if (installFailure.value) return installFailure.value;
    if (pendingInstall.value) {
      return { reason: 'pending', version: pendingInstall.value.version, at: pendingInstall.value.at };
    }
    return null;
  });

  const progressPercent = computed(() => progress.value.percent);

  return {
    // 状态
    currentVersion: readonly(currentVersion),
    checking: readonly(checking),
    lastResult: readonly(lastResult),
    hasUpdate,
    progress: readonly(progress),
    pendingInstall: readonly(pendingInstall),
    installMode: readonly(installMode),
    needsElevation: readonly(needsElevation),
    updateFailure,
    downloading,
    readyToInstall,
    downloadFailed,
    canAutoInstall,
    progressPercent,

    // 方法
    getAppPath,
    initVersion,
    checkForUpdate,
    checkOnStartup,
    startDownload,
    cancelDownload,
    installNow,
    refreshUpdateState,
    dismissUpdate,
  };
}
