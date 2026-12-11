// @vitest-environment node

/**
 * safeStorage 双信封兜底：Local State / 系统密钥「换钥匙」之后，
 * 机器密钥信封仍能把落盘的密钥材料解出来，不再出现整库丢失。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'

const electronMock = vi.hoisted(() => {
  const state = { keySalt: 'A', available: true }
  return {
    state,
    app: { getPath: () => '' },
    safeStorage: {
      isEncryptionAvailable: () => state.available,
      encryptString: (plain: string) =>
        Buffer.from(`enc:${state.keySalt}:${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'),
      decryptString: (encrypted: Buffer) => {
        const text = encrypted.toString('utf8')
        const parts = text.split(':')
        if (parts[0] !== 'enc' || parts[1] !== state.keySalt) {
          throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
        }
        return Buffer.from(parts[2], 'hex').toString('utf8')
      },
      getSelectedStorageBackend: () => 'dpapi'
    }
  }
})

vi.mock('electron', () => electronMock)

import {
  decryptSecretEnvelope,
  encryptSecretEnvelope
} from '../../src/main/security/storage-resilient'

// machineId 依赖 webcrypto 之外的东西吗？不依赖，但全局 setup 注入的假 crypto 会影响
// 部分模块；这里统一换成 Node 的完整 Web Crypto。
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })

afterEach(() => {
  electronMock.state.keySalt = 'A'
  electronMock.state.available = true
})

describe('safeStorage 双信封兜底', () => {
  it('正常路径：safeStorage 可用时走 ss 解出', () => {
    const envelope = encryptSecretEnvelope('hello-secret')
    const decoded = decryptSecretEnvelope(envelope)
    expect(decoded.value).toBe('hello-secret')
    expect(decoded.via).toBe('ss')
  })

  it('系统密钥变化（Local State 重置）：ss 解不开时机器密钥兜底', () => {
    const envelope = encryptSecretEnvelope('vault-master-key')
    electronMock.state.keySalt = 'B'
    const decoded = decryptSecretEnvelope(envelope)
    expect(decoded.value).toBe('vault-master-key')
    expect(decoded.via).toBe('mk')
  })

  it('safeStorage 整个不可用：仍能写入并从机器密钥恢复', () => {
    electronMock.state.available = false
    const envelope = encryptSecretEnvelope('backup-password')
    const decoded = decryptSecretEnvelope(envelope)
    expect(decoded.value).toBe('backup-password')
    expect(decoded.via).toBe('mk')
  })

  it('旧格式（裸 safeStorage base64）仍可解，钥匙没变时正常', () => {
    const legacy = electronMock.safeStorage.encryptString('legacy-webdav').toString('base64')
    const decoded = decryptSecretEnvelope(legacy)
    expect(decoded.value).toBe('legacy-webdav')
    expect(decoded.via).toBe('legacy')
  })

  it('旧格式 + 钥匙变化：返回 null 与原因，不抛异常', () => {
    const legacy = electronMock.safeStorage.encryptString('legacy-webdav').toString('base64')
    electronMock.state.keySalt = 'B'
    const decoded = decryptSecretEnvelope(legacy)
    expect(decoded.value).toBeNull()
    expect(decoded.reason).toContain('decrypt')
  })

  it('同一内容两次加密的信封不同（mk 有随机 IV）', () => {
    expect(encryptSecretEnvelope('same')).not.toBe(encryptSecretEnvelope('same'))
  })
})
