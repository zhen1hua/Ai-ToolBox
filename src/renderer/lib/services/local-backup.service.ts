import {
  createBackupDataChecksum,
  createBackupPayload,
  parseBackupPayload,
  readBackupUserConfig,
  type BackupPayload,
  type BackupType
} from '@shared/backup-integrity';
import {
  createLocalBackupSemanticChecksum,
  createLocalBackupSemanticSignature
} from '@shared/backup-checksum';
import { PlatformDetector } from '@shared/platform';
import { BACKUP_DIRECTORY_SETTING_KEY, checkBackupDirectoryPath, isBackupLocationReady } from '@shared/backup-directory';
import { filterDataByScope, type BackupScope } from '@shared/backup-scope';
import {
  decryptBackupData,
  encryptBackupData,
  isBackupEncrypted,
  readBackupEncryption,
  BackupDecryptError,
  type BackupEncryptionMeta
} from '@shared/backup-crypto';
import { AppSettingsService } from './app-settings.service';
import { backupPasswordService } from './backup-password.service';
import { collectBackupUserConfig, digestBackupUserConfig } from './backup-user-config';
import type { ExportResult } from '@shared/types/data-management';
import { DatabaseServiceManager } from './database-manager.service';
import { inlineVaultSecretsForBackup } from './vault-export-inline';
import i18n from '../../i18n';

const WEB_BACKUPS_KEY = 'xiaoma-guohe:web:local-backups';
const WEB_BACKUP_DB_NAME = 'xiaoma-guohe-local-backups';
const WEB_BACKUP_STORE_NAME = 'backups';
const LOCAL_BACKUP_DIRECTORY = 'backups';

/** 备份文件同步：本机标识与序号的设置键，跨重启保持稳定 */
export const BACKUP_DEVICE_ID_SETTING_KEY = 'backup.device.id';
export const BACKUP_SYNC_COUNTER_SETTING_KEY = 'backup.sync.counter';

export interface BackupDeviceIdentity {
  getDeviceId(): Promise<string>;
  nextSyncCounter(): Promise<number>;
}

/**
 * 默认身份来源：持久化在应用设置里。设置服务不可用（纯 Node 单测、Web 初始化前）时
 * 退化为进程内的固定值与内存计数，保证备份写入不会因为身份读取失败而中断。
 */
export function createAppSettingsBackupIdentity(): BackupDeviceIdentity {
  let fallbackDeviceId: string | null = null;
  let fallbackCounter = 0;
  return {
    async getDeviceId(): Promise<string> {
      try {
        const settings = AppSettingsService.getInstance();
        const stored = await settings.getStringValue(BACKUP_DEVICE_ID_SETTING_KEY, '');
        if (stored) return stored;
        const created = createLocalBackupId();
        await settings.setStringValue(BACKUP_DEVICE_ID_SETTING_KEY, created, '备份同步使用的本机标识');
        return created;
      } catch {
        if (!fallbackDeviceId) fallbackDeviceId = createLocalBackupId();
        return fallbackDeviceId;
      }
    },
    async nextSyncCounter(): Promise<number> {
      try {
        const settings = AppSettingsService.getInstance();
        const next = (await settings.getNumberValue(BACKUP_SYNC_COUNTER_SETTING_KEY, 0)) + 1;
        await settings.setNumberValue(BACKUP_SYNC_COUNTER_SETTING_KEY, next, '本机备份同步序号');
        return next;
      } catch {
        fallbackCounter += 1;
        return fallbackCounter;
      }
    }
  };
}

/** 旧备份没有 deviceId，视为本机，保证升级后仍能复用与清理历史备份 */
export function isBackupOwnedByDevice(backup: Pick<LocalBackupInfo, 'deviceId'>, deviceId: string): boolean {
  return !backup.deviceId || backup.deviceId === deviceId;
}

export interface LocalBackupInfo {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  size: number;
  backupType?: BackupType;
  trigger?: string;
  dataChecksum?: string;
  scope?: BackupScope;
  /** 写备份的机器标识；旧备份没有这个字段，视为本机以兼容升级 */
  deviceId?: string;
  /** 本机单调递增的备份序号，与创建时间一起用于判断备份新旧 */
  syncCounter?: number;
  payload?: BackupPayload | Record<string, any>;
}

export interface LocalBackupRepository {
  list(): Promise<LocalBackupInfo[]>;
  write(payload: BackupPayload): Promise<LocalBackupInfo>;
  delete(backup: LocalBackupInfo): Promise<void>;
  openDirectory?(): Promise<void>;
}

export interface LocalBackupCreateOptions {
  description?: string;
  backupType?: BackupType;
  trigger?: string;
  deviceId?: string;
  /** 显式指定同步序号；不传时由 identity 提供，新建备份时递增 */
  syncCounter?: number;
  data?: any;
  /** 只备份选中的业务组；不传表示完整备份 */
  scope?: BackupScope;
  retention?: number;
  /** 数据没变时能否复用最近一份备份；'manual' 表示只复用不会被保留策略清理的手动备份 */
  reuse?: 'any' | 'manual';
  /** 加密口令；不传时自动取本机口令。无口令且数据含密钥时拒绝创建，避免明文泄露。 */
  password?: string | null;
  /**
   * 是否把模型配置引用的密钥内联成明文（备份才算真正能带走的迁移包）。
   * 不传时按场景推导：自动备份与保护性回滚点不内联——它们都在本机用，
   * vault 还在，没必要每半小时解密一遍密钥，也避免没设口令时把自动备份卡成失败。
   */
  includeVaultSecrets?: boolean;
}

export interface LocalBackupCreateResult {
  action: 'created' | 'unchanged';
  backup: LocalBackupInfo;
  deletedCount: number;
}

/**
 * 恢复本机备份没有完成，而且本机数据没有被改动（在替换之前就停下了，或者整体替换失败后已回滚）。
 * message 只给日志看，界面显示自己的提示语。
 */
export class LocalBackupRestoreError extends Error {
  readonly localDataUnchanged = true;

  constructor(message: string) {
    super(message);
    this.name = 'LocalBackupRestoreError';
  }
}

/** 恢复失败时能否告诉用户「本机数据没有变化」 */
export const isLocalDataUnchangedAfterFailedRestore = (error: unknown): boolean =>
  !!error && typeof error === 'object' && (error as { localDataUnchanged?: unknown }).localDataUnchanged === true;

/** 备份位置未设置或不合法（桌面端必须先设置非 C 盘目录），创建备份会被拒绝。 */
export class BackupLocationNotReadyError extends Error {
  constructor(message = '备份位置未就绪') {
    super(message);
    this.name = 'BackupLocationNotReadyError';
  }
}

export const isBackupLocationNotReady = (error: unknown): boolean =>
  !!error && typeof error === 'object' && (error as { name?: string }).name === 'BackupLocationNotReadyError';

/** 备份含密钥但未设置本机口令，或加密备份在恢复时需要口令。UI 据此提示去设置/输入口令。 */
export class BackupPasswordNeededError extends Error {
  readonly reason: 'setup-required' | 'enter-required' | 'wrong-password';

  constructor(reason: 'setup-required' | 'enter-required' | 'wrong-password') {
    super(reason);
    this.name = 'BackupPasswordNeededError';
    this.reason = reason;
  }
}

export const isBackupPasswordNeeded = (error: unknown): error is BackupPasswordNeededError =>
  !!error && typeof error === 'object' && (error as { name?: string }).name === 'BackupPasswordNeededError';

export interface LocalBackupServiceDeps {
  database?: { exportAllDataForBackup(): Promise<ExportResult> };
  repository?: LocalBackupRepository;
  now?: () => Date;
  createId?: () => string;
  identity?: BackupDeviceIdentity;
}

const LOCAL_BACKUP_DESCRIPTION_FALLBACKS: Record<BackupType, string> = {
  automatic: '自动本地备份',
  manual: '手动本地备份'
};

/**
 * 备份版本列表标题必须跟随当前界面语言显示，不能在创建备份时把某一种语言的文案
 * 写死存进备份文件（否则切换语言后，已创建的备份标题不会跟着变）。这里只生成
 * 一个与语言无关的默认描述；备份创建时间由界面用 formatDateTime 单独格式化展示。
 * i18n 尚未初始化时（例如纯 Node 单测）回退到中文原文，避免抛错。
 */
export function getDefaultLocalBackupDescription(backupType: BackupType = 'manual'): string {
  const key = backupType === 'automatic' ? 'dataManagement.backupTypeAutomatic' : 'dataManagement.backupTypeManual';
  try {
    const translated = (i18n.global.t as (key: string) => string)(key);
    return translated === key ? LOCAL_BACKUP_DESCRIPTION_FALLBACKS[backupType] : translated;
  } catch {
    return LOCAL_BACKUP_DESCRIPTION_FALLBACKS[backupType];
  }
}

/**
 * 恢复备份、清空数据库前自动创建的保护性备份，列表里按 trigger 显示成单独的类型。
 * cloudOverwrite 是恢复备份后选「覆盖云端」时，先把云端原来的数据存一份在本机。
 */
export type LocalSafetyBackupReason = 'restore' | 'clear' | 'import' | 'cloudOverwrite';
export const LOCAL_SAFETY_BACKUP_TRIGGERS: Record<LocalSafetyBackupReason, string> = {
  restore: 'pre-restore',
  clear: 'pre-clear',
  import: 'pre-import',
  cloudOverwrite: 'pre-restore-cloud-overwrite'
};

export class LocalBackupService {
  private readonly database: NonNullable<LocalBackupServiceDeps['database']>;
  private readonly repository: LocalBackupRepository;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly identity: BackupDeviceIdentity;

  constructor(deps: LocalBackupServiceDeps = {}) {
    this.database = deps.database || DatabaseServiceManager.getInstance();
    this.repository = deps.repository || createLocalBackupRepository();
    this.now = deps.now || (() => new Date());
    this.createId = deps.createId || createLocalBackupId;
    this.identity = deps.identity || createAppSettingsBackupIdentity();
  }

  async list(): Promise<LocalBackupInfo[]> {
    return sortLocalBackups(await this.repository.list());
  }

  async create(options: LocalBackupCreateOptions = {}): Promise<LocalBackupCreateResult> {
    // 桌面端必须先设置合法的非 C 盘备份目录，否则任何备份（自动/手动/保护性）都拒绝写入。
    // Web/移动端不受此约束。真实校验交给平台的 isBackupLocationReady。
    if (PlatformDetector.isElectron()) {
      const configured = await AppSettingsService.getInstance().getStringValue(BACKUP_DIRECTORY_SETTING_KEY, '');
      if (!isBackupLocationReady(configured, true)) throw new BackupLocationNotReadyError();
    }
    // 按 scope 裁剪数据：部分备份只写选中组，checksum 也基于裁剪后的数据计算。
    // 只有「用户主动要一份能带走的备份」才内联密钥；自动备份与 pre-* 回滚点都在本机用。
    const includeVaultSecrets = options.includeVaultSecrets
      ?? (options.backupType !== 'automatic' && !options.trigger?.startsWith('pre-') && !options.data);
    const rawData = options.data ?? await this.exportBackupData(includeVaultSecrets);
    const data = options.scope ? filterDataByScope(rawData, options.scope) : rawData;
    // 语义签名基于明文计算：salt/iv 每次随机，密文不同不代表内容变了，复用判断必须用明文。
    const dataChecksum = createLocalBackupSemanticChecksum(data);
    const deviceId = options.deviceId || await this.identity.getDeviceId();
    const backups = await this.list();
    const latest = backups[0];
    // 部分备份不参与「内容未变则复用」：它的语义签名只覆盖部分组，和完整数据不可比。
    // 共享目录里别的机器写的备份即使内容相同也不能复用，否则本机永远不落自己的备份文件。
    // 完整备份带用户配置：数据库/WebDAV 连接、模型 API Key 都靠它换机。
    // 自动备份不带——每半小时落一次密钥密文没有必要，且容易让人误以为配置也跟着回滚。
    const backupType = options.backupType || 'manual';
    let userConfig: Awaited<ReturnType<typeof collectBackupUserConfig>> = null;
    if (!options.scope && backupType !== 'automatic') {
      try {
        userConfig = await collectBackupUserConfig();
      } catch (error) {
        // 保护性备份（恢复/导入/清空前的快照）优先保住业务数据：
        // 没设口令或配置读取失败时跳过配置段，不能让主流程卡在「备份建不出来」。
        if (options.trigger?.startsWith('pre-')) {
          console.warn('保护性备份跳过用户配置:', error instanceof Error ? error.message : error);
          userConfig = null;
        } else {
          throw error;
        }
      }
    }
    const userConfigDigest = digestBackupUserConfig(userConfig);

    // 只改配置、业务数据没变时也必须新建：否则会复用旧备份，把旧配置带去别的机器。
    const latestUserConfigDigest = latest ? digestBackupUserConfig(readBackupUserConfig(latest.payload)) : null;
    const configUnchanged = latestUserConfigDigest === userConfigDigest;

    const reusable = !options.scope && latest && isBackupOwnedByDevice(latest, deviceId) &&
      (options.reuse !== 'manual' || latest.backupType !== 'automatic') && configUnchanged;

    if (reusable && await this.backupMatches(latest, data, dataChecksum)) {
      const deletedCount = options.retention === undefined
        ? 0
        : await this.pruneAutomatic(options.retention, backups, deviceId);
      return { action: 'unchanged', backup: latest, deletedCount };
    }

    // 敏感字段加密：口令不写文件。没有口令又含密钥时拒绝创建，绝不落盘明文 API Key。
    const password = options.password !== undefined
      ? options.password
      : await backupPasswordService.getLocalPassword();
    const encrypted = await encryptBackupData(data, password ?? '');
    if (encrypted.fieldCount > 0 && !password) {
      throw new BackupPasswordNeededError('setup-required');
    }

    const id = this.createId();
    const createdAt = this.now().toISOString();
    const name = `backup-${createdAt.split('T')[0]}-${id.slice(0, 8)}`;
    const syncCounter = options.syncCounter ?? await this.identity.nextSyncCounter();
    const payload = createBackupPayload({
      id,
      name,
      description: options.description || getDefaultLocalBackupDescription(backupType),
      createdAt,
      data: encrypted.data,
      backupType,
      trigger: options.trigger,
      deviceId,
      dataChecksum,
      userConfig: userConfig ?? undefined,
      scope: options.scope,
      encryption: encrypted.encryption,
      syncCounter
    });
    const writtenBackup = await this.repository.write(payload);
    let backup: LocalBackupInfo | undefined;
    try {
      backup = (await this.repository.list()).find(item => item.id === payload.id);
      if (!backup || !await this.backupMatches(backup, data, dataChecksum)) {
        throw new Error('本地备份写入后校验失败');
      }
    } catch (error) {
      try {
        await this.repository.delete(backup || writtenBackup);
      } catch (cleanupError) {
        console.warn('清理校验失败的本地备份失败:', cleanupError);
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
    const deletedCount = options.retention === undefined
      ? 0
      : await this.pruneAutomatic(options.retention, [backup, ...backups], deviceId);
    return { action: 'created', backup, deletedCount };
  }

  /**
   * 覆盖或清空本机数据前先把当前数据存一份本地备份（手动类型，不会被自动备份的保留策略清理）。
   * 数据和最近一份手动备份相同时直接复用那一份；最近一份是自动备份时仍然另存，
   * 否则它之后被保留策略轮换掉，覆盖前的数据就没有备份了。
   */
  async createSafetyBackup(reason: LocalSafetyBackupReason): Promise<LocalBackupCreateResult> {
    return this.create({
      backupType: 'manual',
      trigger: LOCAL_SAFETY_BACKUP_TRIGGERS[reason],
      reuse: 'manual'
    });
  }

  async restore(backupId: string, password?: string): Promise<boolean> {
    const backup = (await this.list()).find(item => item.id === backupId);
    if (!backup?.payload) throw new LocalBackupRestoreError('备份不存在或内容不可读');

    // 加密备份先解密：优先用传入口令（跨机场景），否则取本机口令。
    const meta = readBackupEncryption(backup.payload);
    let payloadForRestore = backup.payload;
    if (meta) {
      const secret = password ?? await backupPasswordService.getLocalPassword();
      if (!secret) throw new BackupPasswordNeededError('enter-required');
      try {
        const plainData = await decryptBackupData((backup.payload as any).data, secret, meta);
        payloadForRestore = { ...(backup.payload as any), data: plainData, encryption: undefined } as any;
      } catch (error) {
        const code = error instanceof BackupDecryptError ? error.code : 'wrong-password';
        throw new BackupPasswordNeededError(code === 'password-required' ? 'enter-required' : 'wrong-password');
      }
    }

    const { dataRestoreService } = await import('./data-restore.service');
    const result = await dataRestoreService.restore(payloadForRestore, {
      source: 'local-file',
      backupId
    });
    if (!result.success) {
      // 底层原因（哪张表、哪条记录写不进去）只进日志；错误本身带恢复服务写好的说明
      console.warn('恢复本地备份没有完成:', result.error || result.message);
      // 恢复服务的失败都发生在替换之前，或者是原子替换失败后回滚，本机数据没有变化
      throw new LocalBackupRestoreError(result.message || result.error || '恢复失败');
    }
    return true;
  }

  async delete(backupId: string): Promise<void> {
    const backup = (await this.list()).find(item => item.id === backupId);
    if (!backup) throw new Error('备份不存在');
    await this.repository.delete(backup);
  }

  async pruneAutomatic(retention: number, backups?: LocalBackupInfo[], localDeviceId?: string): Promise<number> {
    if (!Number.isFinite(retention)) return 0;
    const limit = Math.max(1, Math.round(retention));
    const deviceId = localDeviceId ?? await this.identity.getDeviceId();
    const automatic = (backups || await this.list())
      .filter(backup => backup.backupType === 'automatic' && isBackupOwnedByDevice(backup, deviceId))
      .sort(compareLocalBackupsDescending);
    const deleted = automatic.slice(limit);
    for (const backup of deleted) await this.repository.delete(backup);
    return deleted.length;
  }

  async openDirectory(): Promise<void> {
    if (!this.repository.openDirectory) {
      throw new Error('当前平台的备份保存在应用本地存储中，没有可打开的系统目录');
    }
    await this.repository.openDirectory();
  }

  private async exportBackupData(includeVaultSecrets: boolean): Promise<any> {
    const result = await this.database.exportAllDataForBackup();
    if (!result.success || !result.data) {
      throw new Error(result.error || result.message || '导出本地数据失败');
    }
    if (!includeVaultSecrets) return result.data;
    // 备份是拿去换机 / 重装的迁移包，而 vault.json 不随它走：引用的密钥先内联成明文，
    // 随后整包由 encryptBackupData 按字段名加密（没口令时 encryptBackupData 会拒绝导出）
    const aiConfigs = result.data.aiConfigs;
    if (!Array.isArray(aiConfigs) || !aiConfigs.length) return result.data;
    const inline = await inlineVaultSecretsForBackup(aiConfigs);
    if (inline.failed > 0) {
      console.warn(`[backup] 有 ${inline.failed} 条模型配置引用的密钥不可读，备份里未包含这些密钥:`, inline.failedNames.join('、'));
    }
    return { ...result.data, aiConfigs: inline.configs };
  }

  private async backupMatches(
    backup: LocalBackupInfo,
    data: any,
    semanticChecksum: string
  ): Promise<boolean> {
    if (!backup.payload) return false;
    const parsed = parseBackupPayload(backup.payload);
    const storedSemanticChecksum = backup.dataChecksum || parsed.payload.dataChecksum;
    if (readBackupEncryption(backup.payload)) {
      // 加密备份每次 salt/iv 随机，密文签名不可比；语义签名基于明文，是可复用的唯一可靠依据。
      return !!storedSemanticChecksum && storedSemanticChecksum === semanticChecksum;
    }
    // 明文备份：语义签名相等还不够，仍需按实际数据的签名校验，防止伪造 checksum 误复用
    if (storedSemanticChecksum && storedSemanticChecksum !== semanticChecksum) return false;
    if (!storedSemanticChecksum && parsed.checksum !== createBackupDataChecksum(data)) return false;
    return createLocalBackupSemanticSignature(parsed.data) === createLocalBackupSemanticSignature(data);
  }
}

class ElectronLocalBackupRepository implements LocalBackupRepository {
  async list(): Promise<LocalBackupInfo[]> {
    const directory = await this.getDirectory();
    // 目录不可访问（盘符变更 / 未挂载 / 权限不足）时降级为空列表，不抛错。
    // 启动阶段会调用 list() 读取上次备份时间，若在这里抛错会冒泡到渲染层
    // 初始化流程，进而触发重复挂载、卡在加载屏。写入类操作仍照常抛错。
    try {
      await window.electronAPI.fs.ensureDir(directory);
    } catch (error) {
      console.warn(`[本地备份] 备份目录不可用，按空列表处理: ${directory}`, error);
      return [];
    }
    let files: string[];
    try {
      files = (await window.electronAPI.fs.readdir(directory)).filter(file => file.endsWith('.json'));
    } catch (error) {
      console.warn(`[本地备份] 读取备份目录失败，按空列表处理: ${directory}`, error);
      return [];
    }
    const backups: LocalBackupInfo[] = [];
    for (const file of files) {
      const filePath = `${directory}/${file}`;
      try {
        const content = await window.electronAPI.fs.readFile(filePath);
        const stats = await window.electronAPI.fs.stat(filePath);
        backups.push(toLocalBackupInfo(JSON.parse(content), stats.size));
      } catch (error) {
        console.warn(`读取本地备份失败: ${file}`, error);
      }
    }
    return sortLocalBackups(backups);
  }

  async write(payload: BackupPayload): Promise<LocalBackupInfo> {
    const directory = await this.getDirectory();
    await window.electronAPI.fs.ensureDir(directory);
    const filePath = `${directory}/${payload.name}.json`;
    const content = JSON.stringify(payload, null, 2);
    const result = await window.electronAPI.fs.writeFile(filePath, content);
    if (!result.success) throw new Error('本地备份写入失败');
    const stats = await window.electronAPI.fs.stat(filePath);
    return toLocalBackupInfo(payload, stats.size);
  }

  async delete(backup: LocalBackupInfo): Promise<void> {
    const directory = await this.getDirectory();
    const result = await window.electronAPI.fs.unlink(`${directory}/${backup.name}.json`);
    if (!result.success) throw new Error('删除本地备份失败');
  }

  async openDirectory(): Promise<void> {
    const directory = await this.getDirectory();
    await window.electronAPI.fs.ensureDir(directory);
    const result = await window.electronAPI.shell.openPath(directory);
    if (!result.success) throw new Error(result.error || '无法打开备份目录');
  }

  private async getDirectory(): Promise<string> {
    const userDataPath = await window.electronAPI.app.getPath('userData');
    const legacyDir = `${userDataPath}/${LOCAL_BACKUP_DIRECTORY}`;
    const configured = await AppSettingsService.getInstance().getStringValue(BACKUP_DIRECTORY_SETTING_KEY, '');
    // 只有配置了合法的非 C 盘目录才用它；否则回退旧目录（仍可读旧备份，但不再产生新写入由上层把关）
    if (configured && checkBackupDirectoryPath(configured).valid) return configured;
    return legacyDir;
  }
}

class CapacitorLocalBackupRepository implements LocalBackupRepository {
  async list(): Promise<LocalBackupInfo[]> {
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
    try {
      await Filesystem.mkdir({ path: LOCAL_BACKUP_DIRECTORY, directory: Directory.Data, recursive: true });
    } catch {
      // Directory already exists.
    }
    let entries: ({ name?: string } | string)[] = [];
    try {
      entries = (await Filesystem.readdir({ path: LOCAL_BACKUP_DIRECTORY, directory: Directory.Data })).files;
    } catch {
      return [];
    }
    const backups = (await Promise.all(entries.map(async entry => {
      const name = typeof entry === 'string' ? entry : entry.name || '';
      if (!name.endsWith('.json')) return null;
      try {
        const path = `${LOCAL_BACKUP_DIRECTORY}/${name}`;
        const result = await Filesystem.readFile({ path, directory: Directory.Data, encoding: Encoding.UTF8 });
        const content = typeof result.data === 'string' ? result.data : await result.data.text();
        return toLocalBackupInfo(JSON.parse(content), new Blob([content]).size);
      } catch (error) {
        console.warn(`读取移动端本地备份失败: ${name}`, error);
        return null;
      }
    }))).filter((backup): backup is LocalBackupInfo => backup !== null);
    return sortLocalBackups(backups);
  }

  async write(payload: BackupPayload): Promise<LocalBackupInfo> {
    const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
    await Filesystem.mkdir({ path: LOCAL_BACKUP_DIRECTORY, directory: Directory.Data, recursive: true }).catch(() => undefined);
    const content = JSON.stringify(payload, null, 2);
    await Filesystem.writeFile({
      path: `${LOCAL_BACKUP_DIRECTORY}/${payload.name}.json`,
      data: content,
      directory: Directory.Data,
      encoding: Encoding.UTF8
    });
    return toLocalBackupInfo(payload, new Blob([content]).size);
  }

  async delete(backup: LocalBackupInfo): Promise<void> {
    const { Filesystem, Directory } = await import('@capacitor/filesystem');
    await Filesystem.deleteFile({
      path: `${LOCAL_BACKUP_DIRECTORY}/${backup.name}.json`,
      directory: Directory.Data
    });
  }
}

interface WebBackupRecord {
  id: string;
  name: string;
  createdAt: string;
  size: number;
  content: string;
}

class WebLocalBackupRepository implements LocalBackupRepository {
  private fallback = new LocalStorageBackupRepository();

  async list(): Promise<LocalBackupInfo[]> {
    if (typeof indexedDB === 'undefined') return this.fallback.list();
    const records = await this.getAllRecords();
    if (records.length === 0) await this.importLegacyBackups();
    const nextRecords = records.length === 0 ? await this.getAllRecords() : records;
    return sortLocalBackups(nextRecords.map(record => toLocalBackupInfo(JSON.parse(record.content), record.size)));
  }

  async write(payload: BackupPayload): Promise<LocalBackupInfo> {
    if (typeof indexedDB === 'undefined') return this.fallback.write(payload);
    const content = JSON.stringify(payload);
    const record: WebBackupRecord = {
      id: payload.id,
      name: payload.name,
      createdAt: payload.createdAt,
      size: new Blob([content]).size,
      content
    };
    await this.withStore('readwrite', store => store.put(record));
    return toLocalBackupInfo(payload, record.size);
  }

  async delete(backup: LocalBackupInfo): Promise<void> {
    if (typeof indexedDB === 'undefined') return this.fallback.delete(backup);
    await this.withStore('readwrite', store => store.delete(backup.id));
  }

  private async importLegacyBackups(): Promise<void> {
    const legacy = await this.fallback.list();
    for (const backup of legacy) {
      if (!backup.payload) continue;
      const parsed = parseBackupPayload(backup.payload).payload;
      await this.write(parsed as BackupPayload);
    }
    if (legacy.length > 0) this.fallback.clear();
  }

  private async getAllRecords(): Promise<WebBackupRecord[]> {
    return await this.withStore<WebBackupRecord[]>('readonly', store => store.getAll());
  }

  private async withStore<T = void>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest | void
  ): Promise<T> {
    const database = await openWebBackupDatabase();
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(WEB_BACKUP_STORE_NAME, mode);
      const request = operation(transaction.objectStore(WEB_BACKUP_STORE_NAME));
      transaction.oncomplete = () => resolve((request as IDBRequest<T> | undefined)?.result as T);
      transaction.onerror = () => reject(transaction.error || new Error('浏览器本地备份事务失败'));
      transaction.onabort = () => reject(transaction.error || new Error('浏览器本地备份事务已取消'));
    });
  }
}

class LocalStorageBackupRepository implements LocalBackupRepository {
  async list(): Promise<LocalBackupInfo[]> {
    try {
      const raw = localStorage.getItem(WEB_BACKUPS_KEY);
      if (!raw) return [];
      const values = JSON.parse(raw);
      if (!Array.isArray(values)) return [];
      return values.map(value => {
        const payload = value.payload || value.data || value;
        return toLocalBackupInfo(payload, Number(value.size) || new Blob([JSON.stringify(payload)]).size);
      });
    } catch (error) {
      console.warn('读取浏览器旧版本地备份失败:', error);
      return [];
    }
  }

  async write(payload: BackupPayload): Promise<LocalBackupInfo> {
    const backup = toLocalBackupInfo(payload, new Blob([JSON.stringify(payload)]).size);
    const next = [backup, ...(await this.list())].map(item => ({ ...item, data: item.payload, payload: undefined }));
    localStorage.setItem(WEB_BACKUPS_KEY, JSON.stringify(next));
    return backup;
  }

  async delete(backup: LocalBackupInfo): Promise<void> {
    const next = (await this.list())
      .filter(item => item.id !== backup.id)
      .map(item => ({ ...item, data: item.payload, payload: undefined }));
    localStorage.setItem(WEB_BACKUPS_KEY, JSON.stringify(next));
  }

  clear(): void {
    localStorage.removeItem(WEB_BACKUPS_KEY);
  }
}

function createLocalBackupRepository(): LocalBackupRepository {
  if (PlatformDetector.isElectron()) return new ElectronLocalBackupRepository();
  if (PlatformDetector.isMobile()) return new CapacitorLocalBackupRepository();
  return new WebLocalBackupRepository();
}

function openWebBackupDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(WEB_BACKUP_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(WEB_BACKUP_STORE_NAME)) {
        database.createObjectStore(WEB_BACKUP_STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('无法打开浏览器本地备份数据库'));
  });
}

function toLocalBackupInfo(input: unknown, size: number): LocalBackupInfo {
  const parsed = parseBackupPayload(input);
  const payload = parsed.payload;
  return {
    id: payload.id,
    name: payload.name,
    description: payload.description || getDefaultLocalBackupDescription(payload.backupType),
    createdAt: payload.createdAt,
    size,
    backupType: payload.backupType,
    trigger: payload.trigger,
    dataChecksum: payload.dataChecksum,
    scope: (payload as any).scope,
    deviceId: (payload as any).deviceId,
    syncCounter: (payload as any).syncCounter,
    payload
  };
}

function createLocalBackupId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function compareLocalBackupsDescending(left: LocalBackupInfo, right: LocalBackupInfo): number {
  return Date.parse(right.createdAt) - Date.parse(left.createdAt) || right.id.localeCompare(left.id);
}

function sortLocalBackups(backups: LocalBackupInfo[]): LocalBackupInfo[] {
  return [...backups].sort(compareLocalBackupsDescending);
}

/** 语义签名实现已下沉到 @shared/backup-checksum，这里保留导出以兼容既有引用 */
export { createLocalBackupSemanticChecksum, createLocalBackupSemanticSignature };

export const localBackupService = new LocalBackupService();
