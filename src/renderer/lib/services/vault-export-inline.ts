/**
 * 备份导出时把「引用的密钥」内联成明文。
 *
 * 为什么只在备份里做：模型配置平时只存 `vaultSecretId`（密钥库是唯一真源），
 * 但备份文件是拿去换机 / 重装用的迁移包，而 vault.json 不随备份走。
 * 换到新机器后那个 id 什么都不指向，配置会直接报「找不到密钥」——
 * 所以导出时必须把明文填进 `apiKey`，并清掉引用 id，让备份自己就能用。
 *
 * 两条边界：
 * 1. 明文能进导出包，是因为备份在下一层会被 `encryptBackupData` 按字段名加密
 *    （`apiKey` 在敏感字段名单里，没设口令时导出会被拒绝）。**不要**把这里的结果
 *    交给任何不加密的导出路径（例如「选择性导出」的明文 JSON/CSV）。
 * 2. 云同步（exportAllDataForSync）不内联：两端靠密钥库自身同步让 id 对得上，
 *    内联会把明文推进同步链路，导入后还会落成本机明文，等于把引用模式废掉。
 */
import type { AIConfig } from '@shared/types/ai'

export interface VaultInlineResult<T> {
  configs: T[]
  /** 成功把明文填进 apiKey 的条数 */
  inlined: number
  /** 引用指向的密钥读不出来（被删 / 系统密钥串不可用）的条数 */
  failed: number
  /** 失败的具体配置名，只用于日志与提示，不含密钥 */
  failedNames: string[]
}

type InlineableConfig = Partial<AIConfig> & { vaultSecretId?: string }

/**
 * 把配置里的 `vaultSecretId` 解成明文 `apiKey`，返回新的数组与新对象（不改入参）。
 *
 * 解析失败时只摘掉引用、保留原有 apiKey（通常为空），并计入 failed：
 * 一条坏引用不该让整份备份导出失败，但也不能让它带着「指向本机」的 id 出去。
 */
export async function inlineVaultSecretsForBackup<T extends InlineableConfig>(
  configs: T[]
): Promise<VaultInlineResult<T>> {
  const result: VaultInlineResult<T> = { configs: [...configs], inlined: 0, failed: 0, failedNames: [] }
  const withRef = configs
    .map((config, index) => ({ config, index }))
    .filter(({ config }) => typeof config?.vaultSecretId === 'string' && config.vaultSecretId.trim() !== '')
  if (!withRef.length) return result

  const vault = typeof window !== 'undefined' ? window.electronAPI?.vault : undefined
  // 没有密钥库能力（手机原生端）时无从内联：保留原样，别把引用悄悄摘掉
  if (!vault?.revealSecret) return result

  await Promise.all(withRef.map(async ({ config, index }) => {
    const secretId = String(config.vaultSecretId).trim()
    try {
      const value = await vault.revealSecret(secretId)
      if (!value) throw new Error('empty secret')
      result.configs[index] = { ...config, apiKey: value, vaultSecretId: '' }
      result.inlined++
    } catch (error) {
      console.warn(`[backup] 配置「${config.name || config.configId || '未命名'}」引用的密钥不可读，导出时未内联:`, error)
      result.configs[index] = { ...config, vaultSecretId: '' }
      result.failed++
      result.failedNames.push(String(config.name || config.configId || '未命名'))
    }
  }))

  return result
}
