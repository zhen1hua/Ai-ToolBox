import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { SettingsSyncScheduler } from '@renderer/lib/services/settings-sync-scheduler';

type Storage = { enabled: boolean; intervalMinutes: number };

class FakeSettings {
  constructor(private store: Storage) {}
  async getBooleanValue(key: string, fallback?: boolean): Promise<boolean> {
    if (key.endsWith('.auto.enabled')) return this.store.enabled;
    return fallback ?? false;
  }
  async getNumberValue(key: string, fallback?: number): Promise<number> {
    if (key.endsWith('.auto.intervalMinutes')) return this.store.intervalMinutes;
    return fallback ?? 0;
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
    expect((await tooSmall.scheduler.readSettings()).intervalMinutes).toBeGreaterThanOrEqual(5);

    const tooBig = makeScheduler({ store: { enabled: true, intervalMinutes: 999999 } });
    expect((await tooBig.scheduler.readSettings()).intervalMinutes).toBeLessThanOrEqual(10080);

    const invalid = makeScheduler({ store: { enabled: true, intervalMinutes: Number.NaN } });
    expect((await invalid.scheduler.readSettings()).intervalMinutes).toBeGreaterThan(0);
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
