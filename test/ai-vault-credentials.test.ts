// @vitest-environment node

/**
 * 模型配置「引用」密钥库的解析规则。
 *
 * 关键约定：有 vaultSecretId 就以密钥库为准，解不出来宁可报错也不回退到
 * 配置里可能过期的明文 apiKey；解析只产出内存副本，绝不改调用方传进来的对象。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  VAULT_CREDENTIAL_ERROR,
  VaultCredentialError,
  withVaultCredentials
} from '../src/main/ai/vault-credentials'

const baseConfig = {
  configId: 'cfg-1',
  name: '测试配置',
  type: 'openai' as const,
  baseURL: 'https://api.example.com/v1',
  apiKey: 'legacy-plaintext-key',
  models: ['gpt-4o-mini'],
  enabled: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z')
}

describe('withVaultCredentials', () => {
  it('没有引用时原样返回，仍用已有的明文密钥', async () => {
    const reader = { revealSecret: vi.fn() }
    const resolved = await withVaultCredentials(baseConfig, reader)

    expect(resolved).toBe(baseConfig)
    expect(resolved.apiKey).toBe('legacy-plaintext-key')
    expect(reader.revealSecret).not.toHaveBeenCalled()
  })

  it('引用为空串或纯空白时按「没有引用」处理', async () => {
    const reader = { revealSecret: vi.fn() }

    for (const vaultSecretId of ['', '   ']) {
      const resolved = await withVaultCredentials({ ...baseConfig, vaultSecretId }, reader)
      expect(resolved.apiKey).toBe('legacy-plaintext-key')
    }
    expect(reader.revealSecret).not.toHaveBeenCalled()
  })

  it('有引用时用密钥库明文覆盖 apiKey，其余字段保持不变', async () => {
    const reader = { revealSecret: vi.fn().mockResolvedValue('vault-secret-value') }
    const resolved = await withVaultCredentials({ ...baseConfig, vaultSecretId: 'sec-1' }, reader)

    expect(reader.revealSecret).toHaveBeenCalledWith('sec-1')
    expect(resolved.apiKey).toBe('vault-secret-value')
    expect(resolved.baseURL).toBe(baseConfig.baseURL)
    expect(resolved.models).toEqual(baseConfig.models)
    expect(resolved.type).toBe('openai')
  })

  it('只生成内存副本，不修改调用方传进来的配置对象', async () => {
    const reader = { revealSecret: vi.fn().mockResolvedValue('vault-secret-value') }
    const config = { ...baseConfig, vaultSecretId: 'sec-1' }
    const resolved = await withVaultCredentials(config, reader)

    expect(resolved).not.toBe(config)
    expect(config.apiKey).toBe('legacy-plaintext-key')
    expect(resolved.vaultSecretId).toBe('sec-1')
  })

  it('引用指向的密钥读不出来时报错，不回退到旧明文', async () => {
    const reader = { revealSecret: vi.fn().mockRejectedValue(new Error('密钥不存在')) }

    await expect(
      withVaultCredentials({ ...baseConfig, vaultSecretId: 'missing' }, reader)
    ).rejects.toBeInstanceOf(VaultCredentialError)
  })

  it('错误信息带稳定错误码，便于上层区分密钥问题与网络问题', async () => {
    const reader = { revealSecret: vi.fn().mockRejectedValue(new Error('密钥不存在')) }

    await expect(
      withVaultCredentials({ ...baseConfig, vaultSecretId: 'missing' }, reader)
    ).rejects.toMatchObject({ name: 'VaultCredentialError', message: expect.stringContaining('重新选择密钥') })
    expect(VAULT_CREDENTIAL_ERROR).toBe('VAULT_CREDENTIAL_UNAVAILABLE')
  })

  it('密钥内容为空串时同样拒绝调用，避免发出必然 401 的请求', async () => {
    const reader = { revealSecret: vi.fn().mockResolvedValue('') }

    await expect(
      withVaultCredentials({ ...baseConfig, vaultSecretId: 'blank' }, reader)
    ).rejects.toBeInstanceOf(VaultCredentialError)
  })
})
