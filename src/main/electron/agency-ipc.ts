/**
 * agency-agents 清单 IPC（主进程）
 *
 * - agency:listCatalog     读本地清单缓存，不联网
 * - agency:checkUpdates    只比对 commit SHA，判断上游是否有更新；不下载正文
 * - agency:refreshCatalog  拉取 divisions.json + git tree，重建缓存；返回新清单
 *
 * 缓存不进安装包、不进云同步；检查更新走 GitHub 未认证 API，手动触发为主，
 * 上层若做定时也须低频（避免触发速率限制）。所有远端请求走域名白名单 + 20s 超时。
 */
import { ipcMain } from 'electron';
import {
  buildCatalog,
  divisionsRawUrl,
  isCatalogStale,
  treeApiUrl,
} from '@shared/agency-agents-catalog';
import { AGENCY_AGENTS_REPO } from '@shared/agency-agents-source';
import { fetchRemoteContent } from './remote-fetch';
import { clearCatalog, readCatalog, writeCatalog } from './agency-catalog-cache';

interface CheckUpdatesResult {
  hasUpdate: boolean;
  localSha: string | null;
  remoteSha: string;
}

/** 取上游最新 commit SHA（只发一个极小的请求，不下载目录或正文） */
async function fetchLatestCommitSha(): Promise<string> {
  const raw = await fetchRemoteContent(
    `https://api.github.com/repos/${AGENCY_AGENTS_REPO}/commits?per_page=1`
  );
  const commits = JSON.parse(raw) as { sha?: unknown }[];
  if (!Array.isArray(commits) || typeof commits[0]?.sha !== 'string') {
    throw new Error('上游返回的最新提交格式异常');
  }
  return commits[0].sha;
}

export function registerAgencyIpcHandlers(): void {
  ipcMain.handle('agency:listCatalog', async () => readCatalog());

  ipcMain.handle('agency:checkUpdates', async (): Promise<CheckUpdatesResult> => {
    const remoteSha = await fetchLatestCommitSha();
    const local = await readCatalog();
    const localSha = local?.commitSha ?? null;
    return { hasUpdate: isCatalogStale(localSha ?? undefined, remoteSha), localSha, remoteSha };
  });

  ipcMain.handle('agency:refreshCatalog', async () => {
    const [treeRaw, divisionsRaw] = await Promise.all([
      fetchRemoteContent(treeApiUrl()),
      fetchRemoteContent(divisionsRawUrl()),
    ]);
    const commitSha = await fetchLatestCommitSha();
    const catalog = buildCatalog(treeRaw, divisionsRaw, commitSha);
    await writeCatalog(catalog);
    return catalog;
  });

  ipcMain.handle('agency:clearCatalog', async () => clearCatalog());
}
