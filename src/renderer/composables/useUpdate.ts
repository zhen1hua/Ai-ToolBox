/**
 * 版本信息 Composable
 *
 * 应用更新检查已移除（2026-12-04）：不再查 GitHub Releases。
 * 更新感知只保留一个入口 —— 项目管理页的「检查更新」按钮和远端列，
 * 比对同一项目本地仓库与备份远端仓库是否一致（远端落后 → 待推送提示）。
 * 这里只负责在关于页、状态栏显示当前版本号。
 */

import { ref, readonly } from 'vue';

// 版本号放在模块里：状态栏和关于页用同一份
const currentVersion = ref('');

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

  return {
    // 状态
    currentVersion: readonly(currentVersion),

    // 方法
    getAppPath,
    initVersion
  };
}
