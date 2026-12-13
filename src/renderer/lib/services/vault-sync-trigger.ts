/**
 * 「打开密钥库就拉一次」用的即时同步触发器。
 *
 * 后台自动轮是 10 分钟一次（mysql-sync-scheduler），用户打开页面 / 切回窗口时
 * 大概率刚好落后一轮，看到的就是旧列表。这里在页面级事件上补一次即时同步，
 * 并做 30 秒限频 —— 反复切窗口不该反复压 SQL 后端。
 *
 * 两套调度器都叫上：密钥库既可能走 MySQL（用户的主通道），也可能走云盘 / 局域网的
 * 设置同步。没初始化过的调度器会抛错，按「本机没有这条通道」跳过，不影响另一条。
 */

/** 最小触发间隔：30 秒内重复触发直接忽略 */
export const VAULT_SYNC_MIN_INTERVAL_MS = 30_000;

let lastRunAt = 0;
let inflight: Promise<void> | null = null;

export interface RequestVaultSyncOptions {
  /** 跳过限频：解锁后「必须立刻补一轮」的场景用 */
  force?: boolean;
  /** 测试注入当前时间 */
  now?: number;
  /** 测试注入执行体 */
  run?: () => Promise<void>;
}

async function defaultRun(): Promise<void> {
  try {
    const { SettingsSyncScheduler } = await import('./settings-sync-scheduler');
    try {
      SettingsSyncScheduler.getInstance().runNow().catch(() => undefined);
    } catch {
      // 调度器未初始化（未走 main.ts 启动路径）时跳过云 / 局域网通道
    }
  } catch (error) {
    console.warn('[vault-sync] 触发设置同步失败:', error);
  }
  try {
    const { mysqlSyncScheduler } = await import('./mysql-sync-scheduler');
    await mysqlSyncScheduler.runNow();
  } catch (error) {
    console.warn('[vault-sync] 触发 MySQL 同步失败:', error);
  }
}

/**
 * 请求一轮即时同步。返回的 Promise 在同步结束后兑现。
 * 限频命中或已有轮次在跑时直接跳过/复用，不会叠加请求。
 */
export async function requestVaultSync(options: RequestVaultSyncOptions = {}): Promise<void> {
  if (inflight) return inflight;
  const now = options.now ?? Date.now();
  if (!options.force && now - lastRunAt < VAULT_SYNC_MIN_INTERVAL_MS) return;
  lastRunAt = now;
  inflight = (options.run ?? defaultRun)().catch(error => {
    console.warn('[vault-sync] 即时同步失败:', error);
  });
  try {
    await inflight;
  } finally {
    inflight = null;
  }
}

/** 仅测试用：清掉限频状态 */
export function resetVaultSyncThrottleForTest(): void {
  lastRunAt = 0;
  inflight = null;
}
