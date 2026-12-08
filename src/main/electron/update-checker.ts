/**
 * 应用更新检查
 *
 * 负责「查」和「比」：拉 GitHub Releases 的最新发布，与当前版本比较。
 * 发现新版本后不再直接扔给浏览器，而是把结果缓存下来交给下载器
 * （`update-downloader.ts`）自动下载，装不装由渲染进程决定。
 *
 * 版本比较、安装包挑选这些纯逻辑在 `@shared/update-check`。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';

import { app } from 'electron';

import { buildUpdateResult, compareVersions } from '@shared/update-check';
import type { UpdateCheckResult } from '@shared/types/electron-api';
import type { PendingInstall } from '@shared/update-install';

const OWNER = 'zhen1hua';
const REPO = 'Ai-ToolBox';
const RELEASES_API = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;

/** GitHub 在部分网络下会长时间无响应，超过这个时间直接判失败，避免「检查中」卡死 */
const REQUEST_TIMEOUT_MS = 8000;

/**
 * 开发环境允许把检查地址指向本地假数据（`XIAOMA_UPDATE_API`），
 * 用来验证「发现新版本」这条界面路径，生产构建下该变量无效。
 */
function resolveApiUrl(): string {
  const override = process.env.NODE_ENV === 'development' ? process.env.XIAOMA_UPDATE_API : '';
  return override && /^https?:\/\//i.test(override) ? override : RELEASES_API;
}

function requestJson(url: string): Promise<any> {
  return new Promise((resolve, reject) => {
    // 正式地址是 https；开发环境的本地假数据走 http，这里按协议选模块
    const client = url.startsWith('http://') ? http : https;
    const request = client.get(
      url,
      {
        headers: {
          // GitHub API 必须带 User-Agent，缺了直接 403
          'User-Agent': `xiaoma-guohe-toolbox/${app.getVersion() || '0'}`,
          Accept: 'application/vnd.github+json'
        }
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk as Buffer));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const code = response.statusCode ?? 0;
          if (code < 200 || code >= 300) {
            // 404 常见于仓库还没发布过 Release
            reject(new Error(code === 404 ? '还没有发布过版本' : `HTTP ${code}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error('更新服务器返回的不是合法 JSON'));
          }
        });
      }
    );

    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error('请求超时'));
    });
    request.on('error', reject);
  });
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
 * 检查是否有新版本。任何异常都收敛成 status: 'error'，不向上抛，
 * 因为更新检查失败不该影响应用其他功能。
 */
export async function checkForUpdate(currentVersion: string): Promise<UpdateCheckResult> {
  try {
    const release = await requestJson(resolveApiUrl());
    const result = buildUpdateResult(release, currentVersion);
    // 缓存给下载器用：渲染进程只能要求「下载最新版」，不能自己指定下载地址
    lastAvailable = result.status === 'update-available' ? result : null;
    return result;
  } catch (error) {
    lastAvailable = null;
    return {
      status: 'error',
      currentVersion,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
