import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  SettingsSyncScheduler,
  SETTINGS_SYNC_ENABLED_SETTING_KEY,
  SETTINGS_SYNC_INTERVAL_SETTING_KEY,
  DEFAULT_SETTINGS_SYNC_INTERVAL_MINUTES,
  MIN_SETTINGS_SYNC_INTERVAL_MINUTES,
  MAX_SETTINGS_SYNC_INTERVAL_MINUTES
} from '@renderer/lib/services/settings-sync-scheduler';

type Storage = { enabled: boolean; intervalMinutes: number };

class FakeSettings {
  constructor(private store: Storage) {}
  async getBooleanValue(key: string, fallback?: boolean): Promise<boolean> {
    if (key === SETTINGS_SYNC_ENABLED_SETTING_KEY) return this.store.enabled;
    return fallback ?? false;
  }
  async getNumberValue(key: string, fallback?: number): Promise<number> {
    if (key === SETTINGS_SYNC_INTERVAL_SETTING_KEY) return this.store.intervalMinutes;
    return fallback ?? 0;
  }
  async setBooleanValue(key: string, value: boolean): Promise<void> {
    if (key === SETTINGS_SYNC_ENABLED_SETTING_KEY) this.store.enabled = value;
  }
  async setNumberValue(key: string, value: number): Promise<void> {
    if (key === SETTINGS_SYNC_INTERVAL_SETTING_KEY) this.store.intervalMinutes = value;
  }
}

function makeScheduler(overrides: {
  store?: Storage;
  syncToStorage?: (id: string) => Promise<unknown>;
  broadcastToPeers?: () => Promise<{ ok: boolean; detail: string }>;
  listEnabledStorageIds?: () => Promise<string[]>;
} = {}) {
  const synced: string[] = [];
  const broadcasts: number[] = [];

  const scheduler = new SettingsSyncScheduler({
    settings: new FakeSettings(overrides.store ?? { enabled: true, intervalMinutes: 360 }) as never,
    syncToStorage: overrides.syncToStorage ?? (async (id: string) => {
      synced.push(id);
      return {};
    }),
    broadcastToPeers: overrides.broadcastToPeers ?? (async () => {
      broadcasts.push(1);
      return { ok: true, detail: 'ok' };
    }),
    listEnabledStorageIds: overrides.listEnabledStorageIds ?? (async () => ['s1', 's2']),
    now: () => new Date('2026-12-03T00:00:00.000Z')
  });

  return { scheduler, synced, broadcasts };
}

describe('设置同步自动调度', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('读取开关与间隔', async () => {
    const { scheduler } = makeScheduler({ store: { enabled: true, intervalMinutes: 60 } });
    const settings = await scheduler.readSettings();
    expect(settings.enabled).toBe(true);
    expect(settings.intervalMinutes).toBe(60);
  });

  it('间隔被归一化到合法范围', async () => {
    const tooSmall = makeScheduler({ store: { enabled: true, intervalMinutes: 1 } });
    expect((await tooSmall.scheduler.readSettings()).intervalMinutes).toBeGreaterThanOrEqual(MIN_SETTINGS_SYNC_INTERVAL_MINUTES);

    const tooBig = makeScheduler({ store: { enabled: true, intervalMinutes: 999999 } });
    expect((await tooBig.scheduler.readSettings()).intervalMinutes).toBeLessThanOrEqual(MAX_SETTINGS_SYNC_INTERVAL_MINUTES);

    const invalid = makeScheduler({ store: { enabled: true, intervalMinutes: Number.NaN } });
    expect((await invalid.scheduler.readSettings()).intervalMinutes).toBe(DEFAULT_SETTINGS_SYNC_INTERVAL_MINUTES);
  });

  it('手动执行会同步所有启用的存储并广播', async () => {
    const { scheduler, synced, broadcasts } = makeScheduler();
    await scheduler.runNow('manual');
    expect(synced).toEqual(['s1', 's2']);
    expect(broadcasts).toHaveLength(1);
    expect(scheduler.getStatus().lastResult?.ok).toBe(true);
  });

  it('单个存储失败不影响其它存储，错误被记录', async () => {
    const { scheduler, synced } = makeScheduler({
      syncToStorage: async (id: string) => {
        if (id === 's1') throw new Error('s1 挂了');
        synced.push(id);
        return {};
      }
    });
    await scheduler.runNow('manual');
    expect(synced).toEqual(['s2']);
    expect(scheduler.getStatus().lastResult?.ok).toBe(false);
    expect(scheduler.getStatus().lastResult?.error).toContain('s1 挂了');
  });

  it('广播失败不影响已完成的云同步', async () => {
    const { scheduler, synced } = makeScheduler({
      broadcastToPeers: async () => {
        throw new Error('广播失败');
      }
    });
    await scheduler.runNow('manual');
    expect(synced).toEqual(['s1', 's2']);
    expect(scheduler.getStatus().lastResult?.ok).toBe(false);
  });

  it('启动后按间隔自动执行', async () => {
    const { scheduler, synced } = makeScheduler({
      store: { enabled: true, intervalMinutes: 5 }
    });
    await scheduler.start();
    // 启动后错开 3 秒跑第一次
    await vi.advanceTimersByTimeAsync(3000);
    expect(synced).toEqual(['s1', 's2']);
    synced.length = 0;

    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(synced).toEqual(['s1', 's2']);
  });

  it('关闭开关时不会调度', async () => {
    const { scheduler, synced } = makeScheduler({
      store: { enabled: false, intervalMinutes: 5 }
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(synced).toEqual([]);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(synced).toEqual([]);
  });

  it('停止后不再触发', async () => {
    const { scheduler, synced } = makeScheduler({
      store: { enabled: true, intervalMinutes: 5 }
    });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(3000);
    synced.length = 0;
    scheduler.stop();

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(synced).toEqual([]);
  });

  it('写入开关会落盘并重新排期', async () => {
    const store: Storage = { enabled: false, intervalMinutes: 15 };
    const { scheduler, synced } = makeScheduler({ store });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(synced).toEqual([]);

    await scheduler.setEnabled(true);
    expect(store.enabled).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(synced).toEqual(['s1', 's2']);
  });

  it('关闭开关会停止调度', async () => {
    const store: Storage = { enabled: true, intervalMinutes: 5 };
    const { scheduler, synced } = makeScheduler({ store });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(3000);
    synced.length = 0;

    await scheduler.setEnabled(false);
    expect(store.enabled).toBe(false);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(synced).toEqual([]);
  });

  it('写入间隔会落盘并按新间隔重排', async () => {
    const store: Storage = { enabled: true, intervalMinutes: 60 };
    const { scheduler, synced } = makeScheduler({ store });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(3000);
    synced.length = 0;

    await scheduler.setIntervalMinutes(5);
    expect(store.intervalMinutes).toBe(5);
    expect(scheduler.getStatus().intervalMinutes).toBe(5);

    // 新间隔 5 分钟后应触发一次
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(synced).toEqual(['s1', 's2']);
  });

  it('写入越界间隔会被归一化后落盘', async () => {
    const store: Storage = { enabled: true, intervalMinutes: 15 };
    const { scheduler } = makeScheduler({ store });
    await scheduler.setIntervalMinutes(1);
    expect(store.intervalMinutes).toBe(MIN_SETTINGS_SYNC_INTERVAL_MINUTES);

    await scheduler.setIntervalMinutes(99999);
    expect(store.intervalMinutes).toBe(MAX_SETTINGS_SYNC_INTERVAL_MINUTES);
  });

  it('设置同步的间隔与自动备份的间隔互不影响', async () => {
    // 两者用不同的设置项 key，调度器只读设置同步自己的
    const store: Storage = { enabled: true, intervalMinutes: 15 };
    const { scheduler } = makeScheduler({ store });
    const read = await scheduler.readSettings();
    expect(read.intervalMinutes).toBe(15);
    expect(SETTINGS_SYNC_INTERVAL_SETTING_KEY).not.toContain('backup');
    expect(SETTINGS_SYNC_ENABLED_SETTING_KEY).not.toContain('backup');
  });

  it('执行中的重复调用被跳过（防重入）', async () => {
    let running = 0;
    let maxConcurrent = 0;
    let release: (() => void) | null = null;
    const gate = new Promise<void>(resolve => { release = resolve; });

    const { scheduler } = makeScheduler({
      syncToStorage: async () => {
        running += 1;
        maxConcurrent = Math.max(maxConcurrent, running);
        await gate;
        running -= 1;
        return {};
      }
    });

    const first = scheduler.runNow('manual');
    const second = scheduler.runNow('manual');
    // 第二次调用应当直接返回，不进入同步流程
    await Promise.resolve();
    expect(maxConcurrent).toBe(1);

    release!();
    await Promise.all([first, second]);
    expect(maxConcurrent).toBe(1);
  });
});
