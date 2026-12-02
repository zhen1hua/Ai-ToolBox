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
  database: 'aigist',
  ssl: true,
  allowSelfSigned: false
}

interface FakeConnection {
  query: ReturnType<typeof vi.fn>
  end: ReturnType<typeof vi.fn>
}

function createFakeConnection(queryImpl: (sql: string) => Promise<unknown>): FakeConnection {
  return {
    query: vi.fn(queryImpl),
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
})

describe('buildSchemaStatements', () => {
  it('生成三张表并带上表前缀', () => {
    const statements = buildSchemaStatements('aigist_')
    expect(statements.map(item => item.table)).toEqual([
      'aigist_sync_meta',
      'aigist_sync_devices',
      'aigist_sync_records'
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

  it('非法前缀被规范化，不会拼出注入语句', () => {
    const statements = buildSchemaStatements('`p`; DROP TABLE x;--')
    for (const item of statements) {
      expect(item.table).toMatch(/^[A-Za-z0-9_]+sync_(meta|devices|records)$/)
      expect(item.sql).not.toContain('DROP TABLE')
    }
  })
})

describe('MysqlSyncClient.testConnection', () => {
  it('连上后返回服务端版本，并关闭连接', async () => {
    const connection = createFakeConnection(async () => [[{ version: '8.0.36' }], []])
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.testConnection(baseSettings)

    expect(result).toEqual({ success: true, serverVersion: '8.0.36' })
    expect(connection.query).toHaveBeenCalledWith('SELECT VERSION() AS version')
    expect(connection.end).toHaveBeenCalled()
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
})

describe('MysqlSyncClient.ensureSchema', () => {
  it('依次执行三条建表语句', async () => {
    const executed: string[] = []
    const connection = createFakeConnection(async sql => {
      executed.push(sql)
      return [{}, []]
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.ensureSchema(baseSettings, 'aigist_')

    expect(result.success).toBe(true)
    expect(result.tables).toEqual(['aigist_sync_meta', 'aigist_sync_devices', 'aigist_sync_records'])
    expect(executed).toHaveLength(3)
    expect(executed[0]).toContain('aigist_sync_meta')
    expect(connection.end).toHaveBeenCalled()
  })

  it('没有建表权限时归为 permission，并指出是建表阶段', async () => {
    const connection = createFakeConnection(async () => {
      throw Object.assign(new Error('CREATE command denied to user'), { errno: 1142 })
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.ensureSchema(baseSettings, 'aigist_')

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('permission')
  })

  it('无法归类的建表失败标记为 schema', async () => {
    const connection = createFakeConnection(async () => {
      throw new Error('Specified key was too long')
    })
    const client = new MysqlSyncClient({ createConnection: async () => connection as any })

    const result = await client.ensureSchema(baseSettings, 'aigist_')

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('schema')
  })
})
