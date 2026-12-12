import { createApp } from 'vue'
import App from './App.vue'
import i18n from './i18n'
import { initDatabase, databaseService, cloudSyncService, automaticBackupService, initializeCliBridgeExecutor } from './lib/services'
import { mysqlSyncScheduler } from './lib/services/mysql-sync-scheduler'
import { applyDocumentLocale, resolveInitialLocale } from './i18n/locale-detection'
import { PlatformDetector } from '@shared/platform'
import { resolveCloudSyncDeviceName } from './lib/utils/device-name'
// 界面字体随包分发，离线也能用；中日韩字形走 global.css 里的系统字体回退
import '@fontsource-variable/inter'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import './assets/scss/index.scss'
import { setupMobileDebug } from './utils/mobile-debug'
import { installWebRuntimeBridge } from './lib/platform/web-runtime-bridge'
import { startUiLocaleSync } from './lib/platform/ui-locale-sync'
import { applyDocumentTheme, getSystemThemePreference, resolveTheme, type ThemeSource } from './theme/runtime'
import { installRendererLogCapture } from './lib/utils/renderer-log-capture'

// 渲染层 warn/error 兜底转发到统一日志，尽早安装以覆盖启动阶段的告警
installRendererLogCapture()

installWebRuntimeBridge()
document.documentElement.classList.toggle('desktop-shell', PlatformDetector.isDesktopShell())
document.documentElement.classList.toggle('mobile-shell', PlatformDetector.isMobileShell())
const isLauncherSurface = new URLSearchParams(window.location.search).get('surface') === 'launcher'
if (isLauncherSurface) {
  document.documentElement.classList.add('xiaoma-guohe-launcher')
  document.body.classList.add('xiaoma-guohe-launcher')
}
// 设置移动端调试
setupMobileDebug()

// 初始化语言设置
function initLocale() {
  const locale = resolveInitialLocale()
  i18n.global.locale.value = locale
  applyDocumentLocale(locale)
  console.log(`应用语言设置: ${locale}`)
}

// 预设初始主题类，避免闪烁
function setInitialTheme() {
  const savedTheme = localStorage.getItem('theme') as ThemeSource | null
  const source = savedTheme && ['system', 'light', 'dark'].includes(savedTheme) ? savedTheme : 'system'
  applyDocumentTheme(
    resolveTheme(source, getSystemThemePreference()),
    PlatformDetector.isMobileShell() ? 'mobile' : 'desktop'
  )
}

// 移除初始加载屏幕（同时隐藏原生 SplashScreen）
async function removeInitialLoading() {
  // 移动端：隐藏 Capacitor 原生启动屏
  if (PlatformDetector.isMobile()) {
    try {
      const { SplashScreen } = await import('@capacitor/splash-screen')
      await SplashScreen.hide({ fadeOutDuration: 300 })
    } catch (e) {
      console.warn('[Main] SplashScreen.hide 失败:', e)
    }
  }

  const loadingElement = document.getElementById('initial-loading')
  if (loadingElement) {
    loadingElement.classList.add('loading-hidden')
    setTimeout(() => {
      if (loadingElement.parentNode) {
        loadingElement.parentNode.removeChild(loadingElement)
      }
    }, 300) // 等待淡出动画完成
  }
}

/**
 * 挂载前的共享初始化：Ionic / 路由仅在移动壳环境注册。
 * 核心路径和容错路径都会调用它，避免两处重复代码。
 */
async function setupMobileShell(app: ReturnType<typeof createApp>): Promise<void> {
  if (PlatformDetector.isMobileShell()) {
    const { setupIonic } = await import('./setup-ionic');
    await setupIonic(app);

    const mobileRouter = await import('./router/mobile');
    app.use(mobileRouter.default);
    await mobileRouter.default.isReady();

    if (PlatformDetector.isMobile()) {
      // 激活 Capacitor 返回键桥接
      const { App: CapApp } = await import('@capacitor/app');
      CapApp.addListener('backButton', () => { /* 由 Ionic 事件系统统一处理 */ });
    }
  }
}

/**
 * 挂载后的非核心初始化。每一项都用独立的 try/catch 隔离：
 * 云同步、自动备份、CLI 桥接、生命周期监听等任一项失败，都不能阻断界面，
 * 更不能冒泡到外层的核心 catch 触发二次挂载（会导致 Vue 重复挂载崩溃、卡加载屏）。
 */
async function startBackgroundServices(): Promise<void> {
  try {
    await cloudSyncService.startAutoSyncFromSettings({
      platform: PlatformDetector.getPlatform(),
      // 写进云端的设备名：桌面端用主机名，其他平台用「iPhone 上的 小马过河Ai-ToolBox」这类名字，不再是整串 User-Agent (#489)
      deviceName: await resolveCloudSyncDeviceName(),
      startupDelayMs: PlatformDetector.isMobile() ? 0 : undefined
    });
  } catch (error) {
    console.warn('[Main] 云同步自启动失败（不影响应用使用）:', error);
  }

  try {
    await automaticBackupService.startFromSettings();
  } catch (error) {
    // 典型场景：备份目录变成了无效盘符 / 不可写（EPERM）。降级为「自动备份未启动」，
    // 用户仍可在设置页重新选择目录后再开启，绝不能因此卡住整个界面。
    console.warn('[Main] 自动备份自启动失败（不影响应用使用）:', error);
  }

  // 设置同步调度：与自动备份共用同一组开关与间隔设置，失败只记录不影响其它服务
  try {
    const { createSettingsSyncScheduler } = await import('@renderer/lib/services/settings-sync-scheduler');
    const { AppSettingsService } = await import('@renderer/lib/services/app-settings.service');
    await createSettingsSyncScheduler(AppSettingsService.getInstance()).start();
  } catch (error) {
    console.warn('[Main] 设置同步自动调度启动失败（不影响应用使用）:', error);
  }

  // MySQL 同步：只有桌面端能连库，且必须先保存过配置并启用
  if (PlatformDetector.isElectron()) {
    try {
      await mysqlSyncScheduler.start();
    } catch (error) {
      console.warn('[Main] MySQL 同步自启动失败（不影响应用使用）:', error);
    }
  }

  if (PlatformDetector.isElectron()) {
    try {
      initializeCliBridgeExecutor();
    } catch (error) {
      console.warn('[Main] CLI 桥接初始化失败（不影响应用使用）:', error);
    }
  }

  if (PlatformDetector.isElectron() && window.electronAPI.lifecycle) {
    try {
      window.electronAPI.lifecycle.onFlushRequested(({ timeoutMs }) => {
        const backupFlush = automaticBackupService.flushPendingBackup({ reason: 'shutdown', timeoutMs });
        const syncFlush = cloudSyncService.flushPendingSync({ reason: 'shutdown', timeoutMs });
        return Promise.allSettled([backupFlush, syncFlush]);
      });
    } catch (error) {
      console.warn('[Main] 生命周期刷新监听注册失败（不影响应用使用）:', error);
    }
  }

  if (!PlatformDetector.isMobile()) {
    try {
      window.addEventListener('blur', () => {
        void automaticBackupService.flushPendingBackup({ reason: 'blur', timeoutMs: 1500 });
      });
      window.addEventListener('pagehide', () => {
        void automaticBackupService.flushPendingBackup({ reason: 'background', timeoutMs: 1500 });
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          void automaticBackupService.flushPendingBackup({ reason: 'background', timeoutMs: 1500 });
        }
      });
    } catch (error) {
      console.warn('[Main] 后台刷新事件注册失败（不影响应用使用）:', error);
    }
  }

  if (PlatformDetector.isMobile()) {
    try {
      const { App: CapApp } = await import('@capacitor/app');
      CapApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) {
          cloudSyncService.scheduleSync('resume', { delayMs: 0 });
        } else {
          const backupFlush = automaticBackupService.flushPendingBackup({ reason: 'background', timeoutMs: 3000 });
          const syncFlush = cloudSyncService.flushPendingSync({ reason: 'background', timeoutMs: 3000 });
          void Promise.allSettled([backupFlush, syncFlush]);
        }
      });
    } catch (error) {
      console.warn('[Main] 移动端状态监听注册失败（不影响应用使用）:', error);
    }
  }
}

// 初始化数据库，然后启动应用
async function startApp() {
  let app: ReturnType<typeof createApp> | null = null;
  try {
    // 立即设置初始主题和语言
    setInitialTheme()
    initLocale()
    if (!isLauncherSurface) startUiLocaleSync()

    await initDatabase();
    console.log('IndexedDB initialized successfully');

    // 将数据库服务暴露到 window 对象上，供主进程访问
    (window as any).databaseAPI = {
      databaseServiceManager: databaseService,

      // 数据导出方法
      exportAllData: async () => {
        return await databaseService.exportAllData();
      },

      exportAllDataForBackup: async () => {
        return await databaseService.exportAllDataForBackup();
      },

      // 数据导入方法
      importData: async (data: any) => {
        return await databaseService.importData(data);
      },

      // 数据导入对象方法（主进程调用）
      importDataObject: async (data: any) => {
        return await databaseService.importData(data);
      },

      // 同步数据导入方法（用于WebDAV同步）
      syncImportDataObject: async (data: any) => {
        return await databaseService.syncImportData(data);
      },

      // 数据备份方法
      backupData: async () => {
        return await databaseService.backupData();
      },

      // 数据恢复方法
      restoreData: async (backupData: any) => {
        return await databaseService.restoreData(backupData);
      },

      // 数据完全替换方法（options.scope 可只替换选中的业务组）
      replaceAllData: async (backupData: any, options?: any) => {
        return await databaseService.replaceAllData(backupData, options);
      },

      // 健康检查方法
      getHealthStatus: async () => {
        return await databaseService.getHealthStatus();
      },

      // 获取统计信息
      getStats: async () => {
        try {
          const result = await databaseService.getDataStatistics();
          if (result.success) {
            return {
              success: true,
              stats: result.data
            };
          } else {
            return {
              success: false,
              error: result.error || '获取数据统计失败'
            };
          }
        } catch (error) {
          return {
            success: false,
            error: error instanceof Error ? error.message : '未知错误'
          };
        }
      }
    };
    console.log('数据库服务已暴露到 window.databaseAPI');

    // 全新环境先铺一份示例数据，用户装上打开就有东西可看（懒加载，不拖慢首屏解析）
    if (!isLauncherSurface) {
      try {
        const { seedDemoDataOnFirstRun } = await import('./lib/services/demo-data.service');
        if (await seedDemoDataOnFirstRun()) console.log('[demo] 首次启动已导入示例数据');
      } catch (error) {
        console.warn('[demo] 首次启动导入示例数据失败（不影响使用）:', error);
      }
    }

    app = createApp(App);
    app.use(i18n);
    await setupMobileShell(app);
    app.mount('#app');
  } catch (error) {
    console.error('Failed to initialize database:', error);
    // 兜底：仅在「尚未成功挂载」时才创建并挂载应用。
    // 若 app 已挂载（典型：挂载后的异步初始化失败冒泡到这里），再次 mount 会触发
    // Vue「There is already an app instance mounted」并在 unmount 时崩溃，卡在加载屏。
    if (!app) {
      const fallbackApp = createApp(App);
      fallbackApp.use(i18n);
      await setupMobileShell(fallbackApp);
      fallbackApp.mount('#app');
      app = fallbackApp;
    }
  }

  // 关键：挂载一完成就撤掉加载屏。
  // 之前这里先 await 后台服务（云同步要联网、自动备份要读盘），
  // 网络慢或备份盘不可用时加载屏会一直停在「正在启动」，看起来像卡死。
  removeInitialLoading();

  // 后台服务放到加载屏之后执行，且不阻塞界面：
  // 云同步 / 自动备份 / CLI 桥接任何一项慢或失败都不影响使用。
  if (!isLauncherSurface) {
    void startBackgroundServices().catch((error) => {
      console.warn('[Main] 后台服务初始化异常（不影响界面使用）:', error);
    });
  }
}

startApp();
