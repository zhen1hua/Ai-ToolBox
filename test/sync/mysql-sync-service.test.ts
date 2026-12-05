/**
 * MySQL 同步编排（阶段 C2）。
 *
 * 用一个内存里的「假 MySQL」实现 pull / push，验证：
 * 首次同步、远端新增、本机改动、删除、失败不动本机数据、批量删除拦截、两机收敛。
 */
import { describe, expect, it, vi } from 'vitest'
import type { CloudSyncDataSet } from '@shared/cloud-sync-engine'
import type {
  MysqlSyncPullRequest,
  MysqlSyncPullResult,
  MysqlSyncPushRequest,
  MysqlSyncPushResult
} from '@shared/types/mysql-sync'
import {
  MysqlSyncService,
  checkMysqlSyncSafety,
  type MysqlSettingsSyncProvider
} from '../../src/renderer/lib/services/mysql-sync.service'
import { createStableChecksum } from '../../src/shared/data-checksum'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

/** 内存版 sync_records / sync_meta，行为与主进程仓库一致 */
class FakeServer {
  cursor = 0
  rows = new Map<string, any>()
  pushes: MysqlSyncPushRequest[] = []
  failPull: string | null = null
  failPush: string | null = null

  pull(request: MysqlSyncPullRequest): Promise<MysqlSyncPullResult> {
    if (this.failPull) return Promise.resolve({ success: false, error: this.failPull, errorCode: 'network' })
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
    if (this.failPush) return Promise.resolve({ success: false, error: this.failPush, errorCode: 'unknown' })

    let pushed = 0
    for (const draft of [...request.upserts, ...request.deletes]) {
      this.cursor += 1
      pushed += 1
      this.rows.set(`${draft.collection}\u0001${draft.recordKey}`, {
        ...draft,
        version: this.cursor,
        updatedAt: new Date().toISOString()
      })
    }
    return Promise.resolve({ success: true, pushed, cursor: this.cursor })
  }
}

/**
 * 生产环境的 exportAllDataForSync 永远带全部集合（空表也是空数组）。
 * 测试桩也保持一致，否则「本机可写回的集合」这份白名单会被空数据集误判成空。
 */
const ALL_SYNC_COLLECTIONS = [
  'categories', 'prompts', 'promptVariables', 'promptHistories',
  'aiConfigs', 'quickOptimizationConfigs', 'aiHistory', 'settings', 'syncTombstones',
  'githubProjects', 'githubCategories', 'installedSkills', 'skillStoreSources', 'specOrigins', 'specLinks'
]

function withAllCollections(data: CloudSyncDataSet): CloudSyncDataSet {
  const padded: CloudSyncDataSet = {}
  for (const collection of ALL_SYNC_COLLECTIONS) {
    padded[collection] = Array.isArray(data[collection]) ? data[collection] : []
  }
  return { ...padded, ...data }
}

function createDatabase(initial: CloudSyncDataSet) {
  let current = withAllCollections(clone(initial))
  const metadata = new Map<string, any>()
  const database = {
    exportAllDataForSync: vi.fn(async () => ({ success: true, data: clone(current) })),
    replaceAllData: vi.fn(async (data: CloudSyncDataSet) => {
      current = clone(data)
      return { success: true }
    }),
    getLocalSyncMetadata: vi.fn(async (key: string) => metadata.get(key) ?? null),
    setLocalSyncMetadata: vi.fn(async (key: string, value: any) => {
      metadata.set(key, clone(value))
    })
  }
  return {
    database,
    getData: () => clone(current),
    metadata
  }
}

function createService(
  initial: CloudSyncDataSet,
  server = new FakeServer(),
  settingsSync?: MysqlSettingsSyncProvider
) {
  const db = createDatabase(initial)
  const service = new MysqlSyncService({
    database: db.database as any,
    transport: server,
    settingsSync,
    identity: { getDeviceId: async () => 'device-local', nextSyncCounter: async () => 1 },
    getDeviceName: async () => '本机',
    now: () => new Date('2026-06-01T00:00:00.000Z')
  })
  return { service, server, ...db }
}

const prompt = (uuid: string, title: string, updatedAt = '2026-05-01T00:00:00.000Z') => ({
  uuid,
  id: uuid,
  title,
  content: `${title} 正文`,
  updatedAt
})

describe('MysqlSyncService 首次同步', () => {
  it('远端为空时推送本机全部记录并记住基线', async () => {
    const { service, server, metadata, database } = createService({
      prompts: [prompt('p-1', '一'), prompt('p-2', '二')]
    })

    const result = await service.runOnce()

    expect(result.success).toBe(true)
    expect(result.appliedLocal).toBe(false)
    expect(result.pushed).toBe(2)
    expect(server.pushes).toHaveLength(1)
    expect(database.replaceAllData).not.toHaveBeenCalled()

    const baseline = metadata.get('mysqlSync.baseline')
    expect(Object.keys(baseline)).toHaveLength(2)
  })

  it('第二次同步没有变化时不重复推送', async () => {
    const { service, server } = createService({ prompts: [prompt('p-1', '一')] })

    await service.runOnce()
    const second = await service.runOnce()

    expect(second.success).toBe(true)
    expect(second.pushed).toBe(0)
    expect(server.pushes).toHaveLength(1)
    expect(server.cursor).toBe(1)
  })
})

describe('MysqlSyncService 远端变更', () => {
  it('把远端新增的记录合并进本机并写回', async () => {
    const server = new FakeServer()
    // 另一台设备先推了一条
    await server.push({
      deviceId: 'device-other',
      upserts: [{
        collection: 'prompts',
        recordKey: 'uuid:p-9',
        payload: JSON.stringify(prompt('p-9', '别处写的')),
        contentHash: 'fnv1a32:whatever',
        deleted: false
      }],
      deletes: []
    })

    const { service, getData, database } = createService({ prompts: [prompt('p-1', '一')] }, server)
    const result = await service.runOnce()

    expect(result.success).toBe(true)
    expect(result.pulled).toBe(1)
    expect(result.appliedLocal).toBe(true)
    expect(database.replaceAllData).toHaveBeenCalledWith(
      expect.objectContaining({ prompts: expect.any(Array) }),
      { preserveSyncMetadata: true }
    )
    const titles = (getData().prompts || []).map((record: any) => record.title).sort()
    expect(titles).toEqual(['一', '别处写的'])
  })

  it('刚拉到的远端记录不会被原样推回去（避免回声）', async () => {
    const server = new FakeServer()
    const foreign = [prompt('p-9', '别处写的'), prompt('p-8', '别处写的二')]
    await server.push({
      deviceId: 'device-other',
      upserts: foreign.map(record => ({
        collection: 'prompts',
        recordKey: `uuid:${record.uuid}`,
        payload: JSON.stringify(record),
        contentHash: createStableChecksum(record),
        deleted: false
      })),
      deletes: []
    })

    const { service } = createService({ prompts: [] }, server)
    const first = await service.runOnce()

    expect(first.pulled).toBe(2)
    expect(first.pushed).toBe(0)

    // 下一轮同样不该推：基线已经包含这些远端行
    const second = await service.runOnce()
    expect(second.pushed).toBe(0)
  })

  it('只改内容、条数不变时也会写回', async () => {
    const server = new FakeServer()
    await server.push({
      deviceId: 'device-other',
      upserts: [{
        collection: 'prompts',
        recordKey: 'uuid:p-1',
        payload: JSON.stringify(prompt('p-1', '远端改过的标题', '2026-07-01T00:00:00.000Z')),
        contentHash: 'fnv1a32:xxxx',
        deleted: false
      }],
      deletes: []
    })

    const { service, getData } = createService({ prompts: [prompt('p-1', '老标题')] }, server)
    const result = await service.runOnce()

    expect(result.appliedLocal).toBe(true)
    expect(getData().prompts?.[0].title).toBe('远端改过的标题')
  })

  it('远端删除标记会删掉本机记录', async () => {
    const server = new FakeServer()
    await server.push({
      deviceId: 'device-other',
      upserts: [],
      deletes: [{
        collection: 'prompts',
        recordKey: 'uuid:p-1',
        payload: JSON.stringify({
          collectionName: 'prompts',
          recordKey: 'uuid:p-1',
          deletedAt: '2026-07-01T00:00:00.000Z'
        }),
        contentHash: 'fnv1a32:del',
        deleted: true
      }]
    })

    const { service, getData } = createService({ prompts: [prompt('p-1', '一')] }, server)
    const result = await service.runOnce()

    expect(result.appliedLocal).toBe(true)
    expect(getData().prompts).toEqual([])
  })
})

describe('MysqlSyncService 本机变更', () => {
  it('本机删掉的记录会以删除标记推到远端', async () => {
    // 模拟用户删除后的本机状态：记录没了，但留下了 tombstone
    const { service, server } = createService({
      prompts: [],
      syncTombstones: [
        { collectionName: 'prompts', recordKey: 'uuid:p-1', deletedAt: '2026-06-02T00:00:00.000Z' }
      ] as any
    })

    const result = await service.runOnce()

    expect(result.success).toBe(true)
    expect(result.pushed).toBe(1)
    expect(server.rows.get('prompts\u0001uuid:p-1').deleted).toBe(true)
  })
})

describe('MysqlSyncService 失败处理', () => {
  it('拉取失败时不动本机数据', async () => {
    const server = new FakeServer()
    server.failPull = '连不上数据库'
    const { service, database } = createService({ prompts: [prompt('p-1', '一')] }, server)

    const result = await service.runOnce()

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('network')
    expect(database.replaceAllData).not.toHaveBeenCalled()
  })

  it('推送失败时本机已合并但基线不前移，返回错误', async () => {
    const server = new FakeServer()
    await server.push({
      deviceId: 'device-other',
      upserts: [{
        collection: 'prompts',
        recordKey: 'uuid:p-2',
        payload: JSON.stringify(prompt('p-2', '远端')),
        contentHash: 'fnv1a32:x',
        deleted: false
      }],
      deletes: []
    })
    server.failPush = '写入超时'
    const { service, getData, metadata } = createService({ prompts: [prompt('p-1', '一')] }, server)

    const result = await service.runOnce()

    expect(result.success).toBe(false)
    expect(result.appliedLocal).toBe(true)
    expect(getData().prompts).toHaveLength(2)
    expect(metadata.get('mysqlSync.baseline')).toBeUndefined()
  })

  it('写回后条数对不上时回滚到同步前的数据', async () => {
    const server = new FakeServer()
    await server.push({
      deviceId: 'other',
      upserts: [{
        collection: 'prompts',
        recordKey: 'uuid:p-2',
        payload: JSON.stringify(prompt('p-2', '远端')),
        contentHash: 'fnv1a32:x',
        deleted: false
      }],
      deletes: []
    })

    const db = createDatabase({ prompts: [prompt('p-1', '一')] })
    db.database.replaceAllData = vi.fn(async () => ({ success: true }))
    const originalExport = db.database.exportAllDataForSync
    let exports = 0
    db.database.exportAllDataForSync = vi.fn(async () => {
      exports += 1
      const result = await originalExport()
      // 写回后的核对读取故意少一条，触发回滚
      if (exports === 2 && result.data) {
        return { success: true, data: { ...result.data, prompts: [] } }
      }
      return result
    })

    const service = new MysqlSyncService({
      database: db.database as any,
      transport: server,
      identity: { getDeviceId: async () => 'device-local', nextSyncCounter: async () => 1 },
      now: () => new Date('2026-06-01T00:00:00.000Z')
    })

    const result = await service.runOnce()

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('local-apply')
    // 回滚调用：第二次写回用的是同步前的数据
    expect(db.database.replaceAllData).toHaveBeenCalledTimes(2)
  })
})

describe('MysqlSyncService 安全阀', () => {
  it('合并会删掉大半记录时中止，不写回', async () => {
    const many = Array.from({ length: 30 }, (_, index) => prompt(`p-${index}`, `第 ${index} 条`))
    const server = new FakeServer()
    // 远端只有一条 tombstone，对应其中 25 条中的一条：这里用全量删除标记模拟异常
    for (const record of many.slice(0, 25)) {
      await server.push({
        deviceId: 'other',
        upserts: [],
        deletes: [{
          collection: 'prompts',
          recordKey: `uuid:${record.uuid}`,
          payload: JSON.stringify({
            collectionName: 'prompts',
            recordKey: `uuid:${record.uuid}`,
            deletedAt: '2026-07-01T00:00:00.000Z'
          }),
          contentHash: `fnv1a32:${record.uuid}`,
          deleted: true
        }]
      })
    }

    const { service, database } = createService({ prompts: many }, server)
    const result = await service.runOnce()

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('safety-blocked')
    expect(database.replaceAllData).not.toHaveBeenCalled()
  })

  it('allowMassDeletion 可以放行', async () => {
    const many = Array.from({ length: 30 }, (_, index) => prompt(`p-${index}`, `第 ${index} 条`))
    const server = new FakeServer()
    for (const record of many.slice(0, 25)) {
      await server.push({
        deviceId: 'other',
        upserts: [],
        deletes: [{
          collection: 'prompts',
          recordKey: `uuid:${record.uuid}`,
          payload: JSON.stringify({
            collectionName: 'prompts',
            recordKey: `uuid:${record.uuid}`,
            deletedAt: '2026-07-01T00:00:00.000Z'
          }),
          contentHash: `fnv1a32:${record.uuid}`,
          deleted: true
        }]
      })
    }

    const { service } = createService({ prompts: many }, server)
    const result = await service.runOnce({ allowMassDeletion: true })
    expect(result.success).toBe(true)
  })

  it('checkMysqlSyncSafety 只在大批量减少时拦截', () => {
    const local = { prompts: Array.from({ length: 30 }, (_, index) => prompt(`p-${index}`, 'x')) }
    expect(checkMysqlSyncSafety(local, { prompts: local.prompts.slice(0, 29) }).blocked).toBe(false)
    expect(checkMysqlSyncSafety(local, { prompts: local.prompts.slice(0, 5) }).blocked).toBe(true)
  })
})

describe('MysqlSyncService 分页与并发', () => {
  it('远端数据多于一页时继续拉取', async () => {
    const server = new FakeServer()
    for (let index = 0; index < 600; index++) {
      await server.push({
        deviceId: 'other',
        upserts: [{
          collection: 'prompts',
          recordKey: `uuid:bulk-${index}`,
          payload: JSON.stringify(prompt(`bulk-${index}`, `批量 ${index}`)),
          contentHash: `fnv1a32:${index}`,
          deleted: false
        }],
        deletes: []
      })
    }

    const { service } = createService({}, server)
    const result = await service.runOnce()

    expect(result.success).toBe(true)
    expect(result.pulled).toBe(600)
    expect(result.appliedLocal).toBe(true)
  })

  it('同步进行中再次调用返回 busy', async () => {
    const { service } = createService({ prompts: [prompt('p-1', '一')] })
    const [first, second] = await Promise.all([service.runOnce(), service.runOnce()])
    const results = [first, second]
    expect(results.filter(result => result.success)).toHaveLength(1)
    expect(results.some(result => result.errorCode === 'busy')).toBe(true)
  })

  it('两台机器互相同步后数据一致', async () => {
    const server = new FakeServer()
    const machineA = createService({ prompts: [prompt('a-1', 'A 的记录')] }, server)
    const machineB = createService({ prompts: [prompt('b-1', 'B 的记录')] }, server)

    await machineA.service.runOnce()
    await machineB.service.runOnce()
    await machineA.service.runOnce()

    const titlesA = (machineA.getData().prompts || []).map((record: any) => record.title).sort()
    const titlesB = (machineB.getData().prompts || []).map((record: any) => record.title).sort()
    expect(titlesB).toEqual(['A 的记录', 'B 的记录'])
    expect(titlesA).toEqual(titlesB)
  })
})

describe('MysqlSyncService 用户配置通道', () => {
  it('本机配置变化时随业务数据一起推送到 MySQL', async () => {
    const bytes = new TextEncoder().encode('encrypted-config')
    const provider: MysqlSettingsSyncProvider = {
      buildOutgoingForTransport: vi.fn(async () => ({
        status: 'ok' as const, bytes, checksum: 'cfg-hash-1'
      })),
      applyRemoteBytes: vi.fn(async () => ({ status: 'downloaded', appliedIds: [] }))
    }
    const { service, server } = createService({}, new FakeServer(), provider)

    const result = await service.runOnce()

    expect(result.configPushed).toBe(true);
    expect(server.pushes[0].upserts).toEqual([
      expect.objectContaining({
        collection: '__settings_sync',
        recordKey: 'payload',
        contentHash: 'cfg-hash-1'
      })
    ]);
  });

  it('远端配置会被应用，且相同配置不会回声推送', async () => {
    const server = new FakeServer();
    await server.push({
      deviceId: 'other',
      upserts: [{
        collection: '__settings_sync',
        recordKey: 'payload',
        payload: 'encrypted-config-from-remote',
        contentHash: 'cfg-hash-2',
        deleted: false
      }],
      deletes: []
    });
    const applyRemoteBytes = vi.fn(async () => ({ status: 'downloaded', appliedIds: ['theme-legacy'] }));
    const provider: MysqlSettingsSyncProvider = {
      buildOutgoingForTransport: vi.fn(async (baseline) => ({
        status: baseline === 'cfg-hash-2' ? 'unchanged' as const : 'ok' as const,
        bytes: baseline === 'cfg-hash-2' ? null : new TextEncoder().encode('encrypted-config'),
        checksum: 'cfg-hash-2'
      })),
      applyRemoteBytes
    };
    const { service } = createService({}, server, provider);

    const result = await service.runOnce();

    expect(result.configApplied).toBe(true);
    expect(result.configPushed).toBe(false);
    expect(applyRemoteBytes).toHaveBeenCalledTimes(1);
    expect(provider.buildOutgoingForTransport).toHaveBeenCalledWith('cfg-hash-2');
  });
});

describe('MysqlSyncService 远端残留集合', () => {
  it('远端有本机不再同步的集合时不参与合并，同步照常成功', async () => {
    const server = new FakeServer();
    await server.push({
      deviceId: 'other',
      upserts: [
        {
          collection: 'agentProjects',
          recordKey: 'path:D://old-project',
          payload: JSON.stringify({ path: 'D://old-project', name: '旧项目' }),
          contentHash: 'fnv1a32:leftover',
          deleted: false
        },
        {
          collection: 'prompts',
          recordKey: 'uuid:remote-1',
          payload: JSON.stringify(prompt('remote-1', '远端')),
          contentHash: 'fnv1a32:remote-1',
          deleted: false
        }
      ],
      deletes: []
    });

    const { service, getData } = createService({ prompts: [prompt('p-1', '本机')] }, server);
    const result = await service.runOnce();

    expect(result.success).toBe(true);
    expect(result.appliedLocal).toBe(true);
    // 远端残留的 agentProjects 不参与合并，写回的合并结果里根本没有这张表
    expect((getData() as any).agentProjects).toBeUndefined();
    expect(result.pulled).toBe(1);
    expect(
      (result.skipped || []).some(
        (item) => item.collection === 'agentProjects' && item.reason === 'unsupported-collection'
      )
    ).toBe(true);
  });
});
