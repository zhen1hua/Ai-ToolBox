/**
 * 设置同步的运行入口（单例）。
 *
 * 装配 Electron 适配器 + 两条通道：
 *   云通道：electronAPI.cloud 的 V2 对象（与数据同步 manifest 隔离）
 *   局域网通道：已配对设备间广播同一份加密 payload，走 lan-clipboard 的 settings-sync 消息
 *
 * 两条通道传的是同一种 payload（都用备份口令加密），裁决逻辑共用
 * SettingsSyncService.applyRemoteBytes，保证结果一致。
 */

import { SettingsSyncService } from './settings-sync.service';
import { PortableConfigService } from './portable-config.service';
export { exportPortableConfigToFile, importPortableConfigFromFile, PortableConfigService } from './portable-config.service';
import { setMysqlSettingsSyncProvider } from './mysql-sync.service';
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

/** MySQL 通道复用同一个设置同步服务实例，保证 checksum 元数据在打包/应用之间一致 */
let mysqlSettingsSyncService: SettingsSyncService | null = null;
function getMysqlSettingsSyncService(): SettingsSyncService {
  if (!mysqlSettingsSyncService) mysqlSettingsSyncService = makeService();
  return mysqlSettingsSyncService;
}

function makeService(storageId?: string): SettingsSyncService {
  const db = DatabaseServiceManager.getInstance();
  const adapter = new ElectronSettingsSyncAdapter({
    electronAPI: window.electronAPI,
    appSettings: AppSettingsService.getInstance(),
    getMeta: <T>(key: string) => db.getLocalSyncMetadata<T>(key),
    setMeta: <T>(key: string, value: T) => db.setLocalSyncMetadata<T>(key, value)
  });
  // 没有云存储时用一个空 cloud adapter：局域网同步不依赖它。
  const cloud: SettingsSyncCloudAdapter = storageId
    ? makeCloudAdapter(storageId)
    : { read: async () => null, write: async () => ({}) };
  return new SettingsSyncService({ adapter, cloud });
}

/** base64 -> Uint8Array（渲染进程用 atob，payload 体量小） */
function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 对指定云存储做一次设置同步（下载合并 + 上传），返回完整结果 */
export async function syncSettingsToStorage(storageId: string): Promise<{
  upload: Awaited<ReturnType<SettingsSyncService['upload']>>;
  download: Awaited<ReturnType<SettingsSyncService['download']>>;
}> {
  return await makeService(storageId).syncNow();
}

export interface SettingsSyncBroadcastResult {
  ok: boolean;
  /** 投递到的设备数，或失败原因 */
  detail: string;
  /** 失败原因分类，便于 UI 给出针对性提示 */
  reason?: 'no-password' | 'no-changes' | 'send-failed';
}

/**
 * 把本机当前设置快照广播给所有已配对设备（局域网通道）。
 * 与云通道发送同一份加密 payload；没有口令或没有设置项时不发送。
 */
export async function broadcastSettingsToPeers(): Promise<SettingsSyncBroadcastResult> {
  const built = await makeService().buildOutgoingBytes();
  if (built.status === 'no-password') {
    return { ok: false, detail: '未设置备份口令，拒绝广播明文设置', reason: 'no-password' };
  }
  if (built.status === 'no-changes' || !built.bytes) {
    return { ok: false, detail: '没有可同步的设置项', reason: 'no-changes' };
  }
  // byte -> base64（用分块 String.fromCharCode 避免大数组栈溢出）
  let binary = '';
  const bytes = built.bytes;
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)));
  }
  const base64 = btoa(binary);
  const result = await window.electronAPI.lanClipboard.sendSettingsSync(base64);
  if (!result.success) {
    return { ok: false, detail: result.error ?? '发送失败', reason: 'send-failed' };
  }
  // 发出去了但一台设备都没收到（例如没有已配对在线设备），也要让用户知道
  if (result.delivered === 0) {
    return { ok: false, detail: '没有已配对且在线的设备', reason: 'send-failed' };
  }
  return { ok: true, detail: `已发送给 ${result.delivered} 台已配对设备` };
}

/**
 * 订阅局域网设置快照。收到后解密 + 冲突裁决 + 应用，与云通道完全一致。
 * 返回取消订阅函数；调用方在组件卸载时清掉。
 */
export function subscribeLanSettingsSync(
  onResult?: (result: Awaited<ReturnType<SettingsSyncService['applyRemoteBytes']>>) => void
): () => void {
  const service = makeService();
  return window.electronAPI.lanClipboard.onSettingsSync(async (payloadBase64, sourceDeviceId) => {
    void sourceDeviceId; // 裁决已按 payload 内的 deviceId 进行，这里只做日志留位
    try {
      const result = await service.applyRemoteBytes(base64ToBytes(payloadBase64));
      onResult?.(result);
    } catch (error) {
      onResult?.({
        status: 'invalid',
        appliedIds: [],
        added: 0,
        updated: 0,
        kept: 0,
        reason: error instanceof Error ? error.message : String(error)
      });
    }
  });
}

// MySQL 在线通道：业务数据继续走 mysql-sync.service，用户配置走同一份 SettingsSyncPayload。
setMysqlSettingsSyncProvider({
  buildOutgoingForTransport: async (baselineChecksum) =>
    await getMysqlSettingsSyncService().buildOutgoingForTransport(baselineChecksum),
  applyRemoteBytes: async (bytes) =>
    await getMysqlSettingsSyncService().applyRemoteBytes(bytes)
});

/** 用户配置 JSON 文件导出/导入，和云通道共用同一套采集与加密逻辑；延迟实例化避免测试环境启动时碰 window */
let portableConfigServiceInstance: PortableConfigService | null = null;
export function getPortableConfigService(): PortableConfigService {
  if (!portableConfigServiceInstance) {
    portableConfigServiceInstance = new PortableConfigService({ settingsSync: makeService() });
  }
  return portableConfigServiceInstance;
}

export { SettingsSyncService, ElectronSettingsSyncAdapter };
