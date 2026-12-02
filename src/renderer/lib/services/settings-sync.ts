/**
 * 设置同步的运行入口（单例）。
 *
 * 装配 Electron 适配器 + 云对象通道，供设置页 / 自动同步触发调用。
 * 云对象读写直接走 electronAPI.cloud 的 V2 对象接口（与数据同步 manifest 隔离）。
 */

import { SettingsSyncService } from './settings-sync.service';
import { ElectronSettingsSyncAdapter } from './settings-sync-electron-adapter';
import { DatabaseServiceManager } from './database-manager.service';
import { AppSettingsService } from './app-settings.service';
import { SETTINGS_SYNC_OBJECT_PATH } from '@shared/settings-sync-payload';
import type { SettingsSyncCloudAdapter } from '@shared/settings-sync-adapter';

function makeCloudAdapter(storageId: string): SettingsSyncCloudAdapter {
  const api = window.electronAPI.cloud;
  return {
    async read() {
      const obj = await api.readCloudSyncV2Object(storageId, SETTINGS_SYNC_OBJECT_PATH);
      return obj?.data ?? null;
    },
    async write(bytes, options) {
      const result = await api.writeCloudSyncV2Object(storageId, SETTINGS_SYNC_OBJECT_PATH, bytes, options);
      return { etag: result?.etag };
    }
  };
}

/** 对指定云存储做一次设置同步（下载合并 + 上传） */
export async function syncSettingsToStorage(storageId: string): Promise<{
  upload: Awaited<ReturnType<SettingsSyncService['upload']>>;
  download: Awaited<ReturnType<SettingsSyncService['download']>>;
}> {
  const db = DatabaseServiceManager.getInstance();
  const adapter = new ElectronSettingsSyncAdapter({
    electronAPI: window.electronAPI,
    appSettings: AppSettingsService.getInstance(),
    getMeta: <T>(key: string) => db.getLocalSyncMetadata<T>(key),
    setMeta: <T>(key: string, value: T) => db.setLocalSyncMetadata<T>(key, value)
  });
  const service = new SettingsSyncService({
    adapter,
    cloud: makeCloudAdapter(storageId)
  });
  return await service.syncNow();
}

export { SettingsSyncService, ElectronSettingsSyncAdapter };
