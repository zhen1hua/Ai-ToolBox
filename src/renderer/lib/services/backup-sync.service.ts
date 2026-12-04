import {
  applyBackupSyncCheckpoint,
  buildBackupSyncPlan,
  parseBackupSyncCheckpoint,
  BACKUP_SYNC_CHECKPOINT_SETTING_KEY,
  type BackupSyncCheckpoint,
  type BackupSyncPlan,
  type BackupSyncSource
} from '@shared/backup-sync';
import { AppSettingsService } from './app-settings.service';
import { backupPasswordService } from './backup-password.service';
import {
  createAppSettingsBackupIdentity,
  localBackupService,
  type BackupDeviceIdentity,
  type LocalBackupInfo
} from './local-backup.service';

export type BackupSyncSettings = Pick<AppSettingsService, 'getStringValue' | 'setStringValue'>;

export interface BackupSyncServiceDeps {
  /** 默认读本地备份仓库；测试里可换成内存列表 */
  listBackups?: () => Promise<LocalBackupInfo[]>;
  settings?: BackupSyncSettings;
  /** 本机备份口令：跨机读取别人的备份用同一个口令 */
  getPassword?: () => Promise<string | null>;
  identity?: BackupDeviceIdentity;
  now?: () => Date;
}

/**
 * 备份文件同步的传输层入口。
 *
 * 只负责「把共享目录里的备份变成可合并的清单」和「记住已经读到哪儿」，
 * 不改本机数据、不调用合并引擎——那是下一阶段的事。这样传输层的失败
 * （目录不可用、口令不对、文件写坏）不会碰到用户数据。
 */
export class BackupSyncService {
  private readonly listBackups: () => Promise<LocalBackupInfo[]>;
  private readonly settingsRef?: BackupSyncSettings;
  private readonly getPassword: () => Promise<string | null>;
  private readonly identity: BackupDeviceIdentity;
  private readonly now: () => Date;

  constructor(deps: BackupSyncServiceDeps = {}) {
    this.listBackups = deps.listBackups || (() => localBackupService.list());
    // 设置服务延迟到真正读写时再取：模块加载期间（单测、Web 初始化前）不应触发数据库初始化
    this.settingsRef = deps.settings;
    this.getPassword = deps.getPassword || (() => backupPasswordService.getLocalPassword());
    this.identity = deps.identity || createAppSettingsBackupIdentity();
    this.now = deps.now || (() => new Date());
  }

  private get settings(): BackupSyncSettings {
    return this.settingsRef || AppSettingsService.getInstance();
  }

  /** 扫描备份目录，产出「哪些备份该合并」；坏文件与口令不符的备份只记录不抛错 */
  async scan(): Promise<BackupSyncPlan> {
    let backups: LocalBackupInfo[];
    try {
      backups = await this.listBackups();
    } catch (error) {
      // 共享目录暂时不可用（网络盘断线、盘符未挂载）不该让整轮同步失败，
      // 下一轮继续尝试即可；这里只记日志，返回空清单。
      console.warn('[backup-sync] 读取备份目录失败，本轮跳过:', error);
      return { candidates: [], skipped: [], summary: { scanned: 0, candidates: 0, skipped: 0 } };
    }

    const [checkpoint, deviceId, password] = await Promise.all([
      this.readCheckpoint(),
      this.identity.getDeviceId(),
      this.getPassword()
    ]);

    return await buildBackupSyncPlan(backups.map(toBackupSyncSource), {
      selfDeviceId: deviceId,
      checkpoint,
      password: password ?? null
    });
  }

  /** 合并成功后调用：把这一批备份记进 checkpoint，下次不再重复读 */
  async markApplied(plan: BackupSyncPlan): Promise<BackupSyncCheckpoint> {
    if (plan.candidates.length === 0) return await this.readCheckpoint();
    const current = await this.readCheckpoint();
    const next = applyBackupSyncCheckpoint(current, plan.candidates, this.now().toISOString());
    await this.writeCheckpoint(next);
    return next;
  }

  async readCheckpoint(): Promise<BackupSyncCheckpoint> {
    try {
      const raw = await this.settings.getStringValue(BACKUP_SYNC_CHECKPOINT_SETTING_KEY, '');
      return parseBackupSyncCheckpoint(raw);
    } catch (error) {
      console.warn('[backup-sync] 读取同步进度失败，按首次同步处理:', error);
      return {};
    }
  }

  /** 清空进度：用户换过目录或想强制重读所有备份时用 */
  async resetCheckpoint(): Promise<void> {
    await this.writeCheckpoint({});
  }

  private async writeCheckpoint(checkpoint: BackupSyncCheckpoint): Promise<void> {
    try {
      await this.settings.setStringValue(
        BACKUP_SYNC_CHECKPOINT_SETTING_KEY,
        JSON.stringify(checkpoint),
        '备份文件同步已读取进度'
      );
    } catch (error) {
      // 进度写不进去只会导致下次重复合并（合并是幂等的），不该让整轮同步失败
      console.warn('[backup-sync] 保存同步进度失败:', error);
    }
  }
}

function toBackupSyncSource(backup: LocalBackupInfo): BackupSyncSource {
  return {
    id: backup.id,
    name: backup.name,
    createdAt: backup.createdAt,
    deviceId: backup.deviceId,
    syncCounter: backup.syncCounter,
    backupType: backup.backupType,
    trigger: backup.trigger,
    dataChecksum: backup.dataChecksum,
    scope: backup.scope,
    payload: backup.payload
  };
}

export const backupSyncService = new BackupSyncService();
