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

/** 加入备份并立刻确认备份名（首次备份前必须起名）。 */
async function addNamed(svc: ProjectBackupService, projectPath: string): Promise<void> {
  await svc.addProject(projectPath)
  await svc.renameProject(projectPath, path.basename(projectPath))
}

function makeService(): ProjectBackupService {
  const store = new ProjectBackupConfigStore({ configPath: path.join(tmp, 'config.json') })
  // internalRoot 指向临时目录：备份目录留空时仓库落这里，测试不碰真实家目录。
  return new ProjectBackupService(store, undefined, { internalRoot: path.join(tmp, 'internal'), pushRetryBaseDelayMs: 1 })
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
    await addNamed(service, projA)
    await addNamed(service, projB)
    // 定时备份只跟进「已手动备份过」的项目，先各备一次建立历史。
    await service.backupNow(projA)
    await service.backupNow(projB)
    fs.writeFileSync(path.join(projA, 'a.txt'), 'hello again\n')
    fs.writeFileSync(path.join(projB, 'b.txt'), 'world again\n')
    await service.setSchedule({ mode: 'interval', intervalHours: 6, dailyTime: '12:00' })

    const events: { projectName: string; ok: boolean }[] = []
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
    // 手动那次 + 自动这次
    const versions = await service.listVersions(projA)
    expect(versions.length).toBe(2)
  })

  it('从没手动备份过的项目不参与定时备份（不标记、不建仓库）', async () => {
    const service = makeService()
    await service.setBackupRoot(path.join(tmp, 'backup'))
    await addNamed(service, projA)
    await service.setSchedule({ mode: 'interval', intervalHours: 6, dailyTime: '12:00' })

    const fixedNow = new Date(2026, 11, 2, 10, 0).getTime()
    const events: { ok: boolean; detail: string }[] = []
    const scheduler = new ProjectBackupScheduler(service, {
      now: () => fixedNow,
      onAutoBackup: (e) => events.push({ ok: e.ok, detail: e.detail })
    })
    await scheduler.tick()

    expect(events).toHaveLength(1)
    expect(events[0].ok).toBe(false)
    expect(events[0].detail).toContain('还没有手动备份过')
    const config = await service.getConfig()
    expect(config.projects[0].lastAutoBackupAt).toBeUndefined()
    const versions = await service.listVersions(projA).catch(() => [])
    expect(versions.length).toBe(0)
  })

  it('源码没有更新时不提交、不推送', async () => {
    const service = makeService()
    await service.setBackupRoot(path.join(tmp, 'backup'))
    await addNamed(service, projA)
    await service.backupNow(projA)
    const before = await service.listVersions(projA)
    await service.setSchedule({ mode: 'interval', intervalHours: 6, dailyTime: '12:00' })

    const details: string[] = []
    const scheduler = new ProjectBackupScheduler(service, {
      now: () => new Date(2026, 11, 2, 10, 0).getTime(),
      onAutoBackup: (e) => details.push(e.detail)
    })
    await scheduler.tick()

    expect(details).toHaveLength(1)
    expect(details[0]).toContain('没有变更')
    const after = await service.listVersions(projA)
    expect(after.length).toBe(before.length)
  })

  it('没到点的项目不会被备份', async () => {
    const service = makeService()
    await service.setBackupRoot(path.join(tmp, 'backup'))
    await addNamed(service, projA)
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
    // 先备份成功建立历史，再把源目录删掉制造失败
    const missing = path.join(tmp, 'missing')
    fs.mkdirSync(missing)
    fs.writeFileSync(path.join(missing, 'm.txt'), 'x\n')
    await addNamed(service, missing)
    await service.backupNow(missing)
    fs.rmSync(missing, { recursive: true, force: true })
    await service.setSchedule({ mode: 'interval', intervalHours: 6, dailyTime: '12:00' })

    const fixedNow = new Date(2026, 11, 2, 10, 0).getTime()
    const scheduler = new ProjectBackupScheduler(service, { now: () => fixedNow })
    await scheduler.tick()

    const config = await service.getConfig()
    expect(config.projects[0].lastAutoBackupAt).toBe(fixedNow)

    // 同一时刻再 tick：不重复尝试
    const events: { ok: boolean }[] = []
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
    await addNamed(service, projA)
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
