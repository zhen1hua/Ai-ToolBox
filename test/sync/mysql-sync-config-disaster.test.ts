/**
 * MySQL 通道灾难场景：用户配置保留行不能污染业务数据，
 * 也不能在「远端配置没应用成功」时被本机旧配置反向覆盖。
 */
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
import {
  MysqlSyncService,
  type MysqlSettingsSyncProvider
} from '../../src/renderer/lib/services/mysql-sync.service'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

class FakeServer {
  cursor = 0
  rows = new Map<string, any>()
  pushes: MysqlSyncPushRequest[] = []

  pull(request: MysqlSyncPullRequest): Promise<MysqlSyncPullResult> {
    const limit = request.limit || 500
    const list = [...this.rows.values()]
      .filter(row => row.version > request.sinceVersion)
      .sort((a, b) => a.version - b.version)
    const page = list.slice(0, limit)
    return Promise.resolve({
      success: true,
      records: clone(page),
      cursor: page.length ? page[page.length - 1].version : request.sinceVersion,
      hasMore: list.length > page.length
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
    return Promise.resolve({ success: true, pushed: request.upserts.length + request.deletes.length, cursor: this.cursor })
  }

  addRow(collection: string, recordKey: string, payload: unknown, contentHash = 'hash-1') {
    this.cursor += 1
    this.rows.set(`${collection}\u0001${recordKey}`, {
      collection,
      recordKey,
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
      contentHash,
      deleted: false,
      version: this.cursor,
      updatedAt: '2026-12-04T10:00:00.000Z'
    })
  }

  addTombstoneRow(collection: string, recordKey: string, deletedAt = '2026-12-12T16:42:09.000Z') {
    this.cursor += 1
    this.rows.set(`${collection}\u0001${recordKey}`, {
      collection,
      recordKey,
      payload: JSON.stringify({ collectionName: collection, recordKey, deletedAt }),
      contentHash: `tombstone-${deletedAt}`,
      deleted: true,
      version: this.cursor,
      updatedAt: '2026-12-12T16:42:09.000Z'
    })
  }
}

function createDatabase(initial: CloudSyncDataSet) {
  let current = clone(initial)
  const metadata = new Map<string, any>()
  return {
    database: {
      exportAllDataForSync: vi.fn(async () => ({ success: true, data: clone(current) })),
      replaceAllData: vi.fn(async (data: CloudSyncDataSet) => {
        current = clone(data)
        return { success: true }
      }),
      getLocalSyncMetadata: vi.fn(async (key: string) => metadata.get(key) ?? null),
      setLocalSyncMetadata: vi.fn(async (key: string, value: any) => {
        metadata.set(key, clone(value))
      })
    } as any,
    getData: () => clone(current),
    metadata
  }
}

function createService(
  initial: CloudSyncDataSet,
  server: FakeServer,
  settingsSync: MysqlSettingsSyncProvider
) {
  const db = createDatabase(initial)
  const service = new MysqlSyncService({
    database: db.database,
    transport: server,
    settingsSync,
    identity: { getDeviceId: async () => 'device-local', nextSyncCounter: async () => 1 },
    getDeviceName: async () => '本机',
    now: () => new Date('2026-12-04T10:00:00.000Z')
  })
  return { service, server, ...db }
}

const prompt = (uuid: string, title: string) => ({
  uuid,
  id: uuid,
  title,
  content: `${title} 正文`,
  updatedAt: '2026-12-01T00:00:00.000Z'
})

const busyProvider = (status: string): MysqlSettingsSyncProvider => ({
  applyRemoteBytes: async () => ({ status, appliedIds: [] } as any),
  buildOutgoingForTransport: async () => ({
    status: 'ok' as const,
    bytes: new TextEncoder().encode('{"kind":"xiaoma-settings-sync"}'),
    checksum: 'local-hash'
  })
})

describe('MySQL 通道灾难场景', () => {
  it('配置没应用成功时，绝不把本机旧配置推上去覆盖远端', async () => {
    const server = new FakeServer()
    server.addRow(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID, 'remote-payload', 'remote-hash')
    const { service } = createService({ prompts: [] }, server, busyProvider('no-password'))

    const result = await service.runOnce()

    expect(result.configApplied).toBe(false)
    expect(result.configPushed).toBeFalsy()
    const configUpserts = (server.pushes[0]?.upserts ?? []).filter(
      row => row.collection === MYSQL_SETTINGS_SYNC_COLLECTION
    )
    expect(configUpserts).toEqual([])
  });

  it('配置解密失败但本机配置可用时，按本地优先后推本机配置覆盖云端', async () => {
    const server = new FakeServer()
    server.addRow(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID, 'tampered', 'remote-hash')
    const { service } = createService({ prompts: [] }, server, busyProvider('invalid'))

    const result = await service.runOnce()

    // 旧口令封印的云端包会让两台机器永久卡在 invalid；本地优先必须能自愈
    expect(result.configRemoteUnreadable).toBe(true)
    expect(result.configRecoveredRemote).toBe(true)
    expect(result.configPushed).toBe(true)
    const configUpserts = (server.pushes[0]?.upserts ?? []).filter(
      row => row.collection === MYSQL_SETTINGS_SYNC_COLLECTION
    )
    expect(configUpserts).toHaveLength(1)
    expect(configUpserts[0].deleted).toBe(false)
  });

  it('配置解密失败但本会话未解锁时，仍不得用缺密钥的整包覆盖云端', async () => {
    const server = new FakeServer()
    server.addRow(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID, 'tampered', 'remote-hash')
    const provider: MysqlSettingsSyncProvider = {
      applyRemoteBytes: async () => ({ status: 'invalid', appliedIds: [] } as any),
      buildOutgoingForTransport: async () => ({
        status: 'ok' as const,
        bytes: new TextEncoder().encode('{"kind":"xiaoma-settings-sync"}'),
        checksum: 'local-without-vault',
        vaultBlockReason: 'session-locked'
      })
    }
    const { service } = createService({ prompts: [] }, server, provider)

    const result = await service.runOnce()

    expect(result.configRecoveredRemote).toBeFalsy()
    const configUpserts = (server.pushes[0]?.upserts ?? []).filter(
      row => row.collection === MYSQL_SETTINGS_SYNC_COLLECTION
    )
    expect(configUpserts).toEqual([])
  });

  it('远端配置已应用且一致时不回声推送配置行', async () => {
    const server = new FakeServer()
    const remotePrompt = prompt('p-1', '共同记录')
    server.addRow('prompts', 'p-1', remotePrompt, datasetToRecords({ prompts: [remotePrompt] })[0].contentHash)
    server.addRow(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID, 'remote-payload', 'remote-hash')
    const provider: MysqlSettingsSyncProvider = {
      applyRemoteBytes: async () => ({ status: 'downloaded', appliedIds: [] } as any),
      buildOutgoingForTransport: async () => ({
        status: 'unchanged' as const,
        bytes: null,
        checksum: 'remote-hash'
      })
    }
    const { service, getData } = createService({ prompts: [remotePrompt] }, server, provider)

    const result = await service.runOnce()

    expect(result.configApplied).toBe(true)
    const pushedCollections = server.pushes.flatMap(push => push.upserts.map(row => row.collection))
    expect(pushedCollections).not.toContain(MYSQL_SETTINGS_SYNC_COLLECTION)
    expect(getData().prompts).toHaveLength(1)
  });

  it('配置保留行不会被当成业务数据表写回本机', async () => {
    const server = new FakeServer()
    server.addRow('prompts', 'p-1', prompt('p-1', '业务记录'))
    server.addRow(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID, 'remote-payload', 'remote-hash')
    const provider: MysqlSettingsSyncProvider = {
      applyRemoteBytes: async () => ({ status: 'downloaded', appliedIds: [] } as any),
      buildOutgoingForTransport: async () => ({
        status: 'unchanged' as const,
        bytes: null,
        checksum: 'remote-hash'
      })
    }
    const { service, getData } = createService({ prompts: [] }, server, provider)

    await service.runOnce()

    const data = getData()
    expect(data.prompts).toHaveLength(1)
    expect(Object.keys(data)).not.toContain(MYSQL_SETTINGS_SYNC_COLLECTION)
  });

  it('云端配置是墓碑时按「暂无配置」处理，不判 applyFailed', async () => {
    const server = new FakeServer()
    server.addTombstoneRow(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID)
    const applyRemoteBytes = vi.fn(async () => ({ status: 'invalid', appliedIds: [] } as any))
    const provider: MysqlSettingsSyncProvider = {
      applyRemoteBytes,
      buildOutgoingForTransport: async () => ({
        status: 'ok' as const,
        bytes: new TextEncoder().encode('{"kind":"xiaoma-settings-sync","sealed":"..."}'),
        checksum: 'local-fresh-hash'
      })
    }
    const { service } = createService({ prompts: [] }, server, provider)

    const result = await service.runOnce()

    // 墓碑 payload 不是有效配置，绝不能交给 applyRemoteBytes 去判 invalid 而锁死
    expect(applyRemoteBytes).not.toHaveBeenCalled()
    // 本机有口令、有可推配置 → 推整包恢复云端
    expect(result.configPushed).toBe(true)
    const configUpserts = (server.pushes[0]?.upserts ?? []).filter(
      row => row.collection === MYSQL_SETTINGS_SYNC_COLLECTION
    )
    expect(configUpserts).toHaveLength(1)
    expect(configUpserts[0].deleted).toBe(false)
  });

  it('云端配置是墓碑但本机会话未解锁时不推空密钥整包', async () => {
    const server = new FakeServer()
    server.addTombstoneRow(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID)
    const provider: MysqlSettingsSyncProvider = {
      applyRemoteBytes: async () => ({ status: 'invalid', appliedIds: [] } as any),
      buildOutgoingForTransport: async () => ({
        status: 'ok' as const,
        bytes: new TextEncoder().encode('{"kind":"xiaoma-settings-sync","vault":"<missing>"}'),
        checksum: 'local-without-vault',
        // 会话未解锁，vault 被跳过 —— 这份包里没有密钥
        vaultBlockReason: 'session-locked'
      })
    }
    const { service } = createService({ prompts: [] }, server, provider)

    const result = await service.runOnce()

    // 宁可保持墓碑，也不用没有密钥的整包覆盖云端
    expect(result.configPushed).toBeFalsy()
    const configUpserts = (server.pushes[0]?.upserts ?? []).filter(
      row => row.collection === MYSQL_SETTINGS_SYNC_COLLECTION
    )
    expect(configUpserts).toEqual([])
  });

  it('基线里的配置行不会被 diff 推断成删除墓碑推上云端', async () => {
    const server = new FakeServer()
    // 上一轮推过配置（基线里有配置行），本轮远端仍有一份有效配置，本机也采集到了
    server.addRow(MYSQL_SETTINGS_SYNC_COLLECTION, MYSQL_CONFIG_SYNC_RECORD_ID, 'remote-payload', 'remote-hash')
    const provider: MysqlSettingsSyncProvider = {
      applyRemoteBytes: async () => ({ status: 'downloaded', appliedIds: [] } as any),
      buildOutgoingForTransport: async () => ({
        status: 'unchanged' as const,
        bytes: null,
        checksum: 'remote-hash'
      })
    }
    const { service } = createService({ prompts: [] }, server, provider)

    await service.runOnce()
    await service.runOnce()

    // 任何一轮 push 都不能出现「删除配置行」的墓碑
    const configDeletes = server.pushes.flatMap(push => push.deletes).filter(
      row => row.collection === MYSQL_SETTINGS_SYNC_COLLECTION
    )
    expect(configDeletes).toEqual([])
  });
})
