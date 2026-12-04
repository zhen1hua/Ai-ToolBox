/**
 * 项目定时备份调度器。
 *
 * 主进程里一个轻量 setInterval（默认每分钟对表）：每次 tick 读配置，
 * 按 schedule（interval 每 N 小时 / daily 每天某时刻）算出「该备份」的
 * 启用项目，逐个排队执行；用 lastAutoBackupAt（存配置）做幂等，
 * 手动备份不占用自动节奏。
 */

import type { ProjectBackupService } from './service'

export interface SchedulerOptions {
  /** 心跳间隔（毫秒），默认 60_000；测试可调小。 */
  tickMs?: number
  /** 时钟源，测试注入假时钟。 */
  now?: () => number
  /** 每次自动备份完成后的回调（含失败），UI 通知/日志用。 */
  onAutoBackup?: (event: { projectPath: string; projectName: string; ok: boolean; detail: string }) => void
}

interface DueDecision {
  due: boolean
  reason: string
}

/** 按 schedule 判断项目现在是否该备份。 */
export function isProjectDue(schedule: {
  mode: 'manual' | 'interval' | 'daily'
  intervalHours: number
  dailyTime: string
}, lastAutoBackupAt: number | null, now: number): DueDecision {
  if (schedule.mode === 'manual') {
    return { due: false, reason: '手动模式' }
  }
  if (schedule.mode === 'interval') {
    const intervalMs = Math.max(1, schedule.intervalHours) * 3600_000
    const last = lastAutoBackupAt ?? 0
    return {
      due: now - last >= intervalMs,
      reason: last === 0 ? '从未自动备份' : `距上次 ${Math.round((now - last) / 60000)} 分钟`
    }
  }
  // daily：每天 dailyTime 后第一次 tick 执行；用「上次自动备份的本地日期」做幂等。
  const [h, m] = schedule.dailyTime.split(':').map(Number)
  const d = new Date(now)
  const minutesNow = d.getHours() * 60 + d.getMinutes()
  const minutesTarget = (Number.isFinite(h) ? h : 12) * 60 + (Number.isFinite(m) ? m : 0)
  if (minutesNow < minutesTarget) {
    return { due: false, reason: '未到当天时刻' }
  }
  const last = lastAutoBackupAt ?? 0
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const lastDate = last > 0
    ? (() => {
        const ld = new Date(last)
        return `${ld.getFullYear()}-${String(ld.getMonth() + 1).padStart(2, '0')}-${String(ld.getDate()).padStart(2, '0')}`
      })()
    : null
  if (lastDate === today) {
    return { due: false, reason: '今天已跑过' }
  }
  return { due: true, reason: lastDate === null ? '从未自动备份' : '今天还没跑' }
}

export class ProjectBackupScheduler {
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private readonly tickMs: number
  private readonly nowFn: () => number
  private readonly onAutoBackup?: SchedulerOptions['onAutoBackup']

  constructor(
    private readonly service: ProjectBackupService,
    options: SchedulerOptions = {}
  ) {
    this.tickMs = options.tickMs ?? 60_000
    this.nowFn = options.now ?? Date.now
    this.onAutoBackup = options.onAutoBackup
  }

  start(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      void this.tick()
    }, this.tickMs)
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  get isRunning(): boolean {
    return this.timer !== null
  }

  /** 一个心跳：算出到点项目并逐个执行。 */
  async tick(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      const config = await this.service.getConfig()
      const now = this.nowFn()
      for (const target of config.projects) {
        if (!target.enabled) continue
        const decision = isProjectDue(config.schedule, target.lastAutoBackupAt ?? null, now)
        if (!decision.due) continue
        // 定时备份只跟进「已经手动备份过至少一次」的项目：
        // 没有备份历史的项目连去向都没验证过，自动跑容易在用户不知情时建出远端仓库。
        const hasHistory = await this.service.hasBackupHistory(target.path).catch(() => false)
        if (!hasHistory) {
          this.onAutoBackup?.({
            projectPath: target.path,
            projectName: target.name,
            ok: false,
            detail: '还没有手动备份过，定时备份跳过'
          })
          continue
        }
        // 先占位再跑，避免同一次 tick 内重复排队；失败也算「已尝试」，防止每分钟重试打爆。
        await this.service.markAutoBackupAttempt(target.path, now)
        try {
          // pushWhenSkipped: false —— 没有变更就不提交、不推送，远端不产生空动作。
          const outcome = await this.service.backupNow(target.path, undefined, { pushWhenSkipped: false })
          const detail = outcome.status === 'committed'
            ? `已提交：${outcome.message ?? ''}`
            : '源码没有变更，跳过（未提交、未推送）'
          this.onAutoBackup?.({ projectPath: target.path, projectName: target.name, ok: true, detail })
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          this.onAutoBackup?.({ projectPath: target.path, projectName: target.name, ok: false, detail })
        }
      }
    } catch {
      // 配置读取失败等：静默等下一个心跳。
    } finally {
      this.running = false
    }
  }
}
