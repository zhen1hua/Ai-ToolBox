/**
 * 规模化真实结构回放。
 *
 * 不用玩具数据：按真实使用形态生成多个云存储配置、完整数据库配置、
 * 数百条业务记录，再跑 JSON / WebDAV / 局域网 / MySQL 四条通道，
 * 验证大数据量下不丢配置、不混业务数据、不泄露明文密钥。
 */
import { webcrypto } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import type { CloudSyncDataSet } from '@shared/cloud-sync-engine'
import {
  MYSQL_CONFIG_SYNC_RECORD_ID,
  MYSQL_SETTINGS_SYNC_COLLECTION,
  datasetToRecords
} from '@shared/mysql-sync-protocol'
import type {
  MysqlSyncPullRequest,
  MysqlSyncPullResult,
  MysqlSyncPushRequest,
  MysqlSyncPushResult
} from '@shared/types/mysql-sync'
import type {
  SettingsSyncAdapter,
  SettingsSyncCloudAdapter
} from '../../src/shared/settings-sync-adapter'
import type { SettingsSyncEntry } from '../../src/shared/settings-sync-registry'
import { getSyncableSettings } from '../../src/shared/settings-sync-registry'
import { SettingsSyncService } from '../../src/renderer/lib/services/settings-sync.service'
import { PortableConfigService } from '../../src/renderer/lib/services/portable-config.service'
import {
  MysqlSyncService,
  type MysqlSettingsSyncProvider
} from '../../src/renderer/lib/services/mysql-sync.service'

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
}

const PASSWORD = 'realistic-replay-passphrase'
const secrets: string[] = []
function secret(prefix: string): string {
  const value = `SENTINEL-${prefix}-${secrets.length.toString().padStart(3, '0')}-d41f`
  secrets.push(value)
  return value
}

class MemoryStore {
  readonly values = new Map<string, unknown>()
  meta: Record<string, { checksum: string; updatedAt: string; deviceId?: string }> = {}
  deviceId: string

  constructor(deviceId: string) {
    this.deviceId = deviceId
  }

  get(locator: string): { value: unknown } | null {
    return this.values.has(locator)
      ? { value: JSON.parse(JSON.stringify(this.values.get(locator))) }
      : null
  }

  set(locator: string, value: unknown): void {
    this.values.set(locator, JSON.parse(JSON.stringify(value)))
  }
}

function makeAdapter(store: MemoryStore): SettingsSyncAdapter {
  return {
    async read(entry: SettingsSyncEntry) { return store.get(entry.locator) },
    async write(entry: SettingsSyncEntry, value: unknown) { store.set(entry.locator, value) },
    getDeviceId() { return store.deviceId },
    rotateDeviceId() { store.deviceId = `${store.deviceId}-rotated` },
    getPassword() { return PASSWORD },
    async getChecksumMeta() { return JSON.parse(JSON.stringify(store.meta)) },
    async setChecksumMeta(meta) { store.meta = JSON.parse(JSON.stringify(meta)) }
  }
}

class MemoryCloud implements SettingsSyncCloudAdapter {
  bytes: Uint8Array | null = null
  async read() { return this.bytes ? new Uint8Array(this.bytes) : null }
  async write(bytes: Uint8Array) { this.bytes = new Uint8Array(bytes); return {} }
}

function makeService(
  store: MemoryStore,
  cloud: SettingsSyncCloudAdapter = new MemoryCloud(),
  time = '2026-12-04T10:00:00.000Z'
): SettingsSyncService {
  return new SettingsSyncService({
    adapter: makeAdapter(store),
    cloud,
    now: () => new Date(time)
  })
}

/** 按真实配置结构造值：多个云存储配置、完整数据库配置、若干个性化设置 */
function realisticConfigValue(entry: SettingsSyncEntry): unknown {
  if (entry.id === 'cloud-storage') {
    return Array.from({ length: 10 }, (_, index) => ({
      id: `dav-${index}`,
      name: index === 0 ? '主 NAS' : `备份节点 ${index}`,
      type: index % 2 === 0 ? 'webdav' : 's3',
      enabled: index < 8,
      url: `https://storage${index}.example.com/dav`,
      username: `user${index}`,
      password: secret('WEBDAV_PASSWORD'),
      apiToken: secret('API_TOKEN'),
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    }))
  }
  if (entry.id === 'mysql-sync-config') {
    return {
      host: 'db.internal.example.com',
      port: 3306,
      user: 'app_writer',
      password: secret('MYSQL_PASSWORD'),
      database: 'xiaoma_guohe',
      workspaceId: 'team-alpha',
      autoSync: true,
      intervalMinutes: 5,
      updatedAt: '2026-12-02T00:00:00.000Z'
    }
  }
  if (entry.locator === 'localStorage:theme') return 'dark'
  if (entry.locator === 'localStorage:prompt_library_sort') return 'updatedAt'
  return {
    enabled: true,
    mode: 'balanced',
    apiKey: secret('MODEL_API_KEY'),
    clientSecret: secret('CLIENT_SECRET'),
    updatedAt: '2026-12-03T00:00:00.000Z'
  }
}

function seedRealisticStore(deviceId: string): MemoryStore {
  const store = new MemoryStore(deviceId)
  for (const entry of getSyncableSettings()) {
    store.set(entry.locator, realisticConfigValue(entry))
  }
  return store
}

/** 数百条业务记录，形态对齐 CloudSyncDataSet */
function realisticBusinessData(): CloudSyncDataSet {
  return {
    prompts: Array.from({ length: 300 }, (_, index) => ({
      uuid: `prompt-${index}`,
      id: `prompt-${index}`,
      title: `业务提示词 ${index}`,
      content: `这是第 ${index} 条业务正文，包含真实长度的占位内容。`,
      updatedAt: '2026-12-01T00:00:00.000Z',
      variables: [{ name: `var${index}`, value: '示例值' }]
    })),
    categories: Array.from({ length: 40 }, (_, index) => ({
      uuid: `category-${index}`,
      id: `category-${index}`,
      name: `分类 ${index}`,
      updatedAt: '2026-12-01T00:00:00.000Z'
    })),
    aiConfigs: Array.from({ length: 25 }, (_, index) => ({
      uuid: `ai-${index}`,
      id: `ai-${index}`,
      name: `模型配置 ${index}`,
      apiKey: secret('BUSINESS_AI_KEY'),
      updatedAt: '2026-12-01T00:00:00.000Z'
    })),
    aiHistory: Array.from({ length: 120 }, (_, index) => ({
      uuid: `history-${index}`,
      id: `history-${index}`,
      prompt: `历史提问 ${index}`,
      updatedAt: '2026-12-01T00:00:00.000Z'
    }))
  } as CloudSyncDataSet
}

class FakeServer {
  cursor = 0
  rows = new Map<string, any>()
  pushes: MysqlSyncPushRequest[] = []

  pull(request: MysqlSyncPullRequest): Promise<MysqlSyncPullResult> {
    const list = [...this.rows.values()]
      .filter(row => row.version > request.sinceVersion)
      .sort((a, b) => a.version - b.version)
      .slice(0, request.limit || 500)
    return Promise.resolve({
      success: true,
      records: JSON.parse(JSON.stringify(list)),
      cursor: list.length ? list[list.length - 1].version : request.sinceVersion,
      hasMore: false
    })
  }

  push(request: MysqlSyncPushRequest): Promise<MysqlSyncPushResult> {
    this.pushes.push(request)
    for (const draft of [...request.upserts, ...request.deletes]) {
      this.cursor += 1
      this.rows.set(`${draft.collection}\u0001${draft.recordKey}`, {
        ...draft,
        version: this.cursor,
        updatedAt: '2026-12-04T10:00:00.000Z'
      })
    }
    return Promise.resolve({ success: true, pushed: request.upserts.length, cursor: this.cursor })
  }

  seedBusiness(data: CloudSyncDataSet) {
    for (const draft of datasetToRecords(data)) {
      this.cursor += 1
      this.rows.set(`${draft.collection}\u0001${draft.recordKey}`, {
        ...draft,
        version: this.cursor,
        updatedAt: '2026-12-04T10:00:00.000Z'
      })
    }
  }
}

function makeMysqlService(store: MemoryStore, server: FakeServer, business: CloudSyncDataSet) {
  let current = JSON.parse(JSON.stringify(business))
  const metadata = new Map<string, any>()
  const service = new SettingsSyncService({ adapter: makeAdapter(store), cloud: new MemoryCloud() })
  const provider: MysqlSettingsSyncProvider = {
    buildOutgoingForTransport: (checksum) => service.buildOutgoingForTransport(checksum),
    applyRemoteBytes: (bytes) => service.applyRemoteBytes(bytes)
  }
  const mysql = new MysqlSyncService({
    database: {
      exportAllDataForSync: vi.fn(async () => ({ success: true, data: JSON.parse(JSON.stringify(current)) })),
      replaceAllData: vi.fn(async (data: CloudSyncDataSet) => {
        current = JSON.parse(JSON.stringify(data))
        return { success: true }
      }),
      getLocalSyncMetadata: vi.fn(async (key: string) => metadata.get(key) ?? null),
      setLocalSyncMetadata: vi.fn(async (key: string, value: any) => { metadata.set(key, value) })
    } as any,
    transport: server,
    settingsSync: provider,
    identity: { getDeviceId: async () => store.deviceId, nextSyncCounter: async () => 1 },
    getDeviceName: async () => '真实结构回放',
    now: () => new Date('2026-12-04T10:00:00.000Z')
  })
  return {
    mysql,
    provider,
    getData: () => JSON.parse(JSON.stringify(current)) as CloudSyncDataSet
  }
}

describe('规模化真实结构回放', () => {
  it('完整配置导出成 JSON 包后，不丢条目、不含业务数据、不含明文密钥', async () => {
    useWebCrypto()
    const source = seedRealisticStore('dev-source')
    const portable = new PortableConfigService({ settingsSync: makeService(source) as any })
    const text = await portable.exportText()
    const pkg = JSON.parse(text)

    expect(pkg.kind).toBe('xiaoma-portable-config-package')
    for (const secret of secrets) {
      expect(text, `明文泄露：${secret}`).not.toContain(secret)
    }
    expect(text).not.toContain('业务提示词')
    expect(text).not.toContain('prompt-000')
    expect(text.length).toBeLessThan(1024 * 1024)

    const exportedIds = (pkg.payload.records as Array<{ id: string }>).map(record => record.id)
    for (const entry of getSyncableSettings()) {
      expect(exportedIds, `新增配置 ${entry.id} 未进入配置包`).toContain(entry.id)
    }
  }, 30000)

  it('新设备导入后，完整配置逐项一致；重复导入不漂移', async () => {
    useWebCrypto()
    const source = seedRealisticStore('dev-source')
    const text = await new PortableConfigService({ settingsSync: makeService(source) as any }).exportText()
    const target = seedRealisticStore('dev-target')
    // 先改成明显不同的值，证明导入确实覆盖
    target.set('localStorage:theme', 'light')

    const importer = new PortableConfigService({ settingsSync: makeService(target) as any })
    await importer.importText(text)
    const afterFirst = JSON.parse(JSON.stringify([...target.values.entries()]))
    await importer.importText(text)

    expect([...target.values.entries()]).toEqual(afterFirst)
    for (const entry of getSyncableSettings()) {
      expect(target.get(entry.locator)?.value, `配置 ${entry.id} 未还原`).toEqual(source.get(entry.locator)?.value)
    }
  }, 30000)

  it('三台设备各改不同配置，经 JSON / WebDAV / 局域网交叉后收敛一致', async () => {
    useWebCrypto()
    const a = seedRealisticStore('dev-A')
    const text = await new PortableConfigService({ settingsSync: makeService(a) as any }).exportText()
    const b = seedRealisticStore('dev-B')
    const c = seedRealisticStore('dev-C')
    for (const target of [b, c]) {
      await new PortableConfigService({ settingsSync: makeService(target) as any }).importText(text)
    }

    // A 改主题，B 改排序，C 改云存储；三者互不冲突
    a.set('localStorage:theme', 'light')
    b.set('localStorage:prompt_library_sort', 'createdAt')
    const cloudConfigs = c.get('file:cloud-config.json')!.value as any[]
    cloudConfigs[0].name = '改名后的主 NAS'
    c.set('file:cloud-config.json', cloudConfigs)

    // A 的修改时间更晚，避免时间戳相同触发 deviceId 平局裁决（那是正确行为，但会掩盖本例要验证的合并）
    const svcA = makeService(a, new MemoryCloud(), '2026-12-04T11:00:00.000Z')
    const svcB = makeService(b, new MemoryCloud(), '2026-12-04T11:30:00.000Z')
    const svcC = makeService(c, new MemoryCloud(), '2026-12-04T12:00:00.000Z')
    const bytesA = (await svcA.buildOutgoingBytes()).bytes!
    const bytesB = (await svcB.buildOutgoingBytes()).bytes!
    const bytesC = (await svcC.buildOutgoingBytes()).bytes!

    for (const [service, incoming] of [
      [svcA, [bytesB, bytesC]],
      [svcB, [bytesA, bytesC]],
      [svcC, [bytesA, bytesB]]
    ] as Array<[SettingsSyncService, Uint8Array[]]>) {
      for (const bytes of incoming) {
        expect((await service.applyRemoteBytes(bytes)).status).toBe('downloaded')
      }
    }

    for (const store of [a, b, c]) {
      expect(store.get('localStorage:theme')?.value).toBe('light')
      expect(store.get('localStorage:prompt_library_sort')?.value).toBe('createdAt')
      expect((store.get('file:cloud-config.json')!.value as any[])[0].name).toBe('改名后的主 NAS')
      expect((store.get('file:cloud-config.json')!.value as any[]).length).toBe(10)
    }
  }, 30000)

  it('MySQL 通道同时搬运数百条业务数据和完整配置，且配置不落明文', async () => {
    useWebCrypto()
    const business = realisticBusinessData()
    const server = new FakeServer()
    server.seedBusiness(business)
    const store = seedRealisticStore('dev-source')
    const { mysql, getData } = makeMysqlService(store, server, business)

    const result = await mysql.runOnce()

    expect(result.success).toBe(true)
    expect(getData().prompts).toHaveLength(300)
    expect(getData().categories).toHaveLength(40)
    expect(getData().aiHistory).toHaveLength(120)
    expect(Object.keys(getData())).not.toContain(MYSQL_SETTINGS_SYNC_COLLECTION)

    const configRow = [...server.rows.values()].find(
      row => row.collection === MYSQL_SETTINGS_SYNC_COLLECTION && row.recordKey === MYSQL_CONFIG_SYNC_RECORD_ID
    )
    expect(configRow).toBeDefined()
    for (const secret of secrets) {
      expect(JSON.stringify(configRow), `MySQL 配置行明文泄露：${secret}`).not.toContain(secret)
    }
  }, 30000)

  it('WebDAV 通道的加密快照能被另一台设备完整还原', async () => {
    useWebCrypto()
    const cloud = new MemoryCloud()
    const source = seedRealisticStore('dev-source')
    const upload = await makeService(source, cloud).upload()
    expect(upload.status).toBe('uploaded')

    const raw = new TextDecoder().decode(cloud.bytes!)
    for (const secret of secrets) {
      expect(raw, `WebDAV 快照明文泄露：${secret}`).not.toContain(secret)
    }

    // 从同一份配置起步，只改一个非密钥字段，避免生成器产生不同的哨兵密钥干扰比对
    const target = new MemoryStore('dev-target')
    for (const [locator, value] of source.values) target.set(locator, value)
    target.set('localStorage:theme', 'light')
    // 本地时间早于云端快照，确保远端胜出（而不是触发 deviceId 平局裁决）
    const download = await makeService(target, cloud, '2026-12-04T09:00:00.000Z').download()
    expect(download.status).toBe('downloaded')
    for (const entry of getSyncableSettings()) {
      expect(target.get(entry.locator)?.value, `配置 ${entry.id} 未通过 WebDAV 还原`).toEqual(
        source.get(entry.locator)?.value
      )
    }
  }, 30000)
})
