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

/** 远端文本抓取：20 秒超时，白名单域名，统一 UA */
export async function fetchRemoteContent(raw: string): Promise<string> {
  const url = assertAllowedUrl(raw);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const resp = await fetch(url.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': appUserAgent(),
        Accept: 'text/plain, application/json, */*',
      },
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}：${url.pathname}`);
    }
    return await resp.text();
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error('请求超时（20 秒）');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
