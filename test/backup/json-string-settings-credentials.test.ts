// @vitest-environment node

/**
 * 设置表「JSON 字符串容器」里的凭据。
 *
 * 背景：`AppSettingsService.setJsonValue` 把对象存成 `type: 'object'` + `value: '{"a":1}'`。
 * 备份加密/摘除规则只看字段名，`value` 不是敏感名字，于是 value 里的 password 会整串
 * 明文留在备份里（既没加密、也没被摘掉）。这里锁定修复后的三条路径：
 *   1. 加密：解析容器 → 递归加密内层 → 序列化回写；
 *   2. 解密：同一容器再解析 → 解密 → 序列化回写，且参与 fieldCount 校验；
 *   3. 无口令降级：解析容器 → 摘除内层凭据 → 有改动才回写。
 * 同时锁住「不像设置行的 JSON 文本不许被误改」这条边界。
 */

import { beforeEach, describe, expect, it } from 'vitest'
import { webcrypto } from 'node:crypto'
import {
  BackupDecryptError,
  countSensitiveValues,
  decryptBackupData,
  encryptBackupData,
  isEncryptedValue,
  parseJsonContainerValue
} from '../../src/shared/backup-crypto'
import { stripBackupCredentials } from '../../src/shared/backup-credentials'
import {
  decryptBackupDataMain,
  encryptBackupDataMain
} from '../../src/main/vault/backup-crypto-node'

// 全局 setup 注入的假 crypto 只有 getRandomValues；这里换成 Node 完整 Web Crypto（含 subtle）。
beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
})

const PASSWORD = 'json-container-password'
/** 测试用低迭代数，正式常量仍是 210000 */
const ITERATIONS = 1_000

interface SettingsRow {
  id?: number
  key: string
  type: string
  value: string
  isSystem?: boolean
}

function settingsRow(value: unknown, key = 'mysqlSyncConfig', type: 'object' | 'array' = 'object'): SettingsRow {
  return { id: 7, key, type, isSystem: false, value: JSON.stringify(value) }
}

describe('JSON 容器判定', () => {
  it('只认 type=object/array 行的 value 字段，且形状必须与 type 一致', () => {
    expect(parseJsonContainerValue({ type: 'object', value: '{"a":1}' }, 'value', '{"a":1}'))
      .toEqual({ a: 1 })
    expect(parseJsonContainerValue({ type: 'array', value: '[1,2]' }, 'value', '[1,2]'))
      .toEqual([1, 2])

    // 形状与 type 不符 → 当普通文本，绝不改用户数据
    expect(parseJsonContainerValue({ type: 'object', value: '[1]' }, 'value', '[1]')).toBeUndefined()
    expect(parseJsonContainerValue({ type: 'array', value: '{"a":1}' }, 'value', '{"a":1}')).toBeUndefined()
    // 类型不是 object/array → 不处理（普通字符串设置项）
    expect(parseJsonContainerValue({ type: 'string', value: '{"a":1}' }, 'value', '{"a":1}')).toBeUndefined()
    // 字段名不是 value → 不处理
    expect(parseJsonContainerValue({ type: 'object', value: '{"a":1}' }, 'other', '{"a":1}')).toBeUndefined()
    // 值不是字符串 / 解析失败 / 解析出标量 → 不处理
    expect(parseJsonContainerValue({ type: 'object', value: { a: 1 } }, 'value', { a: 1 })).toBeUndefined()
    expect(parseJsonContainerValue({ type: 'object', value: '{"a":' }, 'value', '{"a":')).toBeUndefined()
    expect(parseJsonContainerValue({ type: 'object', value: 'null' }, 'value', 'null')).toBeUndefined()
  })
})

describe('加密：设置表 JSON 容器', () => {
  it('type=object 的 value 里的密钥被加密，非凭据字段原样保留', async () => {
    const original = { host: 'db.local', port: 3306, password: 'pw-container-001', apiKey: 'sk-container-001' }
    const row = settingsRow(original)
    const result = await encryptBackupData({ settings: [row] }, PASSWORD, { iterations: ITERATIONS })

    expect(result.fieldCount).toBe(2)
    expect(result.encryption?.fieldCount).toBe(2)

    const encryptedRow = result.data.settings[0]
    expect(encryptedRow.type).toBe('object')
    expect(encryptedRow.key).toBe('mysqlSyncConfig')
    expect(typeof encryptedRow.value).toBe('string')
    expect(encryptedRow.value).not.toContain('pw-container-001')
    expect(encryptedRow.value).not.toContain('sk-container-001')

    const parsed = JSON.parse(encryptedRow.value) as Record<string, unknown>
    expect(isEncryptedValue(parsed.password)).toBe(true)
    expect(isEncryptedValue(parsed.apiKey)).toBe(true)
    expect(parsed.host).toBe('db.local')
    expect(parsed.port).toBe(3306)

    // 入参不被修改
    expect(JSON.parse(row.value)).toEqual(original)

    // 往返后语义完全还原（重新序列化会丢格式，但值必须一致）
    const restored = await decryptBackupData(result.data, PASSWORD, result.encryption)
    expect(JSON.parse(restored.settings[0].value)).toEqual(original)
  })

  it('type=array 的 value（数组元素里夹密钥）同样处理', async () => {
    const original = [{ name: 'main', password: 'pw-array-001' }, { name: 'readonly' }]
    const result = await encryptBackupData(
      { settings: [settingsRow(original, 'dbProfiles', 'array')] },
      PASSWORD,
      { iterations: ITERATIONS }
    )

    expect(result.fieldCount).toBe(1)
    const parsed = JSON.parse(result.data.settings[0].value as string) as any[]
    expect(isEncryptedValue(parsed[0].password)).toBe(true)
    expect(parsed[0].name).toBe('main')
    expect(parsed[1]).toEqual({ name: 'readonly' })

    const restored = await decryptBackupData(result.data, PASSWORD, result.encryption)
    expect(JSON.parse(restored.settings[0].value)).toEqual(original)
  })

  it('没有密钥的容器不被重新序列化（原格式保持不变）', async () => {
    const formatted = '{ "theme": "dark",\n  "scale": 1.5 }'
    const data = {
      settings: [{ key: 'ui', type: 'object', value: formatted }],
      aiConfigs: [{ apiKey: 'sk-real-001' }]
    }
    const result = await encryptBackupData(data, PASSWORD, { iterations: ITERATIONS })

    expect(result.fieldCount).toBe(1)
    expect(result.data.settings[0].value).toBe(formatted)
  })

  it('容器内的密文参与口令校验：口令错报 wrong-password，篡改 fieldCount 报 corrupted', async () => {
    const result = await encryptBackupData(
      { settings: [settingsRow({ password: 'pw-guard-001' })] },
      PASSWORD,
      { iterations: ITERATIONS }
    )

    const wrong = await decryptBackupData(result.data, 'not-the-password', result.encryption)
      .catch(error => error)
    expect(wrong).toBeInstanceOf(BackupDecryptError)
    expect((wrong as BackupDecryptError).code).toBe('wrong-password')

    const tamperedMeta = { ...result.encryption!, fieldCount: result.fieldCount + 1 }
    const tampered = await decryptBackupData(result.data, PASSWORD, tamperedMeta).catch(error => error)
    expect(tampered).toBeInstanceOf(BackupDecryptError)
    expect((tampered as BackupDecryptError).code).toBe('corrupted')
  })
})

describe('无口令降级：容器内凭据被摘除', () => {
  it('摘掉 value 里的 password / apiKey / vaultSecretId 并计数', () => {
    const row: SettingsRow = {
      ...settingsRow({ host: 'db.local', password: 'pw-strip-001', apiKey: 'sk-strip-001', vaultSecretId: 'vault-1' })
    }
    const { data, omitted } = stripBackupCredentials({ settings: [row] })

    expect(omitted).toBe(3)
    const stripped = data.settings[0]
    expect(stripped.type).toBe('object')
    expect(stripped.value).not.toContain('pw-strip-001')
    expect(JSON.parse(stripped.value)).toEqual({ host: 'db.local' })

    // 入参保持原样（返回的是深拷贝）
    expect(JSON.parse(row.value).password).toBe('pw-strip-001')
    expect(row.value).toContain('sk-strip-001')
  })

  it('容器里没有凭据时既不计数也不重排格式', () => {
    const formatted = '{ "theme": "dark" }'
    const { data, omitted } = stripBackupCredentials({
      settings: [{ key: 'ui', type: 'object', value: formatted }]
    })
    expect(omitted).toBe(0)
    expect(data.settings[0].value).toBe(formatted)
  })
})

describe('主进程版（node:crypto）与渲染版一致', () => {
  it('两版对容器的处理一致，且可以互相解密', async () => {
    const original = { host: 'db.local', password: 'pw-node-001' }
    const row = settingsRow(original)

    const sealedByNode = encryptBackupDataMain({ settings: [row] }, PASSWORD, { iterations: ITERATIONS })
    expect(sealedByNode.fieldCount).toBe(1)
    expect(sealedByNode.data.settings[0].value).not.toContain('pw-node-001')

    // 主进程加密 → 渲染进程解密
    const restoredByWeb = await decryptBackupData(sealedByNode.data, PASSWORD, sealedByNode.encryption)
    expect(JSON.parse(restoredByWeb.settings[0].value)).toEqual(original)

    // 渲染进程加密 → 主进程解密
    const sealedByWeb = await encryptBackupData({ settings: [row] }, PASSWORD, { iterations: ITERATIONS })
    const restoredByNode = decryptBackupDataMain(sealedByWeb.data, PASSWORD, sealedByWeb.encryption)
    expect(JSON.parse(restoredByNode.settings[0].value)).toEqual(original)
  })
})

describe('不误伤：看起来像 JSON 但不是设置行', () => {
  it('提示词正文 / 非 object 类型 / 坏 JSON 全部原样保留', async () => {
    const data = {
      prompts: [
        { title: 'JSON 示例', content: '{"password":"looks-like-secret"}' },
        { title: '带 type 但不是容器', type: 'string', content: '{"apiKey":"x"}' }
      ],
      settings: [
        { key: 'theme', type: 'string', value: '{"password":"not-a-container"}' },
        { key: 'broken', type: 'object', value: '{"password":' }
      ]
    }

    expect(countSensitiveValues(data)).toBe(0)

    const encrypted = await encryptBackupData(data, PASSWORD, { iterations: ITERATIONS })
    expect(encrypted.encryption).toBeUndefined()
    expect(encrypted.fieldCount).toBe(0)
    expect(encrypted.data).toEqual(data)

    const stripped = stripBackupCredentials(data)
    expect(stripped.omitted).toBe(0)
    expect(stripped.data).toEqual(data)
  })
})
