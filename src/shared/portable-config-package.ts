/**
 * 用户配置便携包（JSON 文件）。
 *
 * 只保存用户手动配置，不保存业务数据：业务数据走 MySQL 与 WebDAV，
 * 配置文件如果带上提示词/图片会迅速膨胀，违背「导出后能快速迁移」的目标。
 *
 * 文件内容复用 SettingsSyncPayload：登记表里的每个 sync 条目一条记录，
 * 敏感字段已经用备份口令加密成 enc:v1:。本层只负责文件外壳、版本校验，
 * 不重新实现加密和冲突裁决。
 */

import {
  SETTINGS_SYNC_PAYLOAD_KIND,
  SETTINGS_SYNC_PAYLOAD_VERSION,
  validateSettingsSyncPayloadStructure,
  type SettingsSyncPayload
} from './settings-sync-payload';
import { SETTINGS_SYNC_REGISTRY_VERSION } from './settings-sync-registry';

export const PORTABLE_CONFIG_PACKAGE_KIND = 'xiaoma-portable-config-package';
export const PORTABLE_CONFIG_PACKAGE_VERSION = 1;
export const PORTABLE_CONFIG_FILE_NAME = '用户配置.json';

export interface PortableConfigPackage {
  kind: typeof PORTABLE_CONFIG_PACKAGE_KIND;
  schemaVersion: typeof PORTABLE_CONFIG_PACKAGE_VERSION;
  /** 生成配置包时的登记表版本；低于当前版本仍能导入，高于当前版本拒绝 */
  registryVersion: number;
  /** 导出时间，ISO 8601 */
  exportedAt: string;
  /** 导出程序版本，仅用于排查问题 */
  appVersion?: string;
  /** 真正的配置内容（含敏感字段密文） */
  payload: SettingsSyncPayload;
}

export function createPortableConfigPackage(input: {
  payload: SettingsSyncPayload;
  exportedAt?: string;
  appVersion?: string;
}): PortableConfigPackage {
  return {
    kind: PORTABLE_CONFIG_PACKAGE_KIND,
    schemaVersion: PORTABLE_CONFIG_PACKAGE_VERSION,
    registryVersion: input.payload.registryVersion,
    exportedAt: input.exportedAt ?? new Date().toISOString(),
    ...(input.appVersion ? { appVersion: input.appVersion } : {}),
    payload: input.payload
  };
}

export function serializePortableConfigPackage(pkg: PortableConfigPackage): string {
  return JSON.stringify(pkg, null, 2);
}

/** 校验文件外壳；payload 的字段校验交给 settings-sync-payload */
export function parsePortableConfigPackage(text: string): PortableConfigPackage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('配置文件不是合法 JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('配置文件格式无效');
  }
  const pkg = raw as Partial<PortableConfigPackage>;
  if (pkg.kind !== PORTABLE_CONFIG_PACKAGE_KIND) {
    throw new Error('这不是小马过河的用户配置文件');
  }
  if (pkg.schemaVersion !== PORTABLE_CONFIG_PACKAGE_VERSION) {
    throw new Error(`配置文件版本不支持：${String(pkg.schemaVersion)}`);
  }
  if (typeof pkg.exportedAt !== 'string' || !pkg.exportedAt) {
    throw new Error('配置文件缺少导出时间');
  }
  if (typeof pkg.registryVersion !== 'number' || !Number.isFinite(pkg.registryVersion)) {
    throw new Error('配置文件缺少登记表版本');
  }
  // 高版本导出的包可能含当前登记表不认识的配置项；静默导入会把它们丢掉，
  // 用户却以为配置已完整恢复。宁可拒绝并给出明确提示。
  if (pkg.registryVersion > SETTINGS_SYNC_REGISTRY_VERSION) {
    throw new Error(
      `配置文件由更高版本生成（登记表 ${pkg.registryVersion}，当前 ${SETTINGS_SYNC_REGISTRY_VERSION}），请升级软件后再导入`
    );
  }
  const payloadValidation = validateSettingsSyncPayloadStructure(pkg.payload);
  if (!payloadValidation.valid) {
    throw new Error(`配置文件里的配置数据无效：${payloadValidation.reason ?? '未知原因'}`);
  }
  // 文件外壳只放配置；出现这些字段说明是旧版完整备份或误把业务数据塞进来了
  const businessKeys = ['prompts', 'categories', 'aiConfigs', 'promptVariables', 'promptHistories', 'aiHistory'];
  const leaked = businessKeys.filter(key => key in (raw as Record<string, unknown>));
  if (leaked.length > 0) {
    throw new Error(`配置文件不应包含业务数据：${leaked.join('、')}`);
  }
  return pkg as PortableConfigPackage;
}

/** 检查 payload 是否确实是本模块认识的设置快照，避免把其他 JSON 当配置导入 */
export function isSettingsSyncPayload(payload: unknown): payload is SettingsSyncPayload {
  return validateSettingsSyncPayloadStructure(payload).valid
    && (payload as SettingsSyncPayload).kind === SETTINGS_SYNC_PAYLOAD_KIND
    && (payload as SettingsSyncPayload).schemaVersion === SETTINGS_SYNC_PAYLOAD_VERSION;
}
