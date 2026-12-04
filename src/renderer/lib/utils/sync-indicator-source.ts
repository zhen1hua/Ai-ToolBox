/**
 * 左下角状态栏该显示哪一路同步。
 *
 * 应用里其实有两套互不相干的同步：云端存储（GitHub Gist / WebDAV / iCloud）
 * 和 MySQL 直连。之前状态栏只认云端那一套，于是只开了 MySQL 的用户会看到
 * 「未开启同步」，明明在同步却像是关着的。
 *
 * 这里只做一件事：把两路状态折算成严重度，挑出该显示的那一路。
 * 具体文案仍由组件按各自的语言资源拼，判断逻辑保持纯函数以便单测。
 */

import type { DataSyncStatusKind } from './data-sync-status';

/** MySQL 同步没有「本地有未推送改动」的概念，只有没启用、没跑过、在跑、成了、挂了 */
export type MysqlSyncIndicatorKind = 'off' | 'waiting' | 'running' | 'error' | 'synced';

export interface MysqlSyncIndicatorInput {
    /** 配置里是否启用（主进程保存的开关） */
    enabled: boolean;
    /** 是否有一轮正在跑 */
    running?: boolean;
    lastResult?: { success?: boolean; errorCode?: string };
    lastRunAt?: string;
}

export function resolveMysqlSyncIndicatorKind(input: MysqlSyncIndicatorInput): MysqlSyncIndicatorKind {
    if (!input.enabled) return 'off';
    // 在跑优先：这时上一轮的结果已经不说明当前状况了
    if (input.running) return 'running';

    const result = input.lastResult;
    if (result && result.success === false) {
        // busy 不是失败：说明另有一轮正在跑，下一次会自己接上
        return result.errorCode === 'busy' ? 'running' : 'error';
    }
    if (result?.success) return 'synced';
    return 'waiting';
}

/**
 * 严重度：需要用户处理的排在前面，其次是进行中，最后才是正常。
 * 只有「有东西可以说」的状态才大于 0；两路都是 0 时状态栏才回到「未开启同步」。
 */
const CLOUD_SEVERITY: Record<DataSyncStatusKind, number> = {
    error: 5,
    conflict: 4,
    restorePaused: 4,
    retryScheduled: 4,
    syncing: 3,
    pending: 2,
    current: 1,
    ready: 1,
    paused: 1,
    notConfigured: 0,
};

const MYSQL_SEVERITY: Record<MysqlSyncIndicatorKind, number> = {
    error: 5,
    running: 3,
    waiting: 2,
    synced: 1,
    off: 0,
};

export type SyncIndicatorSource = 'cloud' | 'mysql' | 'none';

export interface SyncIndicatorSelection {
    source: SyncIndicatorSource;
    severity: number;
}

export function pickSyncIndicatorSource(
    cloud: { kind: DataSyncStatusKind; lastSyncAt?: string },
    mysql: { kind: MysqlSyncIndicatorKind; lastRunAt?: string },
): SyncIndicatorSelection {
    const cloudScore = CLOUD_SEVERITY[cloud.kind] ?? 0;
    const mysqlScore = MYSQL_SEVERITY[mysql.kind] ?? 0;

    if (cloudScore === 0 && mysqlScore === 0) return { source: 'none', severity: 0 };
    if (mysqlScore > cloudScore) return { source: 'mysql', severity: mysqlScore };
    if (cloudScore > mysqlScore) return { source: 'cloud', severity: cloudScore };

    // 同分时取最近真的跑过的那一路；都没跑过（或时间一样）就保持云端优先，
    // 这样只用云端的用户看到的和加 MySQL 之前完全一致。
    const cloudAt = Date.parse(cloud.lastSyncAt || '') || 0;
    const mysqlAt = Date.parse(mysql.lastRunAt || '') || 0;
    if (mysqlAt > cloudAt) return { source: 'mysql', severity: mysqlScore };
    return { source: 'cloud', severity: cloudScore };
}
