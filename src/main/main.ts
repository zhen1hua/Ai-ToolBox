import { app, BrowserWindow, session, Menu, powerMonitor } from 'electron';
import fs from 'fs';
import path from 'path';

import {
  windowManager,
  trayManager,
  ipcHandlers,
  themeManager,
  preferencesManager,
  singleInstanceManager,
  NetworkProxyManager,
  cliBridgeManager,
} from './electron';
import { quitFlushCoordinator } from './electron/quit-flush-coordinator';
import { lanClipboardService } from './lan-clipboard';
import { initMainLocale } from './electron/main-locale';
import { ShortcutManager } from './electron/shortcut-manager';
import {
  dataManagementService
} from './data';
import { CloudBackupManager } from './cloud/cloud-backup-manager';
import { refreshLocalIndexOnStartup } from './electron/workbuddy-store-ipc';
import { appLogger } from './logging/app-logger';

// 全局变量定义
let isQuitting = false; // 标记应用是否正在退出
let cloudBackupManager: CloudBackupManager;
let resourcesCleaned = false;

/**
 * Windows 上 GPU 进程可能因显卡驱动 / 安全软件 / 远程桌面虚拟显卡拦截而无法初始化
 * （日志表现为 `GPU process exited unexpectedly: exit_code=5` 连续多次，随后
 * `FATAL:gpu_data_manager_impl_private.cc(436)] GPU process isn't usable. Goodbye.`）。
 * 这是 Chromium 主动自杀，进程直接退出、窗口不出现，用户看到的就是"双击没反应"。
 *
 * 关掉 GPU 进程沙箱可让 GPU 进程正常拉起（实测 --disable-gpu / swiftshader 都无效，
 * 只有放行沙箱有效）。本应用只渲染本地页面、不加载外部网页，关闭这项沙箱的风险可控。
 * 如需恢复默认安全策略，设置环境变量 XIAOMA_GUOHE_KEEP_GPU_SANDBOX=1。
 */
if (process.platform === 'win32' && process.env.XIAOMA_GUOHE_KEEP_GPU_SANDBOX !== '1') {
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}

/**
 * 走软件合成（等价 --disable-gpu），把 GPU 进程的内存让出来。
 *
 * 实测（本机 3.1.7 打包版，后台只剩托盘时）：GPU 进程 107MB → 56MB，
 * 后台常驻总量 288MB → 235MB。代价是界面动画与滚动改由 CPU 合成；
 * 远程桌面 / 虚拟机这类本来就没有 GPU 加速的环境看不出差别，
 * 有独显想换回硬件加速可以设 XIAOMA_GUOHE_ENABLE_GPU=1。
 */
if (process.env.XIAOMA_GUOHE_ENABLE_GPU !== '1') {
  app.disableHardwareAcceleration();
}

/**
 * 渲染进程沙箱降级（自愈）。
 *
 * 部分机器上 Chromium 的渲染子进程会被系统层拦下（`render-process-gone reason=crashed
 * exitCode=5`，ERROR_ACCESS_DENIED，常见于安全软件 / 组策略 / 提权运行），
 * 表现是窗口拉起来一片空白、页面根本没加载。
 *
 * 策略：默认不动沙箱；只有「上一次启动时渲染进程确实崩过」才写入标记文件，
 * 之后启动自动加 --no-sandbox。这样正常机器不受影响，出问题的机器第二次启动就好了。
 * 需要恢复沙箱：删除 userData/no-sandbox.flag 或设 XIAOMA_GUOHE_KEEP_SANDBOX=1。
 */
/**
 * 产品改名（旧名 → 小马过河Ai-ToolBox）后的用户数据迁移。
 *
 * userData 目录名跟随 productName，改名后 Electron 会指向新目录；
 * 首次启动若旧目录还在而新目录还没有，就把旧目录整个改名过去：
 * 同盘 rename 是原子操作，模型文件再大也不需要拷贝时间。
 * 若新目录已存在（比如运行过新版本），旧目录保持原样不动，不做合并。
 */
function migrateLegacyUserData(): void {
  try {
    const newDataDir = app.getPath('userData');
    const legacyDataDir = path.join(app.getPath('appData'), '小马过河Ai-ToolBox');
    if (!fs.existsSync(legacyDataDir)) return;
    if (!fs.existsSync(newDataDir)) {
      fs.renameSync(legacyDataDir, newDataDir);
      console.warn('[启动] 已将旧版数据目录迁移为：', newDataDir);
      return;
    }
    // 新目录已存在但为空：腾出位置再改名
    const entries = fs.readdirSync(newDataDir);
    if (entries.length === 0) {
      fs.rmdirSync(newDataDir);
      fs.renameSync(legacyDataDir, newDataDir);
      console.warn('[启动] 已将旧版数据目录迁移为：', newDataDir);
    }
  } catch (error) {
    console.warn('[启动] 旧数据目录迁移失败（将沿用新目录）:', error instanceof Error ? error.message : error);
  }
}
migrateLegacyUserData();

const noSandboxFlagFile = path.join(app.getPath('userData'), 'no-sandbox.flag');
const sandboxForcedOff =
  process.env.XIAOMA_GUOHE_NO_SANDBOX === '1' ||
  (process.env.XIAOMA_GUOHE_KEEP_SANDBOX !== '1' && fs.existsSync(noSandboxFlagFile));

if (process.platform === 'win32' && sandboxForcedOff) {
  app.commandLine.appendSwitch('no-sandbox');
  console.warn('[启动] 渲染沙箱已关闭（检测到上次渲染进程崩溃或显式要求）');
}

function cleanupResources(): void {
  if (resourcesCleaned) return;
  resourcesCleaned = true;
  ipcHandlers.cleanup();
  trayManager.destroy();
  themeManager.cleanup();
  ShortcutManager.getInstance().destroy();
}

/**
 * 触发一次"优雅退出"：不管是从哪条路径调用（窗口关闭选择彻底退出、托盘退出、
 * 系统关机、非 macOS 无托盘时的 window-all-closed），都统一交给
 * quitFlushCoordinator 处理——它会并行刷新渲染进程数据、停止本地 CLI 桥接
 * （并清理 ~/.xiaoma-guohe/cli-bridge.json），完成后才真正调用 app.quit()。
 * 这样"应用真的要退出时必须停止 CLI 桥接"这条契约只需要维护在一个地方，
 * 不需要每条退出路径各自记得去调用 cliBridgeManager.stop()。
 */
function beginGracefulQuit(timeoutMs: number, source: string): void {
  isQuitting = true;
  windowManager.setQuitting(true);
  quitFlushCoordinator.begin(timeoutMs, source, () => app.quit());
}

function attachSystemSessionEndHandler(window: BrowserWindow): void {
  window.on('session-end', () => {
    // Electron 32 的 Windows session-end 不可阻塞，只能做最后一次尽力刷新
    // （不涉及 CLI 桥接：会话结束不代表应用一定会退出）。
    void quitFlushCoordinator.requestRendererSyncFlush(3000);
  });
}

// 防止多重启动 - 初始化单实例管理器
singleInstanceManager.initialize();

/**
 * 渲染进程崩溃/被杀时的诊断日志：白屏最怕"没线索"，这里把原因和退出码打出来。
 * reason: crashed / oom / killed / launch-failed ...
 *
 * 同时承担自愈：启动后 60 秒内渲染进程崩溃（多为沙箱被系统拦下，exitCode=5）时，
 * 写标记文件并以 --no-sandbox 重启一次，避免用户永远卡在空白窗口。
 */
const bootAt = Date.now();
let relaunchingForSandbox = false;

app.on('render-process-gone', (_event, _webContents, details) => {
  console.error(
    `[渲染进程退出] reason=${details.reason} exitCode=${details.exitCode} ` +
      `reclaim=${(details as { memoryFootprint?: number }).memoryFootprint ?? 'n/a'}`
  );

  const withinBoot = Date.now() - bootAt < 60_000;
  const isSandboxDenied = details.reason === 'crashed' && details.exitCode === 5;
  if (!withinBoot || !isSandboxDenied || sandboxForcedOff || relaunchingForSandbox) return;

  // 开发模式下不能自己重启：dev-server 监听 electron 的 exit 事件后会关闭 Vite 并退出，
  // 重启出来的进程连不上渲染服务器，只能显示空白窗口（用户看到的就是"启动不了"）。
  // 开发模式的沙箱由 scripts/dev-server.js 负责（直接带 --no-sandbox 启动），这里只记标记。
  if (!app.isPackaged) {
    try {
      fs.writeFileSync(noSandboxFlagFile, new Date().toISOString(), 'utf8');
    } catch {
      /* 标记写不进去也不影响开发模式（dev-server 会无条件降级） */
    }
    console.warn(
      '[启动] 渲染进程被沙箱拦下（开发模式）。已写入降级标记，请重新双击 start-dev.bat；' +
        '如仍失败，检查 scripts/dev-server.js 是否带上了 --no-sandbox。'
    );
    return;
  }

  relaunchingForSandbox = true;
  try {
    fs.writeFileSync(noSandboxFlagFile, new Date().toISOString(), 'utf8');
    console.warn('[启动] 渲染进程被沙箱拦下，已写入降级标记，正在以 --no-sandbox 重启');
    isQuitting = true;
    app.relaunch();
    app.quit();
  } catch (error) {
    console.error('[启动] 写入渲染沙箱降级标记失败:', error);
  }
});

app.on('child-process-gone', (_event, details) => {
  console.error(`[子进程退出] type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`);
});

// 把渲染层 console 转发到主进程 stdout：打包后白屏时这是唯一的现场
app.on('web-contents-created', (_event, contents) => {
  contents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 2) {
      console.error(`[渲染层] ${message} (${sourceId}:${line})`);
    }
  });
});



// 应用准备就绪时的初始化流程
// 统一诊断日志：从启动最早阶段就兜底捕获主进程 warn/error（含沙箱降级等启动告警），
// 让用户遇到问题时能从设置页「复制诊断日志」一键拿到完整链路。
appLogger.hookConsole();

app.whenReady().then(async () => {
  console.log('应用启动中...');

  // 移除应用菜单栏
  Menu.setApplicationMenu(null);

  // 应用偏好设置（在创建窗口之前）
  preferencesManager.applyAllSettings();
  // 托盘、系统对话框沿用上次界面的语言；渲染进程加载后会再上报一次
  initMainLocale(preferencesManager.getPreferences().uiLocale);
  // 初始化主题管理器
  themeManager.initialize();  // 初始化新的服务（在 IPC 处理器之前）
  
  // 初始化云端备份管理器
  cloudBackupManager = new CloudBackupManager(dataManagementService);
  
  // 初始化 IPC 处理器（放在服务初始化之后）
  ipcHandlers.initialize();
  
  // 创建主窗口
  const mainWindow = windowManager.createMainWindow();
  attachSystemSessionEndHandler(mainWindow);

  // 本地技能库索引：后台沿用上次索引，每天完整重建一次（当天完成不重复）。
  // 必须在窗口之后触发且不 await：全量扫描 4 万目录可能耗时数分钟，绝不阻塞启动。
  void refreshLocalIndexOnStartup().catch((error) => {
    console.warn('[local-index] 启动后台刷新失败，继续使用上次索引:', error);
  });

  // 配置网络代理：在窗口创建之后再执行，且不阻塞启动。
  // resolveProxy 在某些环境（本地 Clash + Electron 32）会永久挂起，
  // 放在窗口前 await 会导致主进程卡死、窗口永远出不来；这里已有超时保护。
  void (async () => {
    try {
      const userPrefs = preferencesManager.getPreferences();
      const proxyConfig = userPrefs.networkProxy;
      await NetworkProxyManager.initialize(proxyConfig || { mode: 'system' });
    } catch (error) {
      console.error('初始化网络代理配置失败:', error);
    }
  })();

  // 本地 CLI 桥接：若用户已在设置中开启，则随应用启动
  cliBridgeManager.setMainWindow(mainWindow);
  void cliBridgeManager.start();

  // 局域网剪贴板：配置里启用时才真正开端口与轮询剪贴板
  void lanClipboardService.start();
  (powerMonitor as any).on('shutdown', (event: Electron.Event) => {
    // Electron 32 的类型声明缺少事件参数，但 Linux/macOS 运行时支持阻止关机以便限时清理。
    event.preventDefault();
    beginGracefulQuit(3000, '系统即将关机');
  });
  
  // 设置主题管理器的主窗口引用
  themeManager.setMainWindow(mainWindow);
  
  // 初始化快捷键管理器
  const shortcutManager = ShortcutManager.getInstance();
  shortcutManager.setMainWindow(mainWindow);
  await shortcutManager.initialize();
  
  // 创建系统托盘并设置主窗口引用
  trayManager.setMainWindow(mainWindow);
  trayManager.setQuitCallback(() => {
    console.log('从托盘触发退出...');
    isQuitting = true;
    windowManager.setQuitting(true);
    app.quit();
  });
  // 设置显示窗口回调，使用 windowManager 的方法
  trayManager.setShowWindowCallback(() => {
    windowManager.showMainWindow();
  });
  trayManager.createTray();

  /**
   * 重建主窗口：窗口在后台闲置时会被释放（回收渲染进程），再打开时重新拉起来。
   * 托盘、主题、CLI 桥接、快捷键都持有窗口引用，重建后必须逐个指过去。
   */
  const wireMainWindow = (): BrowserWindow => {
    const win = windowManager.createMainWindow({ show: true });
    attachSystemSessionEndHandler(win);
    cliBridgeManager.setMainWindow(win);
    themeManager.setMainWindow(win);
    shortcutManager.setMainWindow(win);
    trayManager.setMainWindow(win);
    win.webContents.once('did-finish-load', () => themeManager.notifyCurrentTheme());
    return win;
  };
  windowManager.setRecreateHandler(wireMainWindow);
  // CLI 请求进来时如果窗口已被后台释放，先把界面叫回来再转发
  cliBridgeManager.setWindowActivator(() => windowManager.showMainWindow());

  // 设置内容安全策略 - 允许 vue-i18n 正常工作
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': ['script-src \'self\' \'unsafe-eval\'']
      }
    })
  })

  // macOS 特有：当点击 dock 图标且没有窗口打开时，重新创建窗口
  // 或者当点击 dock 图标时，显示已存在的窗口
  app.on('activate', function () {
    const mainWindow = windowManager.getMainWindow();
    if (mainWindow) {
      // 如果主窗口存在但被隐藏，则显示它
      windowManager.showMainWindow();
    } else if (BrowserWindow.getAllWindows().length === 0) {
      // 如果没有窗口，则创建新窗口
      const newWindow = windowManager.createMainWindow();
      attachSystemSessionEndHandler(newWindow);
      trayManager.setMainWindow(newWindow);
      themeManager.setMainWindow(newWindow);
      cliBridgeManager.setMainWindow(newWindow);
    }
  });

  // 窗口加载完成后，通知当前主题
  mainWindow.webContents.once('did-finish-load', () => {
    console.log('主窗口加载完成，通知当前主题');
    themeManager.notifyCurrentTheme();
  });
});

// 所有窗口关闭时的处理
app.on('window-all-closed', function () {
  console.log('所有窗口已关闭');
  // 在 Windows 和 Linux 上，如果没有托盘图标，则退出应用
  // 在 macOS 上，通常保持应用运行，除非用户明确选择退出
  if (process.platform !== 'darwin') {
    if (!trayManager.getTray() || isQuitting) {
      console.log('退出应用程序');
      app.quit();
    }
  }
});

// 应用即将退出时的处理
app.on('before-quit', (event) => {
  if (quitFlushCoordinator.isFlushCompleted()) {
    cleanupResources();
    return;
  }

  event.preventDefault();
  beginGracefulQuit(5000, '应用即将退出');
});
