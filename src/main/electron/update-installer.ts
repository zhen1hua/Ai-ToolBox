/**
 * 安装已下载的更新包
 *
 * 难点是「谁负责重启」：安装器要覆盖正在运行的 exe，必须先等应用退出；
 * 应用一退出就没人能把新版拉起来了。所以这两步交给一个独立于应用的 PowerShell 中继：
 * 等本进程退出 → 静默安装 → 拉起新版。
 *
 * 关键坑：直接 spawn 出来的子进程会被 Chromium 主进程所在的「关闭即杀」作业对象一起收走，
 * 应用一退出中继就没了，日志停在第一行、安装没发生。实测两条结论：
 *   - detached + windowsHide 启动 PowerShell 反而根本起不来（一行都写不出）；
 *   - 通过 WMI 的 Win32_Process.Create 创建（父进程 WmiPrvSE）能活过应用退出，
 *     且仍在当前用户会话里（装完拉起来的新版能正常显示窗口）。
 * 所以中继一律走 WMI，并且要求日志里带 via=wmi 才算启动成功。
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
  buildWmiHiddenRelayLauncher,
  buildWmiRelayLauncher,
  encodePowerShellCommand,
  resolveInstallMode,
  type UpdateInstallMode
} from '@shared/update-install';

import { resolvePendingInstall, setPendingInstall } from './update-checker';
import { getUpdateProgress, isInsideUpdatesDir, updatesDir } from './update-downloader';
import { updateManager } from './update-manager';

/** 应用退出留给界面收尾（关窗口、落盘）的时间，之后中继才会开始安装 */
const QUIT_DELAY_MS = 600;

/**
 * 等中继「报平安」的上限：PowerShell 首次启动要一两秒，再多一跳 WMI 创建进程，给足；
 * 超时仍没有日志就认为这条路走不通，不退出应用，让用户手动装。
 */
const RELAY_HEALTHCHECK_MS = 8000;

export interface InstallResult {
  started: boolean;
  error?: string;
  /** 需要系统弹一次管理员授权才能装下去，界面要提前告诉用户 */
  needsElevation?: boolean;
}

/** 当前这套环境允不允许自己装：便携版/开发态/非 Windows 只能下载 */
export function currentInstallMode(): UpdateInstallMode {
  return resolveInstallMode({
    isPackaged: app.isPackaged,
    platform: process.platform,
    isPortable: Boolean(process.env.PORTABLE_EXECUTABLE_DIR)
  });
}

function spawnHiddenPowerShell(script: string): ChildProcess {
  return spawn('powershell.exe', [
    '-NoProfile',
    '-NoLogo',
    '-NonInteractive',
    '-WindowStyle',
    'Hidden',
    '-EncodedCommand',
    encodePowerShellCommand(script)
  ], {
    stdio: 'ignore',
    windowsHide: true
  });
}

/** 系统自带的 Windows PowerShell，用绝对路径，不让 WMI 去猜 PATH */
function resolvePowerShellPath(): string {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** 中继是否已经起来了，且确实是在应用进程树之外（via=wmi） */
function relayStartedVia(logPath: string, startedAt: number, via: string): boolean {
  try {
    // 上次失败的旧日志不算数：只认这次启动之后被重写过的
    if (fs.statSync(logPath).mtimeMs < startedAt) return false;
    return fs.readFileSync(logPath, 'utf8').includes(`via=${via}`);
  } catch {
    return false;
  }
}

function waitForRelayStart(logPath: string, startedAt: number, via: string): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + RELAY_HEALTHCHECK_MS;
    const tick = (): void => {
      if (relayStartedVia(logPath, startedAt, via)) {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(tick, 200);
    };
    setTimeout(tick, 200);
  });
}

interface RelayScripts {
  /** 新链路：WMI + ShowWindow=0 隐藏创建 PowerShell，跑磁盘上的明文 .ps1（反杀软） */
  hidden: string;
  /** 旧链路：WMI 直接创建 PowerShell + EncodedCommand，新链路失败时的回退 */
  fallback: string;
}

/**
 * 启动中继，并确认它落在了应用进程树之外。
 *
 * 只看「有没有写日志」不够：直接 spawn 的子进程也会写日志，但 Chromium 的主进程被放在
 * 「关闭即杀」的作业对象里，应用一退出，连同中继一起被收走——日志停在第一行，安装却没发生。
 * 所以走 WMI 的 Win32_Process.Create，让中继的父进程变成 WmiPrvSE，并要求日志里写明 via=wmi，
 * 拿不到这个证据就不退出应用，宁可提示用户手动装。
 *
 * 主链路用 Win32_ProcessStartup.ShowWindow=0 隐藏创建 PowerShell 并跑明文 .ps1——
 * 不经过 wscript/VBS、不带 base64 blob，避开国产管家的恶意脚本启发式（2026-12-10 荣耀管家
 * 拦 wscript 的教训）。若失败，回退到 EncodedCommand 直连，保证更新不中断。
 */
async function launchRelay(scripts: RelayScripts, logPath: string, startedAt: number): Promise<boolean> {
  const powershellPath = resolvePowerShellPath();
  const ps1Path = path.join(updatesDir(), 'install-relay.ps1');

  try {
    // 明文脚本落盘。带 UTF-8 BOM：Windows PowerShell 5.1 没 BOM 会按本地代码页读，
    // 安装路径里有中文时（默认安装目录就带中文）会乱码
    await fsp.writeFile(ps1Path, `\ufeff${scripts.hidden}`, 'utf8');
    // 旧版本残留的 VBS 壳，清掉避免困惑
    await fsp.unlink(path.join(updatesDir(), 'install-relay-launch.vbs')).catch(() => {});
    const launcher = buildWmiHiddenRelayLauncher({ ps1Path, powershellPath });
    spawnHiddenPowerShell(launcher).unref();
    if (await waitForRelayStart(logPath, startedAt, 'wmi')) return true;
    console.warn('WMI 隐藏链路启动超时，回退到 EncodedCommand 直连');
  } catch (error) {
    console.error('通过隐藏链路启动更新中继失败，回退到 EncodedCommand 直连', error);
  }

  try {
    const launcher = buildWmiRelayLauncher({ relayScript: scripts.fallback, powershellPath });
    spawnHiddenPowerShell(launcher).unref();
  } catch (error) {
    console.error('启动更新中继失败', error);
    return false;
  }

  return waitForRelayStart(logPath, startedAt, 'wmi');
}

/**
 * 能不能自己覆盖安装目录里的文件。
 *
 * 关键：覆盖安装要做的是「覆写已有文件 + 删掉旧文件」，不是「新建一个文件」。
 * `Program Files` 这类目录给普通用户的权限通常只有「读取 + 新建」（Users 组的
 * CreateFiles / AppendData），没有 WriteData、没有 Delete——只测新建会得出「可以装」的
 * 错误结论，应用退出后安装器静默失败，用户看到的就是「关了却没装」。
 *
 * 所以这里按真实需求三步都测：新建 → 覆写 → 删除，任一失败就说明必须提权。
 */
async function canReplaceAppFiles(): Promise<boolean> {
  const probe = path.join(path.dirname(process.execPath), `.update-write-probe-${Date.now()}`);
  try {
    await fsp.writeFile(probe, 'a');
    // 覆写同一个文件：这一步才需要 WriteData
    await fsp.writeFile(probe, 'bb');
    // 删除：需要 Delete / DeleteChild
    await fsp.rm(probe, { force: true });
    return true;
  } catch {
    // 探测文件可能已经建出来但删不掉，尽力清一下；删不掉也无所谓，下次启动同样会失败
    await fsp.rm(probe, { force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * 探测结果缓存：安装目录在运行期不会变，没必要每次拉状态都往磁盘写一次探测文件。
 * `true` 表示必须提权才能装。
 */
let elevationProbe: Promise<boolean> | null = null;

/**
 * 当前安装位置需不需要管理员授权才能覆盖。
 *
 * 界面在「重启并安装」按钮旁就要把这件事显示出来：真正安装时应用会立刻退出，
 * 之后再弹的提示用户根本看不到，只有事先讲清楚，UAC 弹窗才不会让人以为出了故障。
 */
export function needsElevationForInstall(): Promise<boolean> {
  if (!elevationProbe) {
    elevationProbe = canReplaceAppFiles().then((writable) => !writable);
  }
  return elevationProbe;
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
    const pending = resolvePendingInstall(updateManager.getCurrentVersion());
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

  // 装到受保护目录（Program Files 等）时，普通权限的静默安装会失败：
  // 覆写 exe 和不弹窗删除旧文件都需要管理员权限。这种情况改走「弹一次 UAC」，
  // 由安装器自己提权，而不是把用户推去手动装——手动装同样是弹 UAC，没必要多一步。
  const needsElevation = await needsElevationForInstall();

  // 先落一行记录：万一安装没跑完，下次启动能提示用户手动处理
  setPendingInstall({
    version,
    filePath,
    at: new Date().toISOString()
  });

  const logPath = path.join(updatesDir(), 'install-relay.log');
  const startedAt = Date.now() - 1000;
  const relayParams = {
    installerPath: filePath,
    appPath: process.execPath,
    appPid: process.pid,
    logPath,
    launchedVia: 'wmi' as const,
    elevate: needsElevation
  };
  // 两条脚本只在「外面套了什么壳」上不同；安装/拉起逻辑必须完全一致
  const hiddenScript = buildInstallerRelayScript({ ...relayParams, wrapper: 'wmi-hide' });
  const fallbackScript = buildInstallerRelayScript({ ...relayParams, wrapper: 'encoded' });

  const relayed = await launchRelay({ hidden: hiddenScript, fallback: fallbackScript }, logPath, startedAt);
  if (!relayed) {
    return { started: false, error: '没能启动安装程序，请手动运行安装包' };
  }

  // 让界面先把「正在安装」画出来，再退出
  setTimeout(() => {
    app.quit();
  }, QUIT_DELAY_MS);

  return { started: true, needsElevation };
}
