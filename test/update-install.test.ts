import { describe, expect, it } from 'vitest';
import {
  buildInstallerRelayScript,
  buildWmiHiddenRelayLauncher,
  buildWmiRelayLauncher,
  computePercent,
  encodePowerShellCommand,
  isAllowedDownloadUrl,
  isPathInsideDir,
  normalizeDigest,
  pickStaleInstallerNames,
  resolveInstallMode,
  sanitizeInstallerFileName,
  verifyDownloadedFile
} from '../src/shared/update-install';

describe('sanitizeInstallerFileName', () => {
  it('保留正常文件名', () => {
    expect(sanitizeInstallerFileName('Ai-ToolBox-3.2.24-Windows-Setup.exe', '3.2.24')).toBe(
      'Ai-ToolBox-3.2.24-Windows-Setup.exe'
    );
  });

  it('剥掉路径成分，不允许逃出下载目录', () => {
    expect(sanitizeInstallerFileName('../../evil.exe', '3.2.24')).toBe('evil.exe');
    expect(sanitizeInstallerFileName('C:\\Windows\\Temp\\evil.exe', '3.2.24')).toBe('evil.exe');
  });

  it('替换 Windows 非法字符', () => {
    expect(sanitizeInstallerFileName('a<b>c:d"e|f?g*h.exe', '3.2.24')).toBe('a_b_c_d_e_f_g_h.exe');
  });

  it('没有 .exe 后缀时补上', () => {
    expect(sanitizeInstallerFileName('update.zip', '3.2.24')).toBe('update.exe');
    expect(sanitizeInstallerFileName('', '3.2.24')).toBe('xiaoma-guohe-3.2.24.exe');
    expect(sanitizeInstallerFileName('', '')).toBe('xiaoma-guohe-update.exe');
  });

  it('过长文件名截断后仍是 .exe', () => {
    const name = sanitizeInstallerFileName(`${'a'.repeat(300)}.exe`, '3.2.24');
    expect(name.length).toBeLessThanOrEqual(120);
    expect(name.endsWith('.exe')).toBe(true);
  });
});

describe('isPathInsideDir', () => {
  it('同目录下的文件判真，忽略大小写与分隔符', () => {
    expect(isPathInsideDir('D:\\data\\updates\\a.exe', 'D:\\data\\updates')).toBe(true);
    expect(isPathInsideDir('d:/data/updates/sub/a.exe', 'D:\\Data\\Updates')).toBe(true);
  });

  it('目录外的文件与带 .. 的路径判假', () => {
    expect(isPathInsideDir('D:\\data\\other\\a.exe', 'D:\\data\\updates')).toBe(false);
    expect(isPathInsideDir('D:\\data\\updates\\..\\evil.exe', 'D:\\data\\updates')).toBe(false);
    expect(isPathInsideDir('D:\\data\\updates-evil\\a.exe', 'D:\\data\\updates')).toBe(false);
  });

  it('空值判假', () => {
    expect(isPathInsideDir('', 'D:\\data')).toBe(false);
    expect(isPathInsideDir('D:\\a.exe', '')).toBe(false);
  });
});

describe('computePercent', () => {
  it('按字节数换算，四舍五入并夹在 0-100', () => {
    expect(computePercent(0, 1000)).toBe(0);
    expect(computePercent(456, 1000)).toBe(46);
    expect(computePercent(1000, 1000)).toBe(100);
    expect(computePercent(2000, 1000)).toBe(100);
    expect(computePercent(-5, 1000)).toBe(0);
  });

  it('总大小未知时返回 undefined', () => {
    expect(computePercent(100)).toBeUndefined();
    expect(computePercent(100, 0)).toBeUndefined();
    expect(computePercent(100, Number.NaN)).toBeUndefined();
  });
});

describe('normalizeDigest / verifyDownloadedFile', () => {
  const sha = 'a'.repeat(64);

  it('digest 归一化', () => {
    expect(normalizeDigest(`sha256:${sha.toUpperCase()}`)).toBe(sha);
    expect(normalizeDigest(sha)).toBe(sha);
    expect(normalizeDigest('md5:abc')).toBe('');
    expect(normalizeDigest(undefined)).toBe('');
  });

  it('有 digest 时按 digest 判，不用大小兜底', () => {
    expect(
      verifyDownloadedFile({ expectedDigest: `sha256:${sha}`, actualDigest: sha, actualSize: 10, expectedSize: 999 })
    ).toEqual({ ok: true });
    expect(verifyDownloadedFile({ expectedDigest: sha, actualDigest: 'b'.repeat(64), actualSize: 10 }).ok).toBe(false);
  });

  it('没有 digest 时比对字节数', () => {
    expect(verifyDownloadedFile({ expectedSize: 10, actualSize: 10, actualDigest: '' }).ok).toBe(true);
    const mismatch = verifyDownloadedFile({ expectedSize: 10, actualSize: 9, actualDigest: '' });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.reason).toBe('size');
  });

  it('空文件一律拒绝', () => {
    const result = verifyDownloadedFile({ expectedSize: 0, actualSize: 0, actualDigest: '' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('empty');
  });
});

describe('isAllowedDownloadUrl', () => {
  it('允许 GitHub 发布资源域', () => {
    expect(isAllowedDownloadUrl('https://github.com/zhen1hua/Ai-ToolBox/releases/download/3.2.24/a.exe')).toBe(true);
    expect(isAllowedDownloadUrl('https://objects.githubusercontent.com/x?a=1')).toBe(true);
  });

  it('允许 Gitee 备用源及其子域', () => {
    expect(isAllowedDownloadUrl('https://gitee.com/zhen1hua/Ai-ToolBox/releases/download/3.2.35/a.exe')).toBe(true);
    expect(isAllowedDownloadUrl('https://cdn.gitee.com/x/a.exe')).toBe(true);
    expect(isAllowedDownloadUrl('https://gitee.com.evil.tld/a.exe')).toBe(false);
  });

  it('拒绝非 https、伪造后缀与带凭据的地址', () => {
    expect(isAllowedDownloadUrl('http://github.com/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('https://github.com.evil.tld/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('https://user:pass@github.com/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('file:///C:/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('not a url')).toBe(false);
  });

  it('开发模式下可放行本地 http 假源', () => {
    expect(isAllowedDownloadUrl('http://127.0.0.1:8123/a.exe')).toBe(false);
    expect(isAllowedDownloadUrl('http://127.0.0.1:8123/a.exe', { allowInsecure: true, extraHosts: ['127.0.0.1'] })).toBe(
      true
    );
  });
});

describe('resolveInstallMode', () => {
  it('只有打包后的 Windows 安装版才自己装', () => {
    expect(resolveInstallMode({ isPackaged: true, platform: 'win32', isPortable: false })).toBe('install');
  });

  it('便携版、开发态、非 Windows 都只下载', () => {
    expect(resolveInstallMode({ isPackaged: true, platform: 'win32', isPortable: true })).toBe('download-only');
    expect(resolveInstallMode({ isPackaged: false, platform: 'win32', isPortable: false })).toBe('download-only');
    expect(resolveInstallMode({ isPackaged: true, platform: 'darwin', isPortable: false })).toBe('download-only');
  });
});

describe('buildInstallerRelayScript / encodePowerShellCommand', () => {
  const script = buildInstallerRelayScript({
    installerPath: 'C:\\Users\\张三\\AppData\\Roaming\\xiaoma-guohe\\updates\\a.exe',
    appPath: 'C:\\Users\\张三\\AppData\\Local\\Programs\\小马过河\\小马过河Ai-ToolBox.exe',
    appPid: 4321,
    waitTimeoutMs: 30000
  });

  it('等应用退出后才安装，装完拉起新版', () => {
    expect(script).toContain('AddSeconds(30)');
    expect(script).toContain('Get-Process -Id 4321');
    expect(script).toContain("'/S','--updated'");
    expect(script).toContain("'--updated'");
    // 安装那一步必须在等待之后：顺序错了就会覆盖正在运行的 exe
    expect(script.indexOf("Start-Process -FilePath")).toBeGreaterThan(script.indexOf('Get-Process -Id 4321'));
    // 拉起新版要在安装之后
    expect(script.lastIndexOf("Start-Process -FilePath")).toBeGreaterThan(script.indexOf("'/S','--updated'"));
  });

  it('给了日志路径就先写一行，供主进程判断中继是否真的起来了', () => {
    const withLog = buildInstallerRelayScript({
      installerPath: 'D:\\a.exe',
      appPath: 'D:\\b.exe',
      appPid: 7,
      logPath: "C:\\Users\\张 三\\AppData\\Roaming\\xiaoma-guohe\\updates\\install-relay.log"
    });
    expect(withLog).toContain('Set-Content -LiteralPath');
    expect(withLog).toContain('install-relay.log');
    expect(withLog).toContain('LogRelay "relaunched app"');
    // 没有日志路径时不写文件，脚本保持纯安装逻辑
    expect(script).not.toContain('Set-Content');
  });

  it('日志里写明是被 WMI 拉起来的，主进程据此确认它不在应用进程树内', () => {
    const viaWmi = buildInstallerRelayScript({
      installerPath: 'D:\\a.exe',
      appPath: 'D:\\b.exe',
      appPid: 9,
      logPath: 'D:\\relay.log',
      launchedVia: 'wmi'
    });
    expect(viaWmi).toContain('via=wmi');
    // 日志里同时记下是否提权，真机验证时一眼就能看出走的是哪条安装分支
    expect(viaWmi).toContain('elevate=false');
    // 不传时退回 direct，旧日志不会被误认成 WMI 拉起来的
    expect(
      buildInstallerRelayScript({ installerPath: 'D:\\a.exe', appPath: 'D:\\b.exe', appPid: 9, logPath: 'D:\\relay.log' })
    ).toContain('via=direct');
  });

  it('中文路径按单引号包起来，单引号自身转义', () => {
    expect(script).toContain("'C:\\Users\\张三\\AppData\\Local\\Programs\\小马过河\\小马过河Ai-ToolBox.exe'");
    const quoted = buildInstallerRelayScript({ installerPath: "D:\\it's\\a.exe", appPath: 'D:\\b.exe', appPid: 1 });
    expect(quoted).toContain("'D:\\it''s\\a.exe'");
  });

  it('装在受保护目录时用 RunAs 提权安装，且失败也会把应用拉起来', () => {
    const elevated = buildInstallerRelayScript({
      installerPath: 'D:\\a.exe',
      appPath: 'D:\\b.exe',
      appPid: 11,
      logPath: 'D:\\relay.log',
      elevate: true
    });
    expect(elevated).toContain('-Verb RunAs');
    expect(elevated).toContain('elevate=true');
    // 取消 UAC 会抛异常，必须有 try/catch 兜住并留日志
    expect(elevated).toContain('try {');
    expect(elevated).toContain('catch {');
    expect(elevated).toContain('installer failed');
    // 无论装成没装成，最后都要拉起应用，别让用户只剩一个空桌面
    expect(elevated.indexOf("Start-Process -FilePath 'D:\\b.exe'")).toBeGreaterThan(
      elevated.indexOf('installer failed')
    );

    // 默认（不需要提权）不出现 RunAs，保持原来的静默安装
    expect(script).not.toContain('-Verb RunAs');
  });

  it('安装前等子进程退净并确认 exe 能被独占打开', () => {
    // 主进程退出不等于文件让出：gpu/utility/renderer 还握着 exe 与 app.asar 的句柄，
    // NSIS 先卸载旧版本，删不掉文件就返回 2 并中止（3.2.63 真机丢升级就是这个原因）
    expect(script).toContain('Get-Process -Name $appName');
    expect(script).toContain('Stop-Process -Force');
    expect(script).toContain('[System.IO.FileShare]::None');
    // 顺序必须是「等进程 → 等句柄 → 才开装」
    expect(script.indexOf('Stop-Process -Force')).toBeLessThan(script.indexOf("'/S','--updated'"));
    expect(script.indexOf('[System.IO.FileShare]::None')).toBeLessThan(script.indexOf("'/S','--updated'"));
  });

  it('安装器用 WaitForExit 限时，超时就结束它，不用没有超时的 -Wait', () => {
    expect(script).toContain('WaitForExit(300000)');
    expect(script).toContain('installer timeout after 300s');
    expect(script).not.toContain('-Wait -PassThru');
  });

  it('退出码非 0 时重试一次，再失败也照样把应用拉起来', () => {
    expect(script).toContain('if ($code -ne 0)');
    expect(script).toContain('retry once');
    // 重试在拉起应用之前，用户不会看到「更新了又没变」却没有任何记录
    expect(script.indexOf('retry once')).toBeLessThan(script.lastIndexOf('Start-Process -FilePath'));
    expect(script).toContain('installer retry exit code = $code');
  });

  it('base64 解回来是 UTF-16LE 原文（中文不乱码）', () => {
    const encoded = encodePowerShellCommand(script);
    expect(Buffer.from(encoded, 'base64').toString('utf16le')).toBe(script);
    expect(encoded).not.toContain('\n');
  });
});

describe('pickStaleInstallerNames', () => {
  it('只删旧 .exe，保留当前包、半截包和中继文件', () => {
    const files = [
      'Ai-ToolBox-3.2.63-Windows-Setup-unsigned.exe',
      'Ai-ToolBox-3.2.62-Windows-Setup-unsigned.exe',
      'Ai-ToolBox-3.2.61-Windows-Setup-unsigned.exe.part',
      'install-relay.ps1',
      'install-relay.log'
    ];
    expect(pickStaleInstallerNames(files, 'C:\\x\\Ai-ToolBox-3.2.63-Windows-Setup-unsigned.exe')).toEqual([
      'Ai-ToolBox-3.2.62-Windows-Setup-unsigned.exe'
    ]);
  });

  it('大小写不敏感，空输入安全', () => {
    expect(pickStaleInstallerNames(['A.EXE'], 'd:\\dir\\a.exe')).toEqual([]);
    expect(pickStaleInstallerNames([], 'a.exe')).toEqual([]);
    // 没给保留项时，所有 .exe 都算旧包（调用方保证 keepPath 非空）
    expect(pickStaleInstallerNames(['b.exe'], '')).toEqual(['b.exe']);
  });
});

describe('buildWmiRelayLauncher', () => {
  const relay = buildInstallerRelayScript({
    installerPath: 'D:\\a.exe',
    appPath: 'D:\\b.exe',
    appPid: 4321,
    logPath: 'D:\\relay.log',
    launchedVia: 'wmi'
  });
  const launcher = buildWmiRelayLauncher({
    relayScript: relay,
    powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  });

  it('通过 WMI 创建进程，父进程才是 WmiPrvSE 而不是本应用', () => {
    expect(launcher).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
    expect(launcher).toContain('exit $r.ReturnValue');
  });

  it('中继脚本整体编码后传给 WMI，路径里有中文也不经过命令行代码页', () => {
    expect(launcher).toContain(encodePowerShellCommand(relay));
    expect(launcher).toContain('"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"');
    // 命令行里不许出现裸换行，否则 WMI 只会执行第一行
    expect(launcher.split('\r\n').length).toBeLessThan(6);
  });
});

describe('buildWmiHiddenRelayLauncher', () => {
  const powershellPath = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const relay = buildInstallerRelayScript({
    installerPath: 'D:\\a.exe',
    appPath: 'D:\\b.exe',
    appPid: 4321,
    logPath: 'D:\\relay.log',
    launchedVia: 'wmi',
    wrapper: 'wmi-hide',
    elevate: true
  });
  const launcher = buildWmiHiddenRelayLauncher({
    ps1Path: 'C:\\Users\\Zhang San\\AppData\\Roaming\\xiaoma-guohe\\updates\\install-relay.ps1',
    powershellPath
  });

  it('WMI 直接隐藏创建 PowerShell，不再经过 wscript/VBS（反杀软）', () => {
    expect(launcher).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
    expect(launcher).toContain('Win32_ProcessStartup');
    expect(launcher).toContain('ShowWindow = [uint16]0');
    // 杀软拦的就是 wscript：新链路里不许再出现
    expect(launcher).not.toContain('wscript');
    expect(launcher).not.toContain('vbs');
    expect(launcher.split('\r\n').length).toBeLessThan(7);
  });

  it('中继是磁盘上的明文 .ps1，不再有 EncodedCommand base64 blob（可审计）', () => {
    expect(launcher).toContain('-File "C:\\Users\\Zhang San\\AppData\\Roaming\\xiaoma-guohe\\updates\\install-relay.ps1"');
    expect(launcher).toContain('-ExecutionPolicy Bypass');
    expect(launcher).toContain('"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"');
    expect(launcher).not.toContain('-EncodedCommand');
  });

  it('日志里记下 wrap=wmi-hide，真机一眼能看出走了新链路', () => {
    expect(relay).toContain('via=wmi');
    expect(relay).toContain('wrap=wmi-hide');
    expect(relay).toContain('elevate=true');
    // 旧脚本不带 wrap，回退链路不会被误判成新链路
    expect(
      buildInstallerRelayScript({ installerPath: 'D:\\a.exe', appPath: 'D:\\b.exe', appPid: 1, logPath: 'D:\\r.log' })
    ).toContain('wrap=direct');
    // 回退链路明确记成 encoded，和新链路区分开
    expect(
      buildInstallerRelayScript({
        installerPath: 'D:\\a.exe',
        appPath: 'D:\\b.exe',
        appPid: 1,
        logPath: 'D:\\r.log',
        wrapper: 'encoded'
      })
    ).toContain('wrap=encoded');
  });
});
