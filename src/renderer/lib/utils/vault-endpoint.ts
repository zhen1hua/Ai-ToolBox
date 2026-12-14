/**
 * 从密钥来源的「校验地址」(probeUrl) 推导接口地址（OpenAI 兼容 base URL）。
 *
 * 为什么需要：密钥来源里只有三项地址 —— 申请页(url)、校验接口(probeUrl)、
 * 剪贴板识别正则，没有单独的「接口地址」字段。用户在「OpenAI 兼容服务」里
 * 引用了一条密钥后，地址栏还得自己去平台文档里翻，容易填错或留空。
 * 这里按 probeUrl 剥掉尾部的资源段，得到该平台的接口根地址。
 *
 * 原则：只剥已知后缀，剥不动就原样返回。宁可让用户看到
 * `https://x.com/v1/models` 自己改，也不要把主机或版本段猜错 ——
 * 猜错的地址会以 401/404 的形式报出来，比空着更难查。
 */

/**
 * 校验接口常见的资源尾段，按「段数从多到少」排列，命中一个即停止。
 * 版本段（/v1、/api/v3、/api/paas/v4…）必须保留：它属于接口地址本身。
 */
const RESOURCE_SUFFIXES = ['/users/me/balance', '/user/balance', '/models', '/balance'] as const

/**
 * 推导接口地址。无法判定时返回空串（调用方据此保留用户已填内容）。
 * - 丢弃 query / hash：`?key={key}` 这类只对校验接口有意义
 * - path 里含 `{...}` 占位符视为模板，整条不可用
 */
export function deriveBaseURLFromProbeUrl(probeUrl?: string | null): string {
    const raw = String(probeUrl ?? '').trim()
    if (!raw) return ''

    let parsed: URL
    try {
        parsed = new URL(raw)
    } catch {
        return ''
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''

    let path = parsed.pathname.replace(/\/+$/, '')
    // 注意 new URL 会把 path 里的 `{` 转义成 %7B，两种形态都要认
    if (/\{|%7b/i.test(path)) return ''

    const lower = path.toLowerCase()
    const suffix = RESOURCE_SUFFIXES.find(item => lower.endsWith(item))
    if (suffix) path = path.slice(0, -suffix.length).replace(/\/+$/, '')

    return `${parsed.origin}${path}`
}

/**
 * 是否用推导结果覆盖地址栏当前值。
 *
 * - 地址为空：填（用户本来就卡在这里）
 * - 当前值等于上一次自动填的：换一条密钥就跟着换（用户的意图是换平台）
 * - 当前值只是这个服务商的内置默认地址：同样算没写过的
 *   （选了 OpenAI 再引用商汤的密钥，地址得跟着密钥走，否则必然 401）
 * - 其它：用户手填或手改过，一律不覆盖 —— 那多半来自平台文档，比推导结果可靠
 */
export function shouldApplyDerivedEndpoint(
    current: string,
    lastAutoFilled: string,
    candidate: string,
    untouchedDefaults: readonly string[] = [],
): boolean {
    if (!candidate) return false
    const value = current.trim().replace(/\/+$/, '')
    if (!value) return true
    if (value === lastAutoFilled.trim().replace(/\/+$/, '')) return true
    return untouchedDefaults.some(item => item.trim().replace(/\/+$/, '') === value)
}
