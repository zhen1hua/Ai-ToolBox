/**
 * 用户配置便携包的导出/导入服务。
 *
 * 只搬运用户手动配置（登记表 policy=sync 的条目），不碰业务数据：
 * 业务数据继续由 MySQL 与 WebDAV 同步负责。这里的文件外壳在 shared 层定义，
 * 加解密与冲突元数据由 SettingsSyncService 负责，避免两套口径。
 */

import {
  createPortableConfigPackage,
  parsePortableConfigPackage,
  PORTABLE_CONFIG_FILE_NAME,
  serializePortableConfigPackage
} from '@shared/portable-config-package';
import {
  deserializeSettingsSyncPayload,
  serializeSettingsSyncPayload,
  type SettingsSyncPayload
} from '@shared/settings-sync-payload';
import type { SettingsSyncDownloadResult, SettingsSyncService } from './settings-sync.service';

export interface PortableConfigServiceDeps {
  settingsSync: Pick<SettingsSyncService, 'buildOutgoingForTransport' | 'applyImportedBytes'>;
  now?: () => Date;
}

export interface PortableConfigFileResult {
  ok: boolean;
  cancelled?: boolean;
  filePath?: string;
  error?: string;
  /** 导入结果，仅在成功导入时有值 */
  imported?: SettingsSyncDownloadResult;
}

export class PortableConfigService {
  private readonly settingsSync: PortableConfigServiceDeps['settingsSync'];
  private readonly now: () => Date;

  constructor(deps: PortableConfigServiceDeps) {
    this.settingsSync = deps.settingsSync;
    this.now = deps.now ?? (() => new Date());
  }

  /** 生成配置包文本；不写文件，便于测试与 Web 端复用 */
  async exportText(): Promise<string> {
    const built = await this.settingsSync.buildOutgoingForTransport();
    if (built.status === 'no-changes' || !built.bytes) {
      throw new Error('没有可导出的用户配置');
    }
    if (built.status === 'no-password') {
      throw new Error('未设置备份口令，拒绝导出明文密钥');
    }
    const payload = deserializeSettingsSyncPayload(built.bytes);
    if (!payload) throw new Error('配置打包失败');
    return serializePortableConfigPackage(createPortableConfigPackage({
      payload: payload as SettingsSyncPayload,
      exportedAt: this.now().toISOString()
    }));
  }

  /** 从配置包文本导入；不读文件，便于测试与 Web 端复用 */
  async importText(text: string): Promise<SettingsSyncDownloadResult> {
    const pkg = parsePortableConfigPackage(text);
    return await this.settingsSync.applyImportedBytes(serializeSettingsSyncPayload(pkg.payload));
  }
}

/** 桌面端文件对话框 + 落盘；取消选择不算失败 */
export async function exportPortableConfigToFile(service: PortableConfigService): Promise<PortableConfigFileResult> {
  const api = window.electronAPI?.data;
  if (!api?.selectExportPath || !api.writeFile) {
    return { ok: false, error: '当前版本不支持配置文件导出' };
  }
  const filePath = await api.selectExportPath(PORTABLE_CONFIG_FILE_NAME);
  if (!filePath) return { ok: false, cancelled: true };
  try {
    const text = await service.exportText();
    const written = await api.writeFile(filePath, text);
    if (!written.success) return { ok: false, error: written.error || '写入配置文件失败' };
    return { ok: true, filePath };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** 桌面端选择文件并导入；取消选择不算失败 */
export async function importPortableConfigFromFile(service: PortableConfigService): Promise<PortableConfigFileResult> {
  const api = window.electronAPI?.data;
  if (!api?.selectImportFile || !api.readFile) {
    return { ok: false, error: '当前版本不支持配置文件导入' };
  }
  const filePath = await api.selectImportFile('json');
  if (!filePath) return { ok: false, cancelled: true };
  try {
    const read = await api.readFile(filePath);
    if (!read.success || read.content === undefined) {
      return { ok: false, error: read.error || '读取配置文件失败' };
    }
    const imported = await service.importText(read.content);
    if (imported.status === 'no-password') {
      return { ok: false, error: '未设置备份口令，无法解密配置文件' };
    }
    if (imported.status === 'invalid') {
      return { ok: false, error: imported.reason || '配置文件无效' };
    }
    return { ok: true, filePath, imported };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
