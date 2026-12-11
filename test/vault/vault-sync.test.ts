// @vitest-environment node

/**
 * 密钥库跨设备同步包：整包用备份口令封印、换机解封、按 id 合并。
 *
 * 这里刻意用两个独立的 VaultStore（各自目录 + 各自 safeStorage 主密钥）来模拟两台设备，
 * 因为「换机解不开旧密文」正是这个功能的起点——只在一个实例里打转测不出问题。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const electronMock = vi.hoisted(() => {
  const state = { available: true, keySalt: 'A' }
  return {
    state,
    app: { getPath: () => '' },
    safeStorage: {
      isEncryptionAvailable: () => state.available,
      // 用 salt 区分「两台机器的系统钥匙串」：密文只在同一 salt 下解得开
      encryptString: (plain: string) =>
        Buffer.from(`enc:${state.keySalt}:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
      decryptString: (encrypted: Buffer) => {
        const text = encrypted.toString('utf8')
        const parts = text.split(':')
        if (parts[0] !== 'enc' || parts[1] !== state.keySalt) throw new Error('bad ciphertext')
        return Buffer.from(parts[2], 'hex').toString('utf8')
      },
      getSelectedStorageBackend: () => 'dpapi'
    }
  }
})

vi.mock('electron', () => electronMock)

import { VaultStore } from '../../src/main/vault/vault-store'

const PASSWORD = 'backup-password-123'
const SECRET_A = 'sk-device-a-secret-0123456789'
const SECRET_B = 'sk-device-b-secret-0123456789'

/** 造一台「机器」：独立目录 + 独立系统钥匙串 salt */
function createDevice(salt: string): { dir: string; store: VaultStore } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoma-vault-sync-'))
  electronMock.state.keySalt = salt
  return { dir, store: new VaultStore(dir, electronMock.safeStorage) }
}

/** 读落盘文件（断言密文不带明文） */
function readVaultFile(dir: string): any {
  return JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8'))
}

describe('密钥库同步包', () => {
  const dirs: string[] = []

  beforeEach(() => {
    electronMock.state.available = true
    // 全局 setup 注入的 crypto 只有 getRandomValues；封包用的是 Web Crypto 的 subtle
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
  })

  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  function device(salt: string) {
    const created = createDevice(salt)
    dirs.push(created.dir)
    return created
  }

  it('没有备份口令时不导出（该条目按「本机不存在」处理）', async () => {
    const a = device('A')
    await a.store.addSecret({ name: 'K', categoryId: 'llm', sourceId: 'openai', value: SECRET_A })
    expect(await a.store.exportSyncPackage('')).toBeNull()
  })

  it('封包不含明文，且换机后能完整还原密钥值', async () => {
    const a = device('A')
    await a.store.addSecret({ name: 'OpenAI主力', categoryId: 'llm', sourceId: 'openai', value: SECRET_A, note: '主号' })
    await a.store.updateSource('sensenova', { probeUrl: 'https://api.sensenova.cn/v1/models', probeAuth: 'bearer' })
    await a.store.setClipboardWatchEnabled(true)

    const pkg = await a.store.exportSyncPackage(PASSWORD)
    expect(pkg).not.toBeNull()
    expect(pkg!.sealedValue.startsWith('enc:v1:')).toBe(true)
    // 封包里既没有明文密钥，也没有明文来源名称（整包是一个不透明字符串）
    expect(pkg!.sealedValue).not.toContain(SECRET_A)
    expect(pkg!.sealedValue).not.toContain('OpenAI主力')

    const b = device('B')
    const result = await b.store.importSyncPackage(pkg!, PASSWORD)
    expect(result.addedSecrets).toBe(1)
    expect(result.updatedSecrets).toBe(0)

    const snapshot = await b.store.getSnapshot()
    const restored = snapshot.secrets[0]
    expect(restored.name).toBe('OpenAI主力')
    expect(restored.note).toBe('主号')
    expect(await b.store.revealSecret(restored.id)).toBe(SECRET_A)
    // 自定义校验接口跟过来了（这是小厂商能不能测通的关键）
    const source = snapshot.sources.find(item => item.id === 'sensenova')
    expect(source?.probeUrl).toBe('https://api.sensenova.cn/v1/models')
    expect(await b.store.getClipboardWatchEnabled()).toBe(true)

    // 对端落盘的密文必须是用对端主密钥重新加密的，不能直接搬 A 的密文
    const file = readVaultFile(b.dir)
    expect(file.secrets[0].encrypted).not.toBe(readVaultFile(a.dir).secrets[0].encrypted)
  })

  it('口令不对时报错而不是静默写入', async () => {
    const a = device('A')
    await a.store.addSecret({ name: 'K', categoryId: 'llm', sourceId: 'openai', value: SECRET_A })
    const pkg = await a.store.exportSyncPackage(PASSWORD)

    const b = device('B')
    await expect(b.store.importSyncPackage(pkg!, 'wrong-password')).rejects.toThrow()
    expect((await b.store.getSnapshot()).secrets).toHaveLength(0)
  })

  it('内容没变时复用同一个封包（checksum 稳定，不会每轮同步都上传）', async () => {
    const a = device('A')
    await a.store.addSecret({ name: 'K', categoryId: 'llm', sourceId: 'openai', value: SECRET_A })

    const first = await a.store.exportSyncPackage(PASSWORD)
    const second = await a.store.exportSyncPackage(PASSWORD)
    expect(second!.sealedValue).toBe(first!.sealedValue)

    // 内容变了就必须重新出包，否则改动永远同步不出去
    await a.store.addSecret({ name: 'K2', categoryId: 'llm', sourceId: 'openai', value: SECRET_B })
    const third = await a.store.exportSyncPackage(PASSWORD)
    expect(third!.sealedValue).not.toBe(first!.sealedValue)
  })

  it('换了备份口令要重新出包（否则对端永远解不开内层）', async () => {
    const a = device('A')
    await a.store.addSecret({ name: 'K', categoryId: 'llm', sourceId: 'openai', value: SECRET_A })

    const oldPkg = await a.store.exportSyncPackage(PASSWORD)
    // vault.json 一个字节都没变——只比内容哈希的话这里会原样返回旧口令封的包
    const newPkg = await a.store.exportSyncPackage('another-password')
    expect(newPkg!.sealedValue).not.toBe(oldPkg!.sealedValue)

    const b = device('B')
    await expect(b.store.importSyncPackage(newPkg!, PASSWORD)).rejects.toThrow()
    expect((await b.store.importSyncPackage(newPkg!, 'another-password')).addedSecrets).toBe(1)
  })

  it('同一个包重复导入是幂等的（不会反复重写本地密钥）', async () => {
    const a = device('A')
    await a.store.addSecret({ name: 'K', categoryId: 'llm', sourceId: 'openai', value: SECRET_A })
    const pkg = await a.store.exportSyncPackage(PASSWORD)

    const b = device('B')
    expect((await b.store.importSyncPackage(pkg!, PASSWORD)).addedSecrets).toBe(1)
    const again = await b.store.importSyncPackage(pkg!, PASSWORD)
    expect(again.addedSecrets).toBe(0)
    expect(again.updatedSecrets).toBe(0)
    expect(again.skippedSecrets).toBe(1)
    expect((await b.store.getSnapshot()).secrets).toHaveLength(1)
  })

  it('本机更新的密钥不被旧包覆盖；本机改过的来源名称不被冲掉', async () => {
    const a = device('A')
    const created = await a.store.addSecret({ name: 'K', categoryId: 'llm', sourceId: 'openai', value: SECRET_A })
    const pkg = await a.store.exportSyncPackage(PASSWORD)

    const b = device('B')
    await b.store.importSyncPackage(pkg!, PASSWORD)
    // 本机把值改新，并把来源改成自定义名称
    await b.store.updateSecret(created.id, { value: SECRET_B })
    await b.store.updateSource('openai', { name: '我的 OpenAI' })

    const result = await b.store.importSyncPackage(pkg!, PASSWORD)
    expect(result.updatedSecrets).toBe(0)
    expect(await b.store.revealSecret(created.id)).toBe(SECRET_B)
    expect((await b.store.getSnapshot()).sources.find(item => item.id === 'openai')?.name).toBe('我的 OpenAI')
  })

  it('自建来源随包带到对端，引用它的密钥一并还原', async () => {
    const a = device('A')
    const custom = await a.store.addSource({ name: '自建平台', probeUrl: 'https://example.com/v1/models' })
    await a.store.addSecret({ name: 'K2', categoryId: 'llm', sourceId: custom.id, value: SECRET_B })
    const pkg = await a.store.exportSyncPackage(PASSWORD)

    const c = device('C')
    const result = await c.store.importSyncPackage(pkg!, PASSWORD)
    expect(result.addedSources).toBe(1)
    expect(result.addedSecrets).toBe(1)
    const snapshot = await c.store.getSnapshot()
    expect(snapshot.sources.find(item => item.id === custom.id)?.probeUrl).toBe('https://example.com/v1/models')
    expect(await c.store.revealSecret(snapshot.secrets[0].id)).toBe(SECRET_B)
  })

  it('封包内容被改坏时报错，不会写进半截数据', async () => {
    const a = device('A')
    await a.store.addSecret({ name: 'K', categoryId: 'llm', sourceId: 'openai', value: SECRET_A })
    const pkg = await a.store.exportSyncPackage(PASSWORD)

    const b = device('B')
    await expect(b.store.importSyncPackage({ encryption: pkg!.encryption, sealedValue: 'not-a-cipher' }, PASSWORD))
      .rejects.toThrow()
    await expect(b.store.importSyncPackage({ encryption: pkg!.encryption, sealedValue: '' }, PASSWORD))
      .rejects.toThrow(/格式无效/)
    expect((await b.store.getSnapshot()).secrets).toHaveLength(0)
  })
})
