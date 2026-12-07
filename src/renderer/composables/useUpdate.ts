/**
 * 版本信息与更新检查
 *
 * 检查逻辑在主进程（update-checker.ts）：拉 GitHub Releases 最新发布，和当前版本比大小。
 * 这里只负责调用、缓存结果、暴露状态给关于页和状态栏共用。
 * 不下载、不安装 —— 有新版本时打开系统浏览器去 Release 页下载。
 */

import { ref, readonly, computed } from 'vue';

import type { UpdateCheckResult } from '@shared/types/electron-api';

// 放在模块里：状态栏、关于页读同一份，避免各自查一次
const currentVersion = ref('');
const checking = ref(false);
const lastResult = ref<UpdateCheckResult | null>(null);
const dismissedVersion = ref('');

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

  return {
    // 状态
    currentVersion: readonly(currentVersion),
    checking: readonly(checking),
    lastResult: readonly(lastResult),
    hasUpdate,

    // 方法
    getAppPath,
    initVersion,
    checkForUpdate,
    checkOnStartup,
    dismissUpdate,
  };
}
