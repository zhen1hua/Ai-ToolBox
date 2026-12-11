// @vitest-environment node

/**
 * 密钥库主密钥的「换钥匙」恢复：safeStorage 的 os_crypt 密钥变化
 * （Local State 重置 / DPAPI 失效）后，机器密钥信封仍能恢复主密钥，
 * 已保存的密钥照常可读 —— 对应 3.2.41 用户「重装后密钥全部消失」的事故。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { webcrypto } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

import { VaultStore } from '../../src/main/vault/vault-store'

Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })

function makeDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vault-key-rotation-'))
}

afterEach(() => {
  electronMock.state.keySalt = 'A'
  electronMock.state.available = true
})

describe('密钥库主密钥的换钥匙恢复', () => {
  it('safeStorage 钥匙变化后，旧库的密钥仍能读出（机器密钥兜底）', async () => {
    const dir = makeDir()
    const created = new VaultStore(dir)
    await created.addSecret({ name: 'deepseek', value: 'sk-abc123', sourceId: 'openai', categoryId: 'llm' })

    // 模拟 Local State 重置：safeStorage 换了密钥，旧信封的 ss 解不开
    electronMock.state.keySalt = 'B'
    const reopened = new VaultStore(dir)
    const snapshot = await reopened.getSnapshot()
    expect(snapshot.secrets).toHaveLength(1)
    expect(snapshot.secrets[0].name).toBe('deepseek')
    const revealed = await reopened.revealSecret(snapshot.secrets[0].id)
    expect(revealed).toBe('sk-abc123')
  })

  it('机器密钥信封写盘后，主密钥文件内容是新信封格式', async () => {
    const dir = makeDir()
    const store = new VaultStore(dir)
    await store.addSecret({ name: 'k', value: 'v', sourceId: 'openai', categoryId: 'llm' })
    const keyFile = fs.readFileSync(path.join(dir, 'master-key.enc'), 'utf8')
    const parsed = JSON.parse(keyFile) as { v: number; ss?: string; mk?: string }
    expect(parsed.v).toBe(1)
    expect(parsed.ss).toBeTruthy()
    expect(parsed.mk).toBeTruthy()
  })
})
