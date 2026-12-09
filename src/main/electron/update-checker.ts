/**
 * 应用更新检查
 *
 * 负责「查」和「比」：按 GitHub → Gitee 的顺序拉最新发布，与当前版本比较。
 * GitHub 在国内经常超时或限流，Gitee 作为备用源；任一源成功就停止，不再打扰另一个。
 * 发现新版本后不再直接扔给浏览器，而是把结果缓存下来交给下载器
 * （`update-downloader.ts`）自动下载，装不装由渲染进程决定。
 *
 * 版本比较、安装包挑选、两家 release 字段兼容这些纯逻辑在 `@shared/update-check`。
 */
import * as fs from 'fs';
import * as path from 'path';

import { app } from 'electron';

import { buildUpdateResult, compareVersions } from '@shared/update-check';
import type { UpdateCheckResult } from '@shared/types/electron-api';
import type { PendingInstall } from '@shared/update-install';

import { createProxyAwareGet } from './proxy';

const OWNER = 'zhen1hua';
const REPO = 'Ai-ToolBox';

interface ReleaseSource {
  name: string;
  apiUrl: string;
  /** Gitee 不强制 GitHub 那套 Accept，但带着也无妨；UA 两家都建议带 */
  headers: Record<string, string>;
}

/**
 * 源的顺序就是优先级：GitHub 是主源（已有 sha256 强校验），
 * Gitee 只在国内访问 GitHub 失败时兜底。两家仓库路径一致，用户都是 zhen1hua。
 */
const RELEASE_SOURCES: ReleaseSource[] = [
  {
    name: 'GitHub',
    apiUrl: `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`,
    headers: { 'User-Agent': `xiaoma-guohe-toolbox`, Accept: 'application/vnd.github+json' }
  },
  {
    name: 'Gitee',
    apiUrl: `https://gitee.com/api/v5/repos/${OWNER}/${REPO}/releases/latest`,
    headers: { 'User-Agent': `xiaoma-guohe-toolbox`, Accept: 'application/json' }
  }
];

/** 每个源最多试两次（代理、直连），单个请求超时 8 秒，避免「检查中」长时间卡死 */
const REQUEST_TIMEOUT_MS = 8000;

/**
 * 开发环境允许把检查地址指向本地假数据（`XIAOMA_UPDATE_API`），
 * 用来验证「发现新版本」这条界面路径，生产构建下该变量无效。
 */
function resolveSources(): ReleaseSource[] {
  const override = process.env.NODE_ENV === 'development' ? process.env.XIAOMA_UPDATE_API : '';
  if (override && /^https?:\/\//i.test(override)) {
    return [{ name: '本地模拟源', apiUrl: override, headers: { 'User-Agent': 'xiaoma-guohe-toolbox', Accept: 'application/json' } }];
  }
  return RELEASE_SOURCES;
}

/** 带状态码的错误：用来判断「换直连再试一次」有没有意义 */
class UpdateRequestError extends Error {
  constructor(message: string, readonly statusCode = 0) {
    super(message);
    this.name = 'UpdateRequestError';
  }
}

async function requestJson(source: ReleaseSource, options: { direct?: boolean } = {}): Promise<any> {
  // 和下载走同一套代理判定：国内直连 GitHub API 常常直接超时
  const request = await createProxyAwareGet(source.apiUrl, {
    headers: source.headers,
    direct: options.direct
  });

  return new Promise((resolve, reject) => {
    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error('请求超时'));
    });
    request.on('error', reject);

    request.on('response', (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk as Buffer));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const code = response.statusCode ?? 0;
        if (code < 200 || code >= 300) {
          // 404 常见于仓库还没发布过 Release
          reject(new UpdateRequestError(code === 404 ? '还没有发布过版本' : `HTTP ${code}`, code));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new UpdateRequestError('更新服务器返回的不是合法 JSON', code));
        }
      });
    });
  });
}

/**
 * 这些失败值得换直连再试一次。
 *
 * 代理节点是共享出口，GitHub 对单个 IP 的匿名配额只有 60 次/小时，
 * 用的人一多就 403；此时直连反而经常是通的。404 之类是确定性结果，重试没意义。
 */
function shouldRetryDirect(error: unknown): boolean {
  const status = (error as { statusCode?: number } | null)?.statusCode ?? 0;
  return status === 0 || status === 403 || status === 429 || status >= 500;
}

/** 被用户点过「稍后再说」的版本，记在本地，避免每次启动都提示同一个版本 */
function stateFile(): string {
  return path.join(app.getPath('userData'), 'update-state.json');
}

interface UpdateStateFile {
  dismissedVersion?: string
  /** 已经开始安装但没能生效的记录，下次启动用来提示用户手动处理 */
  pendingInstall?: PendingInstall
}

function readState(): UpdateStateFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 合并写入：dismissedVersion 与 pendingInstall 互不覆盖 */
function writeState(patch: UpdateStateFile): void {
  try {
    const next = { ...readState(), ...patch };
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(next, null, 2), 'utf8');
  } catch (error) {
    console.warn('写入更新状态失败', error);
  }
}

export function getDismissedVersion(): string {
  const value = readState().dismissedVersion;
  return typeof value === 'string' ? value : '';
}

export function dismissVersion(version: string): void {
  writeState({ dismissedVersion: version });
}

/* ------------------------------------------------------------------ *
 * 待安装记录：安装前写下，启动时核对是否真的装上了
 * ------------------------------------------------------------------ */

export function setPendingInstall(entry: PendingInstall): void {
  writeState({ pendingInstall: entry });
}

export function clearPendingInstall(): void {
  const current = readState();
  if (!current.pendingInstall) return;
  delete current.pendingInstall;
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(current, null, 2), 'utf8');
  } catch (error) {
    console.warn('清除待安装记录失败', error);
  }
}

/**
 * 读「上次安装是否成功」。
 *
 * 安装中继会在退出前写下目标版本；如果下次启动版本已经达到或超过它，说明装成功了，
 * 顺手把记录清掉；否则说明安装器没跑完（被取消、被拦截、覆盖失败），返回记录让界面提示。
 * 记录超过 7 天视为过期，避免一个早年的失败记录永远挂在界面上。
 */
export function resolvePendingInstall(currentVersion: string): PendingInstall | null {
  const pending = readState().pendingInstall;
  if (!pending || typeof pending.version !== 'string' || !pending.version) return null;

  const expired = Date.parse(String(pending.at ?? '')) > 0
    ? Date.now() - Date.parse(pending.at) > 7 * 24 * 60 * 60 * 1000
    : true;

  if (compareVersions(currentVersion, pending.version) >= 0) {
    clearPendingInstall();
    return null;
  }
  if (expired) {
    clearPendingInstall();
    return null;
  }
  // 安装包文件已经不在了（被用户删掉、被清理工具清掉），「双击手动装一次」
  // 无从谈起，这条记录只剩吓唬人的作用——视为失效并清掉
  if (pending.filePath && !fs.existsSync(pending.filePath)) {
    clearPendingInstall();
    return null;
  }
  return pending;
}

/* ------------------------------------------------------------------ *
 * 最近一次检查结果：下载器要用它，避免渲染进程传什么就下什么
 * ------------------------------------------------------------------ */

let lastAvailable: UpdateCheckResult | null = null;

export function getLastUpdateTarget(): UpdateCheckResult | null {
  return lastAvailable && lastAvailable.status === 'update-available' ? lastAvailable : null;
}

/**
 * 开发环境允许把下载源放宽到 http 与本地主机，配合 `XIAOMA_UPDATE_API` 做端到端验证。
 * 打包后这两个开关都不生效。
 */
export function getDownloadUrlOptions(): { allowInsecure: boolean; extraHosts: string[] } {
  if (process.env.NODE_ENV !== 'development') return { allowInsecure: false, extraHosts: [] };

  const api = process.env.XIAOMA_UPDATE_API ?? '';
  const extraHosts: string[] = [];
  try {
    const host = new URL(api).hostname;
    if (host) extraHosts.push(host);
  } catch {
    // 没配或者不是合法地址，就只用默认白名单
  }
  return { allowInsecure: true, extraHosts };
}

/**
/**
 * 从单个源取发布信息。代理失败会换直连重试一次；确定性失败（404）不重试。
 */
async function requestRelease(source: ReleaseSource): Promise<any> {
  try {
    return await requestJson(source);
  } catch (error) {
    if (!shouldRetryDirect(error)) throw error;
    // 代理出口被限流或代理不可用：直连再试一次，别让「网络明明通」的用户看到失败
    return requestJson(source, { direct: true });
  }
}

/**
 * 检查是否有新版本。任何异常都收敛成 status: 'error'，不向上抛，
 * 因为更新检查失败不该影响应用其他功能。
 *
 * GitHub 失败（超时、限流、服务异常、无合法发布）才会试 Gitee；
 * 拿到「已是最新」也是有效结果，不会为了试备用源再发一次请求。
 */
export async function checkForUpdate(currentVersion: string): Promise<UpdateCheckResult> {
  const failures: string[] = [];
  for (const source of resolveSources()) {
    try {
      const release = await requestRelease(source);
      const result = buildUpdateResult(release, currentVersion);
      if (result.status === 'error') {
        // 请求成功但返回内容不可用（例如 Gitee 仓库还没建 Release）：换下一个源
        failures.push(`${source.name}: ${result.error}`);
        continue;
      }
      // 缓存给下载器用：渲染进程只能要求「下载最新版」，不能自己指定下载地址
      lastAvailable = result.status === 'update-available' ? result : null;
      return result;
    } catch (error) {
      failures.push(`${source.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  lastAvailable = null;
  return {
    status: 'error',
    currentVersion,
    error: failures.join('；') || '更新检查失败'
  };
}
