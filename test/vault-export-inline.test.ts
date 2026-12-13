/**
 * 备份导出前把「引用的密钥」内联成明文。
 *
 * 关键约定：内联只产出副本（不动入参、不动数据库），并且无论成功失败都要摘掉
 * vaultSecretId——备份换到别的机器后，那个 id 什么都不指向，留着只会让配置报错。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inlineVaultSecretsForBackup } from '../src/renderer/lib/services/vault-export-inline'

interface VaultStub {
  revealSecret: (id: string) => Promise<string>
}

const setVault = (vault: VaultStub | undefined) => {
  const api = (window as unknown as { electronAPI?: { vault?: VaultStub } }).electronAPI || {}
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = { ...api, vault }
}

const baseConfig = {
  configId: 'cfg-1',
  name: '主力模型',
  type: 'openai' as const,
  baseURL: 'https://api.example.com/v1',
  apiKey: '',
  models: ['gpt-4o-mini'],
  enabled: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
}

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
})

describe('inlineVaultSecretsForBackup', () => {
  it('没有引用时原样返回副本，不触碰任何配置', async () => {
    const revealSecret = vi.fn()
    setVault({ revealSecret })
    const configs = [{ ...baseConfig, apiKey: 'legacy-key' }]

    const result = await inlineVaultSecretsForBackup(configs)

    expect(result.inlined).toBe(0)
    expect(result.failed).toBe(0)
    expect(result.configs[0]).toEqual(configs[0])
    expect(result.configs).not.toBe(configs)
    expect(revealSecret).not.toHaveBeenCalled()
  })

  it('引用成功时把明文填进 apiKey，并摘掉引用 id', async () => {
    setVault({ revealSecret: vi.fn().mockResolvedValue('vault-plaintext') })
    const configs = [{ ...baseConfig, vaultSecretId: 'sec-1' }]

    const result = await inlineVaultSecretsForBackup(configs)

    expect(result.configs[0].apiKey).toBe('vault-plaintext')
    expect(result.configs[0].vaultSecretId).toBe('')
    expect(result.inlined).toBe(1)
    expect(result.failed).toBe(0)
  })

  it('不修改调用方传进来的对象与数组元素', async () => {
    setVault({ revealSecret: vi.fn().mockResolvedValue('vault-plaintext') })
    const original = { ...baseConfig, vaultSecretId: 'sec-1' }
    const configs = [original]

    const result = await inlineVaultSecretsForBackup(configs)

    expect(original.apiKey).toBe('')
    expect(original.vaultSecretId).toBe('sec-1')
    expect(result.configs[0]).not.toBe(original)
  })

  it('密钥读不出来时摘掉引用、保留空 apiKey，并计入失败数', async () => {
    setVault({ revealSecret: vi.fn().mockRejectedValue(new Error('密钥不存在')) })
    const configs = [{ ...baseConfig, vaultSecretId: 'gone' }]

    const result = await inlineVaultSecretsForBackup(configs)

    expect(result.configs[0].apiKey).toBe('')
    expect(result.configs[0].vaultSecretId).toBe('')
    expect(result.failed).toBe(1)
    expect(result.failedNames).toEqual(['主力模型'])
    expect(result.inlined).toBe(0)
  })

  it('密钥内容为空串同样算失败，避免把空 key 当成功写进备份', async () => {
    setVault({ revealSecret: vi.fn().mockResolvedValue('') })

    const result = await inlineVaultSecretsForBackup([{ ...baseConfig, vaultSecretId: 'blank' }])

    expect(result.failed).toBe(1)
    expect(result.configs[0].apiKey).toBe('')
  })

  it('多条配置混合成功与失败时计数正确', async () => {
    setVault({
      revealSecret: vi.fn(async (id: string) => {
        if (id === 'ok-1' || id === 'ok-2') return `value-${id}`
        throw new Error('missing')
      }),
    })
    const configs = [
      { ...baseConfig, configId: 'a', vaultSecretId: 'ok-1' },
      { ...baseConfig, configId: 'b', vaultSecretId: 'bad' },
      { ...baseConfig, configId: 'c', vaultSecretId: 'ok-2' },
      { ...baseConfig, configId: 'd', apiKey: 'legacy-key' },
    ]

    const result = await inlineVaultSecretsForBackup(configs)

    expect(result.inlined).toBe(2)
    expect(result.failed).toBe(1)
    expect(result.configs[0].apiKey).toBe('value-ok-1')
    expect(result.configs[2].apiKey).toBe('value-ok-2')
    expect(result.configs[3].apiKey).toBe('legacy-key')
  })

  it('运行环境没有密钥库能力时保留引用，不悄悄摘掉', async () => {
    setVault(undefined)
    const configs = [{ ...baseConfig, vaultSecretId: 'sec-1' }]

    const result = await inlineVaultSecretsForBackup(configs)

    expect(result.configs[0].vaultSecretId).toBe('sec-1')
    expect(result.inlined).toBe(0)
    expect(result.failed).toBe(0)
  })
})
