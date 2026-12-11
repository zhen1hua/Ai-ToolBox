// @vitest-environment node

/**
 * MySQL 同步配置存储（阶段 A）：密码加密落盘、不回传明文、字段校验。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { SafeStorageLike } from '../../src/main/cloud/storage-config-secrets'

// storage-config-secrets 顶层会 import electron 的 safeStorage；这里只保证模块能加载
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.from(''),
    decryptString: () => ''
  }
}))

const { MysqlSyncConfigStore } = await import('../../src/main/mysql/mysql-config-store')

/** 可逆的假加密：密文带 enc: 前缀，文件里看不到明文 */
function createFakeSafeStorage(options: { available?: boolean; failDecrypt?: boolean } = {}): SafeStorageLike {
  const available = options.available !== false
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) => Buffer.from(`enc:${Buffer.from(plainText, 'utf-8').toString('hex')}`, 'utf-8'),
    decryptString: (encrypted: Buffer) => {
      if (options.failDecrypt) throw new Error('decrypt failed')
      const text = encrypted.toString('utf-8')
      if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
      return Buffer.from(text.slice(4), 'hex').toString('utf-8')
    }
  }
}

const baseInput = {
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

describe('MysqlSyncConfigStore', () => {
  let dir: string
  let configPath: string

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mysql-sync-config-'))
    configPath = path.join(dir, 'mysql-sync-config.json')
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  function createStore(safeStorage: SafeStorageLike | null = createFakeSafeStorage()) {
    const logs: string[] = []
    const store = new MysqlSyncConfigStore({
      configPath,
      safeStorage,
      logger: message => logs.push(message)
    })
    return { store, logs }
  }

  it('没有配置文件时返回 null', async () => {
    const { store } = createStore()
    await expect(store.load()).resolves.toEqual({ config: null, password: null })
    await expect(store.loadSnapshot()).resolves.toBeNull()
  })

  it('保存后文件里只有密文，读回来能解出密码', async () => {
    const { store } = createStore()
    await store.save({ ...baseInput, password: 'p@ssw0rd' })

    const raw = await fs.readFile(configPath, 'utf-8')
    expect(raw).not.toContain('p@ssw0rd')
    expect(JSON.parse(raw).passwordEncrypted).toBeTruthy()

    const loaded = await store.load()
    expect(loaded.config).toMatchObject({ host: 'db.example.com', workspaceId: 'team-a' })
    expect(loaded.password).toBe('p@ssw0rd')
  })

  it('返回给渲染层的快照不含明文密码', async () => {
    const { store } = createStore()
    await store.save({ ...baseInput, password: 'p@ssw0rd' })

    const snapshot = await store.loadSnapshot()
    expect(snapshot?.hasPassword).toBe(true)
    expect(JSON.stringify(snapshot)).not.toContain('p@ssw0rd')
    expect(snapshot).not.toHaveProperty('password')
  })

  it('再次保存不传密码时沿用已保存的密码', async () => {
    const { store } = createStore()
    await store.save({ ...baseInput, password: 'p@ssw0rd' })
    await store.save({ ...baseInput, host: 'db2.example.com' })

    const loaded = await store.load()
    expect(loaded.config?.host).toBe('db2.example.com')
    expect(loaded.password).toBe('p@ssw0rd')
  })

  it('传空字符串表示清空密码', async () => {
    const { store } = createStore()
    await store.save({ ...baseInput, password: 'p@ssw0rd' })
    const snapshot = await store.save({ ...baseInput, password: '' })

    expect(snapshot.hasPassword).toBe(false)
    await expect(store.load()).resolves.toMatchObject({ password: null })
  })

  it('系统加密不可用时以机器密钥信封保存，仍能解回密码（不再退回明文）', async () => {
    const { store, logs } = createStore(createFakeSafeStorage({ available: false }))
    await store.save({ ...baseInput, password: 'p@ssw0rd' })

    const raw = JSON.parse(await fs.readFile(configPath, 'utf-8'))
    expect(raw.password).toBeUndefined()
    const envelope = JSON.parse(raw.passwordEncrypted)
    expect(envelope.v).toBe(1)
    expect(envelope.mk).toBeTruthy()
    expect(envelope.ss).toBeUndefined()

    const loaded = await store.load()
    expect(loaded.password).toBe('p@ssw0rd')
    // 兜底信封替代明文：不再出现「以明文保存」的提示
    expect(logs.some(line => line.includes('明文'))).toBe(false)
  })

  it('信封整体损坏时返回空密码，且保存其它字段不会把密文弄丢', async () => {
    const { store } = createStore()
    await store.save({ ...baseInput, password: 'p@ssw0rd' })
    const encryptedBefore = JSON.parse(await fs.readFile(configPath, 'utf-8')).passwordEncrypted

    // 把密文改成无法解析的内容（两个信封都解不开），等价于「密钥彻底丢失」
    const brokenPayload = JSON.stringify({ ...JSON.parse(encryptedBefore), mk: '!!!broken!!!', ss: '!!!broken!!!' })
    const file = JSON.parse(await fs.readFile(configPath, 'utf-8'))
    file.passwordEncrypted = brokenPayload
    await fs.writeFile(configPath, JSON.stringify(file), 'utf-8')

    const { store: brokenStore } = createStore()
    const loaded = await brokenStore.load()
    expect(loaded.password).toBeNull()

    await brokenStore.save({ ...baseInput, host: 'db3.example.com' })
    const after = JSON.parse(await fs.readFile(configPath, 'utf-8'))
    expect(after.host).toBe('db3.example.com')
    expect(after.passwordEncrypted).toBe(brokenPayload)
  })

  it('配置文件不是合法 JSON 时按未配置处理', async () => {
    await fs.writeFile(configPath, '{ not json', 'utf-8')
    const { store } = createStore()
    await expect(store.load()).resolves.toEqual({ config: null, password: null })
  })

  it('缺少主机 / 用户名 / 数据库名时视为未配置', async () => {
    await fs.writeFile(configPath, JSON.stringify({ host: '', user: 'sync', database: 'xiaoma' }), 'utf-8')
    const { store } = createStore()
    await expect(store.load()).resolves.toMatchObject({ config: null })
  })

  it('保存时规范化端口与表名前缀', async () => {
    const { store } = createStore()
    const snapshot = await store.save({
      ...baseInput,
      port: 70000,
      tablePrefix: '`bad`; DROP',
      workspaceId: '   '
    })

    expect(snapshot.port).toBe(3306)
    expect(snapshot.tablePrefix).toBe('badDROP')
    expect(snapshot.workspaceId).toBe('default')
  })

  it('主机为空时拒绝保存', async () => {
    const { store } = createStore()
    await expect(store.save({ ...baseInput, host: '  ' })).rejects.toThrow('不能为空')
  })

  it('clear 删除配置文件', async () => {
    const { store } = createStore()
    await store.save({ ...baseInput, password: 'x' })
    await store.clear()
    await expect(fs.readFile(configPath, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
