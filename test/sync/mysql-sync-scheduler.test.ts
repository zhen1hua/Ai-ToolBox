// @vitest-environment node

/**
 * MySQL 同步自动运行器（阶段 D2）。
 *
 * 这里只关心「什么时候跑」，不重复验证合并逻辑（那在 mysql-sync-service 里）。
 * 重点：
 * - 配置未启用时一条都不跑
 * - 启用后先等启动延迟，再按间隔循环
 * - 一轮没跑完时再来一次直接返回 busy，不并发写库
 * - 一轮失败不能把定时器断掉
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MysqlSyncScheduler } from '../../src/renderer/lib/services/mysql-sync-scheduler'

const STARTUP_DELAY = 100
const INTERVAL = 1000

function successResult(pushed = 1) {
  return { success: true, pulled: 0, pushed, appliedLocal: false }
}

function createScheduler(options: {
  enabled?: boolean
  runOnce?: () => Promise<any>
  loadConfig?: () => Promise<{ enabled: boolean } | null>
} = {}) {
  const runOnce = vi.fn(options.runOnce || (async () => successResult()))
  const loadConfig = vi.fn(options.loadConfig || (async () => ({ enabled: options.enabled ?? true })))
  const scheduler = new MysqlSyncScheduler({
    service: { runOnce } as any,
    loadConfig,
    intervalMs: INTERVAL,
    startupDelayMs: STARTUP_DELAY
  })
  return { scheduler, runOnce, loadConfig }
}

describe('MysqlSyncScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('配置未启用时既不排期也不运行', async () => {
    const { scheduler, runOnce } = createScheduler({ enabled: false })

    await scheduler.start()
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY + INTERVAL * 3)

    expect(runOnce).not.toHaveBeenCalled()
    expect(scheduler.getStatus()).toMatchObject({ enabled: false, running: false })
    expect(scheduler.getStatus().nextRunAt).toBeUndefined()
  })

  it('启用后先按启动延迟跑一次，再按间隔继续', async () => {
    const { scheduler, runOnce } = createScheduler()

    await scheduler.start()
    expect(scheduler.getStatus().nextRunAt).toBeTruthy()

    await vi.advanceTimersByTimeAsync(STARTUP_DELAY)
    expect(runOnce).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(INTERVAL)
    expect(runOnce).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(INTERVAL)
    expect(runOnce).toHaveBeenCalledTimes(3)
  })

  it('手动同步立刻执行，并记录时间与结果', async () => {
    const { scheduler, runOnce } = createScheduler()
    const notifications: number[] = []
    scheduler.subscribe(() => notifications.push(runOnce.mock.calls.length))

    const result = await scheduler.runNow()

    expect(runOnce).toHaveBeenCalledTimes(1)
    expect(result.success).toBe(true)
    expect(scheduler.getStatus().lastRunAt).toBeTruthy()
    expect(scheduler.getStatus().lastResult).toMatchObject({ pushed: 1 })
    expect(notifications.length).toBeGreaterThan(0)
  })

  it('关掉配置后定时器停止，不再继续跑', async () => {
    const { scheduler, runOnce, loadConfig } = createScheduler()

    await scheduler.start()
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY)
    expect(runOnce).toHaveBeenCalledTimes(1)

    loadConfig.mockResolvedValue({ enabled: false })
    await scheduler.refresh()
    await vi.advanceTimersByTimeAsync(INTERVAL * 3)

    expect(runOnce).toHaveBeenCalledTimes(1)
    expect(scheduler.getStatus().enabled).toBe(false)
  })

  it('重新启用后又会排期', async () => {
    const { scheduler, runOnce, loadConfig } = createScheduler({ enabled: false })

    await scheduler.start()
    expect(runOnce).not.toHaveBeenCalled()

    loadConfig.mockResolvedValue({ enabled: true })
    await scheduler.refresh()
    await vi.advanceTimersByTimeAsync(INTERVAL)

    expect(runOnce).toHaveBeenCalledTimes(1)
  })

  it('一轮没跑完时再来一次直接返回 busy，不并发', async () => {
    let finish: ((value: any) => void) | null = null
    const { scheduler } = createScheduler({
      runOnce: () => new Promise((resolve) => {
        finish = resolve
      })
    })

    const first = scheduler.runNow()
    const second = await scheduler.runNow()

    expect(second.success).toBe(false)
    expect(second.errorCode).toBe('busy')
    expect(scheduler.getStatus().running).toBe(true)

    finish?.(successResult())
    await first
    expect(scheduler.getStatus().running).toBe(false)
  })

  it('一轮抛错不会把定时器断掉', async () => {
    const { scheduler, runOnce } = createScheduler({
      runOnce: async () => {
        throw new Error('boom')
      }
    })

    await scheduler.start()
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY)

    expect(scheduler.getStatus().lastResult).toMatchObject({ success: false, errorCode: 'unknown' })
    expect(scheduler.getStatus().running).toBe(false)

    await vi.advanceTimersByTimeAsync(INTERVAL)
    expect(runOnce).toHaveBeenCalledTimes(2)
  })

  it('读不到配置（无 IPC）时按未启用处理', async () => {
    const { scheduler, runOnce } = createScheduler({
      loadConfig: async () => null
    })

    await scheduler.start()
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY + INTERVAL)

    expect(runOnce).not.toHaveBeenCalled()
    expect(scheduler.getStatus().enabled).toBe(false)
  })

  it('stop() 后不再运行', async () => {
    const { scheduler, runOnce } = createScheduler()

    await scheduler.start()
    scheduler.stop()
    await vi.advanceTimersByTimeAsync(STARTUP_DELAY + INTERVAL * 2)

    expect(runOnce).not.toHaveBeenCalled()
  })
})
