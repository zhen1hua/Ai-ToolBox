/**
 * 安装包自动下载
 *
 * 检查到新版本后，把安装包流式写进 `userData/updates/`，边下边算 SHA-256，
 * 进度通过 IPC 推给界面。下完先校验（优先 GitHub 的 digest，没有就比字节数），
 * 校验不过就删掉，绝不留下一个可能损坏的安装包给安装器。
 *
 * 只认主进程缓存的「最近一次检查结果」和 GitHub 白名单域名，渲染进程无法指定下载地址。
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';

import { BrowserWindow, app } from 'electron';

import {
  computePercent,
  isAllowedDownloadUrl,
  isPathInsideDir,
  pickStaleInstallerNames,
  sanitizeInstallerFileName,
  verifyDownloadedFile,
  type UpdateDownloadResult,
  type UpdateProgress
} from '@shared/update-install';
import type { UpdateCheckResult } from '@shared/types/electron-api';

import { getDownloadUrlOptions, getLastUpdateTarget } from './update-checker';
import { createProxyAwareGet } from './proxy';

/** 进度推送节流：100MB 的包按 chunk 推会打爆 IPC，120ms 一次足够顺滑 */
const PROGRESS_THROTTLE_MS = 120;

/** 单个网络请求的空闲超时，卡住的连接要能断开重试 */
const REQUEST_IDLE_TIMEOUT_MS = 30000;

/** 最多跟随 5 次重定向（GitHub 资产通常会跳一次到 objects.githubusercontent.com） */
const MAX_REDIRECTS = 5;

let progress: UpdateProgress = { phase: 'idle' };

/** 进行中的下载：重复点击复用同一个 Promise，不会同时写两份文件 */
let currentTask: Promise<UpdateDownloadResult> | null = null;

/** 当前请求句柄，取消时直接 destroy */
let activeRequest: http.ClientRequest | null = null;

/**
 * 用户主动取消的标记。
 *
 * 断流会自动重试一次，但用户点「取消」不能又被拉起来接着下——两者在 catch 里表现一样，
 * 只能靠这个标记区分。
 */
let cancelRequested = false;

/** 下载目录：userData/updates，和用户数据放一起，卸载时随之清理 */
export function updatesDir(): string {
  return path.join(app.getPath('userData'), 'updates');
}

/** 安装前用它确认要执行的 exe 确实来自我们自己的下载目录 */
export function isInsideUpdatesDir(filePath: string): boolean {
  return isPathInsideDir(filePath, updatesDir());
}

export function getUpdateProgress(): UpdateProgress {
  return progress;
}

function broadcast(next: UpdateProgress): void {
  progress = next;
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.webContents.send('app:update-progress', next);
  }
}

function emit(patch: Partial<UpdateProgress>): void {
  broadcast({ ...progress, ...patch });
}

function fail(message: string): UpdateDownloadResult {
  emit({ phase: 'error', error: message });
  return { success: false, phase: 'error', error: message };
}

async function removeQuietly(filePath: string): Promise<void> {
  try {
    await fsp.rm(filePath, { force: true });
  } catch {
    // 删不掉也不影响下次下载：下次会覆盖写
  }
}

/* ------------------------------------------------------------------ *
 * 网络
 * ------------------------------------------------------------------ */

interface OpenedStream {
  stream: NodeJS.ReadableStream;
  /** 响应头里的 content-length，拿不到就是 undefined */
  total?: number;
  /** 服务端是否按 Range 从中间续传（206），false 表示只能从头下 */
  ranged?: boolean;
  /** 续传时这次从第几个字节开始 */
  startAt?: number;
}

async function requestStream(rawUrl: string, redirects = 0, resumeFrom = 0): Promise<OpenedStream> {
  if (redirects > MAX_REDIRECTS) {
    throw new Error('安装包地址重定向次数过多');
  }

  // 走系统代理（有的话）：GitHub 直连常常只有几十 KB/s
  const request = await createProxyAwareGet(rawUrl, {
    headers: {
      // GitHub 对缺 User-Agent 的请求会 403
      'User-Agent': `xiaoma-guohe-toolbox/${app.getVersion() || '0'}`,
      Accept: 'application/octet-stream',
      // 有半截文件就试着续传：国内拉 GitHub 资产常常几十 KB/s，重头下 100MB 太伤
      ...(resumeFrom > 0 ? { Range: `bytes=${resumeFrom}-` } : {})
    }
  });

  activeRequest = request;

  return new Promise<OpenedStream>((resolve, reject) => {
    request.setTimeout(REQUEST_IDLE_TIMEOUT_MS, () => {
      request.destroy(new Error('下载超时，网络可能不稳定'));
    });
    request.on('error', reject);

    request.on('response', (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;

      if (status >= 300 && status < 400 && location) {
        const next = new URL(location, rawUrl).toString();
        response.resume();
        // 重定向目标同样要过白名单，否则一个伪造的 Location 就能把包换成别的程序
        if (!isAllowedDownloadUrl(next, getDownloadUrlOptions())) {
          reject(new Error('安装包地址被重定向到了不允许的域名'));
          return;
        }
        requestStream(next, redirects + 1, resumeFrom).then(resolve, reject);
        return;
      }

      if (status === 404) {
        response.resume();
        reject(new Error('安装包已不存在（404），可能被发布者替换了'));
        return;
      }

      const length = Number(response.headers['content-length']);

      // 206：服务端认了 Range，从 resumeFrom 接着给；Total 要从 Content-Range 里取
      if (status === 206 && resumeFrom > 0) {
        const contentRange = String(response.headers['content-range'] ?? '');
        const totalFromRange = Number(/\/\s*(\d+)\s*$/.exec(contentRange)?.[1]);
        resolve({
          stream: response,
          total: Number.isFinite(totalFromRange) && totalFromRange > 0
            ? totalFromRange
            : (Number.isFinite(length) && length > 0 ? resumeFrom + length : undefined),
          ranged: true,
          startAt: resumeFrom
        });
        return;
      }

      if (status !== 200) {
        response.resume();
        reject(new Error(`下载失败：HTTP ${status}`));
        return;
      }

      // 200 表示服务端忽略了 Range，只能整段重下
      resolve({
        stream: response,
        total: Number.isFinite(length) && length > 0 ? length : undefined,
        ranged: false
      });
    });
  });
}

/** 把已有半截文件的字节喂进摘要，续传后才能对整份文件算 SHA-256 */
async function feedExistingInto(hash: ReturnType<typeof createHash>, filePath: string): Promise<number> {
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const input = fs.createReadStream(filePath);
    input.on('data', (chunk: Buffer) => {
      size += chunk.length;
      hash.update(chunk);
    });
    input.on('error', reject);
    input.on('end', resolve);
  });
  return size;
}

/**
 * 一次完整的传输：写 `.part` 临时文件，成功后才改名成正式文件名。
 *
 * 有半截 `.part` 时先试着带 Range 续传——国内拉 GitHub 资产常只有几十 KB/s，
 * 100MB 的包重头下两三次基本没人等得住。服务端不认 Range（回 200）就直接覆盖重下。
 */
async function transferOnce(
  url: string,
  filePath: string,
  target: UpdateCheckResult,
  attempt = 0
): Promise<{ received: number; digest: string }> {
  const partPath = `${filePath}.part`;

  // 上次留下的半截文件，能续就续；已经够长或长度对不上就丢掉
  let resumeFrom = 0;
  try {
    const stat = await fsp.stat(partPath);
    if (stat.isFile() && stat.size > 0) {
      if (target.downloadSize && stat.size >= target.downloadSize) {
        await removeQuietly(partPath);
      } else {
        resumeFrom = stat.size;
      }
    }
  } catch {
    resumeFrom = 0;
  }

  const opened = await requestStream(url, 0, resumeFrom);
  const stream = opened.stream;
  const resumed = Boolean(opened.ranged) && resumeFrom > 0;
  const startAt = resumed ? resumeFrom : 0;
  // 206 的 content-length 只是剩余部分，整份大小优先用发布里写的 size
  const expectedTotal = target.downloadSize ?? opened.total;

  const hash = createHash('sha256');
  if (startAt > 0) {
    const existing = await feedExistingInto(hash, partPath);
    if (existing !== startAt) {
      // 文件在两次读取之间被动过，续传没意义，从头来一次
      await removeQuietly(partPath);
      if (attempt < 1) return transferOnce(url, filePath, target, attempt + 1);
      throw new Error('本地半截文件已损坏，请重新下载');
    }
  }

  const output = fs.createWriteStream(partPath, { flags: startAt > 0 ? 'a' : 'w' });
  let received = startAt;
  let lastEmitAt = 0;

  emit({
    phase: 'downloading',
    version: target.latestVersion,
    receivedBytes: received,
    totalBytes: expectedTotal,
    percent: computePercent(received, expectedTotal),
    filePath: undefined,
    error: undefined
  });

  await new Promise<void>((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => {
      received += chunk.length;
      hash.update(chunk);
      const now = Date.now();
      if (now - lastEmitAt >= PROGRESS_THROTTLE_MS) {
        lastEmitAt = now;
        emit({
          phase: 'downloading',
          receivedBytes: received,
          totalBytes: expectedTotal,
          percent: computePercent(received, expectedTotal)
        });
      }
    });
    stream.on('error', reject);
    output.on('error', reject);
    output.on('finish', resolve);
    stream.pipe(output);
  }).catch(async (error) => {
    output.destroy();
    // 半截文件留着：下次点重试能从这里接着下，校验那一步会兜住内容对不对
    throw error;
  });

  activeRequest = null;

  await fsp.rm(filePath, { force: true });
  await fsp.rename(partPath, filePath);

  return { received, digest: hash.digest('hex') };
}

/* ------------------------------------------------------------------ *
 * 本地文件
 * ------------------------------------------------------------------ */

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const input = fs.createReadStream(filePath);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('error', reject);
    input.on('end', resolve);
  });
  return hash.digest('hex');
}

/**
 * 已经下过同一个版本的包时直接复用，避免重复下载 100MB。
 * 只在文件大小对得上、digest 也对得上（或没有 digest）时才复用。
 */
async function tryReuseExisting(filePath: string, target: UpdateCheckResult): Promise<boolean> {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size <= 0) return false;
    if (target.downloadSize && stat.size !== target.downloadSize) return false;
    if (target.downloadDigest) {
      const digest = await sha256OfFile(filePath);
      const check = verifyDownloadedFile({
        expectedSize: target.downloadSize,
        actualSize: stat.size,
        expectedDigest: target.downloadDigest,
        actualDigest: digest
      });
      return check.ok;
    }
    return true;
  } catch {
    return false;
  }
}

/** 磁盘剩余空间要求：包大小 × 1.2，装完还要解压，留点余量 */
async function hasEnoughDiskSpace(dir: string, bytes?: number): Promise<boolean> {
  if (!bytes || bytes <= 0) return true;
  try {
    const stats = await (fsp as unknown as { statfs: (p: string) => Promise<{ bavail: number; bsize: number }> }).statfs(dir);
    const free = Number(stats?.bavail) * Number(stats?.bsize);
    if (!Number.isFinite(free) || free <= 0) return true;
    return free > bytes * 1.2;
  } catch {
    // 拿不到磁盘信息就不拦，真写不下时由写入错误给出提示
    return true;
  }
}

/* ------------------------------------------------------------------ *
 * 对外入口
 * ------------------------------------------------------------------ */

async function runDownload(target: UpdateCheckResult): Promise<UpdateDownloadResult> {
  const version = target.latestVersion ?? '';
  const dir = updatesDir();
  const filePath = path.join(dir, sanitizeInstallerFileName(target.downloadName, version));

  cancelRequested = false;
  await fsp.mkdir(dir, { recursive: true });

  if (await tryReuseExisting(filePath, target)) {
    emit({ phase: 'ready', version, filePath, percent: 100, receivedBytes: target.downloadSize, totalBytes: target.downloadSize, error: undefined });
    return { success: true, phase: 'ready', version, filePath };
  }

  const url = target.downloadUrl ?? '';
  if (!url) return fail('这次发布里没有可用的安装包');
  if (!isAllowedDownloadUrl(url, getDownloadUrlOptions())) {
    return fail('安装包地址不在允许的下载范围内，已停止下载');
  }
  if (!(await hasEnoughDiskSpace(dir, target.downloadSize))) {
    const need = Math.ceil(((target.downloadSize ?? 0) * 1.2) / (1024 * 1024));
    return fail(`磁盘空间不足，至少需要 ${need} MB 可用空间`);
  }

  let lastError = '下载失败';
  // 断流是常态（网络抖动、代理超时），重试一次成本很低
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const { received, digest } = await transferOnce(url, filePath, target);
      emit({ phase: 'verifying', percent: 100, receivedBytes: received, totalBytes: target.downloadSize ?? received });

      const check = verifyDownloadedFile({
        expectedSize: target.downloadSize,
        actualSize: received,
        expectedDigest: target.downloadDigest,
        actualDigest: digest
      });
      if (!check.ok) {
        await removeQuietly(filePath);
        return fail(check.message ?? '安装包校验失败，已删除');
      }

      emit({ phase: 'ready', version, filePath, percent: 100, error: undefined });
      return { success: true, phase: 'ready', version, filePath };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await removeQuietly(filePath);

      // 用户点了取消：半截 .part 留着（下次进来接着下），但不能再自动重试
      if (cancelRequested) {
        cancelRequested = false;
        return fail('已取消下载');
      }

      if (attempt < 2) {
        // 半截文件还在，下一次传输会带 Range 从断点继续，进度也从那里接着走
        emit({ phase: 'downloading', error: undefined });
      }
    }
  }

  return fail(lastError);
}

/**
 * 清掉下载目录里的历史安装包，只留刚下好的这一个。
 *
 * 不清理的话每升级一次就留一份约 90MB 的包：真机上从 3.2.30 攒到 3.2.63，
 * `updates` 目录长到 1.8GB，还占着用户备份/同步的体积。
 * 只删 `.exe`——`.part` 是断点续传的半截文件，留着下次接着下；中继脚本与日志也不动。
 */
export async function pruneOldInstallers(keepPath: string): Promise<number> {
  // 没有保留项就不动手：调用方传空进来时，全删会把正在装的包也清掉
  if (!String(keepPath ?? '').trim()) return 0;
  let removed = 0;
  try {
    const dir = updatesDir();
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
    for (const name of pickStaleInstallerNames(files, keepPath)) {
      try {
        await fsp.rm(path.join(dir, name), { force: true });
        removed += 1;
      } catch {
        // 单个文件删不掉（正被打开）不影响其它文件，也不算失败
      }
    }
  } catch (error) {
    console.warn('清理旧安装包失败', error);
  }
  if (removed > 0) console.info(`[更新] 已清理 ${removed} 个旧安装包`);
  return removed;
}

/**
 * 下载最近一次检查到的版本。重复调用会复用同一个下载任务。
 */
export async function downloadUpdate(): Promise<UpdateDownloadResult> {
  if (currentTask) return currentTask;

  const target = getLastUpdateTarget();
  if (!target) {
    return fail('当前没有可下载的新版本，请先检查更新');
  }

  currentTask = runDownload(target)
    .then((result) => {
      // 新包落盘后再清旧包：这样正在用的这一份永远在，清理失败也不影响下载结果
      if (result.success && result.filePath) void pruneOldInstallers(result.filePath);
      return result;
    })
    .finally(() => {
      currentTask = null;
    });
  return currentTask;
}

/** 取消正在进行的下载，不删已下的部分；已下载好的包不受影响 */
export function cancelUpdateDownload(): void {
  cancelRequested = true;
  activeRequest?.destroy(new Error('已取消下载'));
  activeRequest = null;
}
