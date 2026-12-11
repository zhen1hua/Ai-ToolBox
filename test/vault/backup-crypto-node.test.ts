// @vitest-environment node

/**
 * 主进程加密实现（backup-crypto-node）与渲染层 WebCrypto 实现（shared/backup-crypto）
 * 的互操作：两边产出的密文必须能被对方解开，且 meta 结构一致。
 *
 * 背景：主进程不能用 WebCrypto 的异步 AES（Electron 打包环境会命中 Node
 * CipherJob 断言直接 abort），但渲染层备份、云端备份仍走 WebCrypto 版，
 * 两边的密文格式必须保持兼容。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { webcrypto } from 'node:crypto'
import {
  BackupDecryptError,
  decryptBackupData,
  encryptBackupData
} from '../../src/shared/backup-crypto'
import {
  decryptBackupDataMain,
  encryptBackupDataMain
} from '../../src/main/vault/backup-crypto-node'

// 全局 setup 会注入只有 getRandomValues 的假 crypto；这里换成 Node 的完整 Web Crypto（含 subtle）。
beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
})

const PASSWORD = 'interop-password-1'
const SAMPLE = {
  aiConfigs: [{ name: 'deepseek', apiKey: 'sk-test-1234567890abcdef', remark: '普通字段' }],
  vault: { items: [{ password: 'p@ss', note: null }] }
}

describe('主进程加密与 WebCrypto 加密互操作', () => {
  it('shared(WebCrypto) 加密 → 主进程 node 版解密', async () => {
    const sealed = await encryptBackupData(SAMPLE, PASSWORD)
    expect(sealed.encryption).toBeTruthy()

    const opened = decryptBackupDataMain(sealed.data, PASSWORD, sealed.encryption)
    expect(opened).toEqual(SAMPLE)
  })

  it('主进程 node 版加密 → shared(WebCrypto) 解密', async () => {
    const sealed = encryptBackupDataMain(SAMPLE, PASSWORD)
    expect(sealed.encryption).toBeTruthy()

    const opened = await decryptBackupData(sealed.data, PASSWORD, sealed.encryption)
    expect(opened).toEqual(SAMPLE)
  })

  it('meta 结构一致：算法 / KDF / 迭代次数 / 密文前缀', async () => {
    const viaWeb = await encryptBackupData(SAMPLE, PASSWORD)
    const viaNode = encryptBackupDataMain(SAMPLE, PASSWORD)
    for (const meta of [viaWeb.encryption, viaNode.encryption]) {
      expect(meta).toMatchObject({
        version: 1,
        algorithm: 'AES-256-GCM',
        kdf: 'PBKDF2',
        hash: 'SHA-256',
        iterations: 210_000
      })
      expect(meta!.salt).toBeTruthy()
      expect(meta!.iv).toBe('')
    }
    expect(viaWeb.fieldCount).toBe(viaNode.fieldCount)
    const prefix = 'enc:v1:'
    expect((viaNode.data.aiConfigs[0] as any).apiKey.startsWith(prefix)).toBe(true)
  })

  it('密文格式可交叉验证：同口令下 node 版能解 WebCrypto 的字段级密文', async () => {
    const single = { plaintextSecret: 'hello-vault' }
    const sealed = await encryptBackupData(single, PASSWORD, { shouldEncrypt: key => key === 'plaintextSecret' })
    const opened = decryptBackupDataMain(sealed.data, PASSWORD, sealed.encryption)
    expect((opened as any).plaintextSecret).toBe('hello-vault')
  })

  it('口令错误时主进程版抛 wrong-password，而不是崩溃', () => {
    const sealed = encryptBackupDataMain(SAMPLE, PASSWORD)
    expect(() => decryptBackupDataMain(sealed.data, 'wrong-password', sealed.encryption))
      .toThrow(BackupDecryptError)
    try {
      decryptBackupDataMain(sealed.data, 'wrong-password', sealed.encryption)
    } catch (error) {
      expect((error as BackupDecryptError).code).toBe('wrong-password')
    }
  })

  it('无敏感字段时不需要口令，返回明文', () => {
    const result = encryptBackupDataMain({ note: '没有密钥' }, '')
    expect(result.encryption).toBeUndefined()
    expect(result.fieldCount).toBe(0)
  })
})
