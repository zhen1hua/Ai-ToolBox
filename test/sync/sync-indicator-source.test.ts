import { describe, expect, it } from 'vitest'
import {
  pickSyncIndicatorSource,
  resolveMysqlSyncIndicatorKind
} from '../../src/renderer/lib/utils/sync-indicator-source'

/**
 * 左下角状态栏以前只认云端存储，只开 MySQL 同步的用户会看到「未开启同步」，
 * 明明在同步却像关着的。这里锁住两路的折算规则。
 */
describe('MySQL 这一路的状态折算', () => {
  it('没启用就是 off，哪怕上一轮还留着结果', () => {
    expect(resolveMysqlSyncIndicatorKind({
      enabled: false,
      lastResult: { success: true },
      lastRunAt: '2026-12-02T09:00:00.000Z'
    })).toBe('off')
  })

  it('正在跑优先于上一轮的结果', () => {
    expect(resolveMysqlSyncIndicatorKind({
      enabled: true,
      running: true,
      lastResult: { success: false, errorCode: 'network' }
    })).toBe('running')
  })

  it('上一轮失败就是 error', () => {
    expect(resolveMysqlSyncIndicatorKind({
      enabled: true,
      lastResult: { success: false, errorCode: 'safety-blocked' }
    })).toBe('error')
  })

  it('busy 不算失败：说明另有一轮在跑，下一次会自己接上', () => {
    expect(resolveMysqlSyncIndicatorKind({
      enabled: true,
      lastResult: { success: false, errorCode: 'busy' }
    })).toBe('running')
  })

  it('成功过是 synced，还没跑过是 waiting', () => {
    expect(resolveMysqlSyncIndicatorKind({ enabled: true, lastResult: { success: true } })).toBe('synced')
    expect(resolveMysqlSyncIndicatorKind({ enabled: true })).toBe('waiting')
  })
})

describe('状态栏该显示哪一路', () => {
  it('两路都没开才是 none（这时才该显示「未开启同步」）', () => {
    expect(pickSyncIndicatorSource(
      { kind: 'notConfigured' },
      { kind: 'off' }
    )).toEqual({ source: 'none', severity: 0 })
  })

  it('只开了 MySQL 就显示 MySQL，不再被云端的 notConfigured 顶掉', () => {
    expect(pickSyncIndicatorSource(
      { kind: 'notConfigured' },
      { kind: 'synced', lastRunAt: '2026-12-02T09:00:00.000Z' }
    ).source).toBe('mysql')
  })

  it('云端出错优先于 MySQL 正常：需要用户处理的排在前面', () => {
    expect(pickSyncIndicatorSource(
      { kind: 'error' },
      { kind: 'synced', lastRunAt: '2026-12-02T09:00:00.000Z' }
    ).source).toBe('cloud')
  })

  it('MySQL 出错同样能抢到显示位，不被云端「同步正常」遮住', () => {
    expect(pickSyncIndicatorSource(
      { kind: 'current', lastSyncAt: '2026-12-02T09:10:00.000Z' },
      { kind: 'error' }
    ).source).toBe('mysql')
  })

  it('都在正常同步时显示最近跑过的那一路', () => {
    expect(pickSyncIndicatorSource(
      { kind: 'current', lastSyncAt: '2026-12-02T08:00:00.000Z' },
      { kind: 'synced', lastRunAt: '2026-12-02T09:00:00.000Z' }
    ).source).toBe('mysql')

    expect(pickSyncIndicatorSource(
      { kind: 'current', lastSyncAt: '2026-12-02T10:00:00.000Z' },
      { kind: 'synced', lastRunAt: '2026-12-02T09:00:00.000Z' }
    ).source).toBe('cloud')
  })

  it('同分又没有时间信息时保持云端优先，和加 MySQL 之前一致', () => {
    expect(pickSyncIndicatorSource(
      { kind: 'current' },
      { kind: 'synced' }
    ).source).toBe('cloud')
  })
})
