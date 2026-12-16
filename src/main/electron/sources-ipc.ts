/**
 * 提示词来源管理 IPC（主进程）
 *
 * 暴露来源的增删改查、启用停用、逐源刷新、切换活动来源、清空单源缓存。
 * 所有操作都按 sourceId 隔离；处理失败返回 error 字段，不抛 IPC 异常。
 *
 * 活动来源切换后会同步设置 agency 缓存目录覆盖，使现有的
 * listCatalog / previewAgent / downloadBatch / 译文链路自动跟随新来源，
 * 渲染层无需为多来源改动任何既有调用。
 */
import { ipcMain } from 'electron';
import type { PromptSource } from '@shared/prompt-sources';
import {
  addCustomSource,
  clearSourceCache,
  listSourceStatuses,
  readActiveSourceId,
  readSources,
  removeCustomSource,
  setActiveSourceId,
  sourceCacheDir,
  writeSourceEnabled,
} from './prompt-source-store';
import { refreshSource, checkSourceUpdate, type SourceFetcher } from './prompt-source-service';
import { setAgencyCacheDirOverride } from './agency-catalog-cache';
import { invalidateTranslationIndexCache } from './agency-translation-cache';
import { describeRemoteFetchError } from './remote-fetch';
import { fetchRemoteContent } from './remote-fetch';

/** 从主进程配置里取 GitHub 密钥（与 agency 检查更新同一来源） */
async function resolveToken(v: unknown): Promise<string | undefined> {
  if (typeof v === 'string' && v.trim()) return v.trim();
  try {
    const { ProjectBackupConfigStore } = await import('../project-backup/config');
    const config = await new ProjectBackupConfigStore().load();
    return config.github.token?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 启动时把活动来源目录应用到 agency 链路；任何失败都静默回落默认目录。
 * 用 promise 缓存：agency 的每个 handler 都会 await 它，避免
 * onMounted 的 loadCatalog 与异步初始化竞态——否则刚重启就点加载
 * 可能读到默认来源的旧清单。
 */
let readyPromise: Promise<void> | null = null;

export function ensureActiveSourceApplied(): Promise<void> {
  if (!readyPromise) {
    readyPromise = (async () => {
      try {
        const id = await readActiveSourceId();
        setAgencyCacheDirOverride(id === 'agency-agents' ? null : sourceCacheDir(id));
      } catch {
        setAgencyCacheDirOverride(null);
      }
    })();
  }
  return readyPromise;
}

/** 切换来源后重新初始化（覆盖会被 setAgencyCacheDirOverride 直接更新） */
export function applyActiveSourceOnStartup(): Promise<void> {
  return ensureActiveSourceApplied();
}

/** 把渲染层传入的 token 转成抓取器：新来源的正文/清单共用带密钥的白名单请求 */
function fetcher(token?: string): SourceFetcher {
  return (url, options) => fetchRemoteContent(url, { maxBytes: options?.maxBytes, token });
}

export function registerSourceIpcHandlers(): void {
  /** 列出所有来源及其状态（条目数、缓存、错误） */
  ipcMain.handle('sources:list', async () => {
    try {
      return { ok: true, sources: await readSources(), statuses: await listSourceStatuses(), activeId: await readActiveSourceId() };
    } catch {
      return { ok: false, error: '读取来源列表失败' };
    }
  });

  /** 切换活动来源：成功后 agency 全链路跟随新来源；失败返回错误对象，不抛 IPC 异常 */
  ipcMain.handle('sources:switch', async (_event, payload: { sourceId?: unknown }) => {
    const sourceId = typeof payload?.sourceId === 'string' ? payload.sourceId : '';
    try {
      const result = await setActiveSourceId(sourceId);
      if (!result.ok) return result;
      setAgencyCacheDirOverride(sourceId === 'agency-agents' ? null : sourceCacheDir(sourceId));
      return { ok: true, activeId: sourceId };
    } catch {
      return { ok: false, error: '切换来源失败，请稍后重试' };
    }
  });

  /** 启用/停用来源：停用后不参与列表，但缓存不删，重新启用即可恢复 */
  ipcMain.handle('sources:setEnabled', async (_event, payload: { sourceId?: unknown; enabled?: unknown }) => {
    const sourceId = typeof payload?.sourceId === 'string' ? payload.sourceId : '';
    const enabled = payload?.enabled === true;
    try {
      const sources = await readSources();
      const target = sources.find((s) => s.id === sourceId);
      if (!target) return { ok: false, error: '来源不存在' };
      const next: PromptSource[] = sources.map((s) => (s.id === sourceId ? { ...s, enabled } : s));
      await writeSourceEnabled(next);
      return { ok: true, sources: next };
    } catch {
      return { ok: false, error: '保存来源状态失败' };
    }
  });

  /** 刷新单源清单：失败只记该源错误，其它来源不受影响 */
  ipcMain.handle('sources:refresh', async (_event, payload: { sourceId?: unknown; token?: unknown }) => {
    const sourceId = typeof payload?.sourceId === 'string' ? payload.sourceId : '';
    try {
      const sources = await readSources();
      const target = sources.find((s) => s.id === sourceId);
      if (!target) return { ok: false, error: '来源不存在' };
      const token = await resolveToken(payload?.token);
      const result = await refreshSource(target, fetcher(token), token);
      if (!result.ok) {
        return { ok: false, error: describeRemoteFetchError(new Error(result.error ?? '刷新失败')) };
      }
      return { ok: true, count: result.catalog?.agents.length ?? 0 };
    } catch (e) {
      return { ok: false, error: describeRemoteFetchError(e) };
    }
  });

  /** 检查单源是否有更新 */
  ipcMain.handle('sources:checkUpdate', async (_event, payload: { sourceId?: unknown; token?: unknown }) => {
    const sourceId = typeof payload?.sourceId === 'string' ? payload.sourceId : '';
    try {
      const sources = await readSources();
      const target = sources.find((s) => s.id === sourceId);
      if (!target) return { hasUpdate: false, error: '来源不存在' };
      const token = await resolveToken(payload?.token);
      const result = await checkSourceUpdate(target, fetcher(token), token);
      if (result.error) return { ...result, error: describeRemoteFetchError(new Error(result.error)) };
      return result;
    } catch (e) {
      return { hasUpdate: false, error: describeRemoteFetchError(e) };
    }
  });

  /** 新增自定义来源 */
  ipcMain.handle('sources:add', async (_event, payload: unknown) => addCustomSource(payload));

  /** 删除自定义来源（内置源拒绝） */
  ipcMain.handle('sources:remove', async (_event, payload: { sourceId?: unknown }) => {
    const sourceId = typeof payload?.sourceId === 'string' ? payload.sourceId : '';
    return removeCustomSource(sourceId);
  });

  /** 清空单源缓存：其它来源目录完全不碰；内置源不允许删除但允许清缓存重建 */
  ipcMain.handle('sources:clearCache', async (_event, payload: { sourceId?: unknown }) => {
    const sourceId = typeof payload?.sourceId === 'string' ? payload.sourceId : '';
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(sourceId)) return { ok: false, error: '来源 id 不合法' };
    try {
      const dir = sourceCacheDir(sourceId);
      invalidateTranslationIndexCache(dir);
      await clearSourceCache(sourceId);
      return { ok: true };
    } catch {
      return { ok: false, error: '清空缓存失败' };
    }
  });
}
