/**
 * 设置同步的自动调度器。
 *
 * 与「自动备份」同样的形态：独立的定时器 + 失败隔离 + 单例。
 * 不复用云同步的调度器，因为二者的开关、间隔、失败语义都不同：
 *   - 云同步：业务数据同步，失败要重试
 *   - 设置同步：设置项同步，失败下一轮再来，不该拖垮数据同步
 *
 * 间隔与开关是设置同步**自己**的设置项
 * （`settings.sync.auto.enabled` / `settings.sync.auto.intervalMinutes`），
 * 与自动备份的间隔相互独立——调整备份频率不该改变设置同步的节奏。
 */

import type { AppSettingsService } from './app-settings.service';
import { broadcastSettingsToPeers, syncSettingsToStorage } from './settings-sync';

/**
 * 设置同步自己的开关与间隔设置项。
 *
 * 早先版本复用了自动备份的 `cloud.backup.auto.*`，导致用户调整备份频率时
 * 设置同步也跟着变——两者语义完全不同，节奏应该各自独立。
 */
export const SETTINGS_SYNC_ENABLED_SETTING_KEY = 'settings.sync.auto.enabled';
export const SETTINGS_SYNC_INTERVAL_SETTING_KEY = 'settings.sync.auto.intervalMinutes';

/** 默认 15 分钟，与云同步的默认节奏一致 */
export const DEFAULT_SETTINGS_SYNC_INTERVAL_MINUTES = 15;
export const MIN_SETTINGS_SYNC_INTERVAL_MINUTES = 5;
export const MAX_SETTINGS_SYNC_INTERVAL_MINUTES = 1440;

/** 间隔预设（分钟） */
export const SETTINGS_SYNC_INTERVAL_PRESETS = [5, 10, 15, 30, 60, 120, 360, 720, 1440] as const;

export type SettingsSyncTrigger = 'startup' | 'interval' | 'manual';

export interface SettingsSyncSchedulerStatus {
  /** 是否已开启自动同步 */
  enabled: boolean;
  /** 调度间隔（分钟） */
  intervalMinutes: number;
  /** 最近一次执行结果 */
  lastResult?: {
    trigger: SettingsSyncTrigger;
    ok: boolean;
    /** 失败原因 */
    error?: string;
    at: string;
  };
}

export interface SettingsSyncSchedulerDeps {
  settings: AppSettingsService;
  /** 同步到指定云存储 */
  syncToStorage: (storageId: string) => Promise<unknown>;
  /** 广播到已配对的局域网设备 */
  broadcastToPeers: () => Promise<{ ok: boolean; detail: string }>;
  /** 取当前启用的云存储 id 列表 */
  listEnabledStorageIds: () => Promise<string[]>;
  now?: () => Date;
}

export class SettingsSyncScheduler {
  private static instance: SettingsSyncScheduler | null = null;

  private readonly deps: SettingsSyncSchedulerDeps;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private status: SettingsSyncSchedulerStatus = {
    enabled: false,
    intervalMinutes: DEFAULT_SETTINGS_SYNC_INTERVAL_MINUTES
  };

  constructor(deps: SettingsSyncSchedulerDeps) {
    this.deps = deps;
  }

  static getInstance(deps?: SettingsSyncSchedulerDeps): SettingsSyncScheduler {
    if (!SettingsSyncScheduler.instance) {
      if (!deps) throw new Error('SettingsSyncScheduler 需要依赖才能初始化');
      SettingsSyncScheduler.instance = new SettingsSyncScheduler(deps);
    }
    return SettingsSyncScheduler.instance;
  }

  /** 读取开关与间隔（设置同步自己的设置项） */
  async readSettings(): Promise<{ enabled: boolean; intervalMinutes: number }> {
    try {
      const enabled = await this.deps.settings.getBooleanValue(
        SETTINGS_SYNC_ENABLED_SETTING_KEY,
        true
      );
      const minutes = await this.deps.settings.getNumberValue(
        SETTINGS_SYNC_INTERVAL_SETTING_KEY,
        DEFAULT_SETTINGS_SYNC_INTERVAL_MINUTES
      );
      return {
        enabled: enabled !== false,
        intervalMinutes: this.normalizeMinutes(minutes)
      };
    } catch {
      return { enabled: false, intervalMinutes: DEFAULT_SETTINGS_SYNC_INTERVAL_MINUTES };
    }
  }

  private normalizeMinutes(minutes: number): number {
    if (!Number.isFinite(minutes)) return DEFAULT_SETTINGS_SYNC_INTERVAL_MINUTES;
    return Math.min(
      MAX_SETTINGS_SYNC_INTERVAL_MINUTES,
      Math.max(MIN_SETTINGS_SYNC_INTERVAL_MINUTES, Math.round(minutes))
    );
  }

  /** 写入开关 */
  async setEnabled(enabled: boolean): Promise<void> {
    await this.deps.settings.setBooleanValue(
      SETTINGS_SYNC_ENABLED_SETTING_KEY,
      enabled,
      '是否启用设置自动同步'
    );
    this.status = { ...this.status, enabled };
    if (enabled) {
      const { intervalMinutes } = await this.readSettings();
      this.status = { ...this.status, intervalMinutes };
      this.stopped = false;
      this.scheduleNext('startup', 3000);
    } else {
      this.stop();
    }
  }

  /** 写入间隔（分钟） */
  async setIntervalMinutes(minutes: number): Promise<void> {
    const normalized = this.normalizeMinutes(minutes);
    await this.deps.settings.setNumberValue(
      SETTINGS_SYNC_INTERVAL_SETTING_KEY,
      normalized,
      '设置自动同步间隔（分钟）'
    );
    this.status = { ...this.status, intervalMinutes: normalized };
    // 间隔变了要重新排期，否则要等旧间隔走完才生效
    if (this.status.enabled && !this.stopped) {
      this.scheduleNext('interval', normalized * 60 * 1000);
    }
  }

  /** 启动自动同步调度 */
  async start(): Promise<void> {
    this.stopped = false;
    const { enabled, intervalMinutes } = await this.readSettings();
    this.status = { ...this.status, enabled, intervalMinutes };
    if (!enabled) return;
    // 启动时先跑一次（错开一点，避免与云同步抢启动窗口），之后按间隔执行
    this.scheduleNext('startup', 3000);
  }

  /** 停止调度 */
  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  getStatus(): SettingsSyncSchedulerStatus {
    return { ...this.status };
  }

  /** 立即执行一次（手动触发也走这里） */
  async runNow(trigger: SettingsSyncTrigger = 'manual'): Promise<void> {
    await this.execute(trigger);
  }

  private scheduleNext(trigger: SettingsSyncTrigger, delayMs: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.execute(trigger).finally(() => {
        if (this.stopped) return;
        const { enabled, intervalMinutes } = this.status;
        if (!enabled) return;
        this.scheduleNext('interval', intervalMinutes * 60 * 1000);
      });
    }, Math.max(0, delayMs));
  }

  /**
   * 执行一次设置同步：所有启用的云存储逐个同步，然后广播到局域网。
   * 单个存储失败不影响其它存储，也不抛出到调度器之外。
   */
  private async execute(trigger: SettingsSyncTrigger): Promise<void> {
    if (this.running) return;
    this.running = true;
    const now = this.deps.now?.() ?? new Date();
    let error: string | undefined;

    try {
      const storageIds = await this.deps.listEnabledStorageIds();
      for (const storageId of storageIds) {
        try {
          await this.deps.syncToStorage(storageId);
        } catch (e) {
          error = error ?? (e instanceof Error ? e.message : String(e));
          console.warn(`[settings-sync-scheduler] 同步到 ${storageId} 失败:`, e);
        }
      }
      try {
        await this.deps.broadcastToPeers();
      } catch (e) {
        error = error ?? (e instanceof Error ? e.message : String(e));
        console.warn('[settings-sync-scheduler] 局域网广播失败:', e);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      this.running = false;
      this.status = {
        ...this.status,
        lastResult: {
          trigger,
          ok: !error,
          error,
          at: now.toISOString()
        }
      };
    }
  }
}

/** 用真实实现装配一个调度器实例 */
export function createSettingsSyncScheduler(settings: AppSettingsService): SettingsSyncScheduler {
  return SettingsSyncScheduler.getInstance({
    settings,
    syncToStorage: storageId => syncSettingsToStorage(storageId),
    broadcastToPeers: () => broadcastSettingsToPeers(),
    listEnabledStorageIds: async () => {
      try {
        const configs = await window.electronAPI.cloud.getStorageConfigs();
        return (configs as Array<{ id: string; enabled?: boolean }>)
          .filter(c => c.enabled !== false)
          .map(c => c.id);
      } catch {
        return [];
      }
    }
  });
}
