/**
 * 主进程远端内容抓取（域名白名单 + 超时 + 统一 UA）
 *
 * 从 skill-store-ipc.ts 抽出，供技能商店与 agency-agents 清单共用同一套
 * 域名约束与超时策略，避免两处实现不一致放宽了安全边界。
 */
import { appUserAgent } from './app-user-agent';

/** 允许抓取的域名；新增域名必须经过审查，不能由渲染进程任意指定 */
export const ALLOWED_REMOTE_HOSTS = [
  'github.com',
  'raw.githubusercontent.com',
  'api.github.com',
  'gitee.com',
  'gitlab.com',
  'codeload.github.com',
  'skills.sh',
  'www.skills.sh',
] as const;

/** 校验 URL 协议与域名白名单；不合法直接抛错 */
export function assertAllowedUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('无效的 URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('仅支持 http/https');
  }
  if (!(ALLOWED_REMOTE_HOSTS as readonly string[]).includes(url.hostname)) {
    throw new Error(`不支持的域名：${url.hostname}`);
  }
  return url;
}

export interface RemoteFetchOptions {
  /**
   * 超过该字节数立即中止并抛错。用于按需下载正文时防止上游返回异常大文件
   * 把整篇读进内存；不传则不限制（技能商店等既有调用保持原行为）。
   */
  maxBytes?: number;
  /** 上次响应的 ETag：带上后上游没变会返回 304，GitHub 对 304 不计配额 */
  ifNoneMatch?: string;
  /**
   * GitHub 访问密钥（PAT）：带上后配额从匿名 60 次/小时提到 5000 次/小时。
   * 只对 *.github.com 域名附加 Authorization 头，绝不发给 gitee 等其它白名单域名。
   */
  token?: string;
}

export interface RemoteFetchResult {
  /** 200 = 有内容；304 = 与上次一致（text 为 null，etag 沿用请求里的值） */
  status: number;
  /** 响应 ETag；上游不给时为空串 */
  etag: string;
  text: string | null;
}

/** 把抓取错误翻成给用户看的一句话；403/429 是接口限流/拒绝，不是配置坏了 */
export function describeRemoteFetchError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/\bHTTP 429\b/.test(msg)) {
    return 'GitHub 接口限流（429），请稍后再试';
  }
  if (/\bHTTP 403\b/.test(msg)) {
    return 'GitHub 接口限流（403）：匿名请求每 IP 每小时仅 60 次，共享代理出口的配额常被别人用尽；'
      + '可在「设置 → GitHub Token」里配置访问密钥，配额提升到 5000 次/小时';
  }
  return msg;
}

/**
 * 选择抓取实现。
 *
 * 必须优先用 Electron 的 `net.fetch`：它走 Chromium 网络栈，继承系统与应用内配置的代理；
 * 而主进程里的全局 `fetch`（undici）是直连，在需要代理的网络环境下，
 * `raw.githubusercontent.com` 会一直连不上，20 秒后报「请求超时」——
 * 表现为「点开角色预览一直转圈，最后提示请求超时」。
 *
 * 非 Electron 环境（单测、CLI 脚本）拿不到 `net`，回落到全局 fetch。
 */
async function resolveFetch(): Promise<typeof fetch> {
  try {
    const electron = (await import('electron')) as unknown as {
      net?: { fetch?: typeof fetch };
    };
    const netFetch = electron.net?.fetch;
    if (typeof netFetch === 'function') {
      return netFetch.bind(electron.net) as typeof fetch;
    }
  } catch {
    // 非 Electron 运行环境
  }
  return fetch;
}

/** 远端文本抓取：20 秒超时，白名单域名，统一 UA；需要 ETag/304 时用 fetchRemoteContentWithMeta */
export async function fetchRemoteContent(
  raw: string,
  options: RemoteFetchOptions = {}
): Promise<string> {
  const result = await fetchRemoteContentWithMeta(raw, options);
  return result.text ?? '';
}

/** 同 fetchRemoteContent，但透出状态码与 ETag，支持 If-None-Match 条件请求 */
export async function fetchRemoteContentWithMeta(
  raw: string,
  options: RemoteFetchOptions = {}
): Promise<RemoteFetchResult> {
  const url = assertAllowedUrl(raw);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const doFetch = await resolveFetch();
    const headers: Record<string, string> = {
      'User-Agent': appUserAgent(),
      Accept: 'text/plain, application/json, */*',
    };
    if (options.ifNoneMatch) headers['If-None-Match'] = options.ifNoneMatch;
    // 密钥只发给 GitHub 系域名（api.github.com / raw / codeload / github.com），
    // gitee、gitlab 等其它白名单域名绝不携带，避免凭据外泄
    const githubToken = options.token?.trim();
    if (githubToken && url.hostname.endsWith('github.com')) {
      headers.Authorization = `Bearer ${githubToken}`;
    }
    const resp = await doFetch(url.toString(), { signal: controller.signal, headers });
    const etag = resp.headers.get('etag') ?? '';
    if (resp.status === 304) {
      return { status: 304, etag: options.ifNoneMatch || etag, text: null };
    }
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}：${url.pathname}`);
    }

    const max = options.maxBytes;
    if (!max) return { status: resp.status, etag, text: await resp.text() };

    const body = resp.body;
    if (!body) {
      const text = await resp.text();
      if (new TextEncoder().encode(text).byteLength > max) {
        throw new Error(`内容超过 ${max} 字节上限`);
      }
      return { status: resp.status, etag, text };
    }

    // 流式读取并按累计字节数中止，避免超限内容整体进内存
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel();
        throw new Error(`内容超过 ${max} 字节上限`);
      }
      text += decoder.decode(value, { stream: true });
    }
    return { status: resp.status, etag, text: text + decoder.decode() };
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error('请求超时（20 秒）');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
