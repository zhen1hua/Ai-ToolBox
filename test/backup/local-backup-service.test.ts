import { describe, expect, it, vi } from 'vitest'
import { createBackupPayload, type BackupPayload } from '@shared/backup-integrity'
import {
  LocalBackupService,
  createLocalBackupSemanticChecksum,
  type LocalBackupInfo,
  type LocalBackupRepository
} from '~/lib/services/local-backup.service'

const emptyData = {
  categories: [],
  prompts: [],
  promptVariables: [],
  promptHistories: [],
  aiConfigs: [],
  quickOptimizationConfigs: [],
  aiHistory: [],
  settings: [],
  syncTombstones: []
}

class MemoryBackupRepository implements LocalBackupRepository {
  backups: LocalBackupInfo[] = []
  write = vi.fn(async (payload: BackupPayload): Promise<LocalBackupInfo> => {
    const backup: LocalBackupInfo = {
      id: payload.id,
      name: payload.name,
      description: payload.description || '',
      createdAt: payload.createdAt,
      size: JSON.stringify(payload).length,
      backupType: payload.backupType,
      trigger: payload.trigger,
      dataChecksum: payload.dataChecksum,
      deviceId: (payload as any).deviceId,
      syncCounter: (payload as any).syncCounter,
      payload
    }
    this.backups.push(backup)
    return backup
  })
  delete = vi.fn(async (backup: LocalBackupInfo) => {
    this.backups = this.backups.filter(item => item.id !== backup.id)
  })
  async list() { return [...this.backups] }
}

function createService(repository = new MemoryBackupRepository(), deviceId = 'device-A') {
  let id = 0
  let timestamp = Date.parse('2026-07-11T00:00:00.000Z')
  let counter = 0
  const service = new LocalBackupService({
    repository,
    database: {
      exportAllDataForBackup: vi.fn().mockResolvedValue({ success: true, data: emptyData })
    },
    createId: () => `local-${++id}`,
    now: () => new Date(timestamp += 1_000),
    identity: {
      getDeviceId: async () => deviceId,
      nextSyncCounter: async () => ++counter
    }
  })
  return { service, repository }
}

describe('LocalBackupService', () => {
  it('deduplicates semantic content while ignoring regenerated local numeric ids', async () => {
    const { service, repository } = createService()
    const first = {
      ...emptyData,
      categories: [{ id: 1, uuid: 'category-a', name: 'A' }],
      prompts: [{ id: 2, uuid: 'prompt-a', categoryId: 1, title: 'Prompt' }]
    }
    const regeneratedIds = {
      ...emptyData,
      categories: [{ id: 101, uuid: 'category-a', name: 'A' }],
      prompts: [{ id: 202, uuid: 'prompt-a', categoryId: 101, title: 'Prompt' }]
    }

    const created = await service.create({ data: first, backupType: 'automatic' })
    const unchanged = await service.create({ data: regeneratedIds, backupType: 'automatic' })

    expect(created.action).toBe('created')
    expect(unchanged.action).toBe('unchanged')
    expect(repository.write).toHaveBeenCalledTimes(1)
  })

  it('safety backups never reuse an automatic backup that retention may delete later', async () => {
    const { service, repository } = createService()

    await service.create({ backupType: 'automatic' })
    const safety = await service.createSafetyBackup('clear')
    const reused = await service.createSafetyBackup('import')

    expect(safety.action).toBe('created')
    expect(safety.backup).toMatchObject({ backupType: 'manual', trigger: 'pre-clear' })
    // 最近一份已经是同样数据的手动备份时可以复用
    expect(reused).toMatchObject({ action: 'unchanged', backup: { id: safety.backup.id } })
    expect(repository.write).toHaveBeenCalledTimes(2)
  })

  it('requires an exact semantic signature even when a stored checksum claims a match', async () => {
    const { service, repository } = createService()
    const storedData = { ...emptyData, prompts: [{ id: 1, uuid: 'prompt-a', title: 'Old' }] }
    const currentData = { ...emptyData, prompts: [{ id: 1, uuid: 'prompt-a', title: 'Current' }] }
    const payload = createBackupPayload({
      id: 'forged-checksum',
      name: 'backup-forged',
      description: 'Existing backup',
      createdAt: '2026-07-11T00:00:00.000Z',
      data: storedData,
      backupType: 'automatic',
      dataChecksum: createLocalBackupSemanticChecksum(currentData)
    })
    repository.backups.push({
      id: payload.id,
      name: payload.name,
      description: payload.description || '',
      createdAt: payload.createdAt,
      size: 10,
      backupType: payload.backupType,
      dataChecksum: payload.dataChecksum,
      payload
    })

    const result = await service.create({ data: currentData, backupType: 'automatic' })

    expect(result.action).toBe('created')
    expect(repository.write).toHaveBeenCalledTimes(1)
  })

  it('creates a new latest backup when data rolls back to an older version', async () => {
    const { service, repository } = createService()
    const versionA = { ...emptyData, prompts: [{ id: 1, uuid: 'prompt-a', title: 'A' }] }
    const versionB = { ...emptyData, prompts: [{ id: 1, uuid: 'prompt-a', title: 'B' }] }

    await service.create({ data: versionA, backupType: 'automatic' })
    await service.create({ data: versionB, backupType: 'automatic' })
    const rollback = await service.create({ data: versionA, backupType: 'automatic' })

    expect(rollback.action).toBe('created')
    expect(repository.write).toHaveBeenCalledTimes(3)
  })

  it('retention deletes only old automatic backups and preserves manual backups', async () => {
    const { service, repository } = createService()
    for (const [index, backupType] of ['automatic', 'manual', 'automatic', 'automatic'].entries()) {
      const data = { ...emptyData, prompts: [{ id: index, uuid: `prompt-${index}`, title: String(index) }] }
      await service.create({ data, backupType: backupType as 'automatic' | 'manual' })
    }

    const deletedCount = await service.pruneAutomatic(2)
    const remaining = await service.list()

    expect(deletedCount).toBe(1)
    expect(remaining.filter(backup => backup.backupType === 'automatic')).toHaveLength(2)
    expect(remaining.filter(backup => backup.backupType === 'manual')).toHaveLength(1)
  })

  it('ignores an invalid retention value instead of deleting every automatic backup', async () => {
    const { service, repository } = createService()
    await service.create({ data: emptyData, backupType: 'automatic' })

    expect(await service.pruneAutomatic(Number.NaN)).toBe(0)
    expect(repository.delete).not.toHaveBeenCalled()
    expect(await service.list()).toHaveLength(1)
  })

  it('does not prune existing backups when writing the new backup fails', async () => {
    const repository = new MemoryBackupRepository()
    repository.write.mockRejectedValueOnce(new Error('disk full'))
    repository.backups.push({
      id: 'existing',
      name: 'existing',
      description: 'Existing',
      createdAt: '2026-07-11T00:00:00.000Z',
      size: 10,
      backupType: 'automatic',
      payload: createBackupPayload({
        id: 'existing',
        name: 'existing',
        createdAt: '2026-07-11T00:00:00.000Z',
        data: emptyData,
        backupType: 'automatic'
      })
    })
    const { service } = createService(repository)

    await expect(service.create({
      data: { ...emptyData, prompts: [{ id: 1, uuid: 'new', title: 'New' }] },
      backupType: 'automatic',
      retention: 1
    })).rejects.toThrow('disk full')

    expect(repository.delete).not.toHaveBeenCalled()
    expect(repository.backups.map(backup => backup.id)).toEqual(['existing'])
  })

  it('does not prune existing backups until the new backup can be read back and verified', async () => {
    const repository = new MemoryBackupRepository()
    const originalWrite = repository.write.getMockImplementation()!
    repository.write.mockImplementationOnce(async payload => {
      const written = await originalWrite(payload)
      repository.backups = repository.backups.filter(backup => backup.id !== payload.id)
      return written
    })
    repository.backups.push({
      id: 'existing',
      name: 'existing',
      description: 'Existing',
      createdAt: '2026-07-11T00:00:00.000Z',
      size: 10,
      backupType: 'automatic',
      payload: createBackupPayload({
        id: 'existing',
        name: 'existing',
        createdAt: '2026-07-11T00:00:00.000Z',
        data: emptyData,
        backupType: 'automatic'
      })
    })
    const { service } = createService(repository)

    await expect(service.create({
      data: { ...emptyData, prompts: [{ id: 1, uuid: 'new', title: 'New' }] },
      backupType: 'automatic',
      retention: 1
    })).rejects.toThrow('本地备份写入后校验失败')

    expect(repository.backups.map(backup => backup.id)).toEqual(['existing'])
    expect(repository.delete).toHaveBeenCalledTimes(1)
  })

  it('写入的备份带本机 deviceId 与递增的 syncCounter', async () => {
    const { service, repository } = createService()

    const first = await service.create({ data: emptyData, backupType: 'automatic' })
    const second = await service.create({
      data: { ...emptyData, prompts: [{ id: 1, uuid: 'new', title: 'New' }] },
      backupType: 'automatic'
    })

    expect(first.backup.deviceId).toBe('device-A')
    expect(second.backup.deviceId).toBe('device-A')
    expect(first.backup.syncCounter).toBe(1)
    expect(second.backup.syncCounter).toBe(2)
    expect((repository.backups[repository.backups.length - 1].payload as any).syncCounter).toBe(2)
  })

  it('共享目录里别的机器的相同备份不会被本机复用', async () => {
    const repository = new MemoryBackupRepository()
    const foreignPayload = createBackupPayload({
      id: 'foreign',
      name: 'backup-foreign',
      createdAt: '2026-07-11T00:00:00.000Z',
      data: emptyData,
      backupType: 'automatic',
      deviceId: 'device-B',
      syncCounter: 5
    })
    repository.backups.push({
      id: foreignPayload.id,
      name: foreignPayload.name,
      description: 'Other machine',
      createdAt: foreignPayload.createdAt,
      size: 10,
      backupType: 'automatic',
      deviceId: 'device-B',
      syncCounter: 5,
      payload: foreignPayload
    })
    const { service } = createService(repository, 'device-A')

    const result = await service.create({ data: emptyData, backupType: 'automatic' })

    expect(result.action).toBe('created')
    expect(result.backup.deviceId).toBe('device-A')
    expect(repository.backups).toHaveLength(2)
  })

  it('保留策略只清理本机自动备份，不删别的机器写进共享目录的备份', async () => {
    const repository = new MemoryBackupRepository()
    const makeBackup = (id: string, deviceId: string | undefined, createdAt: string, counter: number) => {
      const payload = createBackupPayload({
        id,
        name: `backup-${id}`,
        createdAt,
        data: { ...emptyData, prompts: [{ id: counter, uuid: id, title: id }] },
        backupType: 'automatic',
        deviceId,
        syncCounter: counter
      })
      return {
        id, name: payload.name, description: '', createdAt, size: 10,
        backupType: 'automatic' as const, deviceId, syncCounter: counter, payload
      }
    }
    // 本机 3 份 + 另一台机器 2 份，保留份数 = 1
    repository.backups.push(
      makeBackup('a-oldest', 'device-A', '2026-07-11T00:00:00.000Z', 1),
      makeBackup('a-middle', 'device-A', '2026-07-11T00:01:00.000Z', 2),
      makeBackup('a-latest', 'device-A', '2026-07-11T00:02:00.000Z', 3),
      makeBackup('b-old', 'device-B', '2026-07-10T00:00:00.000Z', 1),
      makeBackup('b-new', 'device-B', '2026-07-10T00:01:00.000Z', 2)
    )
    const { service } = createService(repository, 'device-A')

    const deletedCount = await service.pruneAutomatic(1)

    expect(deletedCount).toBe(2)
    expect(repository.backups.map(backup => backup.id).sort()).toEqual(['a-latest', 'b-new', 'b-old'])
  })

  it('旧版本没有 deviceId 的备份仍视为本机，可被复用和清理', async () => {
    const repository = new MemoryBackupRepository()
    const legacy = createBackupPayload({
      id: 'legacy',
      name: 'backup-legacy',
      createdAt: '2026-07-11T00:00:00.000Z',
      data: emptyData,
      backupType: 'automatic'
    })
    repository.backups.push({
      id: legacy.id, name: legacy.name, description: '', createdAt: legacy.createdAt,
      size: 10, backupType: 'automatic', payload: legacy
    })
    const { service } = createService(repository, 'device-A')

    const reused = await service.create({ data: emptyData, backupType: 'automatic' })

    expect(reused.action).toBe('unchanged')
    expect(repository.backups).toHaveLength(1)
  })
})
