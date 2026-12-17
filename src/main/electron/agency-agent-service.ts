/**
 * agency-agents 单篇下载编排（主进程，可注入 fetcher 便于单测）
 *
 * 职责边界：本模块只负责「下载正文 → 解析 → 构造入库草稿」，**不写数据库**。
 * Prompt 的持久化在渲染层 prompt.service.createPrompt，主进程无法直接写 Prompt，
 * 因此 IPC 只把草稿交给渲染层，由用户确认后入库（单篇预览 / 批量跳过预览）。
 *
 * 安全边界：下载前用清单 size 快速拒绝，下载中再以 64KB 流式上限兜底；
 * 正文只做只读解析，不执行、调用任何工具。
 */
import { zhNamesRawUrl } from '@shared/agency-agents-catalog';
import type { AgencyAgentEntry, AgencyCatalog } from '@shared/agency-agents-catalog';
import fsp from 'node:fs/promises';
import { atomicWriteFile } from './fs-atomic';
import {
  buildPromptDraft,
  extractAgentSourceSummary,
  parseAgentDocument,
  type AgencyPromptDraft,
  type AgentSourceSummary,
  type AgentZhNames,
} from '@shared/agency-agents-agent';
import { AGENCY_AGENT_MAX_BYTES } from '@shared/agency-agents-source';
import { contentSha } from '@shared/agency-agents-update';

/** 可注入的抓取器：默认是主进程的白名单 fetch，单测可替换为假实现 */
export type RemoteFetcher = (url: string, options?: { maxBytes?: number }) => Promise<string>;

/** 单篇下载结果：失败时 ok=false 且 error 说明原因，不抛异常给 IPC 层 */
export interface DownloadedAgent {
  agentId: string;
  ok: boolean;
  draft?: AgencyPromptDraft;
  error?: string;
}

/** 批量下载结果；error 仅在整体前置条件不满足（如未刷新清单）时出现 */
export interface DownloadBatchResult {
  items: DownloadedAgent[];
  error?: string;
}

/**
 * 下载单篇并解析，不落库。
 * 两道大小闸：清单 size 超限则不发请求；实际内容超限由流式读取中止。
 */
export async function downloadAgentDraft(
  entry: AgencyAgentEntry,
  catalog: AgencyCatalog,
  zhNames: AgentZhNames,
  fetchFn: RemoteFetcher,
  sourceId = 'agency-agents'
): Promise<DownloadedAgent> {
  if (entry.size > AGENCY_AGENT_MAX_BYTES) {
    return {
      agentId: entry.id,
      ok: false,
      error: `正文超过 ${AGENCY_AGENT_MAX_BYTES} 字节上限，拒绝下载`,
    };
  }

  let raw: string;
  try {
    raw = await fetchFn(entry.sourceUrl, { maxBytes: AGENCY_AGENT_MAX_BYTES });
  } catch (e) {
    return { agentId: entry.id, ok: false, error: e instanceof Error ? e.message : '下载失败' };
  }

  const parsed = parseAgentDocument(raw, entry, zhNames);
  if (!parsed.ok || !parsed.agent) {
    return { agentId: entry.id, ok: false, error: parsed.error ?? '正文解析失败' };
  }
  // 入库正文的指纹：之后拿库里正文重算一次，不等就说明本机改过这条提示词
  const sha = contentSha(parsed.agent.content);
  return { agentId: entry.id, ok: true, draft: buildPromptDraft(parsed.agent, entry, catalog, sha, sourceId) };
}

/**
 * 批量下载（批量导入跳过预览时使用）。
 * 限制并发避免触发 GitHub 速率限制，结果按输入顺序返回，单篇失败不影响其余。
 */
export async function downloadAgentDrafts(
  entries: AgencyAgentEntry[],
  catalog: AgencyCatalog,
  zhNames: AgentZhNames,
  fetchFn: RemoteFetcher,
  concurrency = 4,
  sourceId = 'agency-agents'
): Promise<DownloadedAgent[]> {
  const results = new Array<DownloadedAgent>(entries.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, entries.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= entries.length) return;
      results[index] = await downloadAgentDraft(entries[index], catalog, zhNames, fetchFn, sourceId);
    }
  });
  await Promise.all(workers);
  return results;
}

// 中文名映射：按 commitSha 缓存于内存（几十 KB，不落盘、不进同步）；
// 拉取失败只是没有中文显示名，不阻断导入，故返回空表。
let zhCache: { sha: string; names: AgentZhNames } | null = null;

/**
 * 拉取并缓存中文名映射（key 为 frontmatter 英文 name）。
 * 内存按 commitSha 命中；传入 cacheFile 时再落一份盘，重启后不必重新联网拉取。
 */
export async function loadZhNames(
  commitSha: string,
  fetchFn: RemoteFetcher,
  cacheFile?: string
): Promise<AgentZhNames> {
  if (zhCache && zhCache.sha === commitSha) return zhCache.names;
  if (cacheFile) {
    try {
      const saved = JSON.parse(await fsp.readFile(cacheFile, 'utf8')) as {
        sha?: unknown;
        names?: unknown;
      } | null;
      if (saved && saved.sha === commitSha && saved.names && typeof saved.names === 'object') {
        const names: AgentZhNames = {};
        for (const [key, value] of Object.entries(saved.names as Record<string, unknown>)) {
          if (!value || typeof value !== 'object') continue;
          const v = value as Record<string, unknown>;
          names[key] = { name: String(v.name ?? ''), description: String(v.description ?? '') };
        }
        if (Object.keys(names).length > 0) {
          zhCache = { sha: commitSha, names };
          return names;
        }
      }
    } catch {
      // 没缓存或损坏：继续走网络
    }
  }
  try {
    // 锁 commitSha：清单的文件名来自该提交，取 main 可能对不上新文件名
    const raw = await fetchFn(zhNamesRawUrl(commitSha), { maxBytes: 4 * 1024 * 1024 });
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const names: AgentZhNames = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const v = value as Record<string, unknown>;
      names[key] = { name: String(v.name ?? ''), description: String(v.description ?? '') };
    }
    if (Object.keys(names).length === 0) return {};
    zhCache = { sha: commitSha, names };
    if (cacheFile) {
      await atomicWriteFile(cacheFile, JSON.stringify({ sha: commitSha, names }), 'utf8').catch(
        () => undefined
      );
    }
    return names;
  } catch {
    return {};
  }
}

/** 仅供单测：清空中文名缓存，避免用例间互相污染 */
export function resetZhNamesCacheForTest(): void {
  zhCache = null;
}

/** 原文摘要下载结果：ok=false 时 error 说明原因，不抛异常给 IPC 层 */
export interface DownloadedSourceSummary extends AgentSourceSummary {
  ok: boolean;
  error?: string;
}

/**
 * 摘要缓存：卡片后台补简介时对同一条只下载一次正文（列表滚动/重开页面不重复抓）。
 * 走内存即可——进程重启重抓一次的成本远小于落盘维护一套失效逻辑。
 */
const SUMMARY_CACHE_LIMIT = 512;
const summaryCache = new Map<string, AgentSourceSummary>();

/** 仅供单测：清空摘要缓存 */
export function resetAgentSummaryCacheForTest(): void {
  summaryCache.clear();
}

/**
 * 下载单篇正文并提取简介素材（不解析成草稿、不入库）。
 * 用途：列表卡片的简介原本缺失时，先拿到原文（frontmatter 简介或首段摘录）再交给模型。
 */
export async function downloadAgentSourceSummary(
  entry: AgencyAgentEntry,
  fetchFn: RemoteFetcher
): Promise<DownloadedSourceSummary> {
  const key = String(entry.blobSha ?? '').toLowerCase();
  if (key) {
    const cached = summaryCache.get(key);
    if (cached) return { ok: true, ...cached };
  }
  if (Number(entry.size) > AGENCY_AGENT_MAX_BYTES) {
    return {
      ok: false,
      name: '',
      description: '',
      excerpt: '',
      error: `正文超过 ${AGENCY_AGENT_MAX_BYTES} 字节上限，跳过`,
    };
  }
  let raw: string;
  try {
    raw = await fetchFn(entry.sourceUrl, { maxBytes: AGENCY_AGENT_MAX_BYTES });
  } catch (e) {
    return { ok: false, name: '', description: '', excerpt: '', error: e instanceof Error ? e.message : '下载失败' };
  }
  const summary = extractAgentSourceSummary(raw);
  if (key) {
    if (summaryCache.size >= SUMMARY_CACHE_LIMIT) {
      const oldest = summaryCache.keys().next().value;
      if (oldest !== undefined) summaryCache.delete(oldest);
    }
    summaryCache.set(key, summary);
  }
  return { ok: true, ...summary };
}
