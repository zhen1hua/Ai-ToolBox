/**
 * 设置同步的 Electron 运行时适配器：把登记表 locator 映射到真实读写 API。
 *
 * 只负责「单条设置的读/写」，不含加密、冲突、云通道（那些在 settings-sync.service.ts）。
 * 采集时剔除 machine-specific 字段（deviceLocalFields），绝不上传窗口位置、开机自启等。
 *
 * 各 locator 的读写点：
 *   localStorage:<key>       -> window.localStorage
 *   setting:<key>            -> AppSettingsService（按值的 JS 类型选 get/set）
 *   file:user-preferences.json -> electronAPI.preferences
 *   file:cloud-config.json     -> electronAPI.cloud（WebDAV 密码走明文 update 让主进程重加密）
 *   file:mysql-sync-config.json -> electronAPI.mysqlSync（getConfigForSync / saveConfig）
 *   file:vault.json            -> electronAPI.vault（exportSyncPackage / importSyncPackage，
 *                                 整包由主进程用备份口令封印，渲染进程只见密文）
 */

import type { SettingsSyncEntry } from '@shared/settings-sync-registry';
import {
  decodeLocalStorageValue,
  encodeLocalStorageValue,
  parseSettingLocator,
  type CollectedValue,
  type SettingsSyncAdapter
} from '@shared/settings-sync-adapter';
import type { AppSettingsService } from './app-settings.service';

/** electronAPI 的类型就是 Window 上挂的那份，没有单独的导出名 */
type ElectronAPI = Window['electronAPI'];

const CHECKSUM_META_KEY = 'settingsSync.checksumMeta';

export interface ElectronSettingsSyncDeps {
  electronAPI: ElectronAPI;
  appSettings: AppSettingsService;
  /** 读本地 syncMetadata 表（与既有云同步共用一张表） */
  getMeta: <T>(key: string) => Promise<T | null>;
  setMeta: <T>(key: string, value: T) => Promise<void>;
}

/** 按点号路径删除字段（支持 a.b 与 configs[].password 这类） */
function stripPaths(value: any, paths: string[]): any {
  if (!paths.length || value === null || value === undefined) return value;
  const cloned = JSON.parse(JSON.stringify(value));
  for (const path of paths) {
    const segments = path.split('.');
    let cursor = cloned;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      if (seg.endsWith('[]')) {
        const key = seg.slice(0, -2);
        if (!Array.isArray(cursor?.[key])) break;
        // 数组元素继续沿剩余路径处理：把剩余路径拼回去递归
        const rest = segments.slice(i + 1).join('.');
        for (const item of cursor[key]) stripPaths(item, [rest]);
        cursor = undefined;
        break;
      }
      cursor = cursor?.[seg];
      if (cursor === undefined || cursor === null) break;
    }
    if (cursor && typeof cursor === 'object') {
      const last = segments[segments.length - 1];
      if (last.endsWith('[]')) {
        delete cursor[last.slice(0, -2)];
      } else {
        delete cursor[last];
      }
    }
  }
  return cloned;
}

export class ElectronSettingsSyncAdapter implements SettingsSyncAdapter {
  private readonly api: ElectronAPI;
  private readonly appSettings: AppSettingsService;
  private readonly getMeta: ElectronSettingsSyncDeps['getMeta'];
  private readonly setMeta: ElectronSettingsSyncDeps['setMeta'];

  constructor(deps: ElectronSettingsSyncDeps) {
    this.api = deps.electronAPI;
    this.appSettings = deps.appSettings;
    this.getMeta = deps.getMeta;
    this.setMeta = deps.setMeta;
  }

  async read(entry: SettingsSyncEntry): Promise<CollectedValue | null> {
    const loc = parseSettingLocator(entry.locator);
    if (!loc) return null;

    let value: unknown = null;
    if (loc.kind === 'localStorage') {
      const raw = window.localStorage.getItem(loc.key);
      if (raw === null) return null;
      value = decodeLocalStorageValue(raw);
    } else if (loc.kind === 'setting') {
      const setting = await this.appSettings.getSettingByKey(loc.key);
      if (!setting) return null;
      value = this.parseSettingValue(setting.value as string, setting.type as string);
    } else if (loc.kind === 'file') {
      value = await this.readFileSetting(loc.key);
    } else {
      // indexeddb:* 由 data-sync 负责，设置同步不搬运
      return null;
    }

    if (value === null || value === undefined) return null;
    // 采集时剔除机器专属字段，避免把窗口位置等同步到别的机器
    return { value: stripPaths(value, entry.deviceLocalFields) };
  }

  async write(entry: SettingsSyncEntry, value: unknown): Promise<void> {
    const loc = parseSettingLocator(entry.locator);
    if (!loc) return;

    if (loc.kind === 'localStorage') {
      window.localStorage.setItem(loc.key, encodeLocalStorageValue(value));
      return;
    }
    if (loc.kind === 'setting') {
      await this.writeSettingValue(loc.key, value);
      return;
    }
    if (loc.kind === 'file') {
      await this.writeFileSetting(loc.key, value);
    }
  }

  getDeviceId(): string {
    // 与既有云同步共用同一 key，保证设备身份一致（冲突裁决按 deviceId）
    const key = 'xiaoma_guohe_cloud_sync_device_id';
    let id = window.localStorage.getItem(key);
    if (!id) {
      id = this.createDeviceId();
      window.localStorage.setItem(key, id);
    }
    return id;
  }

  /** 导入用户配置后换一个新身份，避免本机继续用导出设备的 ID 参与后续裁决 */
  rotateDeviceId(): void {
    window.localStorage.setItem('xiaoma_guohe_cloud_sync_device_id', this.createDeviceId());
  }

  private createDeviceId(): string {
    return `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  async getPassword(): Promise<string | null> {
    return await this.api.data.getBackupPassword();
  }

  /**
   * 同步口令状态：configured=是否设过主口令；available=本会话是否输过密码。
   * 直接读主进程 appLock.status()（含 unlockedForSync），避免二次 IPC 判口令。
   * 主进程状态不可读时按「未配置」处理：不触发「待解锁」提示，保持旧行为。
   */
  async getSyncPasswordState(): Promise<{ configured: boolean; available: boolean }> {
    try {
      const status = await this.api.appLock?.status();
      if (!status) return { configured: false, available: false };
      return { configured: status.hasPassword, available: status.unlockedForSync };
    } catch {
      return { configured: false, available: false };
    }
  }

  async getChecksumMeta(): Promise<Record<string, { checksum: string; updatedAt: string; deviceId?: string }>> {
    return (await this.getMeta<Record<string, { checksum: string; updatedAt: string; deviceId?: string }>>(CHECKSUM_META_KEY)) ?? {};
  }

  async setChecksumMeta(meta: Record<string, { checksum: string; updatedAt: string; deviceId?: string }>): Promise<void> {
    await this.setMeta(CHECKSUM_META_KEY, meta);
  }

  // ── settings 表内单键 ─────────────────────────────────────────────────
  private parseSettingValue(raw: string, type: string): unknown {
    if (type === 'object') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (type === 'number') return Number(raw);
    if (type === 'boolean') return raw === 'true';
    return raw;
  }

  private async writeSettingValue(key: string, value: unknown): Promise<void> {
    if (typeof value === 'boolean') {
      await this.appSettings.setBooleanValue(key, value);
    } else if (typeof value === 'number') {
      await this.appSettings.setNumberValue(key, value);
    } else if (value && typeof value === 'object') {
      await this.appSettings.setJsonValue(key, value);
    } else {
      await this.appSettings.setStringValue(key, String(value ?? ''));
    }
  }

  // ── 配置文件类 ────────────────────────────────────────────────────────
  private async readFileSetting(fileName: string): Promise<unknown> {
    if (fileName === 'user-preferences.json') {
      return await this.api.preferences.get();
    }
    if (fileName === 'cloud-config.json') {
      // getStorageConfigs 返回的是主进程解密后的明文 password（磁盘上才是 DPAPI 密文），
      // 直接交给加密器处理即可；这里不再剔除字段，避免把明文密码字段误删。
      const configs = await this.api.cloud.getStorageConfigs();
      // 本机还没有云存储配置时返回 null（表示「这条设置不存在」），
      // 而不是空数组——空数组会被当成「有一条空的配置」，导致冲突裁决把本机当胜方。
      if (!Array.isArray(configs) || configs.length === 0) return null;
      return configs;
    }
    if (fileName === 'mysql-sync-config.json') {
      return await this.api.mysqlSync.getConfigForSync();
    }
    if (fileName === 'vault.json') {
      // 主进程用备份口令整包封印后返回，渲染进程只见密文；没设口令时返回 null，
      // 这条设置按「本机不存在」处理，不会把空包推给别的设备。
      return await this.api.vault.exportSyncPackage();
    }
    return null;
  }

  private async writeFileSetting(fileName: string, value: unknown): Promise<void> {
    if (fileName === 'user-preferences.json') {
      await this.api.preferences.set(value);
      return;
    }
    if (fileName === 'cloud-config.json') {
      await this.applyCloudConfigs(value as any[]);
      return;
    }
    if (fileName === 'mysql-sync-config.json') {
      // IPC 层把失败包成 { success:false } 而不是抛错；不看返回值会静默假成功，
      // 用户看到「已导入 N 项」但数据库配置仍是空的。
      const result = await this.api.mysqlSync.saveConfig(value as any);
      if (!result || result.success !== true) {
        throw new Error(`写入数据库同步配置失败：${result?.error || '主进程未返回成功状态'}`);
      }
      return;
    }
    if (fileName === 'vault.json') {
      // 解封与合并都在主进程：本机改过的来源目录保留、更旧的密钥不覆盖。
      // 直接抛错而不是吞掉——口令不一致时用户必须知道「密钥没带过来」。
      const result = await this.api.vault.importSyncPackage(value as any);
      // 对端删了分类/来源，但本机还有密钥挂着：只能保留（否则密钥变孤儿）。
      // 后台同步不弹窗，但必须留痕，否则「删了没同步过来」永远查不出来。
      if (result && (result.retainedCategories > 0 || result.retainedSources > 0)) {
        console.warn(
          `[vault] 对端已删除 ${result.retainedCategories} 个分类 / ${result.retainedSources} 个来源，`
          + '本机仍有密钥引用，已保留；先把密钥迁走再删'
        );
      }
    }
  }

  /** 云存储配置整包应用：远端 id 已存在则 update，否则 add。密码为明文，主进程会重新加密落盘。 */
  private async applyCloudConfigs(remoteConfigs: any[]): Promise<void> {
    if (!Array.isArray(remoteConfigs)) return;
    const localConfigs = await this.api.cloud.getStorageConfigs();
    const localIds = new Set(Array.isArray(localConfigs) ? localConfigs.map(c => c.id) : []);
    for (const config of remoteConfigs) {
      try {
        if (localIds.has(config.id)) {
          await this.api.cloud.updateStorageConfig(config.id, config);
        } else {
          await this.api.cloud.addStorageConfig(config);
        }
      } catch (error) {
        // updateStorageConfig 会触发连接测试；目标机网络不通时只记警告，
        // 不让它中断后续配置条目的应用。
        console.warn(`[settings-sync] 应用云存储配置 ${config.id} 失败:`, error);
      }
    }
  }
}
