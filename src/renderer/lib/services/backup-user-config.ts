/**
 * 完整备份里的「用户配置」段：采集、摘要、回放。
 *
 * 与「用户配置迁移」共用同一套便携包结构（kind/schemaVersion/registryVersion/payload），
 * 敏感字段在打包时已用备份口令加密成 enc:v1，这里不再二次加密。
 *
 * 只在完整备份（非部分备份）里出现；旧备份没有这个段，导入时跳过，不报错。
 */

import { createStableChecksum } from '@shared/data-checksum';
import { readBackupUserConfig, type BackupUserConfig } from '@shared/backup-integrity';
import { parsePortableConfigPackage, type PortableConfigPackage } from '@shared/portable-config-package';
import { PlatformDetector } from '@shared/platform';

export interface ApplyBackupUserConfigResult {
  ok: boolean;
  applied: number;
  appliedIds: string[];
  /** 失败原因，直接给用户看 */
  error?: string;
}

/** 无配置可导出的提示，由便携包服务抛出；这种情况备份里就不带配置段 */
const EMPTY_CONFIG_MESSAGE = '没有可导出的用户配置';

/**
 * 桌面端是否具备搬运连接配置的能力。
 * 除了平台判断，还要求 IPC 接口真的在（旧版本/测试替身可能只有部分 electronAPI），
 * 免得在没有对应能力时抛错，把整个备份导出带崩。
 */
function canCarryUserConfig(): boolean {
  if (!PlatformDetector.isElectron()) return false;
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
  return !!api?.mysqlSync?.getConfigForSync && !!api?.data?.getBackupPassword;
}

/**
 * 采集本机用户配置，包成备份里的配置段。
 * 本机没有任何可同步配置时返回 null；其余错误（未设口令、采集失败）向上抛，
 * 不能静默丢配置——那正是「导入后数据库配置还是没有」的来源。
 */
export async function collectBackupUserConfig(): Promise<BackupUserConfig | null> {
  // 连接配置只存在桌面端（主进程文件 + IPC）；Web/移动端备份不含配置段
  if (!canCarryUserConfig()) return null;

  const { getPortableConfigService } = await import('./settings-sync');
  let text: string;
  try {
    text = await getPortableConfigService().exportText();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes(EMPTY_CONFIG_MESSAGE)) return null;
    throw error;
  }

  let pkg: PortableConfigPackage;
  try {
    pkg = parsePortableConfigPackage(text);
  } catch (error) {
    throw new Error(`用户配置打包失败：${error instanceof Error ? error.message : String(error)}`);
  }

  return {
    format: 'portable-config',
    registryVersion: pkg.registryVersion,
    recordCount: pkg.payload.records.length,
    package: pkg
  };
}

/** 配置段的内容摘要，用于判断「配置有没有变」，不参与业务数据的语义签名 */
export function digestBackupUserConfig(userConfig: BackupUserConfig | null | undefined): string | null {
  if (!userConfig) return null;
  try {
    return createStableChecksum(JSON.parse(JSON.stringify(userConfig)));
  } catch {
    return null;
  }
}

/** 从备份原文里取出配置段；没有或结构不合法返回 null */
export function pickBackupUserConfig(value: unknown): BackupUserConfig | null {
  return readBackupUserConfig(value);
}

/**
 * 把备份里的用户配置应用到本机。
 * 走便携包的导入链路（逐条写入 + 失败回滚 + 换设备 ID），与手动导入口径一致。
 */
export async function applyBackupUserConfig(userConfig: BackupUserConfig | null): Promise<ApplyBackupUserConfigResult> {
  if (!userConfig) return { ok: true, applied: 0, appliedIds: [] };
  if (!canCarryUserConfig()) {
    return { ok: false, applied: 0, appliedIds: [], error: '当前平台不支持恢复数据库/WebDAV 等连接配置，请到桌面端导入' };
  }

  const { getPortableConfigService } = await import('./settings-sync');
  let pkg: PortableConfigPackage;
  try {
    pkg = parsePortableConfigPackage(JSON.stringify(userConfig.package));
  } catch (error) {
    return {
      ok: false,
      applied: 0,
      appliedIds: [],
      error: `备份里的用户配置无法读取：${error instanceof Error ? error.message : String(error)}`
    };
  }

  try {
    const result = await getPortableConfigService().importText(JSON.stringify(pkg));
    if (result.status === 'no-password') {
      return { ok: false, applied: 0, appliedIds: [], error: '本机没有设置备份口令，无法解密备份里的连接配置' };
    }
    if (result.status === 'invalid') {
      return { ok: false, applied: 0, appliedIds: [], error: result.reason || '备份里的用户配置无效' };
    }
    return { ok: true, applied: result.appliedIds.length, appliedIds: result.appliedIds };
  } catch (error) {
    return {
      ok: false,
      applied: 0,
      appliedIds: [],
      error: `导入用户配置失败：${error instanceof Error ? error.message : String(error)}`
    };
  }
}
