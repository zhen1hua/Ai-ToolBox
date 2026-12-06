// @vitest-environment node

/**
 * MySQL 同步 IPC（阶段 A）：渲染层拿不到明文密码、密码按「本次输入 → 已保存」顺序合并。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const hoisted = vi.hoisted(() => {
  const handlers = new Map<string, (...args: any[]) => any>()
  return { handlers }
})

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) => {
      hoisted.handlers.set(channel, handler)
    }
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) => Buffer.from(`enc:${Buffer.from(plainText, 'utf-8').toString('hex')}`, 'utf-8'),
    decryptString: (encrypted: Buffer) => {
      const text = encrypted.toString('utf-8')
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
      return Buffer.from(text.slice(4), 'hex').toString('utf-8')
    }
  }
}))

const { MysqlSyncConfigStore } = await import('../../src/main/mysql/mysql-config-store')
const { registerMysqlSyncIpcHandlers } = await import('../../src/main/electron/mysql-sync-ipc')

const formConfig = {
  host: 'db.example.com',
  port: 3306,
  user: 'sync',
  database: 'xiaoma',
  ssl: true,
  allowSelfSigned: false,
  workspaceId: 'team-a',
  tablePrefix: 'xiaoma_',
  enabled: true
}

describe('MySQL 同步 IPC', () => {
  let dir: string
  let store: InstanceType<typeof MysqlSyncConfigStore>
  let client: { testConnection: ReturnType<typeof vi.fn>; ensureSchema: ReturnType<typeof vi.fn> }
  let repository: { pullRecords: ReturnType<typeof vi.fn>; pushRecords: ReturnType<typeof vi.fn> }

  beforeEach(async () => {
    hoisted.handlers.clear()
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mysql-sync-ipc-'))
    store = new MysqlSyncConfigStore({
      configPath: path.join(dir, 'mysql-sync-config.json'),
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plainText: string) => Buffer.from(`enc:${Buffer.from(plainText, 'utf-8').toString('hex')}`, 'utf-8'),
        decryptString: (encrypted: Buffer) => Buffer.from(encrypted.toString('utf-8').slice(4), 'hex').toString('utf-8')
      },
      logger: () => undefined
    })
    client = {
      testConnection: vi.fn(async () => ({ success: true, serverVersion: '8.0.36' })),
      listDatabases: vi.fn(async () => ({ success: true, databases: ['xiaoma'] })),
      ensureSchema: vi.fn(async () => ({ success: true, tables: ['xiaoma_sync_meta'] }))
    }
    repository = {
      pullRecords: vi.fn(async () => ({ success: true, records: [], cursor: 0, hasMore: false })),
      pushRecords: vi.fn(async () => ({ success: true, pushed: 0, cursor: 0 }))
    }
    registerMysqlSyncIpcHandlers({ store, client: client as any, repository: repository as any })
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  function invoke(channel: string, ...args: unknown[]) {
    const handler = hoisted.handlers.get(channel)
    if (!handler) throw new Error(`未注册 ${channel}`)
    return handler({}, ...args)
  }

  it('注册了 10 个 handler', () => {
    expect([...hoisted.handlers.keys()].sort()).toEqual([
      'mysql-sync:clear-config',
      'mysql-sync:ensure-schema',
      'mysql-sync:get-config',
      'mysql-sync:list-agent-snapshots',
      'mysql-sync:list-databases',
      'mysql-sync:publish-agent-snapshot',
      'mysql-sync:pull',
      'mysql-sync:push',
      'mysql-sync:save-config',
      'mysql-sync:test-connection'
    ])
  })

  it('保存配置后读取只返回 hasPassword，不含明文密码', async () => {
    const saved = await invoke('mysql-sync:save-config', { ...formConfig, password: 'p@ssw0rd' })
    expect(saved.success).toBe(true)

    const snapshot = await invoke('mysql-sync:get-config')
    expect(snapshot.hasPassword).toBe(true)
    expect(JSON.stringify(snapshot)).not.toContain('p@ssw0rd')
  })

  it('测试连接时没重填密码就沿用已保存的密码', async () => {
    await invoke('mysql-sync:save-config', { ...formConfig, password: 'p@ssw0rd' })

    await invoke('mysql-sync:test-connection', formConfig)

    expect(client.testConnection).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'db.example.com', password: 'p@ssw0rd' })
    )
  })

  it('测试连接时显式填了新密码就优先用新的', async () => {
    await invoke('mysql-sync:save-config', { ...formConfig, password: 'old' })

    await invoke('mysql-sync:test-connection', { ...formConfig, password: 'new' })

    expect(client.testConnection).toHaveBeenCalledWith(expect.objectContaining({ password: 'new' }))
  })

  it('必填项缺失时直接返回 config 错误，不发起连接', async () => {
    const result = await invoke('mysql-sync:test-connection', { ...formConfig, host: '   ' })

    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('config')
    expect(client.testConnection).not.toHaveBeenCalled()
  })

  it('建表沿用保存的表前缀', async () => {
    await invoke('mysql-sync:save-config', { ...formConfig, password: 'x', tablePrefix: 'custom_' })

    await invoke('mysql-sync:ensure-schema', { ...formConfig, tablePrefix: 'custom_' })

    expect(client.ensureSchema).toHaveBeenCalledWith(expect.anything(), 'custom_')
  })

  it('清空配置后读取返回 null', async () => {
    await invoke('mysql-sync:save-config', { ...formConfig, password: 'x' })
    await invoke('mysql-sync:clear-config')

    await expect(invoke('mysql-sync:get-config')).resolves.toBeNull()
  })

  it('没保存配置时拉取直接返回 config 错误', async () => {
    const result = await invoke('mysql-sync:pull', { sinceVersion: 0 })
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('config')
    expect(repository.pullRecords).not.toHaveBeenCalled()
  })

  it('拉取用已保存的 workspace 与密码', async () => {
    await invoke('mysql-sync:save-config', { ...formConfig, password: 'pw' })

    await invoke('mysql-sync:pull', { sinceVersion: 5, limit: 50 })

    expect(repository.pullRecords).toHaveBeenCalledWith(
      expect.objectContaining({ password: 'pw', host: 'db.example.com' }),
      'xiaoma_',
      'team-a',
      5,
      50
    )
  })

  it('推送时 workspace 取自配置，渲染层传的同名字段无效', async () => {
    await invoke('mysql-sync:save-config', { ...formConfig, password: 'pw' })

    await invoke('mysql-sync:push', {
      deviceId: 'device-1',
      workspaceId: 'hijack',
      upserts: [],
      deletes: []
    })

    expect(repository.pushRecords).toHaveBeenCalledWith(
      expect.anything(),
      'xiaoma_',
      'team-a',
      expect.objectContaining({ deviceId: 'device-1' })
    )
  })

  it('推送参数不是对象时返回 config 错误', async () => {
    await invoke('mysql-sync:save-config', { ...formConfig, password: 'pw' })
    const result = await invoke('mysql-sync:push', 'not-an-object')
    expect(result.success).toBe(false)
    expect(result.errorCode).toBe('config')
  })
})
