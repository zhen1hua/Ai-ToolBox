import { describe, it, expect } from 'vitest'
import {
  DEFAULT_CLEAN_STALE_DAYS,
  cleanTargetAgeDays,
  isFreshCleanTarget,
  cleanFreshHintText,
} from '../../src/shared/clean-freshness'

/** 固定「现在」，避免用例随运行时间漂移 */
const NOW = Date.UTC(2026, 11, 7, 0, 0, 0) // 2026-12-07T00:00:00Z
const DAY = 86_400_000
/** 把「几天前」换算成扫描器给的 epoch 秒 */
const daysAgo = (days: number): number => Math.round((NOW - days * DAY) / 1000)

describe('项目新鲜度：天数换算', () => {
  it('按整天向下取整', () => {
    expect(cleanTargetAgeDays(daysAgo(0), NOW)).toBe(0)
    expect(cleanTargetAgeDays(daysAgo(12), NOW)).toBe(12)
    expect(cleanTargetAgeDays(NOW / 1000 - 0.9 * 24 * 3600, NOW)).toBe(0)
  })

  it('时间缺失或非法时返回 null（调用方据此走保守分支）', () => {
    expect(cleanTargetAgeDays(undefined, NOW)).toBeNull()
    expect(cleanTargetAgeDays(null, NOW)).toBeNull()
    expect(cleanTargetAgeDays(0, NOW)).toBeNull()
    expect(cleanTargetAgeDays(-1, NOW)).toBeNull()
    expect(cleanTargetAgeDays(Number.NaN, NOW)).toBeNull()
  })

  it('时间戳在未来（系统时钟回拨）不会算出负数', () => {
    expect(cleanTargetAgeDays(daysAgo(-5), NOW)).toBe(0)
  })
})

describe('项目新鲜度：默认勾选判定', () => {
  it('阈值边界：满 180 天的不算新，179 天算新', () => {
    expect(isFreshCleanTarget(daysAgo(180), 180, NOW)).toBe(false)
    expect(isFreshCleanTarget(daysAgo(179), 180, NOW)).toBe(true)
  })

  it('阈值 0 时规则关闭，再新的项目也不算新', () => {
    expect(isFreshCleanTarget(daysAgo(0), 0, NOW)).toBe(false)
    expect(isFreshCleanTarget(undefined, 0, NOW)).toBe(false)
  })

  it('时间未知按「可能还在用」处理：算新，不默认勾选', () => {
    expect(isFreshCleanTarget(undefined, 180, NOW)).toBe(true)
    expect(isFreshCleanTarget(0, 180, NOW)).toBe(true)
  })

  it('默认阈值是 180 天', () => {
    expect(DEFAULT_CLEAN_STALE_DAYS).toBe(180)
  })
})

describe('项目新鲜度：行上解释文案', () => {
  it('不够旧时同时说清「几天前」和「阈值」', () => {
    const text = cleanFreshHintText(daysAgo(12), 180, NOW)
    expect(text).toContain('12 天前')
    expect(text).toContain('180 天')
    expect(text).toContain('默认未勾选')
  })

  it('够旧时不显示任何提示', () => {
    expect(cleanFreshHintText(daysAgo(200), 180, NOW)).toBe('')
  })

  it('规则关闭时不显示提示', () => {
    expect(cleanFreshHintText(daysAgo(1), 0, NOW)).toBe('')
  })

  it('时间未知时给出可理解的解释', () => {
    expect(cleanFreshHintText(undefined, 180, NOW)).toContain('无法判断')
  })
})
