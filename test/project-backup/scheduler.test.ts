import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ProjectBackupConfigStore } from '../../src/main/project-backup/config'
import { ProjectBackupScheduler, isProjectDue } from '../../src/main/project-backup/scheduler'
import { ProjectBackupService } from '../../src/main/project-backup/service'

let tmp: string
let projA: string
let projB: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pgit-sched-'))
  projA = path.join(tmp, 'proj-a')
  projB = path.join(tmp, 'proj-b')
  fs.mkdirSync(projA)
  fs.mkdirSync(projB)
  fs.writeFileSync(path.join(projA, 'a.txt'), 'hello\n')
  fs.writeFileSync(path.join(projB, 'b.txt'), 'world\n')
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

function makeService(): ProjectBackupService {
  const store = new ProjectBackupConfigStore({ configPath: path.join(tmp, 'config.json') })
  return new ProjectBackupService(store)
}

describe('isProjectDue', () => {
  const base = { mode: 'manual' as const, intervalHours: 6, dailyTime: '12:00' }

  it('manual 模式永远不到点', () => {
    expect(isProjectDue(base, null, Date.now()).due).toBe(false)
  })

  it('interval：从未备份时到点', () => {
    const schedule = { ...base, mode: 'interval' as const }
    // 7 小时前的假时钟：超过 6 小时间隔。
    expect(isProjectDue(schedule, null, 7 * 3600_000).due).toBe(true)
  })

  it('interval：距上次不足间隔时不到点，超过则到点', () => {
    const schedule = { ...base, mode: 'interval' as const, intervalHours: 6 }
    const last = 10 * 3600_000
    expect(isProjectDue(schedule, last, last + 5 * 3600_000).due).toBe(false)
    expect(isProjectDue(schedule, last, last + 6 * 3600_000).due).toBe(true)
  })

  it('daily：时刻未到不到点', () => {
    const schedule = { ...base, mode: 'daily' as const, dailyTime: '23:00' }
    // 2026-12-02 22:00
    const now = new Date(2026, 11, 2, 22, 0).getTime()
    expect(isProjectDue(schedule, null, now).due).toBe(false)
  })

  it('daily：时刻已过且今天没跑过则到点', () => {
    const schedule = { ...base, mode: 'daily' as const, dailyTime: '09:00' }
    const now = new Date(2026, 11, 2, 22, 0).getTime()
    expect(isProjectDue(schedule, null, now).due).toBe(true)
  })

  it('daily：今天已经跑过就不到点（哪怕时刻已过）', () => {
    const schedule = { ...base, mode: 'daily' as const, dailyTime: '09:00' }
    const now = new Date(2026, 11, 2, 22, 0).getTime()
    const ranThisMorning = new Date(2026, 11, 2, 9, 1).getTime()
    expect(isProjectDue(schedule, ranThisMorning, now).due).toBe(false)
  })

  it('daily：昨天跑过今天没跑，到点', () => {
    const schedule = { ...base, mode: 'daily' as const, dailyTime: '09:00' }
    const now = new Date(2026, 11, 2, 9, 30).getTime()
    const yesterday = new Date(2026, 11, 1, 9, 1).getTime()
    expect(isProjectDue(schedule, yesterday, now).due).toBe(true)
  })
})

describe('ProjectBackupScheduler', () => {
  it('tick 时到点项目被备份并记录 lastAutoBackupAt', async () => {
    const service = makeService()
    await service.setBackupRoot(path.join(tmp, 'backup'))
    await service.addProject(projA)
    await service.addProject(projB)
    await service.setSchedule({ mode: 'interval', intervalHours: 6, dailyTime: '12:00' })

    const events: Array<{ projectName: string; ok: boolean }> = []
    const fixedNow = new Date(2026, 11, 2, 10, 0).getTime()
    const scheduler = new ProjectBackupScheduler(service, {
      tickMs: 60_000,
      now: () => fixedNow,
      onAutoBackup: (e) => events.push({ projectName: e.projectName, ok: e.ok })
    })

    await scheduler.tick()

    expect(events).toHaveLength(2)
    expect(events.every((e) => e.ok)).toBe(true)
    const config = await service.getConfig()
    for (const target of config.projects) {
      expect(target.lastAutoBackupAt).toBe(fixedNow)
    }
    // 版本确实写进了备份仓库
    const versions = await service.listVersions(projA)
    expect(versions.length).toBe(1)
  })

  it('没到点的项目不会被备份', async () => {
    const service = makeService()
    await service.setBackupRoot(path.join(tmp, 'backup'))
    await service.addProject(projA)
    await service.setSchedule({ mode: 'interval', intervalHours: 6, dailyTime: '12:00' })

    const fixedNow = 100 * 3600_000
    // 先手动占位：假装 1 小时前刚自动备份过
    await service.markAutoBackupAttempt(projA, fixedNow - 3600_000)

    const events: unknown[] = []
    const scheduler = new ProjectBackupScheduler(service, {
      now: () => fixedNow,
      onAutoBackup: (e) => events.push(e)
    })
    await scheduler.tick()

    expect(events).toHaveLength(0)
    const versions = await service.listVersions(projA).catch(() => [])
    expect(versions.length).toBe(0)
  })

  it('备份失败也算尝试，不会每个心跳反复重试', async () => {
    const service = makeService()
    await service.setBackupRoot(path.join(tmp, 'backup'))
    // 用一个不存在的源项目路径制造失败
    const missing = path.join(tmp, 'missing')
    await service.addProject(missing)
    await service.setSchedule({ mode: 'interval', intervalHours: 6, dailyTime: '12:00' })

    const fixedNow = new Date(2026, 11, 2, 10, 0).getTime()
    const scheduler = new ProjectBackupScheduler(service, { now: () => fixedNow })
    await scheduler.tick()

    const config = await service.getConfig()
    expect(config.projects[0].lastAutoBackupAt).toBe(fixedNow)

    // 同一时刻再 tick：不重复尝试
    const events: Array<{ ok: boolean }> = []
    const scheduler2 = new ProjectBackupScheduler(service, {
      now: () => fixedNow,
      onAutoBackup: (e) => events.push({ ok: e.ok })
    })
    await scheduler2.tick()
    expect(events).toHaveLength(0)
  })

  it('手动模式不产生任何自动备份', async () => {
    const service = makeService()
    await service.setBackupRoot(path.join(tmp, 'backup'))
    await service.addProject(projA)
    await service.setSchedule({ mode: 'manual', intervalHours: 6, dailyTime: '12:00' })

    const events: unknown[] = []
    const scheduler = new ProjectBackupScheduler(service, {
      now: () => Date.now(),
      onAutoBackup: (e) => events.push(e)
    })
    await scheduler.tick()
    expect(events).toHaveLength(0)
  })
})
