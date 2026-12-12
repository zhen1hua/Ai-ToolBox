/**
 * 设置同步采集/应用的适配器契约（渲染进程服务只依赖这个接口，不直接碰 window.electronAPI）。
 *
 * 每条登记表条目的 locator 决定它走哪个读取点：
 *   localStorage:<key>   -> window.localStorage
 *   setting:<key>        -> AppSettingsService（settings / syncMetadata 表内单键）
 *   file:<文件名>         -> 主进程 IPC（preferences / cloud storage / mysql 等）
 *   indexeddb:*          -> data-sync 通道负责，设置同步不重复搬运
 *
 * 适配器由运行时注入（Electron 默认实现），测试可注入内存实现，便于做双设备回放。
 */

import type { SettingsSyncEntry } from './settings-sync-registry';

/** 单条设置的读取结果 */
export interface CollectedValue {
  /** 设置值（结构化 JSON） */
  value: unknown;
  /** 本机最后修改时间（ISO 8601）；没有记录时用 now */
  updatedAt?: string;
}

/** 采集/应用适配器。所有方法按 entry.id 与 entry.locator 定位设置。 */
export interface SettingsSyncAdapter {
  /** 读取一条设置；本机没有该设置返回 null */
  read(entry: SettingsSyncEntry): Promise<CollectedValue | null>;
  /** 写入一条设置；远端删除等语义本批不涉及 */
  write(entry: SettingsSyncEntry, value: unknown): Promise<void>;
  /** 读取本机设备 ID（云同步已有的 device id） */
  getDeviceId(): string | Promise<string>;
  /**
   * 重置本机设置同步设备 ID。导入配置文件后调用：
   * 配置记录仍保留导出设备的 deviceId 参与冲突裁决，但本机不能继续冒充那台设备。
   * 不实现也不影响在线同步，只是导入后本机身份不刷新。
   */
  rotateDeviceId?(): void | Promise<void>;
  /** 读取备份口令（复用现有备份口令） */
  getPassword(): string | null | Promise<string | null>;
  /**
   * 同步口令状态（可选）。Electron 运行时实现；测试 mock 可省略。
   * - configured：是否设置过主口令（应用锁密码）
   * - available：当前会话口令是否可用（本会话真正输过密码）。
   * 缺省时按「未配置、不可用」处理，即不会触发「待解锁」提示（保持旧行为）。
   */
  getSyncPasswordState?(): Promise<{ configured: boolean; available: boolean }>;
  /**
   * 本地改动元数据读写。key 是登记表 id，value 记录上次同步时的明文 checksum
   * 和当时采用的时间戳——值没变时要沿用旧时间戳，不能用「采集当下」覆盖，
   * 否则每次采集都把条目当成新修改，时间戳永远在变。
   */
  getChecksumMeta(): Promise<Record<string, { checksum: string; updatedAt: string; deviceId?: string }>>;
  setChecksumMeta(meta: Record<string, { checksum: string; updatedAt: string; deviceId?: string }>): Promise<void>;
}

/** 云端对象读写适配器（走已有 cloud V2 对象通道） */
export interface SettingsSyncCloudAdapter {
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array, options?: { expectedEtag?: string }): Promise<{ etag?: string }>;
}

/** 解析 locator 的类型与键；解析失败返回 null */
export function parseSettingLocator(locator: string): {
  kind: 'localStorage' | 'setting' | 'file' | 'indexeddb';
  key: string;
} | null {
  if (locator.startsWith('localStorage:')) {
    return { kind: 'localStorage', key: locator.slice('localStorage:'.length) };
  }
  if (locator.startsWith('setting:')) {
    return { kind: 'setting', key: locator.slice('setting:'.length) };
  }
  if (locator.startsWith('file:')) {
    return { kind: 'file', key: locator.slice('file:'.length) };
  }
  if (locator.startsWith('indexeddb:')) {
    return { kind: 'indexeddb', key: locator.slice('indexeddb:'.length) };
  }
  return null;
}

/** localStorage 值统一按「JSON 能解析就解析，否则当字符串」读写，兼容布尔/数字/对象/裸字符串 */
export function encodeLocalStorageValue(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

export function decodeLocalStorageValue(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
