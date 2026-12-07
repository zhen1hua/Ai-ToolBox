/**
 * 清理临时文件时的「项目新鲜度」判定。
 *
 * 目的：半年没碰过的项目，构建产物清掉基本不影响手上的活；昨天还在跑的项目，
 * 清掉 dist 会让人一会儿打开就发现要重新构建。所以默认勾选要看项目最近有没有动过。
 *
 * 放在 shared 里是为了能被单测覆盖（页面组件里的判定很难测），
 * 同时保证「默认勾选」和「行上解释文案」用的是同一套算法——两处口径一旦不一致，
 * 用户就会看到「说明了没勾，实际却勾了」。
 */

/** 默认阈值：最近 180 天内动过的项目默认不勾选。 */
export const DEFAULT_CLEAN_STALE_DAYS = 180

/**
 * 项目最近一次活动距今多少天（向下取整，不足 1 天算 0）。
 *
 * @param lastActive epoch 秒（扫描器给的 max(项目根 mtime, 最近一次 commit)）
 * @returns 天数；拿不到时间返回 null —— 调用方应据此按「可能还在用」处理
 */
export function cleanTargetAgeDays(
  lastActive: number | null | undefined,
  now: number = Date.now()
): number | null {
  if (typeof lastActive !== 'number' || !Number.isFinite(lastActive) || lastActive <= 0) {
    return null
  }
  return Math.max(0, Math.floor((now - lastActive * 1000) / 86_400_000))
}

/**
 * 这个目标是否「太新、不该默认勾选」。
 *
 * - staleDays <= 0：规则关闭，一律不算新
 * - 时间未知：算新（宁可少清也不要误清，用户手动勾一下即可）
 */
export function isFreshCleanTarget(
  lastActive: number | null | undefined,
  staleDays: number,
  now: number = Date.now()
): boolean {
  if (!staleDays || staleDays <= 0) return false
  const days = cleanTargetAgeDays(lastActive, now)
  if (days === null) return true
  return days < staleDays
}

/**
 * 行上的解释文案。返回空串表示不需要显示（够旧、或规则已关闭）。
 *
 * 文案要同时说清「几天前动过」和「阈值多少」，用户才知道为什么这一条没被默认勾上。
 */
export function cleanFreshHintText(
  lastActive: number | null | undefined,
  staleDays: number,
  now: number = Date.now()
): string {
  if (!staleDays || staleDays <= 0) return ''
  const days = cleanTargetAgeDays(lastActive, now)
  if (days === null) return '无法判断项目最近活动时间，默认未勾选'
  if (days >= staleDays) return ''
  return `项目 ${days} 天前有改动，未满 ${staleDays} 天，默认未勾选`
}
