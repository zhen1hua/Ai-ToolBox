/**
 * 安装已下载的更新包
 *
 * 难点是「谁负责重启」：安装器要覆盖正在运行的 exe，必须先等应用退出；
 * 应用一退出就没人能把新版拉起来了。所以这里把这两步交给一个独立于应用的
 * PowerShell 中继进程：等本进程退出 → 静默安装 → 拉起新版。
 *
 * 不依赖安装器自身的自动重启行为（`--force-run` 那套在 NSIS 模板里的行为不稳定），
 * 也不写 .bat —— 路径里有中文时批处理会按本地代码页解析成乱码。
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

import { app } from 'electron';

import {
  buildInstallerRelayScript,
  encodePowerShellCommand,
  resolveInstallMode,
  type UpdateInstallMode
} from '@shared/update-install';

import { resolvePendingInstall, setPendingInstall } from './update-checker';
import { getUpdateProgress, isInsideUpdatesDir, updatesDir } from './update-downloader';

/** 应用退出留给界面收尾（关窗口、落盘）的时间，之后中继才会开始安装 */
const QUIT_DELAY_MS = 600;

/**
 * 等中继「报平安」的上限：PowerShell 首次启动要一两秒，给足；
 * 超时仍没有日志就认为这条路走不通，换非分离模式重试。
 */
const RELAY_HEALTHCHECK_MS = 6000;

export interface InstallResult {
  started: boolean;
  error?: string;
}

/** 当前这套环境允不允许自己装：便携版/开发态/非 Windows 只能下载 */
export function currentInstallMode(): UpdateInstallMode {
  return resolveInstallMode({
    isPackaged: app.isPackaged,
    platform: process.platform,
    isPortable: Boolean(process.env.PORTABLE_EXECUTABLE_DIR)
  });
}

function spawnRelay(script: string, detached: boolean): ChildProcess {
  return spawn('powershell.exe', [
    '-NoProfile',
    '-NoLogo',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-EncodedCommand',
    encodePowerShellCommand(script)
  ], {
    detached,
    stdio: 'ignore',
    windowsHide: true
  });
}

/**
 * 启动中继并确认它真的在干活。
 *
 * 光看「进程还活着」不够：受限环境里新进程组会被立刻掐掉，而掐掉的瞬间进程可能还没退干净，
 * 这里就会误判成启动成功，接着应用退出、更新却没人装——用户看到的是应用自己关了。
 * 所以中继脚本一启动就先往日志里写一行，只有看到这一行才算数。
 *
 * 分离模式（detached）是首选，因为应用退出时不会把它带走；没有证据就退回非分离模式再试一次。
 * 两种方式都不行就返回 false，绝不 quit：宁可让用户手动装，也不能关掉应用却没人装更新。
 */
function launchRelay(script: string, logPath: string, startedAt: number): Promise<boolean> {
  const attempt = (detached: boolean): Promise<boolean> =>
    new Promise((resolve) => {
      let exited = false;
      let settled = false;

      const settle = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        if (ok) {
          resolve(true);
          return;
        }
        // 分离模式没跑起来，换非分离再试一次
        resolve(detached ? attempt(false) : false);
      };

      let child: ChildProcess;
      try {
        child = spawnRelay(script, detached);
      } catch (error) {
        console.error('启动更新中继失败', error);
        settle(false);
        return;
      }

      child.on('error', (error) => {
        exited = true;
        console.error('更新中继出错', error);
      });
      child.on('exit', () => {
        exited = true;
      });
      child.unref();

      const timer = setInterval(() => {
        if (relayHasStarted(logPath, startedAt)) {
          settle(true);
          return;
        }
        // 进程已经退了又没留下证据，直接换方式；还在跑就再给点时间（PowerShell 首次启动偏慢）
        if (exited) settle(false);
      }, 200);

      setTimeout(() => settle(false), RELAY_HEALTHCHECK_MS);
    });

  return attempt(true);
}

/** 中继脚本一启动就会写这一行，用文件时间判断它确实执行了 */
function relayHasStarted(logPath: string, startedAt: number): boolean {
  try {
    return fs.statSync(logPath).mtimeMs >= startedAt;
  } catch {
    return false;
  }
}

/**
 * 能不能自己覆盖安装目录里的文件。
 *
 * 装到 Program Files（管理员安装）时普通权限改不了 exe，静默安装会卡在看不见的 UAC 上：
 * 应用退出、安装没发生、用户以为更新把软件弄坏了。与其那样，不如提前说清楚让人手动装。
 */
async function canReplaceAppFiles(): Promise<boolean> {
  const probe = path.join(path.dirname(process.execPath), `.update-write-probe-${Date.now()}`);
  try {
    await fsp.writeFile(probe, '');
    await fsp.rm(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 静默安装已下载的安装包。
 *
 * 返回时安装器还没开始跑（要等本进程退出），所以界面看到 `started: true`
 * 就应当理解为「应用即将重启」，不需要再等结果——装没装上由下次启动核对。
 */
export async function installDownloadedUpdate(): Promise<InstallResult> {
  const mode = currentInstallMode();
  if (mode !== 'install') {
    return {
      started: false,
      error:
        process.env.PORTABLE_EXECUTABLE_DIR
          ? '便携版不支持自动安装，请下载新版便携包替换'
          : '当前环境不支持自动安装，请手动下载安装包'
    };
  }

  const state = getUpdateProgress();
  let filePath = state.phase === 'ready' ? state.filePath ?? '' : '';
  let version = state.version ?? '';

  // 上次安装没跑完时，记录里还留着安装包路径，允许用户直接再来一次
  if (!filePath) {
    const pending = resolvePendingInstall(app.getVersion());
    if (pending) {
      filePath = pending.filePath;
      version = pending.version;
    }
  }
  if (!filePath) {
    return { started: false, error: '安装包还没下载完成' };
  }
  if (path.extname(filePath).toLowerCase() !== '.exe') {
    return { started: false, error: '安装包格式不对，只支持 .exe' };
  }
  // 执行前再确认一次：只跑我们自己下载目录里的文件
  if (!isInsideUpdatesDir(filePath)) {
    return { started: false, error: '安装包路径不在更新目录内，已拒绝执行' };
  }

  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile() || stat.size <= 0) {
      return { started: false, error: '安装包不存在或已损坏，请重新下载' };
    }
  } catch {
    return { started: false, error: '安装包不存在，请重新下载' };
  }

  // 装到管理员目录时静默安装会卡在看不见的 UAC 上：先探一下能不能写自己的目录，
  // 不能就明确告诉用户手动装，别把应用关掉了却没装成
  if (!(await canReplaceAppFiles())) {
    return {
      started: false,
      error: '当前安装位置需要管理员权限才能自动更新，请点「打开安装包所在文件夹」手动运行安装包'
    };
  }

  // 先落一行记录：万一安装没跑完，下次启动能提示用户手动处理
  setPendingInstall({
    version,
    filePath,
    at: new Date().toISOString()
  });

  const logPath = path.join(updatesDir(), 'install-relay.log');
  const startedAt = Date.now() - 1000;
  const script = buildInstallerRelayScript({
    installerPath: filePath,
    appPath: process.execPath,
    appPid: process.pid,
    logPath
  });

  const relayed = await launchRelay(script, logPath, startedAt);
  if (!relayed) {
    return { started: false, error: '没能启动安装程序，请手动运行安装包' };
  }

  // 让界面先把「正在安装」画出来，再退出
  setTimeout(() => {
    app.quit();
  }, QUIT_DELAY_MS);

  return { started: true };
}
