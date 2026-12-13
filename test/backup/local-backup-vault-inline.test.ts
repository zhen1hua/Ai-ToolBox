// @vitest-environment node

/**
 * 本地备份接线：引用型模型配置在落盘前必须已经内联成明文。
 *
 * 这条测试守的是「内联放错层」这个坑——同一份备份快照还会被云备份和明文导出复用，
 * 内联只能在加密前做（见 vault-export-inline.ts 顶部说明）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import { createBackupPayload, parseBackupPayload, type BackupPayload } from '../../src/shared/backup-integrity'
import { decryptBackupData, readBackupEncryption } from '../../src/shared/backup-crypto'
import { PlatformDetector } from '../../src/shared/platform'
import {
  LocalBackupService,
  type LocalBackupInfo,
  type LocalBackupRepository
} from '../../src/renderer/lib/services/local-backup.service'

// 全局 setup 会注入一个只有 getRandomValues 的假 crypto；每个用例开头换成
// Node 的完整 Web Crypto（含 subtle）。beforeEach 在 setup 的 beforeEach 之后执行。
beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
})

const emptyData = {
  categories: [],
  prompts: [],
  promptVariables: [],
  promptHistories: [],
  aiConfigs: [] as any[],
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
  delete = vi.fn(async (backup: LocalBackupInfo): Promise<void> => {
    this.backups = this.backups.filter(item => item.id !== backup.id)
  })
  async list() { return [...this.backups] }
}

const referencedConfig = {
  configId: 'cfg-vault',
  name: '主力模型',
  type: 'openai',
  baseURL: 'https://api.example.com/v1',
  apiKey: '',
  vaultSecretId: 'sec-1',
  models: ['gpt-4o-mini'],
  enabled: true
}

function createService(repository = new MemoryBackupRepository(), data = { ...emptyData, aiConfigs: [referencedConfig] }) {
  let id = 0
  let timestamp = Date.parse('2026-12-13T00:00:00.000Z')
  const service = new LocalBackupService({
    repository,
    database: {
      exportAllDataForBackup: vi.fn().mockResolvedValue({ success: true, data })
    },
    createId: () => `local-${++id}`,
    now: () => new Date(timestamp += 1_000),
    identity: {
      getDeviceId: async () => 'device-A',
      nextSyncCounter: async () => 1
    }
  })
  return { service, repository }
}

function stubVault(vault: { revealSecret: (id: string) => Promise<string> } | undefined) {
  const scope = globalThis as unknown as { window?: any }
  scope.window = { ...(scope.window || {}), electronAPI: { vault } }
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window
  vi.restoreAllMocks()
})

describe('本地备份 · 密钥内联', () => {
  it('落盘的备份里，引用型配置已经带上明文且不再残留引用 id', async () => {
    vi.spyOn(PlatformDetector, 'isElectron').mockReturnValue(false)
    stubVault({ revealSecret: vi.fn(async (id: string) => (id === 'sec-1' ? 'vault-plaintext' : Promise.reject(new Error('missing')))) })
    const { service, repository } = createService()

    await service.create({ includeVaultSecrets: true, password: 'backup-password', backupType: 'automatic' })

    const stored = repository.backups[0]
    expect(stored?.payload).toBeTruthy()
    const parsed = parseBackupPayload(stored.payload!)
    const decrypted = await decryptBackupData(parsed.data, 'backup-password', readBackupEncryption(stored.payload!))
    const [config] = (decrypted as any).aiConfigs
    expect(config.apiKey).toBe('vault-plaintext')
    expect(config.vaultSecretId).toBe('')
  })

  it('密钥读不出来时仍能建出备份，只是这一条没有 Key', async () => {
    vi.spyOn(PlatformDetector, 'isElectron').mockReturnValue(false)
    stubVault({ revealSecret: vi.fn().mockRejectedValue(new Error('密钥不存在')) })
    const { service, repository } = createService()

    await service.create({ includeVaultSecrets: true, password: 'backup-password', backupType: 'automatic' })

    const parsed = parseBackupPayload(repository.backups[0].payload!)
    const decrypted = await decryptBackupData(parsed.data, 'backup-password', readBackupEncryption(repository.backups[0].payload!))
    const [config] = (decrypted as any).aiConfigs
    expect(config.apiKey).toBe('')
    expect(config.vaultSecretId).toBe('')
  })

  it('自动备份不内联：快照仍指向本机密钥库，不会把明文写进每半小时的备份里', async () => {
    vi.spyOn(PlatformDetector, 'isElectron').mockReturnValue(false)
    const revealSecret = vi.fn().mockResolvedValue('should-not-be-used')
    stubVault({ revealSecret })
    const { service, repository } = createService()

    await service.create({ password: 'backup-password', backupType: 'automatic' })

    const payload = repository.backups[0].payload!
    const parsed = parseBackupPayload(payload)
    const decrypted = await decryptBackupData(parsed.data, 'backup-password', readBackupEncryption(payload))
    const [config] = (decrypted as any).aiConfigs
    expect(config.vaultSecretId).toBe('sec-1')
    expect(config.apiKey).toBe('')
    expect(revealSecret).not.toHaveBeenCalled()
  })

  it('调用方自带 data（云备份预导出）时不改它的内容', async () => {
    vi.spyOn(PlatformDetector, 'isElectron').mockReturnValue(false)
    stubVault({ revealSecret: vi.fn().mockResolvedValue('should-not-be-used') })
    const { service, repository } = createService()
    const provided = { ...emptyData, aiConfigs: [{ ...referencedConfig }] }

    await service.create({ data: provided, password: 'backup-password', backupType: 'automatic' })

    const parsed = parseBackupPayload(repository.backups[0].payload!)
    const decrypted = await decryptBackupData(parsed.data, 'backup-password', readBackupEncryption(repository.backups[0].payload!))
    const [config] = (decrypted as any).aiConfigs
    expect(config.vaultSecretId).toBe('sec-1')
    expect(config.apiKey).toBe('')
  })
})
