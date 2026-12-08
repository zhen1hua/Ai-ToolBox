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
import { getUpdateProgress, isInsideUpdatesDir } from './update-downloader';

/** 应用退出留给界面收尾（关窗口、落盘）的时间，之后中继才会开始安装 */
const QUIT_DELAY_MS = 600;

/** 启动后多久确认中继还活着：活不下来就换一种启动方式重试 */
const RELAY_HEALTHCHECK_MS = 1200;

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
 * 启动中继并确认它真的活着。
 *
 * 分离模式（detached）是首选：应用退出时不会把它带走。但在个别受限环境里新进程组会被
 * 直接掐掉，所以启动 1.2 秒后回查一次——没活下来就退回非分离模式重试。
 * 两种方式都不行就返回 false，绝不quit：宁可让用户手动装，也不能关掉应用却没人装更新。
 */
function launchRelay(script: string): Promise<boolean> {
  const attempt = (detached: boolean): Promise<boolean> =>
    new Promise((resolve) => {
      let exited = false;
      let settled = false;

      let child: ChildProcess;
      try {
        child = spawnRelay(script, detached);
      } catch (error) {
        console.error('启动更新中继失败', error);
        resolve(detached ? attempt(false) : false);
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

      setTimeout(() => {
        if (settled) return;
        settled = true;
        if (!exited) {
          resolve(true);
          return;
        }
        // 分离模式没活下来，换非分离再试一次
        resolve(detached ? attempt(false) : false);
      }, RELAY_HEALTHCHECK_MS);
    });

  return attempt(true);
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

  // 先落一行记录：万一安装没跑完，下次启动能提示用户手动处理
  setPendingInstall({
    version,
    filePath,
    at: new Date().toISOString()
  });

  const script = buildInstallerRelayScript({
    installerPath: filePath,
    appPath: process.execPath,
    appPid: process.pid
  });

  const relayed = await launchRelay(script);
  if (!relayed) {
    return { started: false, error: '没能启动安装程序，请手动运行安装包' };
  }

  // 让界面先把「正在安装」画出来，再退出
  setTimeout(() => {
    app.quit();
  }, QUIT_DELAY_MS);

  return { started: true };
}
