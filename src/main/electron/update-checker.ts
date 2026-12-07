/**
 * 应用更新检查
 *
 * 只负责「查」和「比」，不下载、不安装：
 * 拉 GitHub Releases 的最新发布，与当前版本比较，有新版本就把下载地址交给渲染进程，
 * 由用户点按钮用系统浏览器下载。因此不依赖 electron-updater，也不需要代码签名证书。
 *
 * 版本比较、安装包挑选这些纯逻辑在 `@shared/update-check`。
 */
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';

import { app } from 'electron';

import { buildUpdateResult } from '@shared/update-check';
import type { UpdateCheckResult } from '@shared/types/electron-api';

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

function readState(): { dismissedVersion?: string } {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function getDismissedVersion(): string {
  const value = readState().dismissedVersion;
  return typeof value === 'string' ? value : '';
}

export function dismissVersion(version: string): void {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({ dismissedVersion: version }, null, 2), 'utf8');
  } catch (error) {
    console.warn('记录已忽略的版本失败', error);
  }
}

/**
 * 检查是否有新版本。任何异常都收敛成 status: 'error'，不向上抛，
 * 因为更新检查失败不该影响应用其他功能。
 */
export async function checkForUpdate(currentVersion: string): Promise<UpdateCheckResult> {
  try {
    const release = await requestJson(resolveApiUrl());
    return buildUpdateResult(release, currentVersion);
  } catch (error) {
    return {
      status: 'error',
      currentVersion,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}
