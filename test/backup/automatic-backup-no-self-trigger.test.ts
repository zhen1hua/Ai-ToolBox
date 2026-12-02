import { describe, expect, it, vi } from 'vitest'
import {
  AutomaticBackupService,
  MAX_FLUSH_ROUNDS
} from '~/lib/services/automatic-backup.service'

/**
 * 回归：备份过程本身会往 settings 里写 `backup.device.id` / `backup.sync.counter`，
 * 这些写入同样会发数据变更事件。flushPendingBackup 的 while 循环把它当成「又有新数据」，
 * 于是备份完一轮又一轮，每秒往备份目录里堆一个 200KB 文件，永远不会停。
 */
function createHarness(options: { emitSelfChangeDuringCreate?: boolean } = {}) {
  let listener: ((change: any) => void) | undefined
  let created = 0
  const emit = () => listener?.({
    storeName: 'settings',
    action: 'update',
    id: 1,
    timestamp: Date.now(),
    sourceId: 'test'
  })

  const backupService = {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockImplementation(async () => {
      created += 1
      if (options.emitSelfChangeDuringCreate) emit()
      return {
        action: 'created' as const,
        backup: {
          id: `local-automatic-${created}`,
          name: `backup-${created}`,
          description: '自动备份',
          createdAt: new Date().toISOString(),
          size: 207 * 1024
        },
        deletedCount: 0
      }
    }),
    pruneAutomatic: vi.fn().mockResolvedValue(0)
  }

  const settings = {
    getBooleanValue: vi.fn().mockResolvedValue(true),
    setBooleanValue: vi.fn().mockResolvedValue({}),
    getNumberValue: vi.fn().mockImplementation(async (_key: string, fallback: number) => fallback),
    setNumberValue: vi.fn().mockResolvedValue({})
  }

  const service = new AutomaticBackupService({
    settings,
    backupService,
    subscribeToDataChanges: cb => {
      listener = cb
      return () => { listener = undefined }
    }
  })

  return { service, backupService, emitSelfChange: emit, getCreated: () => created }
}

describe('自动备份不会自己触发自己', () => {
  it('备份过程中写入的 settings 变更不计数，flush 一轮就结束', async () => {
    const harness = createHarness({ emitSelfChangeDuringCreate: true })
    await harness.service.startFromSettings()

    // 用户真的改了一次数据
    harness.emitSelfChange()
    expect(harness.service.hasPendingChanges()).toBe(true)

    await harness.service.flushPendingBackup({ reason: 'blur', timeoutMs: 50 })

    expect(harness.backupService.create).toHaveBeenCalledTimes(1)
    expect(harness.getCreated()).toBe(1)
    expect(harness.service.hasPendingChanges()).toBe(false)
  })

  it('外部变更不停时，flush 的轮数有上限', async () => {
    const harness = createHarness()
    await harness.service.startFromSettings()

    // 每一轮都从“外部”来一次变更：用 create 之后的微任务模拟另一个数据源在写
    harness.backupService.create.mockImplementation(async () => {
      setTimeout(() => harness.emitSelfChange(), 0)
      return {
        action: 'created' as const,
        backup: {
          id: 'local-automatic-x',
          name: 'backup-x',
          description: '自动备份',
          createdAt: new Date().toISOString(),
          size: 1
        },
        deletedCount: 0
      }
    })

    harness.emitSelfChange()
    await harness.service.flushPendingBackup({ reason: 'blur', timeoutMs: 200 })

    expect(harness.backupService.create.mock.calls.length).toBeLessThanOrEqual(MAX_FLUSH_ROUNDS)
    expect(harness.backupService.create.mock.calls.length).toBeGreaterThan(0)
  })
})
