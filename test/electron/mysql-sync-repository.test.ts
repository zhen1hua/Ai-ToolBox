// @vitest-environment node

/**
 * MySQL 同步读写层（阶段 C1）：
 * - pull 按 version 增量取、游标只前进
 * - push 在事务里原子分配版本号并推进 sync_meta.cursor
 */
import { describe, expect, it, vi } from 'vitest'
import { MYSQL_SYNC_PULL_DEFAULT_LIMIT, MYSQL_SYNC_PULL_MAX_LIMIT, MysqlSyncRepository } from '../../src/main/mysql/mysql-sync-repository'

const settings = {
  host: 'db.example.com',
  port: 3306,
  user: 'sync',
  password: 'secret',
  database: 'xiaoma',
  ssl: true,
  allowSelfSigned: false
}

type QueryHandler = (sql: string, params: unknown[]) => unknown

function createConnection(handler: QueryHandler) {
  const calls: { sql: string; params: unknown[] }[] = []
  const connection = {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params })
      return handler(sql, params)
    }),
    beginTransaction: vi.fn(async () => undefined),
    commit: vi.fn(async () => undefined),
    rollback: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined)
  }
  return { connection, calls }
}

function createRepository(handler: QueryHandler) {
  const created: ReturnType<typeof createConnection>[] = []
  const repository = new MysqlSyncRepository({
    createConnection: async () => {
      const fake = createConnection(handler)
      created.push(fake)
      return fake.connection as any
    }
  })
  return { repository, created }
}

describe('MysqlSyncRepository.pullRecords', () => {
  it('按 version 增量读取并映射字段', async () => {
    const { repository, created } = createRepository(() => [
      [
        {
          collection: 'prompts',
          record_key: 'uuid:p-1',
          payload: '{"uuid":"p-1"}',
          content_hash: 'fnv1a32:00000000',
          version: 12,
          updated_at: '2026-05-01 10:00:00.000',
          deleted_at: null
        },
        {
          collection: 'prompts',
          record_key: 'uuid:p-2',
          payload: '{"collectionName":"prompts"}',
          content_hash: 'fnv1a32:11111111',
          version: 15,
          updated_at: '2026-05-01 10:00:01.000',
          deleted_at: '2026-05-01 10:00:01.000'
        }
      ]
    ])

    const result = await repository.pullRecords(settings, 'xiaoma_', 'team-a', 10, 100)

    expect(result.success).toBe(true)
    expect(result.cursor).toBe(15)
    expect(result.hasMore).toBe(false)
    expect(result.records).toHaveLength(2)
    expect(result.records?.[0]).toMatchObject({
      collection: 'prompts',
      recordKey: 'uuid:p-1',
      version: 12,
      deleted: false
    })
    expect(result.records?.[1].deleted).toBe(true)
    expect(result.records?.[1].updatedAt).toMatch(/^2026-05-01T/)

    const sql = created[0].calls[0].sql
    expect(sql).toContain('FROM `xiaoma_sync_records`')
    expect(sql).toContain('version > ?')
    expect(created[0].calls[0].params).toEqual(['team-a', 10, 100])
    expect(created[0].connection.end).toHaveBeenCalled()
  })

  it('没有新数据时游标保持入参', async () => {
    const { repository } = createRepository(() => [[]])
    const result = await repository.pullRecords(settings, 'xiaoma_', 'w', 42)
    expect(result).toMatchObject({ success: true, cursor: 42, hasMore: false })
    expect(result.records).toEqual([])
  })

  it('limit 非法时用默认值，超过上限时夹到上限', async () => {
    const { repository, created } = createRepository(() => [[]])

    await repository.pullRecords(settings, 'xiaoma_', 'w', 0)
    expect(created[0].calls[0].params[2]).toBe(MYSQL_SYNC_PULL_DEFAULT_LIMIT)

    await repository.pullRecords(settings, 'xiaoma_', 'w', 0, 999999)
    expect(created[1].calls[0].params[2]).toBe(MYSQL_SYNC_PULL_MAX_LIMIT)
  })

  it('整页数据时提示还有下一页', async () => {
    const { repository } = createRepository(() => [[
      { collection: 'prompts', record_key: 'uuid:1', payload: '{}', content_hash: 'h', version: 1, updated_at: null, deleted_at: null },
      { collection: 'prompts', record_key: 'uuid:2', payload: '{}', content_hash: 'h', version: 2, updated_at: null, deleted_at: null }
    ]])
    const result = await repository.pullRecords(settings, 'xiaoma_', 'w', 0, 2)
    expect(result.hasMore).toBe(true)
  })

  it('连不上时返回分类后的错误并关闭连接', async () => {
    const { repository, created } = createRepository(() => {
      const error: any = new Error('connect ECONNREFUSED')
      error.code = 'ECONNREFUSED'
      throw error
    })

    const result = await repository.pullRecords(settings, 'xiaoma_', 'w', 0)

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('network')
    expect(created[0].connection.end).toHaveBeenCalled()
  })

  it('丢弃缺少主键字段的坏行', async () => {
    const { repository } = createRepository(() => [[
      { collection: '', record_key: 'uuid:1', payload: '{}', content_hash: 'h', version: 3, updated_at: null, deleted_at: null },
      { collection: 'prompts', record_key: 'uuid:2', payload: '{}', content_hash: 'h', version: 4, updated_at: null, deleted_at: null }
    ]])
    const result = await repository.pullRecords(settings, 'xiaoma_', 'w', 0)
    expect(result.records).toHaveLength(1)
    expect(result.cursor).toBe(4)
  })
})

describe('MysqlSyncRepository.pushRecords', () => {
  function transactionHandler(cursorRows: unknown[] = [{ cursor: 7 }]): QueryHandler {
    return (sql) => {
      if (sql.includes('SELECT `cursor`')) return [cursorRows]
      return [{}]
    }
  }

  it('事务内递增分配版本号并推进游标', async () => {
    const { repository, created } = createRepository(transactionHandler())

    const result = await repository.pushRecords(settings, 'xiaoma_', 'team-a', {
      deviceId: 'device-1',
      deviceName: '家里的电脑',
      upserts: [
        { collection: 'prompts', recordKey: 'uuid:p-1', payload: '{"a":1}', contentHash: 'h1', deleted: false },
        { collection: 'prompts', recordKey: 'uuid:p-2', payload: '{"a":2}', contentHash: 'h2', deleted: false }
      ],
      deletes: [
        { collection: 'prompts', recordKey: 'uuid:p-3', payload: '{"d":1}', contentHash: 'h3', deleted: true }
      ]
    })

    expect(result).toMatchObject({ success: true, pushed: 3, cursor: 10 })

    const { connection, calls } = created[0]
    expect(connection.beginTransaction).toHaveBeenCalled()
    expect(connection.commit).toHaveBeenCalled()

    const inserts = calls.filter(call => call.sql.includes('INSERT INTO `xiaoma_sync_records`'))
    // 一批写进同一条多行 INSERT，version 是每个行的第 6 个参数
    expect(inserts).toHaveLength(1)
    const inserted = inserts[0]
    const versions = (inserted.params as unknown[]).filter((_, index) => index % 6 === 5)
    expect(versions).toEqual([8, 9, 10])
    // 删除行的 deleted_at 用 CURRENT_TIMESTAMP，存活记录传 NULL
    expect(inserted.sql).toContain('CURRENT_TIMESTAMP(3), NULL)')
    expect(inserted.sql).toContain('CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))')

    const cursorUpdate = calls.find(call => call.sql.includes('UPDATE `xiaoma_sync_meta`'))
    expect(cursorUpdate?.params).toEqual([10, 'team-a'])

    const deviceUpsert = calls.find(call => call.sql.includes('INSERT INTO `xiaoma_sync_devices`'))
    expect(deviceUpsert?.params).toEqual(['team-a', 'device-1', '家里的电脑', 10])
  })

  it('超过批次上限时拆成多条多行 INSERT，版本号仍然连续', async () => {
    const { repository, created } = createRepository(transactionHandler())

    const upserts = Array.from({ length: 250 }, (_, index) => ({
      collection: 'prompts',
      recordKey: `uuid:p-${index}`,
      payload: `{"i":${index}}`,
      contentHash: `h${index}`,
      deleted: false
    }))

    const result = await repository.pushRecords(settings, 'xiaoma_', 'w', {
      deviceId: 'd',
      upserts,
      deletes: []
    })

    expect(result).toMatchObject({ success: true, pushed: 250, cursor: 257 })

    const inserts = created[0].calls.filter(call => call.sql.includes('INSERT INTO `xiaoma_sync_records`'))
    expect(inserts).toHaveLength(3)
    // 每行 6 个占位符
    expect(inserts.map(call => (call.params as unknown[]).length / 6)).toEqual([100, 100, 50])

    const versions = inserts.flatMap(call =>
      (call.params as unknown[]).filter((_, index) => index % 6 === 5)
    )
    expect(versions[0]).toBe(8)
    expect(versions[249]).toBe(257)
    expect(new Set(versions).size).toBe(250)
  })

  it('sync_meta 还没有行时先插入再取游标', async () => {
    const { repository, created } = createRepository(() => [[{ cursor: 0 }]])
    await repository.pushRecords(settings, 'xiaoma_', 'w', {
      deviceId: 'd',
      upserts: [{ collection: 'settings', recordKey: 'key:theme', payload: '{}', contentHash: 'h', deleted: false }],
      deletes: []
    })

    const sqls = created[0].calls.map(call => call.sql)
    expect(sqls[0]).toContain('INSERT INTO `xiaoma_sync_meta`')
    expect(sqls[1]).toContain('FOR UPDATE')
  })

  it('cursor 是 MySQL 8 保留字，所有语句里都必须加反引号', async () => {
    const { repository, created } = createRepository(() => [[{ cursor: 0 }]])
    await repository.pushRecords(settings, 'xiaoma_', 'w', {
      deviceId: 'd',
      upserts: [{ collection: 'settings', recordKey: 'key:theme', payload: '{}', contentHash: 'h', deleted: false }],
      deletes: []
    })

    const sqls = created[0].calls.map(call => call.sql)
    const touchingCursor = sqls.filter(sql => /\bcursor\b/i.test(sql.replace(/`cursor`/g, '')))
    expect(touchingCursor).toEqual([])
  })

  it('空批次不连数据库', async () => {
    const { repository, created } = createRepository(transactionHandler())
    const result = await repository.pushRecords(settings, 'xiaoma_', 'w', {
      deviceId: 'd',
      upserts: [],
      deletes: []
    })
    expect(result).toMatchObject({ success: true, pushed: 0 })
    expect(created).toHaveLength(0)
  })

  it('缺设备标识时直接报配置错误', async () => {
    const { repository, created } = createRepository(transactionHandler())
    const result = await repository.pushRecords(settings, 'xiaoma_', 'w', {
      deviceId: '  ',
      upserts: [{ collection: 'prompts', recordKey: 'k', payload: '{}', contentHash: 'h', deleted: false }],
      deletes: []
    })
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('config')
    expect(created).toHaveLength(0)
  })

  it('写库失败时回滚且不提交', async () => {
    const { repository, created } = createRepository((sql) => {
      if (sql.includes('SELECT cursor')) return [[{ cursor: 1 }]]
      if (sql.includes('INSERT INTO `xiaoma_sync_records`')) {
        const error: any = new Error('Lock wait timeout exceeded')
        error.code = 'ER_LOCK_WAIT_TIMEOUT'
        throw error
      }
      return [{}]
    })

    const result = await repository.pushRecords(settings, 'xiaoma_', 'w', {
      deviceId: 'd',
      upserts: [{ collection: 'prompts', recordKey: 'k', payload: '{}', contentHash: 'h', deleted: false }],
      deletes: []
    })

    expect(result.success).toBe(false)
    expect(created[0].connection.rollback).toHaveBeenCalled()
    expect(created[0].connection.commit).not.toHaveBeenCalled()
  })

  it('表前缀里的非法字符被清掉', async () => {
    const { repository, created } = createRepository(transactionHandler())
    await repository.pushRecords(settings, 'bad-prefix;', 'w', {
      deviceId: 'd',
      upserts: [{ collection: 'prompts', recordKey: 'k', payload: '{}', contentHash: 'h', deleted: false }],
      deletes: []
    })
    const sqls = created[0].calls.map(call => call.sql).join('\n')
    expect(sqls).toContain('`badprefixsync_meta`')
    expect(sqls).not.toContain('bad-prefix')
  })
})

describe('MysqlSyncRepository 快照表', () => {
  it('内容没变时跳过写入', async () => {
    const { repository } = createRepository((sql) => {
      if (sql.includes('SELECT content_hash')) {
        return [[{ content_hash: 'fnv1a32:same', device_name: 'PC1' }]]
      }
      return [[]]
    })

    const result = await repository.upsertAgentProjectSnapshot(settings, 'xiaoma_', 'team-a', {
      deviceId: 'pc-1',
      deviceName: 'PC1',
      scannedAt: '2026-12-06T02:00:00.000Z',
      payload: '{"projects":[]}',
      contentHash: 'fnv1a32:same'
    })

    expect(result.success).toBe(true)
    expect(result.skipped).toBe(true)
    expect(result.written).toBe(false)
  })

  it('内容没变但主机名改了，只更新设备名、不重写 payload', async () => {
    const { repository, created } = createRepository((sql) => {
      if (sql.includes('SELECT content_hash')) {
        return [[{ content_hash: 'fnv1a32:same', device_name: 'DESKTOP-OLD' }]]
      }
      return [[]]
    })

    const result = await repository.upsertAgentProjectSnapshot(settings, 'xiaoma_', 'team-a', {
      deviceId: 'pc-1',
      deviceName: 'DESKTOP-NEW',
      scannedAt: '2026-12-06T02:00:00.000Z',
      payload: '{"projects":[]}',
      contentHash: 'fnv1a32:same'
    })

    expect(result.success).toBe(true)
    expect(result.written).toBe(true)
    expect(result.skipped).toBeFalsy()
    const sqls = created[0].calls.map(call => call.sql).join('\n')
    // 只改名字，不该再走整行 upsert
    expect(sqls).toContain('UPDATE')
    expect(sqls).toContain('device_name = ?')
    expect(sqls).not.toContain('ON DUPLICATE KEY UPDATE')
    // payload 不能被动过
    const renameCall = created[0].calls.find(call => call.sql.includes('SET device_name = ?'))
    expect(renameCall?.params).toContain('DESKTOP-NEW')
    expect(JSON.stringify(renameCall?.params)).not.toContain('projects')
  })

  it('内容变化时 upsert，并以设备为唯一键', async () => {
    const { repository, created } = createRepository((sql) => {
      if (sql.includes('SELECT content_hash')) return [[{ content_hash: 'fnv1a32:old' }]]
      return [[]]
    })

    const result = await repository.upsertAgentProjectSnapshot(settings, 'xiaoma_', 'team-a', {
      deviceId: 'pc-1',
      deviceName: 'PC1',
      scannedAt: '2026-12-06T02:00:00.000Z',
      payload: '{"projects":[{"name":"a"}]}',
      contentHash: 'fnv1a32:new'
    })

    expect(result.success).toBe(true)
    expect(result.written).toBe(true)
    const sqls = created[0].calls.map(call => call.sql).join('\n')
    expect(sqls).toContain('xiaoma_agent_project_snapshots')
    expect(sqls).toContain('ON DUPLICATE KEY UPDATE')
  })

  it('表不存在时返回 missingTable，而不是抛错', async () => {
    const { repository } = createRepository(() => {
      throw Object.assign(new Error('Table does not exist'), { errno: 1146 })
    })

    const result = await repository.upsertAgentProjectSnapshot(settings, 'xiaoma_', 'team-a', {
      deviceId: 'pc-1',
      payload: '{}',
      contentHash: 'h'
    })

    expect(result.success).toBe(false)
    expect(result.missingTable).toBe(true)
    expect(result.errorCode).toBe('schema')
  })

  it('读取时排除本机与历史 ID，并映射字段', async () => {
    const { repository, created } = createRepository(() => [
      [
        {
          device_id: 'pc-2',
          device_name: 'PC2',
          scanned_at: '2026-12-06 02:00:00.000',
          payload: '{"projects":[]}'
        }
      ]
    ])

    const result = await repository.listAgentProjectSnapshots(settings, 'xiaoma_', 'team-a', ['pc-1', 'pc-old'])

    expect(result.success).toBe(true)
    expect(result.snapshots).toHaveLength(1)
    expect(result.snapshots?.[0]).toMatchObject({ deviceId: 'pc-2', deviceName: 'PC2' })
    const call = created[0].calls[0]
    expect(call.sql).toContain('device_id NOT IN (?, ?)')
    expect(call.params).toEqual(['team-a', 'pc-1', 'pc-old'])
  })

  it('表不存在时读快照返回空列表', async () => {
    const { repository } = createRepository(() => {
      throw Object.assign(new Error('no table'), { errno: 1146 })
    })

    const result = await repository.listAgentProjectSnapshots(settings, 'xiaoma_', 'team-a', [])

    expect(result.success).toBe(true)
    expect(result.snapshots).toEqual([])
    expect(result.missingTable).toBe(true)
  })
})
