/**
 * MySQL 同步的自动运行器（阶段 D2，渲染进程）。
 *
 * 只做一件事：按固定节奏调用 mysqlSyncService.runOnce()。
 * 合并、写回、推送全在 MysqlSyncService 里，这里不重复任何同步规则。
 *
 * 之所以放在渲染进程：数据在 IndexedDB，主进程读不到。
 * 节奏固定为 10 分钟，不做成配置项 —— 手动「立即同步」已经能覆盖「改完就想同步」的场景，
 * 再给用户一个频率输入框只是多一个会填错的东西。
 */

import { mysqlSyncService, type MysqlSyncRunOptions, type MysqlSyncRunResult } from './mysql-sync.service'

/** 自动同步间隔：10 分钟。对 SQL 后端来说这个频率足够了 */
export const MYSQL_AUTO_SYNC_INTERVAL_MS = 10 * 60_000
/** 启动后延迟：避开界面刚打开时的读写高峰，也让用户有机会先手动跑一次 */
export const MYSQL_AUTO_SYNC_STARTUP_DELAY_MS = 60_000

export interface MysqlSyncSchedulerStatus {
  /** 配置里是否启用了同步 */
  enabled: boolean
  /** 是否有一轮正在跑 */
  running: boolean
  lastRunAt?: string
  lastResult?: MysqlSyncRunResult
  nextRunAt?: string
}

type StatusListener = () => void

interface SchedulerDeps {
  service?: Pick<typeof mysqlSyncService, 'runOnce'>
  /** 读配置；默认走 preload 的 mysqlSync.getConfig */
  loadConfig?: () => Promise<{ enabled: boolean } | null>
  intervalMs?: number
  startupDelayMs?: number
}

export class MysqlSyncScheduler {
  private readonly deps: Required<Pick<SchedulerDeps, 'intervalMs' | 'startupDelayMs'>> & SchedulerDeps
  private timer: ReturnType<typeof setTimeout> | null = null
  private enabled = false
  private running = false
  /** 是否已经排过第一次；决定用启动延迟还是正常间隔 */
  private everScheduled = false
  private lastRunAt?: string
  private lastResult?: MysqlSyncRunResult
  private nextRunAt?: string
  private readonly listeners = new Set<StatusListener>()

  constructor(deps: SchedulerDeps = {}) {
    this.deps = {
      intervalMs: MYSQL_AUTO_SYNC_INTERVAL_MS,
      startupDelayMs: MYSQL_AUTO_SYNC_STARTUP_DELAY_MS,
      ...deps
    }
  }

  private get service() {
    return this.deps.service || mysqlSyncService
  }

  private async loadConfig(): Promise<{ enabled: boolean } | null> {
    if (this.deps.loadConfig) return this.deps.loadConfig()
    const api = (globalThis as any)?.electronAPI?.mysqlSync
    if (!api?.getConfig) return null
    return api.getConfig()
  }

  getStatus(): MysqlSyncSchedulerStatus {
    return {
      enabled: this.enabled,
      running: this.running,
      lastRunAt: this.lastRunAt,
      lastResult: this.lastResult,
      nextRunAt: this.nextRunAt
    }
  }

  /** 订阅状态变化，返回取消订阅函数 */
  subscribe(listener: StatusListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (error) {
        console.warn('[mysql-sync] 状态订阅回调出错:', error)
      }
    }
  }

  /** 应用启动时调用一次：读配置决定是否排期 */
  async start(): Promise<void> {
    await this.refresh()
  }

  /**
   * 重新读配置并重排定时器。
   * 保存配置、切换开关、清空配置之后都要调一次，否则改了开关要等下次启动才生效。
   */
  async refresh(): Promise<void> {
    const config = await this.loadConfig().catch(() => null)
    const enabled = Boolean(config?.enabled)
    const changed = enabled !== this.enabled
    this.enabled = enabled

    if (!enabled) {
      this.clearTimer()
      this.nextRunAt = undefined
      if (changed) this.notify()
      return
    }

    // 已经在跑就不打断自己排的下一轮
    if (this.timer) {
      if (changed) this.notify()
      return
    }

    // 首次启动等一会儿再跑；运行中改了配置就按正常间隔排
    this.schedule(this.everScheduled ? this.deps.intervalMs : this.deps.startupDelayMs)
    this.everScheduled = true
    this.notify()
  }

  /** 手动「立即同步」：不管定时器，直接跑一轮 */
  async runNow(options: MysqlSyncRunOptions = {}): Promise<MysqlSyncRunResult> {
    return this.run('manual', options)
  }

  private schedule(delayMs: number): void {
    this.clearTimer()
    if (!this.enabled) return

    this.nextRunAt = new Date(Date.now() + delayMs).toISOString()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.run('timer')
    }, delayMs)
    // Node 环境下别让定时器把进程吊住（测试与命令行复用同一份代码）
    const maybeTimer = this.timer as unknown as { unref?: () => void }
    maybeTimer?.unref?.()
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async run(reason: 'manual' | 'timer', options: MysqlSyncRunOptions = {}): Promise<MysqlSyncRunResult> {
    if (this.running) {
      return {
        success: false,
        error: '同步正在进行中',
        errorCode: 'busy',
        pulled: 0,
        pushed: 0,
        appliedLocal: false
      }
    }

    this.running = true
    this.notify()
    let result: MysqlSyncRunResult
    try {
      result = await this.service.runOnce(options)
    } catch (error) {
      // runOnce 自己会兜异常，这里防的是注入的实现抛错：不能让一次失败把定时器断掉
      result = {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        errorCode: 'unknown',
        pulled: 0,
        pushed: 0,
        appliedLocal: false
      }
    } finally {
      this.running = false
    }

    this.lastRunAt = new Date().toISOString()
    this.lastResult = result

    // 定时轮次跑完继续排下一轮；手动轮次不改变已有排期
    if (reason === 'timer') {
      this.schedule(this.deps.intervalMs)
    }
    this.notify()
    return result
  }

  /** 应用退出或清空配置时停掉 */
  stop(): void {
    this.clearTimer()
    this.enabled = false
    this.nextRunAt = undefined
    this.notify()
  }
}

export const mysqlSyncScheduler = new MysqlSyncScheduler()
