import { beforeEach, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { BackupSyncService, type BackupSyncSettings } from '../../src/renderer/lib/services/backup-sync.service'
import { createBackupPayload } from '../../src/shared/backup-integrity'
import { encryptBackupData } from '../../src/shared/backup-crypto'
import { createLocalBackupSemanticChecksum } from '../../src/shared/backup-checksum'
import { BACKUP_SYNC_CHECKPOINT_SETTING_KEY } from '../../src/shared/backup-sync'
import type { LocalBackupInfo } from '../../src/renderer/lib/services/local-backup.service'

beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
})

const PASSWORD = 'shared-password'

const sampleData = () => ({
  categories: [{ id: 1, uuid: 'c1', name: '分类A' }],
  prompts: [{ id: 1, uuid: 'p1', title: '提示词A' }],
  aiConfigs: [{ configId: 'a1', apiKey: 'sk-test' }],
  settings: [],
  syncTombstones: []
})

class MemorySettings implements BackupSyncSettings {
  values = new Map<string, string>()

  async getStringValue(key: string, defaultValue = ''): Promise<string> {
    return this.values.get(key) ?? defaultValue
  }

  async setStringValue(key: string, value: string): Promise<any> {
    this.values.set(key, value)
    return { key, value } as any
  }
}

let seed = 0

async function makeBackupInfo(overrides: {
  deviceId?: string
  syncCounter?: number
  createdAt?: string
  encrypted?: boolean
} = {}): Promise<LocalBackupInfo> {
  const data = sampleData()
  let stored = data
  let encryption
  if (overrides.encrypted) {
    const result = await encryptBackupData(data, PASSWORD, { iterations: 2000 })
    stored = result.data
    encryption = result.encryption
  }
  const id = `backup-${++seed}`
  const createdAt = overrides.createdAt ?? '2026-12-01T00:00:00.000Z'
  const payload = createBackupPayload({
    id,
    name: `backup-${id}`,
    createdAt,
    data: stored,
    deviceId: overrides.deviceId,
    syncCounter: overrides.syncCounter,
    dataChecksum: createLocalBackupSemanticChecksum(data),
    encryption
  })
  return {
    id,
    name: payload.name,
    description: '自动本地备份',
    createdAt,
    size: 1024,
    backupType: 'automatic',
    dataChecksum: payload.dataChecksum,
    deviceId: overrides.deviceId,
    syncCounter: overrides.syncCounter,
    payload
  }
}

function createService(options: {
  backups: LocalBackupInfo[]
  settings?: MemorySettings
  password?: string | null
  deviceId?: string
  now?: string
} = { backups: [] }) {
  const settings = options.settings ?? new MemorySettings()
  const service = new BackupSyncService({
    listBackups: vi.fn().mockResolvedValue(options.backups),
    settings,
    getPassword: vi.fn().mockResolvedValue(options.password === undefined ? PASSWORD : options.password),
    identity: {
      getDeviceId: vi.fn().mockResolvedValue(options.deviceId ?? 'device-self'),
      nextSyncCounter: vi.fn().mockResolvedValue(1)
    },
    now: () => new Date(options.now ?? '2026-12-02T10:00:00.000Z')
  })
  return { service, settings }
}

describe('BackupSyncService', () => {
  it('扫描目录时排除自己的备份和已读过的备份', async () => {
    const mine = await makeBackupInfo({ deviceId: 'device-self', syncCounter: 3 })
    const others = await makeBackupInfo({ deviceId: 'device-b', syncCounter: 1 })
    const { service } = createService({ backups: [mine, others] })

    const plan = await service.scan()

    expect(plan.candidates.map(candidate => candidate.deviceId)).toEqual(['device-b'])
    expect(plan.skipped.map(skip => skip.reason)).toEqual(
      expect.arrayContaining(['self-backup'])
    )
  })

  it('合并成功后写入 checkpoint，再扫描时同一份备份不再出现', async () => {
    const others = await makeBackupInfo({ deviceId: 'device-b', syncCounter: 2 })
    const settings = new MemorySettings()
    const { service } = createService({ backups: [others], settings })

    const first = await service.scan()
    expect(first.candidates).toHaveLength(1)

    await service.markApplied(first)
    expect(JSON.parse(settings.values.get(BACKUP_SYNC_CHECKPOINT_SETTING_KEY)!)).toEqual({
      'device-b': {
        backupId: others.id,
        syncCounter: 2,
        readAt: '2026-12-02T10:00:00.000Z'
      }
    })

    const second = await service.scan()
    expect(second.candidates).toHaveLength(0)
    expect(second.skipped).toContainEqual(expect.objectContaining({
      backupId: others.id,
      reason: 'already-applied'
    }))
  })

  it('对方又写了新版本时能再次识别出来', async () => {
    const older = await makeBackupInfo({ deviceId: 'device-b', syncCounter: 2 })
    const settings = new MemorySettings()
    const { service } = createService({ backups: [older], settings })
    await service.markApplied(await service.scan())

    const newer = await makeBackupInfo({
      deviceId: 'device-b',
      syncCounter: 3,
      createdAt: '2026-12-02T09:00:00.000Z'
    })
    const { service: nextService } = createService({ backups: [older, newer], settings })

    const plan = await nextService.scan()
    expect(plan.candidates).toHaveLength(1)
    expect(plan.candidates[0].backupId).toBe(newer.id)
  })

  it('口令不一致时只跳过那一台，其它机器照常合并', async () => {
    const locked = await makeBackupInfo({ deviceId: 'device-b', encrypted: true })
    const plain = await makeBackupInfo({ deviceId: 'device-c' })
    const { service } = createService({ backups: [locked, plain], password: 'another-password' })

    const plan = await service.scan()

    expect(plan.candidates.map(candidate => candidate.deviceId)).toEqual(['device-c'])
    expect(plan.skipped).toContainEqual(expect.objectContaining({
      deviceId: 'device-b',
      reason: 'wrong-password'
    }))
  })

  it('目录不可读时不抛错，按没有可同步内容处理', async () => {
    const settings = new MemorySettings()
    const service = new BackupSyncService({
      listBackups: vi.fn().mockRejectedValue(new Error('目录不可用')),
      settings,
      getPassword: vi.fn().mockResolvedValue(PASSWORD),
      identity: {
        getDeviceId: vi.fn().mockResolvedValue('device-self'),
        nextSyncCounter: vi.fn().mockResolvedValue(1)
      }
    })

    const plan = await service.scan()
    expect(plan.summary).toEqual({ scanned: 0, candidates: 0, skipped: 0 })
    expect(settings.values.size).toBe(0)
  })

  it('清空进度后可以强制重读所有备份', async () => {
    const others = await makeBackupInfo({ deviceId: 'device-b', syncCounter: 1 })
    const { service } = createService({ backups: [others] })
    await service.markApplied(await service.scan())
    expect((await service.scan()).candidates).toHaveLength(0)

    await service.resetCheckpoint()
    expect((await service.scan()).candidates).toHaveLength(1)
  })
})
