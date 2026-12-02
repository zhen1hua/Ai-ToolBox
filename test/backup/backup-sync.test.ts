import { beforeEach, describe, expect, it } from 'vitest'
import { webcrypto } from 'node:crypto'
import {
  applyBackupSyncCheckpoint,
  buildBackupSyncPlan,
  isBackupAlreadyApplied,
  normalizeBackupSyncCounter,
  parseBackupSyncCheckpoint,
  selectLatestBackupPerDevice,
  type BackupSyncCheckpoint,
  type BackupSyncSource
} from '../../src/shared/backup-sync'
import { createBackupPayload } from '../../src/shared/backup-integrity'
import { encryptBackupData } from '../../src/shared/backup-crypto'
import { createLocalBackupSemanticChecksum } from '../../src/shared/backup-checksum'

// 全局 setup 注入的假 crypto 没有 subtle，加密用例需要 Node 完整的 Web Crypto
beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
})

const PASSWORD = 'shared-backup-password'

const sampleData = () => ({
  categories: [{ id: 1, uuid: 'c1', name: '分类A' }],
  prompts: [{ id: 1, uuid: 'p1', title: '提示词A' }],
  // 带一个敏感字段：只有存在密钥时 encryptBackupData 才会真的加密
  aiConfigs: [{ configId: 'a1', name: 'OpenAI', apiKey: 'sk-test-key' }],
  settings: [],
  syncTombstones: []
})

interface BackupOverrides {
  id?: string
  deviceId?: string
  createdAt?: string
  syncCounter?: number
  data?: any
  scope?: any
  encrypted?: boolean
  password?: string
}

let seed = 0

async function makeBackup(overrides: BackupOverrides = {}): Promise<BackupSyncSource> {
  const data = overrides.data ?? sampleData()
  const createdAt = overrides.createdAt ?? '2026-12-01T00:00:00.000Z'
  const id = overrides.id ?? `backup-${++seed}`
  let storedData = data
  let encryption

  if (overrides.encrypted) {
    const encrypted = await encryptBackupData(data, overrides.password ?? PASSWORD, { iterations: 2000 })
    storedData = encrypted.data
    encryption = encrypted.encryption
  }

  const payload = createBackupPayload({
    id,
    name: `backup-${id}`,
    createdAt,
    data: storedData,
    deviceId: overrides.deviceId,
    syncCounter: overrides.syncCounter,
    dataChecksum: createLocalBackupSemanticChecksum(data),
    scope: overrides.scope,
    encryption
  })

  return {
    id,
    name: payload.name,
    createdAt,
    deviceId: overrides.deviceId,
    syncCounter: overrides.syncCounter,
    dataChecksum: payload.dataChecksum,
    scope: overrides.scope,
    payload
  }
}

describe('backup-sync 传输层', () => {
  it('同一台机器只保留最新一份，旧的标为 superseded', async () => {
    const older = await makeBackup({ deviceId: 'device-a', syncCounter: 1, createdAt: '2026-12-01T00:00:00.000Z' })
    const newer = await makeBackup({ deviceId: 'device-a', syncCounter: 2, createdAt: '2026-12-02T00:00:00.000Z' })
    const other = await makeBackup({ deviceId: 'device-b', syncCounter: 1 })

    const { latest, skipped } = selectLatestBackupPerDevice([older, newer, other])

    expect(latest.map(backup => backup.deviceId).sort()).toEqual(['device-a', 'device-b'])
    expect(latest.find(backup => backup.deviceId === 'device-a')!.id).toBe(newer.id)
    expect(skipped).toContainEqual({ backupId: older.id, deviceId: 'device-a', reason: 'superseded' })
  })

  it('序号相同再比创建时间，避免时钟回拨时选中旧备份', async () => {
    const stale = await makeBackup({ deviceId: 'device-a', syncCounter: 3, createdAt: '2026-11-01T00:00:00.000Z' })
    const fresh = await makeBackup({ deviceId: 'device-a', syncCounter: 3, createdAt: '2026-12-05T00:00:00.000Z' })

    const { latest } = selectLatestBackupPerDevice([stale, fresh])
    expect(latest).toHaveLength(1)
    expect(latest[0].id).toBe(fresh.id)
  })

  it('跳过自己的备份、其它机器已读过的备份、没有 deviceId 的旧备份', async () => {
    const self = await makeBackup({ deviceId: 'device-self', syncCounter: 2 })
    const read = await makeBackup({ deviceId: 'device-b', syncCounter: 1 })
    const legacy = await makeBackup({ syncCounter: 0 })

    const checkpoint: BackupSyncCheckpoint = {
      'device-b': { backupId: read.id, syncCounter: 1, readAt: '2026-12-01T00:00:00.000Z' }
    }

    const plan = await buildBackupSyncPlan([self, read, legacy], {
      selfDeviceId: 'device-self',
      checkpoint,
      password: PASSWORD
    })

    expect(plan.candidates).toHaveLength(0)
    expect(plan.skipped).toEqual(expect.arrayContaining([
      { backupId: self.id, deviceId: 'device-self', reason: 'self-backup' },
      { backupId: read.id, deviceId: 'device-b', reason: 'already-applied' },
      { backupId: legacy.id, reason: 'unattributed' }
    ]))
  })

  it('部分备份不参与合并，避免缺的组被当成删除', async () => {
    const partial = await makeBackup({ deviceId: 'device-b', scope: ['prompts'] })

    const plan = await buildBackupSyncPlan([partial], { selfDeviceId: 'device-self', password: PASSWORD })

    expect(plan.candidates).toHaveLength(0)
    expect(plan.skipped[0].reason).toBe('partial-backup')
  })

  it('明文备份直接产出待合并数据，并带上校验后的语义签名', async () => {
    const backup = await makeBackup({ deviceId: 'device-b', syncCounter: 4 })

    const plan = await buildBackupSyncPlan([backup], { selfDeviceId: 'device-self', password: null })

    expect(plan.summary).toEqual({ scanned: 1, candidates: 1, skipped: 0 })
    expect(plan.candidates[0]).toMatchObject({
      deviceId: 'device-b',
      backupId: backup.id,
      syncCounter: 4,
      dataChecksum: createLocalBackupSemanticChecksum(sampleData())
    })
    expect(plan.candidates[0].data.prompts).toHaveLength(1)
  })

  it('加密备份用统一口令能解开', async () => {
    const backup = await makeBackup({ deviceId: 'device-b', encrypted: true })

    const plan = await buildBackupSyncPlan([backup], { selfDeviceId: 'device-self', password: PASSWORD })

    expect(plan.candidates).toHaveLength(1)
    expect(plan.candidates[0].data.categories[0].name).toBe('分类A')
  })

  it('口令不对时跳过这台机器，不抛错也不影响其它机器', async () => {
    const broken = await makeBackup({ deviceId: 'device-b', encrypted: true })
    const healthy = await makeBackup({ deviceId: 'device-c', syncCounter: 1 })

    const plan = await buildBackupSyncPlan([broken, healthy], {
      selfDeviceId: 'device-self',
      password: 'wrong-password'
    })

    expect(plan.candidates.map(candidate => candidate.deviceId)).toEqual(['device-c'])
    expect(plan.skipped).toContainEqual(expect.objectContaining({
      backupId: broken.id,
      deviceId: 'device-b',
      reason: 'wrong-password'
    }))
  })

  it('本机没设口令时，加密备份标记为需要口令', async () => {
    const backup = await makeBackup({ deviceId: 'device-b', encrypted: true })

    const plan = await buildBackupSyncPlan([backup], { selfDeviceId: 'device-self', password: null })

    expect(plan.candidates).toHaveLength(0)
    expect(plan.skipped[0].reason).toBe('password-required')
  })

  it('内容被改动过的备份按签名不一致跳过', async () => {
    const backup = await makeBackup({ deviceId: 'device-b' })
    // 模拟文件被改：数据变了但签名还是旧的，且重新算过原始 checksum 让格式校验通过
    const tampered = createBackupPayload({
      id: backup.id,
      name: backup.name,
      createdAt: backup.createdAt,
      data: { ...sampleData(), prompts: [{ id: 2, title: '被塞进来的记录' }] },
      deviceId: 'device-b',
      dataChecksum: createLocalBackupSemanticChecksum(sampleData())
    })

    const plan = await buildBackupSyncPlan([{ ...backup, payload: tampered }], {
      selfDeviceId: 'device-self',
      password: null
    })

    expect(plan.candidates).toHaveLength(0)
    expect(plan.skipped[0].reason).toBe('checksum-mismatch')
  })

  it('写坏的文件（数据与 checksum 对不上）按损坏跳过', async () => {
    const backup = await makeBackup({ deviceId: 'device-b' })
    const payload = { ...(backup.payload as any) }
    payload.data = { ...payload.data, prompts: [{ id: 9, title: '写坏的记录' }] }

    const plan = await buildBackupSyncPlan([{ ...backup, payload }], {
      selfDeviceId: 'device-self',
      password: null
    })

    expect(plan.candidates).toHaveLength(0)
    expect(plan.skipped[0].reason).toBe('corrupted')
  })

  it('不是按集合分组的备份不参与合并', async () => {
    const backup = await makeBackup({ deviceId: 'device-b', data: { prompts: 'not-an-array' } })

    const plan = await buildBackupSyncPlan([backup], { selfDeviceId: 'device-self', password: null })

    expect(plan.candidates).toHaveLength(0)
    expect(plan.skipped[0].reason).toBe('invalid-payload')
  })

  it('多台机器的备份按时间从旧到新排列', async () => {
    const newer = await makeBackup({ deviceId: 'device-c', createdAt: '2026-12-03T00:00:00.000Z' })
    const older = await makeBackup({ deviceId: 'device-b', createdAt: '2026-12-01T00:00:00.000Z' })

    const plan = await buildBackupSyncPlan([newer, older], { selfDeviceId: 'device-self', password: null })

    expect(plan.candidates.map(candidate => candidate.deviceId)).toEqual(['device-b', 'device-c'])
  })
})

describe('backup-sync checkpoint', () => {
  it('记录已合并的备份，序号只前进不后退', () => {
    const first = applyBackupSyncCheckpoint({}, [
      { deviceId: 'device-b', backupId: 'b-2', syncCounter: 2, data: {}, dataChecksum: '', createdAt: '', backupName: '' }
    ], '2026-12-01T00:00:00.000Z')
    expect(first['device-b']).toEqual({
      backupId: 'b-2',
      syncCounter: 2,
      readAt: '2026-12-01T00:00:00.000Z'
    })

    // 又读到一份更旧的备份（比如手动拷回来的文件），进度不能被改回去
    const second = applyBackupSyncCheckpoint(first, [
      { deviceId: 'device-b', backupId: 'b-1', syncCounter: 1, data: {}, dataChecksum: '', createdAt: '', backupName: '' }
    ], '2026-12-02T00:00:00.000Z')
    expect(second['device-b'].backupId).toBe('b-2')
    expect(second['device-b'].syncCounter).toBe(2)
  })

  it('序号更小的备份视为已读，相同序号的不同文件不重复合并', () => {
    const entry = { backupId: 'b-2', syncCounter: 2, readAt: '2026-12-01T00:00:00.000Z' }
    expect(isBackupAlreadyApplied(entry, { id: 'b-2', name: '', createdAt: '', syncCounter: 2 })).toBe(true)
    expect(isBackupAlreadyApplied(entry, { id: 'b-1', name: '', createdAt: '', syncCounter: 1 })).toBe(true)
    expect(isBackupAlreadyApplied(entry, { id: 'b-3', name: '', createdAt: '', syncCounter: 3 })).toBe(false)
    expect(isBackupAlreadyApplied(undefined, { id: 'b-1', name: '', createdAt: '', syncCounter: 1 })).toBe(false)
  })

  it('进度 JSON 坏掉时按首次同步处理', () => {
    expect(parseBackupSyncCheckpoint('')).toEqual({})
    expect(parseBackupSyncCheckpoint('not-json')).toEqual({})
    expect(parseBackupSyncCheckpoint('[1,2]')).toEqual({})
    expect(parseBackupSyncCheckpoint(JSON.stringify({
      'device-b': { backupId: 'b-1', syncCounter: 1, readAt: '2026-12-01T00:00:00.000Z' },
      'device-c': { backupId: '' }
    }))).toEqual({
      'device-b': { backupId: 'b-1', syncCounter: 1, readAt: '2026-12-01T00:00:00.000Z' }
    })
  })

  it('序号缺失或非法时按 0 处理', () => {
    expect(normalizeBackupSyncCounter(undefined)).toBe(0)
    expect(normalizeBackupSyncCounter(-1)).toBe(0)
    expect(normalizeBackupSyncCounter(2.7)).toBe(2)
    expect(normalizeBackupSyncCounter(Number.NaN)).toBe(0)
  })
})
