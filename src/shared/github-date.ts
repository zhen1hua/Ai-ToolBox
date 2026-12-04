/**
 * GitHub 时间字段解析
 *
 * GitHub API（pushed_at / updated_at / created_at）与网页回退解析出的时间，
 * 统一在这里归一：有效值转 Date，缺失/非法值一律 null，
 * 避免把 Invalid Date 写进 IndexedDB（会影响排序与格式化）。
 */

/** 把 GitHub 时间字段解析成 Date；无法解析时返回 null。 */
export function parseGithubDate(value: unknown): Date | null {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  const date = new Date(value as string | Date);
  return Number.isNaN(date.getTime()) ? null : date;
}
