/**
 * 多来源清单抓取编排（主进程，可注入 fetcher 便于单测）
 *
 * 每个来源只做两类请求：git tree（列出文件）+ 少量元数据（README/divisions）。
 * 正文按需下载，沿用 agency-agent-service，不在这里批量拉取。
 *
 * 故障隔离：刷新某个来源时，任何异常都只写到该来源自己的 error 状态，
 * 保留它上一次成功的缓存清单；不抛给 IPC、不影响其它来源。
 */
import type { AgencyCatalog } from '@shared/agency-agents-catalog';
import type { PromptSource } from '@shared/prompt-sources';
import {
  buildAwesomeCatalog,
  buildCustomTreeCatalog,
  buildFabricCatalog,
} from '@shared/prompt-source-adapters';
import {
  buildCatalog,
  divisionsRawUrl,
  treeApiUrl,
} from '@shared/agency-agents-catalog';
import {
  readSourceCatalog,
  writeSourceCatalog,
  writeSourceError,
  clearSourceError,
} from './prompt-source-store';

export type SourceFetcher = (url: string, options?: { maxBytes?: number; token?: string }) => Promise<string>;

function treeApi(repo: string, ref = 'main'): string {
  return `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
}

function rawUrl(repo: string, ref: string, path: string): string {
  return `https://raw.githubusercontent.com/${repo}/${ref}/${path}`;
}

/** 取某来源的最新 commit SHA（用 tree API 的 SHA 头不可靠，统一走 /commits?per_page=1） */
async function latestCommit(repo: string, fetchFn: SourceFetcher, token?: string): Promise<string> {
  const raw = await fetchFn(`https://api.github.com/repos/${repo}/commits?per_page=1`, { token });
  const parsed = JSON.parse(raw) as { sha?: unknown }[];
  if (!Array.isArray(parsed) || typeof parsed[0]?.sha !== 'string') {
    throw new Error('上游最新提交格式异常');
  }
  return parsed[0].sha;
}

export interface RefreshSourceResult {
  ok: boolean;
  catalog?: AgencyCatalog;
  error?: string;
}

/**
 * 刷新单个来源的清单：成功写缓存，失败保留旧缓存只记错误。
 * dir 参数透传给缓存层，便于单测注入临时目录。
 */
export async function refreshSource(
  source: PromptSource,
  fetchFn: SourceFetcher,
  token?: string,
  dir?: string
): Promise<RefreshSourceResult> {
  const started = new Date().toISOString();
  try {
    const commitSha = await latestCommit(source.repo, fetchFn, token);
    const treeRaw = await fetchFn(treeApi(source.repo), { token });
    let catalog: AgencyCatalog;
    switch (source.kind) {
      case 'agency-agents': {
        const divisionsRaw = await fetchFn(divisionsRawUrl(), { token });
        catalog = buildCatalog(treeRaw, divisionsRaw, commitSha, started);
        break;
      }
      case 'fabric-patterns':
        catalog = buildFabricCatalog(treeRaw, source.repo, commitSha, started);
        break;
      case 'awesome-prompts': {
        const readmeRaw = await fetchFn(rawUrl(source.repo, 'main', 'README.md'), { token, maxBytes: 2 * 1024 * 1024 });
        catalog = buildAwesomeCatalog(treeRaw, readmeRaw, source.repo, commitSha, started);
        break;
      }
      case 'custom-tree':
        catalog = buildCustomTreeCatalog(treeRaw, source.repo, commitSha, source.pathPrefix ?? '', started);
        break;
      default:
        throw new Error(`不支持的来源类型：${source.kind}`);
    }
    // 上游 commit 没变：清单内容不会变，不重写缓存文件、不动已有译文映射
    const existing = await readSourceCatalog(source.id, dir).catch(() => null);
    if (existing && existing.commitSha === catalog.commitSha) {
      await clearSourceError(source.id, dir);
      return { ok: true, catalog: existing };
    }
    await writeSourceCatalog(source.id, catalog, dir);
    await clearSourceError(source.id, dir);
    return { ok: true, catalog };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // 关键：不清缓存。单源暂时失效时界面照常展示上一次成功的清单。
    await writeSourceError(source.id, error, dir).catch(() => undefined);
    const fallback = await readSourceCatalog(source.id, dir).catch(() => null);
    return { ok: false, catalog: fallback ?? undefined, error };
  }
}

/**
 * 检查单个来源是否有更新（只比对 commit SHA，不下载正文）。
 * 未缓存 = 需要拉取；SHA 不同 = 有更新；抓取失败 = error，界面可重试。
 */
export async function checkSourceUpdate(
  source: PromptSource,
  fetchFn: SourceFetcher,
  token?: string,
  dir?: string
): Promise<{ hasUpdate: boolean; localSha: string; remoteSha: string; error?: string }> {
  const local = await readSourceCatalog(source.id, dir);
  try {
    const remoteSha = await latestCommit(source.repo, fetchFn, token);
    return {
      hasUpdate: !local || local.commitSha !== remoteSha,
      localSha: local?.commitSha ?? '',
      remoteSha,
    };
  } catch (e) {
    return {
      hasUpdate: false,
      localSha: local?.commitSha ?? '',
      remoteSha: '',
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
