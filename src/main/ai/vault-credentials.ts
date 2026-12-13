/**
 * AI 配置的「密钥引用」解析。
 *
 * 约定：密钥库（vault）是密钥的唯一真源，模型配置里只存 `vaultSecretId`。
 * 主进程在每次真正发起请求前，用这个引用在内存里解出明文填进 `apiKey`，
 * 明文只存在于本进程的这次调用里：不写回配置、不落盘、不跨 IPC 回到渲染进程。
 *
 * 这里刻意不 import vaultStore，reader 由调用方注入，方便单测换成假实现。
 */

/** 只依赖「按 id 取明文」这一个能力，避免把整个 VaultStore 拖进依赖图 */
export interface VaultSecretReader {
  revealSecret(id: string): Promise<string>
}

/** 配置里可能带密钥引用的最小形状 */
export interface VaultCredentialConfig {
  vaultSecretId?: string
  apiKey?: string
}

/**
 * 引用的密钥读不出来时抛这个错，好让上层区分「密钥问题」和「网络/参数问题」。
 * 不回退到配置里残留的旧 apiKey：那样用户以为换了密钥，实际还在用过期的那一份。
 */
export const VAULT_CREDENTIAL_ERROR = 'VAULT_CREDENTIAL_UNAVAILABLE'

export class VaultCredentialError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message)
    this.name = 'VaultCredentialError'
    // 主进程的 tsconfig 是 target ES2015，Error 构造函数的 options 参数（ES2022 的
    // error.cause）在这里不合法，只能自己挂上去。用 defineProperty 保证不可枚举，
    // 与原生 cause 行为一致（JSON 序列化日志时不会凭空多一个字段）。
    if (options && 'cause' in options) {
      Object.defineProperty(this, 'cause', {
        value: options.cause,
        enumerable: false,
        writable: true,
        configurable: true
      })
    }
  }
}

/**
 * 把配置里的 `vaultSecretId` 解成明文 `apiKey`，返回一个**新的内存副本**。
 * 没有引用时原样返回（兼容仍存明文密钥的历史配置）。
 */
export async function withVaultCredentials<T extends VaultCredentialConfig>(
  config: T,
  reader: VaultSecretReader
): Promise<T> {
  const secretId = typeof config?.vaultSecretId === 'string' ? config.vaultSecretId.trim() : ''
  if (!secretId) return config

  let value: string
  try {
    value = await reader.revealSecret(secretId)
  } catch (error) {
    throw new VaultCredentialError(
      '无法读取模型引用的密钥（可能已被删除，或本机系统密钥串当前不可用）。请在模型配置里重新选择密钥。',
      { cause: error }
    )
  }
  if (!value) {
    throw new VaultCredentialError(
      '模型引用的密钥内容为空，请在「密钥管理」里重新填写后再试。'
    )
  }
  return { ...config, apiKey: value }
}
