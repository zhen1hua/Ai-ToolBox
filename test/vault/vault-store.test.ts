// @vitest-environment node

/**
 * 密钥存储主进程服务：加密落盘、改名、分类与来源管理、safeStorage 降级策略。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const electronMock = vi.hoisted(() => {
  const state = { available: true }
  return {
    state,
    app: { getPath: () => '' },
    safeStorage: {
      isEncryptionAvailable: () => state.available,
      encryptString: (plain: string) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
      decryptString: (encrypted: Buffer) => {
        const text = encrypted.toString('utf8')
        if (!text.startsWith('enc:')) throw new Error('bad ciphertext')
        return Buffer.from(text.slice(4), 'hex').toString('utf8')
      },
      getSelectedStorageBackend: () => 'dpapi'
    }
  }
})

vi.mock('electron', () => electronMock)

import { VaultStore } from '../../src/main/vault/vault-store'

const SECRET = 'sk-test-only-once-123456'

describe('密钥存储服务', () => {
  let dir: string
  let store: VaultStore

  beforeEach(() => {
    electronMock.state.available = true
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoma-vault-test-'))
    store = new VaultStore(dir, electronMock.safeStorage)
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('首次启动带出预置分类与来源，密钥列表为空', async () => {
    const snapshot = await store.getSnapshot()
    expect(snapshot.secrets).toHaveLength(0)
    expect(snapshot.categories.map(c => c.id)).toContain('llm')
    expect(snapshot.categories.map(c => c.name)).toContain('生图模型')
    expect(snapshot.sources.map(s => s.name)).toContain('OpenAI')
    expect(snapshot.sources.map(s => s.url)).toContain('https://platform.openai.com/api-keys')
  })

  it('密钥值加密落盘，渲染层拿到的元数据不含值', async () => {
    const record = await store.addSecret({
      name: 'OPENAI_API_KEY',
      categoryId: 'llm',
      sourceId: 'openai',
      value: SECRET,
      note: '主账号'
    })
    expect(record).not.toHaveProperty('encrypted')
    expect(record.note).toBe('主账号')

    const raw = fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')
    expect(raw).not.toContain(SECRET)
    const file = JSON.parse(raw) as { secrets: { encrypted: string }[] }
    // veil 格式：nonce(12B) + ciphertext + authTag(16B) 的十六进制
    expect(file.secrets[0].encrypted.length).toBeGreaterThan((12 + SECRET.length + 16) * 2 - 2)
    expect(await store.revealSecret(record.id)).toBe(SECRET)
  })

  it('名称可随时修改，修改后仍能读到原值，且不允许同分类重名', async () => {
    const record = await store.addSecret({ name: 'OLD_KEY', categoryId: 'llm', sourceId: 'openai', value: SECRET })
    const renamed = await store.updateSecret(record.id, { name: 'NEW_KEY' })
    expect(renamed.name).toBe('NEW_KEY')
    expect(await store.revealSecret(record.id)).toBe(SECRET)

    const snapshot = await store.getSnapshot()
    expect(snapshot.secrets.map(s => s.name)).not.toContain('OLD_KEY')
    await expect(store.addSecret({ name: 'NEW_KEY', categoryId: 'llm', sourceId: 'openai', value: 'x' }))
      .rejects.toThrow('同名密钥')
  })

  it('非法名称（含换行、空格、中文）被拒绝', async () => {
    for (const name of ['bad name', 'BAD\nKEY', '中文密钥', '']) {
      await expect(store.addSecret({ name, categoryId: 'llm', sourceId: 'openai', value: SECRET }))
        .rejects.toThrow('密钥名称')
    }
  })

  it('预置分类与来源不可删除；有密钥引用时自定义项也不可删除', async () => {
    await expect(store.deleteCategory('llm')).rejects.toThrow('预置分类')
    await expect(store.deleteSource('openai')).rejects.toThrow('预置来源')

    const category = await store.addCategory('音频处理')
    const source = await store.addSource({ name: '我的自建平台' })
    await store.addSecret({ name: 'TTS_KEY', categoryId: category.id, sourceId: source.id, value: SECRET })
    await expect(store.deleteCategory(category.id)).rejects.toThrow('还有密钥')
    await expect(store.deleteSource(source.id)).rejects.toThrow('还有密钥')

    await store.updateCategory(category.id, { hidden: true })
    expect((await store.getSnapshot()).categories.map(c => c.id)).not.toContain(category.id)
    expect((await store.getCatalog()).categories.map(c => c.id)).toContain(category.id)
  })

  it('系统加密不可用时拒绝写入，且不产生明文主密钥文件', async () => {
    electronMock.state.available = false
    const isolated = path.join(dir, 'isolated')
    const failStore = new VaultStore(isolated, electronMock.safeStorage)
    await expect(failStore.addSecret({ name: 'ANY_KEY', categoryId: 'llm', sourceId: 'openai', value: SECRET }))
      .rejects.toThrow('无法安全保存密钥')
    expect(fs.existsSync(path.join(isolated, 'master-key.enc'))).toBe(false)
  })

  it('来源 URL 和备注随来源保存，可编辑', async () => {
    const source = await store.addSource({ name: '自建服务', url: 'https://example.com/keys', note: '工作用' })
    const updated = await store.updateSource(source.id, { url: 'https://example.com/v2', note: '' })
    expect(updated.url).toBe('https://example.com/v2')
    expect(updated.note).toBeUndefined()
  })
})
