// @vitest-environment node

/**
 * MySQL 连接与建表（阶段 A）：连接参数、建表语句、错误分类、连接释放。
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('mysql2/promise', () => ({
  default: {
    createConnection: vi.fn(async () => {
      throw new Error('测试里必须注入 createConnection')
    })
  }
}))

const { buildConnectionOptions, buildSchemaStatements, MysqlSyncClient } = await import(
  '../../src/main/mysql/mysql-client'
)

const baseSettings = {
  host: 'db.example.com',
  port: 3306,
  user: 'sync',
  password: 'secret',
  database: 'xiaoma',
  ssl: true,
  allowSelfSigned: false
}

interface FakeConnection {
  query: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
}

function createFakeConnection(queryImpl: (sql: string, values?: unknown[]) => Promise<unknown>): FakeConnection {
  return {
    query: vi.fn((first: unknown, second?: unknown) => {
      // withQueryTimeout 会把 (sql, values) 合成单个 options 对象注入第一个参数，
      // 假连接按真实 mysql2 的解析方式还原 SQL 与 values，保持原有按语句分支的断言。
      if (first !== null && typeof first === 'object') {
        const options = first as { sql?: string; values?: unknown[] }
        return queryImpl(options.sql ?? '', options.values)
      }
      return queryImpl(String(first), Array.isArray(second) ? second : undefined)
    }),
    end: vi.fn(async () => undefined)
  }
}

describe('buildConnectionOptions', () => {
  it('关闭 TLS 时不带 ssl 选项', () => {
    const options = buildConnectionOptions({ ...baseSettings, ssl: false })
    expect(options.ssl).toBeUndefined()
    expect(options.host).toBe('db.example.com')
    expect(options.multipleStatements).toBe(false)
  })

  it('开启 TLS 时默认校验证书', () => {
    const options = buildConnectionOptions(baseSettings)
    expect(options.ssl).toEqual({ rejectUnauthorized: true })
  })

  it('允许自签证书时不校验证书链', () => {
    const options = buildConnectionOptions({ ...baseSettings, allowSelfSigned: true })
    expect(options.ssl).toEqual({ rejectUnauthorized: false })
  })

  it('includeDatabase=false 时不指定库，用来单独验证认证', () => {
    expect(buildConnectionOptions(baseSettings, { includeDatabase: false }).database).toBeUndefined()
    expect(buildConnectionOptions(baseSettings).database).toBe('xiaoma')
  })
})

describe('MysqlSyncClient.listDatabases', () => {
  it('过滤系统库并按名称排序', async () => {
    const connection = createFakeConnection(async sql => {
      if (/SHOW DATABASES/i.test(sql)) {
        return [
          [
            { Database: 'mysql' },
            { Database: 'zhen1hua' },
            { Database: 'information_schema' },
            { Database: 'xiaoma_guohe' },
            { Database: 'performance_schema' },
            { Database: 'sys' }
          ],
          []
        ]
      }
      return [{}, []]
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.listDatabases(baseSettings)

    expect(result.success).toBe(true)
    expect(result.databases).toEqual(['xiaoma_guohe', 'zhen1hua'])
    expect(connection.end).toHaveBeenCalled()
  })

  it('账号连不上时把错误分类带回去', async () => {
    const client = new MysqlSyncClient({
      createConnection: async () => {
        throw Object.assign(new Error("Access denied for user 'sync'@'1.2.3.4'"), {
          code: 'ER_ACCESS_DENIED_ERROR',
          errno: 1045
        })
      }
    })

    const result = await client.listDatabases(baseSettings)

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('auth')
  })
})

describe('buildSchemaStatements', () => {
  it('生成四张表并带上表前缀', () => {
    const statements = buildSchemaStatements('xiaoma_')
    expect(statements.map(item => item.table)).toEqual([
      'xiaoma_sync_meta',
      'xiaoma_sync_devices',
      'xiaoma_sync_records',
      'xiaoma_agent_project_snapshots'
    ])
    for (const item of statements) {
      expect(item.sql).toContain(`CREATE TABLE IF NOT EXISTS \`${item.table}\``)
      expect(item.sql).toContain('ENGINE=InnoDB')
    }
  })

  it('记录表带 tombstone 列与版本索引', () => {
    const records = buildSchemaStatements('x_').find(item => item.table.endsWith('sync_records'))
    expect(records?.sql).toContain('`deleted_at` DATETIME(3) NULL')
    expect(records?.sql).toContain('`version` BIGINT UNSIGNED NOT NULL')
    expect(records?.sql).toContain('KEY `idx_version`')
    expect(records?.sql).toContain('PRIMARY KEY (`workspace_id`, `collection`, `record_key`)')
  })

  it('快照表以设备为唯一键，一台机一行', () => {
    const snapshots = buildSchemaStatements('x_').find(item => item.table.endsWith('agent_project_snapshots'))
    expect(snapshots?.sql).toContain('`payload` LONGTEXT NOT NULL')
    expect(snapshots?.sql).toContain('`content_hash` VARCHAR(80)')
    expect(snapshots?.sql).toContain('PRIMARY KEY (`workspace_id`, `device_id`)')
  })

  it('非法前缀被规范化，不会拼出注入语句', () => {
    const statements = buildSchemaStatements('`p`; DROP TABLE x;--')
    for (const item of statements) {
      expect(item.table).toMatch(/^[A-Za-z0-9_]+(sync_(meta|devices|records)|agent_project_snapshots)$/)
      expect(item.sql).not.toContain('DROP TABLE')
    }
  })
})

describe('MysqlSyncClient.testConnection', () => {
  it('连上后返回服务端版本与可访问库，并关闭连接', async () => {
    const sqls: string[] = []
    const connection = createFakeConnection(async sql => {
      sqls.push(sql)
      if (/SELECT VERSION/i.test(sql)) return [[{ version: '8.0.36' }], []]
      if (/SHOW DATABASES/i.test(sql)) {
        return [[{ Database: 'xiaoma' }, { Database: 'mysql' }], []]
      }
      return [{}, []]
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.testConnection(baseSettings)

    expect(result.success).toBe(true)
    expect(result.serverVersion).toBe('8.0.36')
    expect(result.databases).toEqual(['xiaoma'])
    expect(sqls.some(sql => sql.includes('USE `xiaoma`'))).toBe(true)
    expect(connection.end).toHaveBeenCalled()
  })

  it('先不带库名连接：库名填错时不会被误报成密码错', async () => {
    const created: any[] = []
    const connection = createFakeConnection(async sql => {
      if (/SELECT VERSION/i.test(sql)) return [[{ version: '8.0.36' }], []]
      if (/SHOW DATABASES/i.test(sql)) return [[{ Database: 'zhen1hua' }], []]
      return [{}, []]
    })
    const client = new MysqlSyncClient({
      createConnection: async options => {
        created.push(options)
        return connection as any
      }
    })

    const result = await client.testConnection(baseSettings)

    // 第一次连接不带 database，先单独验认证
    expect(created[0].database).toBeUndefined()
    expect(result.success).toBe(false)
    expect(result.databaseMissing).toBe(true)
    expect(result.errorCode).toBe('database')
    expect(result.databases).toEqual(['zhen1hua'])
  })

  it('库存在但没有权限时归为 permission', async () => {
    const connection = createFakeConnection(async sql => {
      if (/SELECT VERSION/i.test(sql)) return [[{ version: '8.0.36' }], []]
      if (/SHOW DATABASES/i.test(sql)) return [[{ Database: 'xiaoma' }], []]
      if (/USE /i.test(sql)) {
        throw Object.assign(new Error('SELECT command denied to user'), { errno: 1142 })
      }
      return [{}, []]
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.testConnection(baseSettings)

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('permission')
  })

  it('服务端不允许 SHOW DATABASES 时跳过库名校验，不判成失败', async () => {
    const connection = createFakeConnection(async sql => {
      if (/SELECT VERSION/i.test(sql)) return [[{ version: '8.0.36' }], []]
      if (/SHOW DATABASES/i.test(sql)) {
        throw Object.assign(new Error('SHOW command denied'), { errno: 1142 })
      }
      return [{}, []]
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.testConnection(baseSettings)

    expect(result.success).toBe(true)
    expect(result.databases).toBeUndefined()
  })

  it('密码错误时归为 auth，且仍然关闭连接', async () => {
    const connection = createFakeConnection(async () => {
      throw Object.assign(new Error("Access denied for user 'sync'@'1.2.3.4'"), {
        code: 'ER_ACCESS_DENIED_ERROR',
        errno: 1045
      })
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.testConnection(baseSettings)

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('auth')
    expect(connection.end).toHaveBeenCalled()
  })

  it('建立连接就失败时也能分类，不会漏关连接', async () => {
    const client = new MysqlSyncClient({
      createConnection: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:3306'), { code: 'ECONNREFUSED' })
      }
    })

    const result = await client.testConnection(baseSettings)

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('network')
  })

  it('自签名证书失败时带上 certificateUntrusted，界面据此给一键接受', async () => {
    const client = new MysqlSyncClient({
      createConnection: async () => {
        throw Object.assign(new Error('self-signed certificate in certificate chain'), {
          code: 'HANDSHAKE_SSL_ERROR'
        })
      }
    })

    const result = await client.testConnection(baseSettings)

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('tls')
    expect(result.certificateUntrusted).toBe(true)
  })

  it('非证书类错误不带 certificateUntrusted 标记', async () => {
    const client = new MysqlSyncClient({
      createConnection: async () => {
        throw Object.assign(new Error("Access denied for user 'sync'@'1.2.3.4'"), {
          code: 'ER_ACCESS_DENIED_ERROR',
          errno: 1045
        })
      }
    })

    const result = await client.testConnection(baseSettings)

    expect(result.certificateUntrusted).toBeUndefined()
  })
})

describe('MysqlSyncClient.ensureSchema', () => {
  it('依次执行四条建表语句', async () => {
    const executed: string[] = []
    const connection = createFakeConnection(async sql => {
      executed.push(sql)
      return [{}, []]
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.ensureSchema(baseSettings, 'xiaoma_')

    expect(result.success).toBe(true)
    expect(result.tables).toEqual([
      'xiaoma_sync_meta',
      'xiaoma_sync_devices',
      'xiaoma_sync_records',
      'xiaoma_agent_project_snapshots'
    ])
    expect(executed).toHaveLength(4)
    expect(executed[0]).toContain('xiaoma_sync_meta')
    expect(executed[3]).toContain('xiaoma_agent_project_snapshots')
    expect(connection.end).toHaveBeenCalled()
  })

  it('没有建表权限时归为 permission，并指出是建表阶段', async () => {
    const connection = createFakeConnection(async () => {
      throw Object.assign(new Error('CREATE command denied to user'), { errno: 1142 })
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.ensureSchema(baseSettings, 'xiaoma_')

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('permission')
  })

  it('无法归类的建表失败标记为 schema', async () => {
    const connection = createFakeConnection(async () => {
      throw new Error('Specified key was too long')
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.ensureSchema(baseSettings, 'xiaoma_')

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('schema')
  })
})
