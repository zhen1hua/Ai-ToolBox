import { beforeEach, describe, expect, it } from 'vitest'
import { webcrypto } from 'node:crypto'
import { stripBackupCredentials } from '../../src/shared/backup-credentials'
import {
  decryptBackupData,
  encryptBackupData,
  isEncryptedValue,
  readBackupEncryption,
  ENCRYPTED_VALUE_PREFIX
} from '../../src/shared/backup-crypto'

// 全局 setup 注入的 crypto 只有 getRandomValues；这里换成 Node 的完整 Web Crypto。
beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
})

const backupSample = () => ({
  aiConfigs: [
    { configId: 'c1', name: 'OpenAI', apiKey: 'sk-live-abc', vaultSecretId: 'secret-1' },
    { configId: 'c2', name: '本地', apiKey: '', vaultSecretId: '' },
    { configId: 'c3', name: '引用型', vaultSecretId: 'secret-2' }
  ],
  settings: [{ key: 'mysqlSync', value: { host: 'db', password: 'mysql-pw', port: 3306 } }],
  prompts: [{ id: 'p1', title: '标题', content: '普通文本' }]
})

describe('云备份无口令降级：摘掉凭据字段', () => {
  it('摘掉 apiKey、vaultSecretId、嵌套里的 password，并统计实际摘掉的个数', () => {
    const { data, omitted } = stripBackupCredentials(backupSample())

    expect(data.aiConfigs[0].apiKey).toBeUndefined()
    expect(data.aiConfigs[0].vaultSecretId).toBeUndefined()
    expect(data.aiConfigs[1].apiKey).toBeUndefined()
    expect(data.aiConfigs[2].vaultSecretId).toBeUndefined()
    expect(data.settings[0].value.password).toBeUndefined()
    // 非敏感字段必须原样保留，否则恢复出来的配置就残缺了
    expect(data.settings[0].value.host).toBe('db')
    expect(data.settings[0].value.port).toBe(3306)
    expect(data.prompts).toEqual(backupSample().prompts)
    // c1 的 apiKey + vaultSecretId、c3 的 vaultSecretId、settings 的 password = 4
    expect(omitted).toBe(4)
  })

  it('空串不算「摘掉了密钥」，计数只反映真有秘密的字段', () => {
    const { data, omitted } = stripBackupCredentials({ aiConfigs: [{ apiKey: '', vaultSecretId: '' }] })
    expect(omitted).toBe(0)
    // 空串字段仍然被删掉，避免恢复后出现「有键无值」的残缺结构
    expect(data.aiConfigs[0]).toEqual({})
  })

  it('不改入参：原对象里的密钥还在', () => {
    const input = backupSample()
    stripBackupCredentials(input)
    expect(input.aiConfigs[0].apiKey).toBe('sk-live-abc')
    expect(input.settings[0].value.password).toBe('mysql-pw')
  })

  it('字段名大小写与下划线风格都能命中', () => {
    const { data, omitted } = stripBackupCredentials({
      a: { API_KEY: 'x' },
      b: { access_key_secret: 'y' },
      c: { Authorization: 'Bearer z' }
    })
    expect(omitted).toBe(3)
    expect(data).toEqual({ a: {}, b: {}, c: {} })
  })
})

describe('云备份有口令：加密后上传内容里不能出现明文密钥', () => {
  const password = 'app-lock-password'

  it('加密后的 payload 里查不到明文密钥，解密后完整还原', async () => {
    const original = backupSample()
    const sealed = await encryptBackupData(original, password)

    // 这是本次漏洞的验收标准：上传到网盘的字符串里不能出现明文 key
    const uploaded = JSON.stringify({
      data: sealed.data,
      encryption: sealed.encryption
    })
    expect(uploaded).not.toContain('sk-live-abc')
    expect(uploaded).not.toContain('mysql-pw')
    // vaultSecretId 只是本机密钥库的主键，不是秘密值：它明文可见，但换到别的机器上什么都
    // 指向不了，恢复后界面会明确提示「引用的密钥已不存在」，让用户重选 —— 比加密成乱码 id 好
    expect(uploaded).toContain('secret-1')

    // 字段确实变成了密文占位符，而不是被删掉（删掉就不是「换机可用」的备份了）
    expect(isEncryptedValue(sealed.data.aiConfigs[0].apiKey)).toBe(true)
    expect(sealed.data.aiConfigs[0].apiKey.startsWith(ENCRYPTED_VALUE_PREFIX)).toBe(true)
    // 只加密真秘密：c1 的 apiKey + settings 里的 password = 2 处
    expect(sealed.encryption?.fieldCount).toBe(2)

    const restored = await decryptBackupData(sealed.data, password, readBackupEncryption({ encryption: sealed.encryption }))
    expect(restored.aiConfigs[0].apiKey).toBe('sk-live-abc')
    expect(restored.aiConfigs[0].vaultSecretId).toBe('secret-1')
    expect(restored.settings[0].value.password).toBe('mysql-pw')
    expect(restored.prompts).toEqual(original.prompts)
  })

  it('口令错误解不开，抛 wrong-password 而不是静默返回密文', async () => {
    const sealed = await encryptBackupData(backupSample(), password)
    await expect(
      decryptBackupData(sealed.data, 'another-password', sealed.encryption)
    ).rejects.toMatchObject({ code: 'wrong-password' })
  })

  it('没有 encryption 元数据时按旧明文备份处理（兼容 3.2.52 及以前的旧云备份）', async () => {
    const legacy = backupSample()
    const restored = await decryptBackupData(legacy, '', undefined)
    expect(restored).toEqual(legacy)
  })
})
