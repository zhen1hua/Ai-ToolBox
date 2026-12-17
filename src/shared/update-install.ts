/**
 * 自动更新的纯逻辑：文件名清洗、进度换算、下载校验、安装方式判定、安装中继脚本。
 *
 * 这里不碰文件系统、不碰网络、不依赖 electron，主进程与单测共用同一份实现。
 * 真正的下载在 `src/main/electron/update-downloader.ts`，安装在中继脚本里执行。
 */

/** 更新流程所处阶段，界面按它决定显示进度条还是「重启并安装」 */
export type UpdatePhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error';

export interface UpdateProgress {
  phase: UpdatePhase;
  /** 目标版本号 */
  version?: string;
  receivedBytes?: number;
  totalBytes?: number;
  /** 0-100；总大小未知时为 undefined，界面应显示不确定进度 */
  percent?: number;
  /** 已校验通过的安装包绝对路径 */
  filePath?: string;
  error?: string;
}

/** 上次安装没成功时留下的记录，下次启动用来提示用户手动处理 */
export interface PendingInstall {
  version: string;
  filePath: string;
  /** ISO 时间，仅用于日志与排查 */
  at: string;
}

export interface UpdateDownloadResult {
  success: boolean;
  phase: UpdatePhase;
  version?: string;
  filePath?: string;
  error?: string;
}

/* ------------------------------------------------------------------ *
 * 文件名
 * ------------------------------------------------------------------ */

/** Windows 文件名不允许的字符 */
const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*]/g;

/**
 * 把远端给的文件名清洗成本地可用的 `.exe` 名。
 *
 * GitHub 会把非 ASCII 资产名改写成 ASCII（`小马过河Ai-ToolBox-…-Setup.exe` →
 * `Ai-ToolBox-…-Setup.exe`），所以这里不假设名字里有什么，只保证三件事：
 * 去掉路径成分与非法字符、一定以 `.exe` 结尾、长度不超过 Windows 上限。
 */
export function sanitizeInstallerFileName(rawName: string | undefined, fallbackVersion = ''): string {
  const raw = String(rawName ?? '').trim();
  // 只取最后一段，防止 `../../x.exe` 这类带路径的名字逃出下载目录
  const base = raw ? raw.split(/[\\/]/).pop() ?? '' : '';
  // 控制字符（换行、制表符）逐个剔除：正则里写 \u0000-\u001f 会触发 no-control-regex
  const cleaned = Array.from(base.replace(ILLEGAL_FILENAME_CHARS, '_'))
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join('');
  let name = cleaned.replace(/^\.+/, '').trim();

  if (!/\.exe$/i.test(name)) {
    const stem = name.replace(/\.[^.]+$/, '').trim();
    const version = String(fallbackVersion ?? '').trim();
    name = `${stem || `xiaoma-guohe-${version || 'update'}`}.exe`;
  }

  // 留出 `.part` 后缀与目录本身的余量
  if (name.length > 120) {
    name = `${name.slice(0, -4).slice(0, 116)}.exe`;
  }

  return name;
}

/**
 * 判断某个路径是否落在指定目录内（用于安装前确认文件来自我们自己的下载目录）。
 * Windows 路径大小写不敏感，这里统一转小写比较；出现 `..` 一律判否。
 */
export function isPathInsideDir(filePath: string, dir: string): boolean {
  const normalize = (value: string): string =>
    String(value ?? '')
      .replace(/[\\/]+/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();

  const target = normalize(filePath);
  const base = normalize(dir);
  if (!target || !base) return false;
  if (target.split('/').includes('..')) return false;
  return target.startsWith(`${base}/`);
}

/* ------------------------------------------------------------------ *
 * 进度
 * ------------------------------------------------------------------ */

/** 下载百分比，总大小未知时返回 undefined（界面显示不确定进度条） */
export function computePercent(receivedBytes: number, totalBytes?: number): number | undefined {
  if (!Number.isFinite(totalBytes) || !totalBytes || totalBytes <= 0) return undefined;
  const received = Number.isFinite(receivedBytes) ? Math.max(0, receivedBytes) : 0;
  return Math.min(100, Math.max(0, Math.round((received / totalBytes) * 100)));
}

/* ------------------------------------------------------------------ *
 * 校验
 * ------------------------------------------------------------------ */

/** `sha256:abcd…` / `abcd…` 归一成小写十六进制；格式不对返回空串 */
export function normalizeDigest(digest?: string): string {
  const raw = String(digest ?? '').trim().toLowerCase();
  if (!raw) return '';
  const hex = raw.startsWith('sha256:') ? raw.slice('sha256:'.length) : raw;
  return /^[0-9a-f]{64}$/.test(hex) ? hex : '';
}

export interface DownloadVerificationInput {
  /** GitHub 给的字节数，拿不到就不校验大小 */
  expectedSize?: number;
  actualSize: number;
  /** GitHub 给的 `digest`，老版本发布里没有这个字段 */
  expectedDigest?: string;
  actualDigest: string;
}

export interface DownloadVerification {
  ok: boolean;
  reason?: 'empty' | 'size' | 'digest';
  message?: string;
}

/**
 * 校验下载结果。有 digest 就比对 digest（更强），否则退回比对字节数。
 * 两者都没有时只拒绝空文件，不能凭大小通过。
 */
export function verifyDownloadedFile(input: DownloadVerificationInput): DownloadVerification {
  const actualSize = Number.isFinite(input.actualSize) ? input.actualSize : 0;
  if (actualSize <= 0) {
    return { ok: false, reason: 'empty', message: '下载到的安装包是空文件' };
  }

  const expectedDigest = normalizeDigest(input.expectedDigest);
  if (expectedDigest) {
    if (expectedDigest !== String(input.actualDigest ?? '').trim().toLowerCase()) {
      return { ok: false, reason: 'digest', message: '安装包校验失败（SHA-256 不一致）' };
    }
    return { ok: true };
  }

  if (typeof input.expectedSize === 'number' && input.expectedSize > 0 && actualSize !== input.expectedSize) {
    return {
      ok: false,
      reason: 'size',
      message: `安装包大小不一致（应为 ${input.expectedSize} 字节，实际 ${actualSize} 字节）`
    };
  }

  return { ok: true };
}

/* ------------------------------------------------------------------ *
 * 下载地址安全
 * ------------------------------------------------------------------ */

/** 两家发布资源实际会落到的域；重定向后仍要在这份白名单里 */
const DEFAULT_ALLOWED_HOSTS = [
  // GitHub 主源
  'github.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'api.github.com',
  // Gitee 备用源：发布资产走 gitee.com 本体，CDN 是其子域（后缀匹配已覆盖）
  'gitee.com'
];

export interface DownloadUrlOptions {
  /** 仅开发/测试用：允许 http 与额外主机（本地假发布源） */
  allowInsecure?: boolean;
  extraHosts?: string[];
}

export function isAllowedDownloadUrl(rawUrl: string, options: DownloadUrlOptions = {}): boolean {
  let url: URL;
  try {
    url = new URL(String(rawUrl ?? ''));
  } catch {
    return false;
  }

  if (url.protocol !== 'https:' && !(options.allowInsecure && url.protocol === 'http:')) {
    return false;
  }
  if (url.username || url.password) return false;

  const host = url.hostname.toLowerCase();
  const allowed = [...DEFAULT_ALLOWED_HOSTS, ...(options.extraHosts ?? []).map((h) => h.toLowerCase())];
  // 只做后缀匹配，且必须落在 `.` 边界上，避免 `github.com.evil.tld` 混进来
  return allowed.some((item) => host === item || host.endsWith(`.${item}`));
}

/* ------------------------------------------------------------------ *
 * 安装方式
 * ------------------------------------------------------------------ */

export type UpdateInstallMode = 'install' | 'download-only';

export interface UpdateEnvironment {
  /** 打包后（app.isPackaged）才允许自更新；开发态跑的是源码，装了也没用 */
  isPackaged: boolean;
  platform: string;
  /** electron-builder 便携版会设 PORTABLE_EXECUTABLE_DIR */
  isPortable: boolean;
}

/**
 * 决定「下完能不能自己装」。便携版每次从临时目录解压运行，装完不会留在原地，
 * 所以只能下载后提示用户去拿新版便携包。
 */
export function resolveInstallMode(env: UpdateEnvironment): UpdateInstallMode {
  if (env.platform !== 'win32') return 'download-only';
  if (!env.isPackaged) return 'download-only';
  if (env.isPortable) return 'download-only';
  return 'install';
}

/* ------------------------------------------------------------------ *
 * 安装包清理
 * ------------------------------------------------------------------ */

/**
 * 从下载目录的文件名列表里挑出该删掉的旧安装包。
 *
 * 只认 `.exe`：`.part` 是断点续传的半截文件（删了下次得从头下），
 * 中继脚本 `install-relay.ps1`、日志 `install-relay.log` 也都不是安装包。
 * `keepPath` 传当前要装的那一个，它永远保留。
 */
export function pickStaleInstallerNames(fileNames: string[], keepPath: string): string[] {
  const keep = String(keepPath ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const stale: string[] = [];
  for (const raw of fileNames ?? []) {
    const name = String(raw ?? '');
    const lower = name.toLowerCase();
    if (!lower.endsWith('.exe')) continue;
    if (lower === keep) continue;
    stale.push(name);
  }
  return stale;
}

/* ------------------------------------------------------------------ *
 * 安装中继脚本
 * ------------------------------------------------------------------ */

export interface RelayScriptParams {
  installerPath: string;
  appPath: string;
  /** 当前进程 pid：脚本等它退出后才开始安装，否则 exe 被占用 */
  appPid: number;
  /** 等待应用退出的上限，超时也照装（用户可能卡在退出确认里） */
  waitTimeoutMs?: number;
  /** 中继日志：装完之后应用已经退出，出问题时全靠这个文件定位 */
  logPath?: string;
  /**
   * 中继是被谁拉起来的。写进日志是为了让主进程确认「它确实生在别人的进程树上」——
   * 否则父进程一退出它就被一起收走，应用关了却没人装。
   */
  launchedVia?: 'wmi';
  /**
   * 中继外层用了什么壳，写进日志便于真机排查。WMI 创建 PowerShell 时控制台会在
   * 参数生效前闪一下，所以默认链路用 Win32_ProcessStartup.ShowWindow=0 从创建
   * 那一刻就藏住窗口（记 `wmi-hide`）；它失败时回退到 EncodedCommand 直连（记 `encoded`）。
   */
  wrapper?: 'wmi-hide' | 'encoded' | 'direct';
  /**
   * 安装目录不允许当前用户覆写时为 true：改用 `-Verb RunAs` 启动安装器，
   * 由系统弹一次 UAC 授权。装在 `Program Files` 这类受保护目录时，
   * 静默安装必然失败（Users 只有读取和新建权限，没有覆写、删除），只能走这条路。
   */
  elevate?: boolean;
}

/**
 * 生成安装中继用的 PowerShell 脚本。
 *
 * 为什么不让主进程直接 spawn 安装器：安装器要覆盖正在运行的 exe，必须先等应用完全退出；
 * 而应用退出后就没人负责「装完之后把新版拉起来」了。交给一个独立于应用的 PowerShell 进程，
 * 依次做「等退出 → 静默安装 → 拉起新版」，两条命令都不依赖安装器自己的自动重启行为。
 */
export function buildInstallerRelayScript(params: RelayScriptParams): string {
  // PowerShell 单引号字符串里，单引号要写两遍；路径里出现中文不影响，因为命令是 base64 传进去的
  const quote = (value: string): string => `'${String(value ?? '').replace(/'/g, "''")}'`;
  const waitSeconds = Math.max(5, Math.round((params.waitTimeoutMs ?? 60000) / 1000));

  const lines = ['$ErrorActionPreference = "SilentlyContinue"'];

  if (params.logPath) {
    // 中继跑在应用退出之后，stdout 没人接，只能写文件；每次安装覆盖，避免越攒越大
    lines.push(
      `Set-Content -LiteralPath ${quote(params.logPath)} -Value ("[relay] start " + (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + " appPid=${params.appPid} via=${params.launchedVia ?? 'direct'} wrap=${params.wrapper ?? 'direct'} elevate=${params.elevate ? 'true' : 'false'}") -Encoding utf8`,
      `function LogRelay($m) { Add-Content -LiteralPath ${quote(params.logPath)} -Value ("[relay] " + $m) -Encoding utf8 }`
    );
  } else {
    lines.push('function LogRelay($m) { }');
  }

  // 只等主进程 pid 消失是不够的：gpu / utility / renderer 是独立进程，主进程退出后它们
  // 还握着 exe 与 app.asar 的句柄。NSIS 安装器一上来先「卸载旧版本」，删不掉文件就返回 2
  // 并中止，一个文件都不写——用户看到的就是「点了安装、重启后还是旧版本」。
  // 所以这里分三步：等同名进程退净 → 结束残留 → 等到 exe 能被独占打开（句柄真释放）。
  const waitForHandles = [
    `$appName = [System.IO.Path]::GetFileNameWithoutExtension(${quote(params.appPath)})`,
    '$procDeadline = (Get-Date).AddSeconds(15)',
    'while ((Get-Date) -lt $procDeadline -and @(Get-Process -Name $appName -ErrorAction SilentlyContinue).Count -gt 0) { Start-Sleep -Milliseconds 300 }',
    // 仍未退出的残留进程直接结束：它们和本次升级无关，继续挂着只会挡住安装
    `Get-Process -Name $appName -ErrorAction SilentlyContinue | Where-Object { -not $_.Path -or $_.Path -eq ${quote(params.appPath)} } | Stop-Process -Force -ErrorAction SilentlyContinue`,
    '$lockDeadline = (Get-Date).AddSeconds(20)',
    '$unlocked = $false',
    'while ((Get-Date) -lt $lockDeadline) {',
    // 独占打开成功才说明没人映射它；exe 已被删（目录残缺）也算放行，交给安装器重建
    `  if (-not (Test-Path -LiteralPath ${quote(params.appPath)})) { $unlocked = $true; break }`,
    `  try { $fs = [System.IO.File]::Open(${quote(params.appPath)}, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None); $fs.Close(); $unlocked = $true; break } catch { Start-Sleep -Milliseconds 300 }`,
    '}',
    `LogRelay "app exited, exe unlocked = $unlocked, installer exists = $(Test-Path -LiteralPath ${quote(params.installerPath)})"`
  ];

  // 不用 -Wait：它没有超时。NSIS 的 MessageBox 在 /S 下照样会弹，安装器卡在等用户点确定时，
  // 中继会一直挂着。改成 WaitForExit(毫秒)，超时就结束它并进入重试分支。
  const INSTALL_TIMEOUT_MS = 300000;
  const installAttempt = (varName: string, elevated: boolean): string[] => {
    const start = elevated
      ? `$${varName} = Start-Process -FilePath ${quote(params.installerPath)} -ArgumentList '/S','--updated' -Verb RunAs -PassThru -ErrorAction Stop`
      : `$${varName} = Start-Process -FilePath ${quote(params.installerPath)} -ArgumentList '/S','--updated' -PassThru`;
    return [
      '$code = -1',
      start,
      `if ($${varName}) { if ($${varName}.WaitForExit(${INSTALL_TIMEOUT_MS})) { $code = $${varName}.ExitCode } else { LogRelay "installer timeout after ${INSTALL_TIMEOUT_MS / 1000}s"; try { $${varName}.Kill() } catch { } } }`
    ];
  };

  // 受保护目录：交给系统提权。取消 UAC 时这里会抛异常，日志要留下痕迹，
  // 后面的「拉起应用」照常执行，用户不会只剩下一个被关掉的窗口
  const elevatedInstall = [
    'try {',
    ...installAttempt('p', true),
    '  LogRelay "installer exit code = $code"',
    '} catch {',
    '  LogRelay "installer failed = $($_.Exception.Message)"',
    '}'
  ];

  // 非提权分支失败后再来一次：退出码 2 绝大多数是「卸载旧版本时文件仍被占用」，
  // 第二次通常就能过。提权分支不重试——那会连着弹两次 UAC。
  const plainInstall = [...installAttempt('p', false), 'LogRelay "installer exit code = $code"'];
  const retryInstall = [
    'if ($code -ne 0) {',
    '  LogRelay "installer failed with code $code, retry once"',
    `  Get-Process -Name $appName -ErrorAction SilentlyContinue | Where-Object { -not $_.Path -or $_.Path -eq ${quote(params.appPath)} } | Stop-Process -Force -ErrorAction SilentlyContinue`,
    '  Start-Sleep -Seconds 2',
    ...installAttempt('p2', false).map((line) => `  ${line}`),
    '  LogRelay "installer retry exit code = $code"',
    '}'
  ];

  lines.push(
    `$deadline = (Get-Date).AddSeconds(${waitSeconds})`,
    `while ((Get-Date) -lt $deadline -and (Get-Process -Id ${params.appPid} -ErrorAction SilentlyContinue)) { Start-Sleep -Milliseconds 400 }`,
    ...waitForHandles,
    ...(params.elevate ? elevatedInstall : [...plainInstall, ...retryInstall]),
    `Start-Process -FilePath ${quote(params.appPath)} -ArgumentList '--updated'`,
    `LogRelay "relaunched app"`
  );

  return lines.join('\r\n');
}

/**
 * 生成「通过 WMI 把中继拉起来」的引导脚本。
 *
 * 为什么非绕这一圈：Chromium 把主进程放进了「关闭即杀」的作业对象，应用一退出，
 * 它直接 spawn 出来的子进程会被一起收走（脚本刚写完日志就没了，安装自然没发生）。
 * 改由 WMI 的 Win32_Process.Create 创建，中继的父进程是 WmiPrvSE，不在那个作业里，
 * 实测能活到应用退出之后，并且仍在当前用户会话内（装完拉起来的新版能正常显示窗口）。
 */
export function buildWmiRelayLauncher(params: RelayLauncherParams): string {
  const quote = (value: string): string => `'${String(value ?? '').replace(/'/g, "''")}'`;
  // 整条命令行交给 WMI；base64 里没有引号和空格，不用再转义
  const inner = `"${params.powershellPath}" -NoProfile -NoLogo -NonInteractive -WindowStyle Hidden -EncodedCommand ${encodePowerShellCommand(params.relayScript)}`;

  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    `$cmd = ${quote(inner)}`,
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }',
    'exit $r.ReturnValue'
  ].join('\r\n');
}

export interface RelayLauncherParams {
  /** 中继脚本全文，会被编码后作为 -EncodedCommand 传下去 */
  relayScript: string;
  /** powershell.exe 的绝对路径：WMI 创建进程时不保证按 PATH 找到它 */
  powershellPath: string;
}

export interface WmiHiddenLauncherParams {
  /** install-relay.ps1 的绝对路径（明文脚本，杀软可审计） */
  ps1Path: string;
  /** powershell.exe 的绝对路径：WMI 创建进程时不保证按 PATH 找到它 */
  powershellPath: string;
}

/**
 * 生成「通过 WMI 以隐藏窗口拉起明文脚本中继」的引导脚本。
 *
 * 反杀软设计（2026-12）：3.2.34 的 wscript.exe + VBS + EncodedCommand 组合是恶意
 * 脚本 loaders 的教科书特征，国产管家类杀软会直接拦 wscript。新链路：
 *   - 不再经过 wscript/VBS，WMI 直接创建 powershell.exe；
 *   - 不再用 `-EncodedCommand` base64 blob，改跑磁盘上的明文 .ps1（杀软可静态审计）；
 *   - 隐藏窗口靠 Win32_ProcessStartup.ShowWindow=0（即 STARTF_USESHOWWINDOW|SW_HIDE），
 *     控制台从创建那一刻就不存在，不需要 wscript 这层 GUI 壳来挡黑框。
 * 父进程依然是 WmiPrvSE，不在 Chromium「关闭即杀」的作业对象里，存活性不变。
 */
export function buildWmiHiddenRelayLauncher(params: WmiHiddenLauncherParams): string {
  const quote = (value: string): string => `'${String(value ?? '').replace(/'/g, "''")}'`;
  const inner = `"${params.powershellPath}" -NoProfile -NoLogo -NonInteractive -ExecutionPolicy Bypass -File "${params.ps1Path}"`;

  return [
    '$ErrorActionPreference = "SilentlyContinue"',
    `$cmd = ${quote(inner)}`,
    '$s = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $s }',
    'exit $r.ReturnValue'
  ].join('\r\n');
}

/**
 * PowerShell 的 `-EncodedCommand` 要求 base64 编码的 UTF-16LE 文本。
 * 走这条路是为了绕开批处理/命令行的本地代码页问题——路径里有中文时用 .bat 或裸命令行会变成乱码。
 */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(String(script ?? ''), 'utf16le').toString('base64');
}
