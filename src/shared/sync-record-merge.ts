/**
 * 同步数据在「写回本机」前的业务唯一键归并。
 *
 * 背景：有些表的身份是 uuid，但同一个业务对象在另一把业务唯一键上必须唯一
 * （典型：ai_configs.configId 在 IndexedDB 里是 unique 索引）。
 * 两台机器各自从同一份备份导入、或先后手工建过同一条配置时，会出现
 * 「同一个 configId 挂着两个不同 uuid」的副本：按 uuid 认定是两条记录，
 * 合并后原样写回就会撞唯一索引，整轮同步直接回滚——连无关的提示词也写不进去。
 *
 * 这里把这类副本当作「同一条业务对象的两个版本」，只保留更新时间较新的那份，
 * 让同步能继续，而不是让一条重复配置拖垮整轮。
 */

/** 记录里能用来判断先后顺序的时间字段，按优先级排列 */
const TIMESTAMP_FIELDS = ['updatedAt', 'deletedAt', 'createdAt'];

/** 把各种时间表示统一成毫秒数；取不到时返回 0（视为最旧） */
export function recordTimestamp(record: unknown): number {
  if (!record || typeof record !== 'object') return 0;
  for (const field of TIMESTAMP_FIELDS) {
    const value = (record as Record<string, unknown>)[field];
    if (value === undefined || value === null || value === '') continue;
    if (value instanceof Date) {
      const time = value.getTime();
      if (Number.isFinite(time)) return time;
      continue;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) return value;
      continue;
    }
    if (typeof value === 'string') {
      const time = Date.parse(value);
      if (Number.isFinite(time)) return time;
    }
  }
  return 0;
}

export interface DedupeResult<T> {
  /** 每个业务键只剩一条（时间最新的那条） */
  records: T[]
  /** 被合并掉的旧副本，调用方用于日志或提示 */
  dropped: T[]
}

/**
 * 按业务唯一键归并记录。
 *
 * 键为空的记录原样保留（IndexedDB 的 unique 索引允许多个 undefined，
 * 不构成冲突，也不该被丢弃）。
 */
export function dedupeRecordsByBusinessKey<T>(records: readonly T[], field: string): DedupeResult<T> {
  const kept = new Map<string, number>()
  const result: T[] = []
  const dropped: T[] = []

  for (const record of records || []) {
    const raw = record && typeof record === 'object' ? (record as Record<string, unknown>)[field] : undefined;
    if (raw === undefined || raw === null || raw === '') {
      result.push(record)
      continue
    }

    const key = String(raw)
    const index = kept.get(key)
    if (index === undefined) {
      kept.set(key, result.length)
      result.push(record)
      continue
    }

    const existing = result[index]
    if (recordTimestamp(record) > recordTimestamp(existing)) {
      result[index] = record
      dropped.push(existing)
    } else {
      dropped.push(record)
    }
  }

  return { records: result, dropped }
}
