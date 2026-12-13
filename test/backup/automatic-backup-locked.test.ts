import { describe, expect, it, vi } from 'vitest'
import { AutomaticBackupService } from '~/lib/services/automatic-backup.service'

/**
 * 应用锁锁定期间不产出自动备份。
 *
 * 背景：自动备份按场景不内联密钥（`includeVaultSecrets` 对 `backupType: 'automatic'` 为 false），
 * 所以锁定时跑出来的只是一份换机用不上的壳子，还会挤掉本机保留名额里可用的那一份。
 */
function createHarness(options: {
  locked?: boolean
  lockThrows?: boolean
  createdAction?: 'created' | 'unchanged'
} = {}) {
  let listener: ((change: any) => void) | undefined

  const backupService = {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockImplementation(async () => ({
      action: options.createdAction ?? 'created',
      backup: {
        id: 'local-automatic-1',
        name: 'backup-1',
        description: '自动备份',
        createdAt: new Date().toISOString(),
        size: 1024
      },
      deletedCount: 0
    })),
    pruneAutomatic: vi.fn().mockResolvedValue(0)
  }

  const settings = {
    getBooleanValue: vi.fn().mockResolvedValue(true),
    setBooleanValue: vi.fn().mockResolvedValue({}),
    getNumberValue: vi.fn().mockImplementation(async (_key: string, fallback: number) => fallback),
    setNumberValue: vi.fn().mockResolvedValue({})
  }

  const isLocked = vi.fn().mockImplementation(async () => {
    if (options.lockThrows) throw new Error('ipc unavailable')
    return Boolean(options.locked)
  })

  const service = new AutomaticBackupService({
    settings,
    backupService,
    isLocked,
    subscribeToDataChanges: cb => {
      listener = cb
      return () => { listener = undefined }
    }
  })

  const emitChange = () => listener?.({ storeName: 'prompts', action: 'update', id: 1, timestamp: Date.now() })

  return { service, backupService, isLocked, emitChange }
}

describe('锁定时自动备份跳过', () => {
  it('锁定期间自动触发不产出备份，且保留待备份标记', async () => {
    const harness = createHarness({ locked: true })
    await harness.service.startFromSettings()

    harness.emitChange()
    expect(harness.service.hasPendingChanges()).toBe(true)

    await harness.service.runNow('interval')

    expect(harness.backupService.create).not.toHaveBeenCalled()
    expect(harness.service.getStatus().lastRunAction).toBe('skipped-locked')
    // 解锁后第一次触发要把这段时间的改动补上，所以标记不能被清掉
    expect(harness.service.hasPendingChanges()).toBe(true)
  })

  it('跳过不算失败：连续失败计数不增加', async () => {
    const harness = createHarness({ locked: true })
    await harness.service.startFromSettings()

    await harness.service.runNow('interval')

    expect(harness.service.getStatus().consecutiveFailures ?? 0).toBe(0)
    expect(harness.service.getStatus().error).toBeUndefined()
  })

  it('未锁定时照常备份', async () => {
    const harness = createHarness({ locked: false })
    await harness.service.startFromSettings()

    await harness.service.runNow('interval')

    expect(harness.backupService.create).toHaveBeenCalledTimes(1)
    expect(harness.service.getStatus().lastRunAction).toBe('created')
  })

  it('手动「立即备份」在锁定时仍然执行', async () => {
    const harness = createHarness({ locked: true })
    await harness.service.startFromSettings()

    await harness.service.runNow('manual')

    expect(harness.backupService.create).toHaveBeenCalledTimes(1)
    expect(harness.service.getStatus().lastRunAction).toBe('created')
  })

  it('读不到锁状态时按未锁定继续备份', async () => {
    const harness = createHarness({ lockThrows: true })
    await harness.service.startFromSettings()

    await harness.service.runNow('interval')

    expect(harness.backupService.create).toHaveBeenCalledTimes(1)
  })

  it('shutdown flush 在锁定时也不写文件', async () => {
    const harness = createHarness({ locked: true })
    await harness.service.startFromSettings()
    harness.emitChange()

    const result = await harness.service.flushPendingBackup({ reason: 'shutdown', timeoutMs: 200 })

    expect(result.success).toBe(true)
    expect(result.skipped).toBe(true)
    expect(harness.backupService.create).not.toHaveBeenCalled()
    // 跳过要能提前结束补轮循环，否则每次关窗都会连查三次锁状态、记三条日志
    expect(harness.isLocked).toHaveBeenCalledTimes(1)
  })
})
