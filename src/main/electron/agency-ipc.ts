/**
 * agency-agents 清单与正文 IPC（主进程）
 *
 * - agency:listCatalog     读本地清单缓存，不联网
 * - agency:checkUpdates    只比对 commit SHA，判断上游是否有更新；不下载正文
 * - agency:refreshCatalog  拉取 divisions.json + git tree，重建缓存；返回新清单
 * - agency:clearCatalog    清空清单缓存
 * - agency:listZhNames     拉取上游中文名表（按清单 commitSha 缓存于内存），失败返回空表
 * - agency:previewAgent    按 blob 下载单篇并返回草稿，**不入库**（单篇预览后由用户确认）
 * - agency:downloadBatch   批量下载并返回草稿，**不入库**（批量导入跳过预览）
 * - agency:getTranslation     读某篇落盘的译文（标题/简介/正文）；支持显式 sourceId 固定来源目录
 * - agency:saveTranslation    增量写译文（标题与正文分开请求，非空才覆盖）；同样支持 sourceId
 * - agency:listTranslationIndex  只读标题/简介索引，供列表把所有卡片铺成中文
 * - agency:translationStats   译文缓存占用与孤儿篇数
 * - agency:pruneTranslations  回收当前清单之外的译文（清单为空时拒绝执行）
 * - agency:clearTranslations  清空全部译文
 * - agency:getAgentSourceSummary  读原文素材（frontmatter 简介或正文摘录），用于补齐缺失简介
 * - agency:readOverride / saveOverride / restoreOverride / clearOverride / listOverrideIndex
 *   本地副本：角色正文的本机修改与版本历史，上游原文不动
 *
 * 缓存不进安装包、不进云同步；检查更新优先带 GitHub 密钥（5000 次/小时，
 * 未配置则匿名 60 次/小时），手动触发为主，上层若做定时也须低频（避免触发速率限制）。
 * 所有远端请求走域名白名单 + 20s 超时。
 */
import { ipcMain } from 'electron';
import path from 'node:path';
import {
  buildCatalog,
  divisionsRawUrl,
  isCatalogStale,
  treeApiUrl,
} from '@shared/agency-agents-catalog';
import type { AgencyAgentEntry, AgencyCatalog } from '@shared/agency-agents-catalog';
import type { AgentZhNames } from '@shared/agency-agents-agent';
import type { AgencyTranslationRecord } from '@shared/agency-agents-translation';
import { AGENCY_AGENTS_REPO } from '@shared/agency-agents-source';
import {
  describeRemoteFetchError,
  fetchRemoteContent,
  fetchRemoteContentWithMeta,
} from './remote-fetch';
import { clearCatalog, readCatalog, writeCatalog } from './agency-catalog-cache';
import {
  clearTranslationsReport,
  inspectTranslations,
  pruneTranslations,
  readTranslation,
  readTranslationByPrefix,
  readTranslationIndex,
  saveTranslation,
} from './agency-translation-cache';
import { ProjectBackupConfigStore } from '../project-backup/config';
import { readActiveSourceId, readSources, sourceCacheDir } from './prompt-source-store';
import { ensureActiveSourceApplied } from './sources-ipc';
import { SOURCE_ID_RE } from '@shared/prompt-sources';
import {
  downloadAgentDraft,
  downloadAgentDrafts,
  downloadAgentSourceSummary,
  loadZhNames,
  type DownloadedAgent,
  type DownloadBatchResult,
} from './agency-agent-service';
import {
  clearOverride,
  listOverrideIndex,
  readOverride,
  restoreOverride,
  saveOverride,
} from './agency-override-store';
import { isValidOverrideContent, OVERRIDE_EDIT_DESCRIPTION } from '@shared/agency-agents-override';

interface CheckUpdatesResult {
  hasUpdate: boolean;
  localSha: string | null;
  remoteSha: string;
  /** 不为空 = 本次检查失败，界面直接展示这句（不抛 IPC 异常，避免 Electron 包一层原始前缀） */
  error?: string;
}

interface LatestCommit {
  sha: string;
  notModified: boolean;
  etag: string;
}

/** 取上游最新 commit SHA（只发一个极小的请求，不下载目录或正文；带 ETag 则 304 不耗配额） */
async function fetchLatestCommitSha(etag?: string, token?: string): Promise<LatestCommit> {
  const result = await fetchRemoteContentWithMeta(
    `https://api.github.com/repos/${AGENCY_AGENTS_REPO}/commits?per_page=1`,
    { ifNoneMatch: etag, token }
  );
  if (result.status === 304) {
    return { sha: '', notModified: true, etag: result.etag };
  }
  const commits = JSON.parse(result.text ?? '') as { sha?: unknown }[];
  if (!Array.isArray(commits) || typeof commits[0]?.sha !== 'string') {
    throw new Error('上游返回的最新提交格式异常');
  }
  return { sha: commits[0].sha, notModified: false, etag: result.etag };
}

/**
 * 解析本次请求可用的 GitHub 访问密钥：渲染层传入的设置页密钥优先，
 * 没传则回落到「项目备份」里配过的 Token（同一台机器大概率配过其一）。
 * 都没有就返回 undefined，走匿名请求（60 次/小时）。
 */
async function resolveGithubToken(v: unknown): Promise<string | undefined> {
  if (typeof v === 'string' && v.trim()) return v.trim();
  try {
    const config = await new ProjectBackupConfigStore().load();
    return config.github.token?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** 所有 agency handler 共用：确保活动来源目录已应用后再读缓存 */
async function readActiveCatalogWithSource(): Promise<{ catalog: AgencyCatalog; sourceId: string } | null> {
  await ensureActiveSourceApplied();
  const sourceId = await readActiveSourceId();
  // 按刚读到的 sourceId 固定目录：两次 await 之间用户可能切源，
  // 若用默认目录（跟随覆盖）会拿到「新来源的清单 + 旧来源的 id」这种错配
  const catalog = await readCatalog(sourceCacheDir(sourceId));
  if (catalog) return { catalog, sourceId };
  // 旧版多来源包把清单写成 catalog.json；读到后回写为新文件名，
  // 用户升级后无需重新刷新就能看到之前拉取的列表。
  if (sourceId === 'agency-agents') return null;
  try {
    const { readSourceCatalog, writeSourceCatalog } = await import('./prompt-source-store');
    const legacy = await readSourceCatalog(sourceId);
    if (legacy) await writeSourceCatalog(sourceId, legacy);
    return legacy ? { catalog: legacy, sourceId } : null;
  } catch {
    return null;
  }
}

async function readActiveCatalog(): Promise<AgencyCatalog | null> {
  return (await readActiveCatalogWithSource())?.catalog ?? null;
}

/**
 * 渲染层显式传入的 sourceId → 该来源的缓存目录。
 * 合法性校验挡掉路径穿越；缺省或非法返回 undefined，调用方沿用「活动来源」目录。
 */
function cacheDirOf(sourceId: unknown): string | undefined {
  if (typeof sourceId !== 'string' || !SOURCE_ID_RE.test(sourceId)) return undefined;
  try {
    return sourceCacheDir(sourceId);
  } catch {
    return undefined;
  }
}

/**
 * 译文链路统一入口：返回一个**确定的**目录（不留在后续 await 里再读默认值）。
 * 显式 sourceId 优先；缺省才解析活动来源，并在入口一次取定——
 * 切源瞬间在途的读写因此不会中途换目录。
 */
async function resolveCacheDir(sourceId: unknown): Promise<string> {
  const explicit = cacheDirOf(sourceId);
  if (explicit) return explicit;
  await ensureActiveSourceApplied();
  return sourceCacheDir(await readActiveSourceId());
}

/** 按来源取清单：显式传了 sourceId 就固定读那个源，避免切源竞态读错目录 */
async function catalogForSourceId(sourceId: unknown): Promise<AgencyCatalog | null> {
  const dir = cacheDirOf(sourceId);
  if (!dir) return readActiveCatalog();
  const catalog = await readCatalog(dir);
  if (catalog) return catalog;
  try {
    const { readSourceCatalog } = await import('./prompt-source-store');
    return await readSourceCatalog(String(sourceId));
  } catch {
    return null;
  }
}

export function registerAgencyIpcHandlers(): void {
  // 附带 sourceId：渲染层据此把译文读写固定到这份清单所属的来源目录，
  // 切源时在途请求不会把译文写进新来源目录（旧实现靠「当前活动来源」推断，必错）。
  // 读清单是切源时必走的路径：读失败按「没有清单」返回，绝不让 IPC 抛异常——
  // 抛出去渲染层只会看到一句「Error invoking remote method」，用户以为功能坏了。
  ipcMain.handle('agency:listCatalog', async () => {
    try {
      const snapshot = await readActiveCatalogWithSource();
      return snapshot ? { ...snapshot.catalog, sourceId: snapshot.sourceId } : null;
    } catch {
      return null;
    }
  });

  ipcMain.handle('agency:checkUpdates', async (_event, token?: unknown): Promise<CheckUpdatesResult> => {
    const local = await readActiveCatalog();
    try {
      const githubToken = await resolveGithubToken(token);
      const sourceId = await readActiveSourceId();
      // 非原生源：仓库不同、无 ETag 缓存，直接走多来源检查（只比 SHA）
      if (sourceId !== 'agency-agents') {
        const { readSources } = await import('./prompt-source-store');
        const { checkSourceUpdate } = await import('./prompt-source-service');
        const source = (await readSources()).find((s) => s.id === sourceId);
        if (!source) return { hasUpdate: false, localSha: local?.commitSha ?? null, remoteSha: '', error: '当前来源不存在' };
        const result = await checkSourceUpdate(
          source,
          (url, opts) => fetchRemoteContent(url, { maxBytes: opts?.maxBytes, token: githubToken }),
          githubToken
        );
        if (result.error) {
          return { hasUpdate: false, localSha: result.localSha, remoteSha: '', error: describeRemoteFetchError(new Error(result.error)) };
        }
        return { hasUpdate: result.hasUpdate, localSha: result.localSha || null, remoteSha: result.remoteSha };
      }
      const latest = await fetchLatestCommitSha(local?.commitEtag, githubToken);
      if (!latest.notModified) {
        const remoteSha = latest.sha;
        // 把新 ETag 记下来：下次检查上游没变就走 304，不再消耗匿名配额
        if (local && latest.etag && latest.etag !== local.commitEtag) {
          await writeCatalog({ ...local, commitEtag: latest.etag });
        }
        const localSha = local?.commitSha ?? null;
        return { hasUpdate: isCatalogStale(localSha ?? undefined, remoteSha), localSha, remoteSha };
      }
      // 304 = 上游没变，直接按「与本地一致」处理
      const localSha = local?.commitSha ?? null;
      return { hasUpdate: false, localSha, remoteSha: localSha ?? '' };
    } catch (e) {
      return {
        hasUpdate: false,
        localSha: local?.commitSha ?? null,
        remoteSha: '',
        error: describeRemoteFetchError(e),
      };
    }
  });

  ipcMain.handle('agency:refreshCatalog', async (_event, token?: unknown) => {
    await ensureActiveSourceApplied();
    const sourceId = await readActiveSourceId();
    const githubToken = await resolveGithubToken(token);

    // 非原生来源：走多来源刷新服务，缓存落到该源自己的目录
    if (sourceId !== 'agency-agents') {
      const { readSources } = await import('./prompt-source-store');
      const { refreshSource } = await import('./prompt-source-service');
      const source = (await readSources()).find((s) => s.id === sourceId);
      if (!source) throw new Error('当前来源不存在');
      const result = await refreshSource(
        source,
        (url, opts) => fetchRemoteContent(url, { maxBytes: opts?.maxBytes, token: githubToken }),
        githubToken
      );
      if (!result.ok || !result.catalog) throw new Error(result.error ?? '刷新失败');
      return { ...result.catalog, sourceId };
    }

    // 原生来源保留 ETag 条件请求的省配额逻辑
    const [treeRaw, divisionsRaw, latest] = await Promise.all([
      fetchRemoteContent(treeApiUrl(), { token: githubToken }),
      fetchRemoteContent(divisionsRawUrl(), { token: githubToken }),
      fetchLatestCommitSha(undefined, githubToken),
    ]);
    const catalog: AgencyCatalog = {
      ...buildCatalog(treeRaw, divisionsRaw, latest.sha),
      commitEtag: latest.etag || undefined,
    };
    // 写回时固定 agency-agents 自己的目录：刷新期间用户切源的话，
    // 默认目录会跟着覆盖走到新来源，把原生清单写进别的来源目录。
    // 上游 commit 没变时不重写清单文件，避免无谓的磁盘修改与缓存失效。
    const nativeDir = sourceCacheDir('agency-agents');
    const existing = await readCatalog(nativeDir);
    if (existing && existing.commitSha === catalog.commitSha) {
      return { ...existing, sourceId: 'agency-agents' };
    }
    await writeCatalog(catalog, nativeDir);
    return { ...catalog, sourceId: 'agency-agents' };
  });

  ipcMain.handle('agency:clearCatalog', async () => clearCatalog());

  // 列表双语用：只要中文名表，不下载任何正文。
  // 这是 20KB 级的小请求但网络抖动常见，失败重试一次；仍失败则 ok=false，
  // 由界面给出重试入口——否则用户只会看到「中文名 0/268」而不知道是没拉到。
  // 中文名表按 commitSha 缓存于内存并落盘（userData/agency-agents/zh-names.json），
  // 重启/反复切源不再重复请求；失败后短时间内的重复切源直接返回失败，不反复卡 600ms 重试。
  let zhNamesFailure: { sha: string; at: number } | null = null;
  ipcMain.handle(
    'agency:listZhNames',
    async (): Promise<{ ok: boolean; names: AgentZhNames; error?: string }> => {
      const sourceId = await readActiveSourceId();
      // 新来源没有官方中文名表：直接返回空表，界面走「本机预翻译」路径
      if (sourceId !== 'agency-agents') return { ok: true, names: {} };
      const catalog = await readActiveCatalog();
      if (!catalog) return { ok: false, names: {}, error: '请先刷新清单' };
      if (
        zhNamesFailure &&
        zhNamesFailure.sha === catalog.commitSha &&
        Date.now() - zhNamesFailure.at < 30_000
      ) {
        return { ok: false, names: {}, error: '中文名表拉取失败' };
      }
      const cacheFile = path.join(sourceCacheDir('agency-agents'), 'zh-names.json');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const names = await loadZhNames(catalog.commitSha, fetchRemoteContent, cacheFile);
        if (Object.keys(names).length > 0) {
          zhNamesFailure = null;
          return { ok: true, names };
        }
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 600));
      }
      zhNamesFailure = { sha: catalog.commitSha, at: Date.now() };
      return { ok: false, names: {}, error: '中文名表拉取失败' };
    }
  );

  // 单篇：下载 + 解析，返回草稿但不入库；由渲染层预览后确认再 createPrompt
  ipcMain.handle(
    'agency:previewAgent',
    async (_event, payload: { agentId?: unknown }): Promise<DownloadedAgent> => {
      const agentId = typeof payload?.agentId === 'string' ? payload.agentId : '';
      const catalog = await readActiveCatalog();
      if (!catalog) return { agentId, ok: false, error: '请先刷新清单' };
      const entry = findEntry(catalog, agentId);
      if (!entry) return { agentId, ok: false, error: '清单中找不到该角色，请先刷新清单' };
      const sourceId = await readActiveSourceId();
      // 只有原生源有官方中文名表；其它源拉 404 纯属浪费配额
      const zhNames = sourceId === 'agency-agents'
        ? await loadZhNames(catalog.commitSha, fetchRemoteContent)
        : {};
      return downloadAgentDraft(entry, catalog, zhNames, fetchRemoteContent, sourceId);
    }
  );

  // 批量：跳过预览，直接返回全部草稿；单篇失败不影响其余
  ipcMain.handle(
    'agency:downloadBatch',
    async (_event, payload: { agentIds?: unknown }): Promise<DownloadBatchResult> => {
      const catalog = await readActiveCatalog();
      if (!catalog) return { items: [], error: '请先刷新清单' };
      const ids = Array.isArray(payload?.agentIds)
        ? payload.agentIds.filter((id): id is string => typeof id === 'string')
        : [];
      if (ids.length === 0) return { items: [], error: '未选择要导入的角色' };
      const entries = ids
        .map((id) => findEntry(catalog, id))
        .filter((entry): entry is AgencyAgentEntry => entry !== undefined);
      if (entries.length === 0) return { items: [], error: '所选角色不在清单中，请先刷新清单' };
      const sourceId = await readActiveSourceId();
      const zhNames = sourceId === 'agency-agents'
        ? await loadZhNames(catalog.commitSha, fetchRemoteContent)
        : {};
      const items = await downloadAgentDrafts(entries, catalog, zhNames, fetchRemoteContent, 4, sourceId);
      return { items };
    }
  );

  // 译文：只存不给网络，渲染层负责调模型、主进程只做落盘与读取。
  // 所有读写都接受显式 sourceId 并固定到该来源目录：切源瞬间到达的在途请求
  // 若按「当前活动来源」落盘，就会把旧来源的译文写进新来源目录（表现为切回来译文全丢）。
  ipcMain.handle(
    'agency:getTranslation',
    async (
      _event,
      payload: { contentHash?: unknown; sourceId?: unknown }
    ): Promise<AgencyTranslationRecord | null> => {
      const contentHash = typeof payload?.contentHash === 'string' ? payload.contentHash : '';
      if (!contentHash) return null;
      return readTranslation(contentHash, await resolveCacheDir(payload?.sourceId));
    }
  );

  // 提示词库的编辑页按 `blob:` 锚点前缀读译文：库里只存了 12 位前缀，没有完整 SHA
  ipcMain.handle(
    'agency:getTranslationByPrefix',
    async (
      _event,
      payload: { shaPrefix?: unknown; sourceId?: unknown }
    ): Promise<AgencyTranslationRecord | null> => {
      const shaPrefix = typeof payload?.shaPrefix === 'string' ? payload.shaPrefix : '';
      if (!shaPrefix) return null;
      const explicitDir = cacheDirOf(payload?.sourceId);
      if (explicitDir) return readTranslationByPrefix(shaPrefix, explicitDir);
      const activeDir = await resolveCacheDir(undefined);
      const hit = await readTranslationByPrefix(shaPrefix, activeDir);
      if (hit) return hit;
      // 旧版本切源竞态会把译文写进别的来源目录；按前缀逐源兜底找回，
      // 已翻过的正文不会因为当年落错目录就永远显示「没翻过」
      try {
        for (const source of await readSources()) {
          const otherDir = sourceCacheDir(source.id);
          if (otherDir === activeDir) continue;
          const found = await readTranslationByPrefix(shaPrefix, otherDir);
          if (found) return found;
        }
      } catch {
        // 兜底查找失败按未命中处理
      }
      return null;
    }
  );

  ipcMain.handle(
    'agency:saveTranslation',
    async (
      _event,
      payload: {
        record?: Partial<AgencyTranslationRecord> & { contentHash?: unknown };
        sourceId?: unknown;
      }
    ): Promise<AgencyTranslationRecord | null> => {
      const record = payload?.record;
      const contentHash = typeof record?.contentHash === 'string' ? record.contentHash : '';
      if (!record || !contentHash) return null;
      try {
        // 译文按来源分目录存：显式 sourceId 优先，落盘目录由请求发起时那份清单决定，
        // 与请求到达时用户切到了哪个来源无关。
        const dir = await resolveCacheDir(payload?.sourceId);
        return await saveTranslation({ ...record, contentHash }, dir);
      } catch {
        // 落盘失败不该打断阅读：调用方继续用内存里的译文，下次再尝试写
        return null;
      }
    }
  );

  // 切源时列表会立刻重读索引：失败按空索引返回，不让一次读盘异常变成界面上的红字
  ipcMain.handle('agency:listTranslationIndex', async (_event, payload?: { sourceId?: unknown }) => {
    // 显式 sourceId 读对应来源目录；缺省才回落活动来源
    try {
      return await readTranslationIndex(await resolveCacheDir(payload?.sourceId));
    } catch {
      return {};
    }
  });

  // 译文缓存回收：清单刷新后旧 blob 的译文再也不会被命中，只会白占磁盘。
  // 目录与清单都按同一个 sourceId 固定，切源瞬间不会统计/删除到别的来源
  ipcMain.handle('agency:translationStats', async (_event, payload?: { sourceId?: unknown }) => {
    try {
      const dir = await resolveCacheDir(payload?.sourceId);
      const keep = await currentBlobShas(payload?.sourceId);
      return await inspectTranslations(keep, dir);
    } catch {
      return { count: 0, bytes: 0, orphanCount: 0, orphanBytes: 0 };
    }
  });

  ipcMain.handle('agency:pruneTranslations', async (_event, payload?: { sourceId?: unknown }) => {
    const dir = await resolveCacheDir(payload?.sourceId);
    const keep = await currentBlobShas(payload?.sourceId);
    if (keep.length === 0) return { removed: 0, bytes: 0, error: '请先刷新角色清单' };
    try {
      return await pruneTranslations(keep, dir);
    } catch {
      return { removed: 0, bytes: 0, error: '清理失败，请稍后重试' };
    }
  });

  ipcMain.handle('agency:clearTranslations', async (_event, payload?: { sourceId?: unknown }) => (
    clearTranslationsReport(await resolveCacheDir(payload?.sourceId))
  ));

  // 列表卡片简介缺失时的原文素材：有 frontmatter 简介给简介，没有给正文首段摘录。
  // 只读原文、不入库；模型调用仍在渲染层（与后台预翻译同一队列）。
  ipcMain.handle(
    'agency:getAgentSourceSummary',
    async (
      _event,
      payload: { agentId?: unknown; sourceId?: unknown }
    ): Promise<{ ok: boolean; name: string; description: string; excerpt: string; error?: string }> => {
      const agentId = typeof payload?.agentId === 'string' ? payload.agentId : '';
      if (!agentId) return { ok: false, name: '', description: '', excerpt: '', error: '缺少角色 id' };
      const catalog = await catalogForSourceId(payload?.sourceId);
      if (!catalog) return { ok: false, name: '', description: '', excerpt: '', error: '请先刷新清单' };
      const entry = findEntry(catalog, agentId);
      if (!entry) return { ok: false, name: '', description: '', excerpt: '', error: '清单中找不到该角色' };
      return downloadAgentSourceSummary(entry, fetchRemoteContent);
    }
  );

  // ── 本地副本：角色正文的本机修改与版本历史 ──────────────────────────────
  // 上游清单只读，用户改的是本机一份覆盖副本；所有读写都落在当前来源目录，
  // 否则切源后会写进旧目录，表现为「改完再打开又变回原文」。
  ipcMain.handle('agency:readOverride', async (_event, payload: { agentId?: unknown }) => {
    const agentId = typeof payload?.agentId === 'string' ? payload.agentId : '';
    if (!agentId) return null;
    await ensureActiveSourceApplied();
    return readOverride(await readActiveSourceId(), agentId);
  });

  ipcMain.handle(
    'agency:saveOverride',
    async (
      _event,
      payload: { agentId?: unknown; content?: unknown; description?: unknown }
    ): Promise<{ ok: boolean; changed?: boolean; record?: unknown; error?: string }> => {
      const agentId = typeof payload?.agentId === 'string' ? payload.agentId : '';
      const content = payload?.content;
      if (!agentId) return { ok: false, error: '缺少角色 id' };
      if (!isValidOverrideContent(content)) return { ok: false, error: '正文不能为空' };
      const description =
        typeof payload?.description === 'string' && payload.description.trim()
          ? payload.description.trim().slice(0, 120)
          : OVERRIDE_EDIT_DESCRIPTION;
      try {
        await ensureActiveSourceApplied();
        const sourceId = await readActiveSourceId();
        const { record, changed } = await saveOverride({ sourceId, agentId, content, description });
        return { ok: true, changed, record };
      } catch {
        return { ok: false, error: '写入本地副本失败，请稍后重试' };
      }
    }
  );

  ipcMain.handle(
    'agency:restoreOverride',
    async (_event, payload: { agentId?: unknown; version?: unknown }) => {
      const agentId = typeof payload?.agentId === 'string' ? payload.agentId : '';
      const version = Number(payload?.version);
      if (!agentId || !Number.isInteger(version) || version <= 0) return null;
      try {
        await ensureActiveSourceApplied();
        return await restoreOverride(await readActiveSourceId(), agentId, version);
      } catch {
        return null;
      }
    }
  );

  ipcMain.handle('agency:clearOverride', async (_event, payload: { agentId?: unknown }) => {
    const agentId = typeof payload?.agentId === 'string' ? payload.agentId : '';
    if (!agentId) return { ok: false };
    try {
      await ensureActiveSourceApplied();
      return { ok: await clearOverride(await readActiveSourceId(), agentId) };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('agency:listOverrideIndex', async (_event, payload?: { sourceId?: unknown }) => {
    const explicit = typeof payload?.sourceId === 'string' && SOURCE_ID_RE.test(payload.sourceId)
      ? payload.sourceId
      : '';
    try {
      if (explicit) return await listOverrideIndex(explicit);
      await ensureActiveSourceApplied();
      return await listOverrideIndex(await readActiveSourceId());
    } catch {
      // 副本索引读不到只是没有「已改」角标，不该让切源报错
      return {};
    }
  });
}

/**
 * 当前清单里所有角色正文的 blob SHA。
 * 拿不到清单就返回空数组——各调用方自己决定空数组是「不允许删」还是「不统计孤儿」。
 */
async function currentBlobShas(sourceId?: unknown): Promise<string[]> {
  const catalog = await catalogForSourceId(sourceId);
  if (!catalog || !Array.isArray(catalog.agents)) return [];
  return catalog.agents.map((agent) => String(agent.blobSha ?? '')).filter((sha) => sha.length > 0);
}

/** 在清单中按稳定 id 查条目；白名单内一层结构，id 唯一 */
function findEntry(catalog: AgencyCatalog, agentId: string): AgencyAgentEntry | undefined {
  if (!agentId) return undefined;
  return catalog.agents.find((entry) => entry.id === agentId);
}
