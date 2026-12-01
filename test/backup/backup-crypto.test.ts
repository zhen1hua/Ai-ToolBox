import { beforeEach, describe, expect, it } from 'vitest'
import { webcrypto } from 'node:crypto'
import {
  BACKUP_ENCRYPTION_VERSION,
  ENCRYPTED_VALUE_PREFIX,
  BackupDecryptError,
  decryptBackupData,
  encryptBackupData,
  isBackupEncrypted,
  isEncryptedValue,
  readBackupEncryption,
  DEFAULT_PBKDF2_ITERATIONS,
  type BackupEncryptionMeta
} from '../../src/shared/backup-crypto'
import { inferScopeFromData } from '../../src/shared/backup-scope'

// 全局 setup 会注入一个只有 getRandomValues 的假 crypto；每个用例用它之后，这里换成
// Node 的完整 Web Crypto（含 subtle）。beforeEach 在 setup 的 beforeEach 之后执行。
beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
})

const sampleData = () => ({
  prompts: [{ id: 'p1', title: '标题', content: '普通文本' }],
  categories: [{ id: 'c1', name: '分类' }],
  aiConfigs: [
    { configId: 'a1', name: 'OpenAI', apiKey: 'sk-super-secret-key-123', secretKey: 'sec-abcdef' },
    { configId: 'a2', name: 'Azure', apiKey: 'azure-key-xyz' }
  ],
  settings: [{ key: 'theme', value: 'dark' }]
})

const metaOf = (overrides: Partial<BackupEncryptionMeta> = {}): BackupEncryptionMeta => ({
  version: BACKUP_ENCRYPTION_VERSION,
  algorithm: 'AES-256-GCM',
  kdf: 'PBKDF2',
  hash: 'SHA-256',
  iterations: 2000,
  salt: '',
  iv: '',
  fieldCount: 3,
  ...overrides
})

const PASSWORD = 'my-backup-password'

describe('backup-crypto', () => {
  it('低迭代数便于测试，常量仍为安全值', () => {
    expect(DEFAULT_PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(100_000)
  })

  it('加密后明文密钥消失、密文带前缀、其他字段保持原样', async () => {
    const before = sampleData()
    const result = await encryptBackupData(before, PASSWORD, { iterations: 2000 })

    expect(result.fieldCount).toBe(3)
    expect(result.encryption).toBeDefined()
    expect(result.encryption!.version).toBe(BACKUP_ENCRYPTION_VERSION)
    // 原始数据不被修改
    expect(before.aiConfigs[0].apiKey).toBe('sk-super-secret-key-123')

    const json = JSON.stringify(result.data)
    expect(json).not.toContain('sk-super-secret-key-123')
    expect(json).not.toContain('sec-abcdef')
    expect(json).not.toContain('azure-key-xyz')
    expect(json).toContain('普通文本')
    expect(json).toContain('OpenAI')

    const keys = result.data.aiConfigs.map((c: any) => c.apiKey)
    expect(keys.every(isEncryptedValue)).toBe(true)
    expect(new Set(keys).size).toBe(2) // 每条记录用独立 IV
  })

  it('用正确口令能完整还原明文', async () => {
    const before = sampleData()
    const encrypted = await encryptBackupData(before, PASSWORD, { iterations: 2000 })
    const decrypted = await decryptBackupData(encrypted.data, PASSWORD, encrypted.encryption)

    expect(decrypted).toEqual(before)
  })

  it('错误口令抛 wrong-password', async () => {
    const encrypted = await encryptBackupData(sampleData(), PASSWORD, { iterations: 2000 })
    await expect(decryptBackupData(encrypted.data, 'wrong-pass', encrypted.encryption))
      .rejects.toMatchObject({ code: 'wrong-password' })
  })

  it('空口令不能加密', async () => {
    await expect(encryptBackupData(sampleData(), '', { iterations: 2000 }))
      .rejects.toMatchObject({ code: 'password-required' })
  })

  it('加密数据没有 encryption 元数据时按旧明文备份原样返回', async () => {
    const before = sampleData()
    await expect(decryptBackupData(before, PASSWORD, undefined)).resolves.toEqual(before)
  })

  it('已有 encryption 元数据但缺口令 → password-required', async () => {
    const encrypted = await encryptBackupData(sampleData(), PASSWORD, { iterations: 2000 })
    await expect(decryptBackupData(encrypted.data, '', encrypted.encryption))
      .rejects.toMatchObject({ code: 'password-required' })
  })

  it('字段数不符 → corrupted', async () => {
    const encrypted = await encryptBackupData(sampleData(), PASSWORD, { iterations: 2000 })
    const badMeta = metaOf({ salt: encrypted.encryption!.salt, fieldCount: 99 })
    await expect(decryptBackupData(encrypted.data, PASSWORD, badMeta))
      .rejects.toMatchObject({ code: 'corrupted' })
  })

  it('密文被篡改 → GCM 认证失败当作口令错误', async () => {
    const encrypted = await encryptBackupData(sampleData(), PASSWORD, { iterations: 2000 })
    const tampered = JSON.parse(JSON.stringify(encrypted.data))
    const raw = tampered.aiConfigs[0].apiKey.slice(ENCRYPTED_VALUE_PREFIX.length)
    const bytes = Buffer.from(raw, 'base64')
    bytes[bytes.length - 1] ^= 0xff
    tampered.aiConfigs[0].apiKey = ENCRYPTED_VALUE_PREFIX + bytes.toString('base64')

    await expect(decryptBackupData(tampered, PASSWORD, encrypted.encryption))
      .rejects.toMatchObject({ code: 'wrong-password' })
  })

  it('已经是密文占位符的值不会重复加密', async () => {
    const first = await encryptBackupData(sampleData(), PASSWORD, { iterations: 2000 })
    const second = await encryptBackupData(first.data, PASSWORD, { iterations: 2000 })
    expect(second.fieldCount).toBe(0)
    expect(second.encryption).toBeUndefined()
    expect(second.data).toEqual(first.data)
  })

  it('没有敏感字段的数据不产生加密元数据', async () => {
    const data = { prompts: [{ id: 'p1', content: '没有密钥' }] }
    const result = await encryptBackupData(data, PASSWORD, { iterations: 2000 })
    expect(result.fieldCount).toBe(0)
    expect(result.encryption).toBeUndefined()
    expect(result.data).toEqual(data)
  })

  it('scope 推断基于字段名，加密后依然能得到同样的范围', async () => {
    const before = sampleData()
    const encrypted = await encryptBackupData(before, PASSWORD, { iterations: 2000 })
    expect(inferScopeFromData(encrypted.data)).toEqual(inferScopeFromData(before))
  })

  it('isBackupEncrypted / readBackupEncryption 正确识别', () => {
    const meta = metaOf({ salt: Buffer.alloc(16).toString('base64') })
    expect(isBackupEncrypted({ encryption: meta })).toBe(true)
    expect(isBackupEncrypted({})).toBe(false)
    expect(isBackupEncrypted(null)).toBe(false)
    expect(isBackupEncrypted({ encryption: { version: 999 } })).toBe(false)
    expect(readBackupEncryption({ encryption: meta })).toEqual(meta)
    expect(readBackupEncryption({ encryption: { version: 1, salt: 'x', iterations: 'bad' } })).toBeUndefined()
  })

  it('错误口令异常类型正确', async () => {
    const encrypted = await encryptBackupData(sampleData(), PASSWORD, { iterations: 2000 })
    try {
      await decryptBackupData(encrypted.data, 'nope', encrypted.encryption)
      throw new Error('应当抛错')
    } catch (error) {
      expect(error).toBeInstanceOf(BackupDecryptError)
      expect((error as BackupDecryptError).code).toBe('wrong-password')
    }
  })

  // 回归：导入时备份数据先被塞进 Vue 的 ref，取出来是个响应式代理；
  // structuredClone 不能克隆代理，原先会让解密整体抛错并被上层误报成「备份口令不正确」。
  it('数据被响应式代理包裹时，正确口令仍能解密', async () => {
    const encrypted = await encryptBackupData(sampleData(), PASSWORD, { iterations: 2000 })
    const proxied = new Proxy(encrypted.data as Record<string, unknown>, {
      get: (target, key, receiver) => Reflect.get(target, key, receiver),
      ownKeys: (target) => Reflect.ownKeys(target),
      getOwnPropertyDescriptor: (target, key) => Reflect.getOwnPropertyDescriptor(target, key)
    })

    const plain = await decryptBackupData(proxied, PASSWORD, encrypted.encryption)
    expect(plain).toEqual(sampleData())
  })
})
