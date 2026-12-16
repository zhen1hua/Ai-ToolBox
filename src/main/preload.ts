import {contextBridge, ipcRenderer} from 'electron';

// 快捷键API
const shortcutsAPI = {
  getState: () => ipcRenderer.invoke('shortcuts:get-state'),
  validate: (accelerator: string, excludeId?: string) => ipcRenderer.invoke('shortcuts:validate', accelerator, excludeId),
  updateCommand: (commandId: string, patch: any) => ipcRenderer.invoke('shortcuts:update-command', commandId, patch),
  upsertPromptBinding: (binding: any) => ipcRenderer.invoke('shortcuts:upsert-prompt-binding', binding),
  removePromptBinding: (id: string) => ipcRenderer.invoke('shortcuts:remove-prompt-binding', id),
  resolveLegacyBinding: (id: string, promptUUID: string) => ipcRenderer.invoke('shortcuts:resolve-legacy-binding', id, promptUUID),
  markInvalidTarget: (id: string) => ipcRenderer.invoke('shortcuts:mark-invalid-target', id),
  launcherReady: () => ipcRenderer.send('shortcuts:launcher-ready'),
  showLauncher: () => ipcRenderer.invoke('shortcuts:show-launcher'),
  openLauncher: () => ipcRenderer.invoke('shortcuts:open-launcher'),
  hideLauncher: () => ipcRenderer.invoke('shortcuts:hide-launcher'),
  executeText: (request: any) => ipcRenderer.invoke('shortcuts:execute-text', request),
  navigateMain: (target: string, promptUUID?: string) => ipcRenderer.invoke('shortcuts:navigate-main', target, promptUUID),
  requestPastePermission: () => ipcRenderer.invoke('shortcuts:request-paste-permission'),
  onLauncherInvocation: (callback: (invocation: any) => void) => {
    const listener = (_: Electron.IpcRendererEvent, invocation: any) => callback(invocation);
    ipcRenderer.on('shortcut:launcher-invocation', listener);
    return () => ipcRenderer.removeListener('shortcut:launcher-invocation', listener);
  },
  onNavigateMain: (callback: (payload: any) => void) => {
    const listener = (_: Electron.IpcRendererEvent, payload: any) => callback(payload);
    ipcRenderer.on('shortcut:navigate-main', listener);
    return () => ipcRenderer.removeListener('shortcut:navigate-main', listener);
  },
  // 注册默认快捷键
  registerDefaults: () => ipcRenderer.invoke('shortcuts:register-defaults'),
  
  // 重新注册快捷键
  reregister: () => ipcRenderer.invoke('shortcuts:reregister'),
  
  // 临时禁用快捷键
  temporarilyDisable: () => ipcRenderer.invoke('shortcuts:temporarily-disable'),
  
  // 恢复快捷键
  restore: () => ipcRenderer.invoke('shortcuts:restore'),
  
  // 检查快捷键是否已注册
  isRegistered: (accelerator: string) => ipcRenderer.invoke('shortcuts:is-registered', accelerator),
  
  // 检查快捷键是否可用
  isAvailable: (accelerator: string) => ipcRenderer.invoke('shortcuts:is-available', accelerator),
  
  // 获取已注册的快捷键列表
  getRegistered: () => ipcRenderer.invoke('shortcuts:get-registered'),
  
  // 检查权限并尝试注册快捷键
  checkPermissions: () => ipcRenderer.invoke('shortcuts:check-permissions'),
  
  // 监听快捷键事件
  onInsertData: (callback: (promptId?: number) => void) => {
    ipcRenderer.on('shortcut:insert-data', (_, promptId?: number) => callback(promptId));
    return () => ipcRenderer.removeAllListeners('shortcut:insert-data');
  },
  
  // 监听提示词触发器事件
  onTriggerPrompt: (callback: (promptId: number) => void) => {
    ipcRenderer.on('shortcut:trigger-prompt', (_, promptId: number) => callback(promptId));
    return () => ipcRenderer.removeAllListeners('shortcut:trigger-prompt');
  }
};

contextBridge.exposeInMainWorld('electronAPI', {
  invoke: (channel: string, ...args: any[]) => ipcRenderer.invoke(channel, ...args),
  sendMessage: (message: string) => ipcRenderer.send('message', message),
  
  // 用户偏好设置
  preferences: {
    get: () => ipcRenderer.invoke('get-user-preferences'),
    set: (prefs: any) => ipcRenderer.invoke('set-user-preferences', prefs),
    reset: () => ipcRenderer.invoke('reset-user-preferences'),
    setUiLocale: (locale: string) => ipcRenderer.invoke('preferences:set-ui-locale', locale),
  },

  // 窗口管理
  window: {
    show: () => ipcRenderer.invoke('show-window'),
    hideToTray: () => ipcRenderer.invoke('hide-to-tray'),
    getSize: () => ipcRenderer.invoke('get-window-size'),
    getContentSize: () => ipcRenderer.invoke('get-content-size'),
  },

  lifecycle: {
    onFlushRequested: (callback: (options: { reason: string; timeoutMs: number }) => Promise<any>) => {
      const listener = async (_event: Electron.IpcRendererEvent, request: { id: string; reason: string; timeoutMs: number }) => {
        try {
          const result = await callback({ reason: request.reason, timeoutMs: request.timeoutMs });
          ipcRenderer.send('cloud-sync:flush-response', { id: request.id, result });
        } catch (error) {
          ipcRenderer.send('cloud-sync:flush-response', {
            id: request.id,
            result: { success: false, skipped: false, timedOut: false, error: error instanceof Error ? error.message : String(error) }
          });
        }
      };
      ipcRenderer.on('cloud-sync:flush-request', listener);
      return () => ipcRenderer.removeListener('cloud-sync:flush-request', listener);
    }
  },

  // 主题管理
  theme: {
    getCurrent: () => ipcRenderer.invoke('theme:get-current'),
    getInfo: () => ipcRenderer.invoke('theme:get-info'),
    setSource: (source: 'system' | 'light' | 'dark') => ipcRenderer.invoke('theme:set-source', source),
    isDark: () => ipcRenderer.invoke('theme:is-dark'),
    onThemeChanged: (callback: (data: any) => void) => {
      const listener = (_: any, data: any) => callback(data);
      ipcRenderer.on('theme-changed', listener);
      // 返回移除监听器的函数
      return () => ipcRenderer.removeListener('theme-changed', listener);
    }
  },
  // AI 服务管理
  ai: {
    getConfigs: () => ipcRenderer.invoke('ai:get-configs'),
    getEnabledConfigs: () => ipcRenderer.invoke('ai:get-enabled-configs'),
    addConfig: (config: any) => ipcRenderer.invoke('ai:add-config', config),
    updateConfig: (id: string, config: any) => ipcRenderer.invoke('ai:update-config', id, config),
    removeConfig: (id: string) => ipcRenderer.invoke('ai:remove-config', id),
    testConfig: (config: any) => ipcRenderer.invoke('ai:test-config', config),
    testModel: (config: any, model: string, prompt?: string) => ipcRenderer.invoke('ai:test-model', config, model, prompt),
    getModels: (config: any) => ipcRenderer.invoke('ai:get-models', config),
    generatePrompt: (request: any, config: any) => ipcRenderer.invoke('ai:generate-prompt', request, config),
    generatePromptStream: (request: any, config: any, onProgress: (charCount: number, partialContent?: string) => boolean) => {
      // 每个流式请求带自己的 id：进度事件是全局频道，并发时（标题翻译 + 正文翻译）
      // 不过滤就会把别人的片段当自己的内容显示出来
      const requestId = `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      // 监听流式进度，接收字符数和部分内容
      const progressListener = (_: any, charCount: number, partialContent?: string, id?: string) => {
        if (id && id !== requestId) return;
        const shouldContinue = onProgress(charCount, partialContent);
        // 如果前端返回false，表示要停止生成
        if (shouldContinue === false) {
          console.log('前端请求停止生成，调用停止API');
          ipcRenderer.invoke('ai:stop-generation').catch(console.error);
        }
      };
      ipcRenderer.on('ai:stream-progress', progressListener);
      
      // 调用流式生成
      const promise = ipcRenderer.invoke('ai:generate-prompt-stream', request, config, requestId);
      
      // 清理监听器
      promise.finally(() => {
        ipcRenderer.removeListener('ai:stream-progress', progressListener);
      });
      
      return promise;
    },
    intelligentTest: (config: any, prompt?: string) => ipcRenderer.invoke('ai:intelligent-test', config, prompt),
    stopGeneration: () => ipcRenderer.invoke('ai:stop-generation'),
    debugPrompt: (prompt: string, config: any) => ipcRenderer.invoke('ai:debug-prompt', prompt, config),
  },

  // 快捷键管理
  shortcuts: shortcutsAPI,
  // 本地 CLI 桥接
  cliBridge: {
    getStatus: () => ipcRenderer.invoke('cli-bridge:get-status'),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('cli-bridge:set-enabled', enabled),
    onInvokeRequest: (callback: (request: { id: string; action: string; params?: any }) => void) => {
      const listener = (_: Electron.IpcRendererEvent, request: any) => callback(request);
      ipcRenderer.on('cli-bridge:invoke-request', listener);
      return () => ipcRenderer.removeListener('cli-bridge:invoke-request', listener);
    },
    sendInvokeResponse: (response: { id: string; ok: boolean; result?: any; error?: { message: string; code?: string } }) => {
      ipcRenderer.send('cli-bridge:invoke-response', response);
    },
  },
  // 数据管理
  data: {
    selectImportFile: (format: string) => ipcRenderer.invoke('data:select-import-file', { format }),
    selectExportPath: (defaultName: string) => ipcRenderer.invoke('data:select-export-path', { defaultName }),
    writeFile: (filePath: string, content: string) => ipcRenderer.invoke('data:write-file', { filePath, content }),
    readFile: (filePath: string) => ipcRenderer.invoke('data:read-file', { filePath }),
    selectBackupDirectory: () => ipcRenderer.invoke('data:select-backup-directory'),
    checkBackupDirectory: (dirPath: string) => ipcRenderer.invoke('data:check-backup-directory', { dirPath }),
    getLegacyBackupCount: () => ipcRenderer.invoke('data:get-legacy-backup-count'),
    migrateLegacyBackups: (targetDir: string) => ipcRenderer.invoke('data:migrate-legacy-backups', { targetDir }),
    getBackupPasswordStatus: () => ipcRenderer.invoke('data:backup-password-status'),
    getBackupPassword: () => ipcRenderer.invoke('data:backup-password-get'),
    setBackupPassword: (password: string) => ipcRenderer.invoke('data:backup-password-set', { password }),
    clearBackupPassword: () => ipcRenderer.invoke('data:backup-password-clear'),
  },
  // 文件操作
  fs: {
    readFile: (filePath: string) => ipcRenderer.invoke('fs:read-file', { filePath }),
    writeFile: (filePath: string, content: string) => ipcRenderer.invoke('fs:write-file', { filePath, content }),
    ensureDir: (dirPath: string) => ipcRenderer.invoke('fs:ensure-dir', { dirPath }),
    stat: (filePath: string) => ipcRenderer.invoke('fs:stat', { filePath }),
    readdir: (dirPath: string) => ipcRenderer.invoke('fs:readdir', { dirPath }),
    unlink: (filePath: string) => ipcRenderer.invoke('fs:unlink', { filePath }),
  },
  // 规范文件同步（三方合并）
  specSync: {
    merge: (base: string, origin: string, target: string) =>
      ipcRenderer.invoke('spec:merge', { base, origin, target }),
    parseConflicts: (text: string) => ipcRenderer.invoke('spec:parseConflicts', { text }),
    resolveConflicts: (text: string, decisions: { index: number; choice: string }[]) =>
      ipcRenderer.invoke('spec:resolveConflicts', { text, decisions }),
    readWithHash: (filePath: string) => ipcRenderer.invoke('spec:readWithHash', { filePath }),
    hash: (content: string) => ipcRenderer.invoke('spec:hash', { content }),
    atomicWrite: (filePath: string, content: string) =>
      ipcRenderer.invoke('spec:atomicWrite', { filePath, content }),
    backup: (linkId: string, filePath: string) =>
      ipcRenderer.invoke('spec:backup', { linkId, filePath }),
    listBackups: (linkId: string) => ipcRenderer.invoke('spec:listBackups', { linkId }),
    restore: (backupPath: string, targetPath: string) =>
      ipcRenderer.invoke('spec:restore', { backupPath, targetPath }),
    probePath: (filePath: string) => ipcRenderer.invoke('spec:probePath', { filePath }),
    selectFile: () => ipcRenderer.invoke('spec:selectFile'),
    selectDirectory: () => ipcRenderer.invoke('spec:selectDirectory'),
  },
  // 密钥存储（值不落渲染进程缓存，只在用户主动查看时通过 reveal 获取）
  vault: {
    status: () => ipcRenderer.invoke('vault:status'),
    snapshot: () => ipcRenderer.invoke('vault:snapshot'),
    catalog: () => ipcRenderer.invoke('vault:catalog'),
    addSecret: (input: any) => ipcRenderer.invoke('vault:secret:add', input),
    updateSecret: (id: string, patch: any) => ipcRenderer.invoke('vault:secret:update', id, patch),
    revealSecret: (id: string) => ipcRenderer.invoke('vault:secret:reveal', id),
    deleteSecret: (id: string) => ipcRenderer.invoke('vault:secret:delete', id),
    clearAllSecrets: () => ipcRenderer.invoke('vault:secret:clear-all'),
    markSecretCopied: (id: string) => ipcRenderer.invoke('vault:secret:mark-copied', id),
    exportSyncPackage: () => ipcRenderer.invoke('vault:sync:export-package'),
    importSyncPackage: (pkg: any) => ipcRenderer.invoke('vault:sync:import-package', pkg),
    probeSecret: (id: string) => ipcRenderer.invoke('vault:secret:probe', id),
    addCategory: (name: string) => ipcRenderer.invoke('vault:category:add', name),
    updateCategory: (id: string, patch: any) => ipcRenderer.invoke('vault:category:update', id, patch),
    deleteCategory: (id: string) => ipcRenderer.invoke('vault:category:delete', id),
    addSource: (input: any) => ipcRenderer.invoke('vault:source:add', input),
    updateSource: (id: string, patch: any) => ipcRenderer.invoke('vault:source:update', id, patch),
    deleteSource: (id: string) => ipcRenderer.invoke('vault:source:delete', id),
    getClipboardWatchEnabled: () => ipcRenderer.invoke('vault:clipboard:get-enabled'),
    setClipboardWatchEnabled: (enabled: boolean) => ipcRenderer.invoke('vault:clipboard:set-enabled', enabled),
    getClipboardModalAlwaysOnTop: () => ipcRenderer.invoke('vault:clipboard:get-always-on-top'),
    setClipboardModalAlwaysOnTop: (enabled: boolean) => ipcRenderer.invoke('vault:clipboard:set-always-on-top', enabled),
    getClipboardModalOnTopMs: () => ipcRenderer.invoke('vault:clipboard:get-on-top-ms'),
    setClipboardModalOnTopMs: (ms: number) => ipcRenderer.invoke('vault:clipboard:set-on-top-ms', ms),
    setClipboardModalVisible: (visible: boolean) => ipcRenderer.send('vault:clipboard:modal-visible', visible),
    peekClipboardCandidate: () => ipcRenderer.invoke('vault:clipboard-candidate:peek'),
    onClipboardCandidate: (callback: (candidate: any) => void) => {
      const listener = (_event: any, candidate: any) => callback(candidate)
      ipcRenderer.on('vault:clipboard-candidate', listener)
      return () => ipcRenderer.removeListener('vault:clipboard-candidate', listener)
    },
    getCalibrationSamples: (sourceId: string) => ipcRenderer.invoke('vault:calibration:samples', sourceId),
    applyCalibration: (input: any) => ipcRenderer.invoke('vault:calibration:apply', input),
  },
  // 应用锁（本地密码）
  appLock: {
    status: () => ipcRenderer.invoke('app-lock:status'),
    setup: (password: string) => ipcRenderer.invoke('app-lock:setup', password),
    unlock: (password: string) => ipcRenderer.invoke('app-lock:unlock', password),
    lock: () => ipcRenderer.invoke('app-lock:lock'),
    setUnlockDuration: (minutes: number) => ipcRenderer.invoke('app-lock:set-unlock-duration', minutes),
    changePassword: (oldPassword: string, newPassword: string) => ipcRenderer.invoke('app-lock:change-password', oldPassword, newPassword),
    recover: (recoveryCode: string, newPassword: string) => ipcRenderer.invoke('app-lock:recover', recoveryCode, newPassword),
    regenerateRecovery: (password: string) => ipcRenderer.invoke('app-lock:regenerate-recovery', password),
    disable: (password: string) => ipcRenderer.invoke('app-lock:disable', password),
    reset: (confirmText: string) => ipcRenderer.invoke('app-lock:reset', confirmText),
    onLocked: (callback: (status: any) => void) => {
      const listener = (_event: any, status: any) => callback(status)
      ipcRenderer.on('app-lock:locked', listener)
      return () => ipcRenderer.removeListener('app-lock:locked', listener)
    },
  },
  // 云端备份功能
  cloud: {
    checkICloudAvailability: () => ipcRenderer.invoke('cloud:check-icloud-availability'),
    getStorageConfigs: () => ipcRenderer.invoke('cloud:get-storage-configs'),
    addStorageConfig: (config: any) => ipcRenderer.invoke('cloud:add-storage-config', config),
    updateStorageConfig: (id: string, config: any) => ipcRenderer.invoke('cloud:update-storage-config', id, config),
    deleteStorageConfig: (id: string) => ipcRenderer.invoke('cloud:delete-storage-config', id),
    testStorageConnection: (config: any) => ipcRenderer.invoke('cloud:test-storage-connection', config),
    getBackupList: (storageId: string) => ipcRenderer.invoke('cloud:get-backup-list', storageId),
    createBackup: (storageId: string, options?: any) => ipcRenderer.invoke('cloud:create-backup', storageId, options),
    restoreBackup: (storageId: string, backupId: string) => ipcRenderer.invoke('cloud:restore-backup', storageId, backupId),
    deleteBackup: (storageId: string, backup: any) => ipcRenderer.invoke('cloud:delete-backup', storageId, backup),
    getSyncManifest: (storageId: string) => ipcRenderer.invoke('cloud:get-sync-manifest', storageId),
    saveSyncManifest: (storageId: string, manifest: any, options?: any) =>
      ipcRenderer.invoke('cloud:save-sync-manifest', storageId, manifest, options),
    listSyncSnapshots: (storageId: string) => ipcRenderer.invoke('cloud:list-sync-snapshots', storageId),
    readSyncSnapshot: (storageId: string, snapshot: any) =>
      ipcRenderer.invoke('cloud:read-sync-snapshot', storageId, snapshot),
    saveSyncSnapshot: (storageId: string, snapshot: any) =>
      ipcRenderer.invoke('cloud:save-sync-snapshot', storageId, snapshot),
    deleteSyncSnapshot: (storageId: string, snapshot: any) =>
      ipcRenderer.invoke('cloud:delete-sync-snapshot', storageId, snapshot),
    readCloudSyncV2Object: (storageId: string, path: string) =>
      ipcRenderer.invoke('cloud:read-sync-v2-object', storageId, path),
    writeCloudSyncV2Object: (storageId: string, path: string, data: Uint8Array, options?: any) =>
      ipcRenderer.invoke('cloud:write-sync-v2-object', storageId, path, data, options),
    listCloudSyncV2Objects: (storageId: string, prefix: string) =>
      ipcRenderer.invoke('cloud:list-sync-v2-objects', storageId, prefix),
    deleteCloudSyncV2Object: (storageId: string, path: string) =>
      ipcRenderer.invoke('cloud:delete-sync-v2-object', storageId, path),
  },
  // MySQL 同步通道（连接信息存主进程，密码不回传渲染层）
  mysqlSync: {
    getConfig: () => ipcRenderer.invoke('mysql-sync:get-config'),
    // 设置同步专用：含明文密码，仅供采集后立即加密上传
    getConfigForSync: () => ipcRenderer.invoke('mysql-sync:get-config-for-sync'),
    saveConfig: (config: any) => ipcRenderer.invoke('mysql-sync:save-config', config),
    testConnection: (config: any) => ipcRenderer.invoke('mysql-sync:test-connection', config),
    listDatabases: (config: any) => ipcRenderer.invoke('mysql-sync:list-databases', config),
    ensureSchema: (config: any) => ipcRenderer.invoke('mysql-sync:ensure-schema', config),
    pull: (request: any) => ipcRenderer.invoke('mysql-sync:pull', request),
    push: (request: any) => ipcRenderer.invoke('mysql-sync:push', request),
    clearConfig: () => ipcRenderer.invoke('mysql-sync:clear-config'),
    publishAgentSnapshot: (row: any) => ipcRenderer.invoke('mysql-sync:publish-agent-snapshot', row),
    listAgentSnapshots: (excludeDeviceIds: string[]) =>
      ipcRenderer.invoke('mysql-sync:list-agent-snapshots', { excludeDeviceIds }),
  },
  // 局域网剪贴板共享（端口、配对、写剪贴板都在主进程）
  lanClipboard: {
    getStatus: () => ipcRenderer.invoke('lan-clipboard:get-status'),
    getConfig: () => ipcRenderer.invoke('lan-clipboard:get-config'),
    updateConfig: (patch: any) => ipcRenderer.invoke('lan-clipboard:update-config', patch),
    pair: (deviceId: string) => ipcRenderer.invoke('lan-clipboard:pair', deviceId),
    confirmPair: (deviceId: string) => ipcRenderer.invoke('lan-clipboard:confirm-pair', deviceId),
    /** 名录里推荐的设备：一键免码绑定（走担保票据，不输 6 位码）。 */
    pairDirectory: (deviceId: string) => ipcRenderer.invoke('lan-clipboard:pair-directory', deviceId),
    cancelPair: (deviceId: string) => ipcRenderer.invoke('lan-clipboard:cancel-pair', deviceId),
    unpair: (deviceId: string) => ipcRenderer.invoke('lan-clipboard:unpair', deviceId),
    sendCurrent: () => ipcRenderer.invoke('lan-clipboard:send-current'),
    copyHistory: (id: number) => ipcRenderer.invoke('lan-clipboard:copy-history', id),
    clearHistory: () => ipcRenderer.invoke('lan-clipboard:clear-history'),
    connectManual: (address: string, port?: number) =>
      ipcRenderer.invoke('lan-clipboard:connect-manual', address, port),
    getWebInfo: () => ipcRenderer.invoke('lan-clipboard:web-info'),
    /** 广播已加密的设置快照给所有已配对设备 */
    sendSettingsSync: (contentBase64: string) => ipcRenderer.invoke('lan-clipboard:send-settings-sync', contentBase64),
    /** 收到对端设置快照（payload 为 base64 加密字节），交给设置同步服务处理 */
    onSettingsSync: (callback: (payloadBase64: string, sourceDeviceId: string) => void) => {
      const listener = (_: Electron.IpcRendererEvent, data: { payloadBase64: string; sourceDeviceId: string }) =>
        callback(data.payloadBase64, data.sourceDeviceId);
      ipcRenderer.on('lan-clipboard:settings-sync', listener);
      return () => ipcRenderer.removeListener('lan-clipboard:settings-sync', listener);
    },
    onStatus: (callback: (status: any) => void) => {
      const listener = (_: Electron.IpcRendererEvent, status: any) => callback(status);
      ipcRenderer.on('lan-clipboard:status', listener);
      return () => ipcRenderer.removeListener('lan-clipboard:status', listener);
    },
    onPasteRequest: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('lan-clipboard:paste-request', listener);
      return () => ipcRenderer.removeListener('lan-clipboard:paste-request', listener);
    },
  },
  // 项目 git 备份（扫描、备份、版本时间线、diff）
  projectBackup: {
    getOverview: () => ipcRenderer.invoke('project-backup:get-overview'),
    scan: (watchDirs?: string[]) => ipcRenderer.invoke('project-backup:scan', watchDirs),
    setBackupRoot: (root: string) => ipcRenderer.invoke('project-backup:set-backup-root', root),
    setWatchDirs: (dirs: string[]) => ipcRenderer.invoke('project-backup:set-watch-dirs', dirs),
    setSchedule: (schedule: any) => ipcRenderer.invoke('project-backup:set-schedule', schedule),
    addProject: (projectPath: string) => ipcRenderer.invoke('project-backup:add-project', projectPath),
    removeProject: (projectPath: string) => ipcRenderer.invoke('project-backup:remove-project', projectPath),
    setEnabled: (projectPath: string, enabled: boolean) =>
      ipcRenderer.invoke('project-backup:set-enabled', projectPath, enabled),
    setCustomRules: (projectPath: string, rulesText: string) =>
      ipcRenderer.invoke('project-backup:set-custom-rules', projectPath, rulesText),
    setTargets: (projectPath: string, targets: { local: boolean; github: boolean }) =>
      ipcRenderer.invoke('project-backup:set-targets', projectPath, targets),
    renameProject: (projectPath: string, name: string) =>
      ipcRenderer.invoke('project-backup:rename-project', projectPath, name),
    renameMany: (items: { path: string; name: string }[]) =>
      ipcRenderer.invoke('project-backup:rename-many', items),
    prepareBatch: (projectPaths: string[], targets: { local: boolean; github: boolean }) =>
      ipcRenderer.invoke('project-backup:prepare-batch', projectPaths, targets),
    setGithubToken: (token: string) => ipcRenderer.invoke('project-backup:set-github-token', token),
    testGithub: () => ipcRenderer.invoke('project-backup:test-github'),
    precheck: (projectPath: string) => ipcRenderer.invoke('project-backup:precheck', projectPath),
    bindRepo: (projectPath: string, fullName: string) =>
      ipcRenderer.invoke('project-backup:bind-repo', projectPath, fullName),
    backupMany: (projectPaths: string[]) => ipcRenderer.invoke('project-backup:backup-many', projectPaths),
    backupNow: (projectPath: string, message?: string) =>
      ipcRenderer.invoke('project-backup:backup-now', projectPath, message),
    listVersions: (projectPath: string, depth?: number) =>
      ipcRenderer.invoke('project-backup:list-versions', projectPath, depth),
    diffVersions: (projectPath: string, from: string, to: string) =>
      ipcRenderer.invoke('project-backup:diff-versions', projectPath, from, to),
    diffFile: (projectPath: string, from: string, to: string, filepath: string) =>
      ipcRenderer.invoke('project-backup:diff-file', projectPath, from, to, filepath),
    checkRemote: (projectPaths?: string[], force?: boolean) =>
      ipcRenderer.invoke('project-backup:check-remote', projectPaths, force),
    checkLocal: (projectPaths?: string[], force?: boolean) =>
      ipcRenderer.invoke('project-backup:check-local', projectPaths, force),
    previewChanges: (projectPath: string) =>
      ipcRenderer.invoke('project-backup:preview-changes', projectPath),
    setRemote: (projectPath: string, url: string, token?: string) =>
      ipcRenderer.invoke('project-backup:set-remote', projectPath, url, token),
    setAiEnabled: (enabled: boolean) =>
      ipcRenderer.invoke('project-backup:set-ai-enabled', enabled),
    onAutoBackup: (callback: (event: { projectPath: string; projectName: string; ok: boolean; detail: string }) => void) => {
      const listener = (_: any, event: any) => callback(event);
      ipcRenderer.on('project-backup:auto-backup', listener);
      return () => ipcRenderer.removeListener('project-backup:auto-backup', listener);
    },
  },
  // 应用信息和更新
  app: {
    isMacAppStore: process.mas === true,
    getVersion: () => ipcRenderer.invoke('app:get-version'),
    getDeviceName: () => ipcRenderer.invoke('app:get-device-name'),
    getPath: (name: string) => ipcRenderer.invoke('app:get-path', name),
    openDownloadPage: (url: string) => ipcRenderer.invoke('app:open-download-page', url),
    checkUpdate: () => ipcRenderer.invoke('app:check-update'),
    downloadUpdate: () => ipcRenderer.invoke('app:update-download'),
    cancelUpdate: () => ipcRenderer.invoke('app:update-cancel'),
    installUpdate: () => ipcRenderer.invoke('app:update-install'),
    getUpdateState: () => ipcRenderer.invoke('app:update-state'),
    onUpdateProgress: (callback: (progress: any) => void) => {
      const listener = (_: Electron.IpcRendererEvent, progress: any) => callback(progress);
      ipcRenderer.on('app:update-progress', listener);
      return () => ipcRenderer.removeListener('app:update-progress', listener);
    },
    getDismissedVersion: () => ipcRenderer.invoke('app:get-dismissed-version'),
    dismissUpdate: (version: string) => ipcRenderer.invoke('app:dismiss-update', version),
    getUninstallPreference: () => ipcRenderer.invoke('app:get-uninstall-preference'),
    setUninstallPreference: (enabled: boolean) => ipcRenderer.invoke('app:set-uninstall-preference', enabled),
    logImportError: (payload: { phase: string; message: string; stack?: string; file?: string }) =>
      ipcRenderer.invoke('app:log-import-error', payload),
    /** 一键复制诊断日志：返回本机最近 7 天、已脱敏的日志文本 */
    collectDiagnosticLogs: () => ipcRenderer.invoke('app:collect-diagnostic-logs'),
    /** 清理超过 7 天的诊断日志，返回删除的文件数 */
    clearDiagnosticLogs: () => ipcRenderer.invoke('app:clear-diagnostic-logs'),
    /** 在系统文件管理器里打开日志目录 */
    openLogsDir: () => ipcRenderer.invoke('app:open-logs-dir'),
    /** 渲染层把 console.* 转发到主进程统一日志（fire-and-forget，不阻塞界面） */
    logDiagnostic: (level: string, scope: string, args: unknown[]) =>
      ipcRenderer.send('app:log-diagnostic', { level, scope, args }),
    /** 打开设置页时取最近一段日志，给流水框打底 */
    getRecentDiagnosticLogs: (limit?: number) =>
      ipcRenderer.invoke('app:get-recent-diagnostic-logs', limit),
    /** 订阅实时日志，返回取消订阅函数 */
    onDiagnosticLog: (callback: (entry: unknown) => void) => {
      const listener = (_event: unknown, entry: unknown) => callback(entry);
      ipcRenderer.on('app:diagnostic-log', listener);
      return () => ipcRenderer.removeListener('app:diagnostic-log', listener);
    },
  },
  // 技能商店 & GitHub & Agent 项目
  skillStore: {
    fetchRemoteContent: (url: string) => ipcRenderer.invoke('skill-store:fetchRemoteContent', url),
    createManual: (payload: { name: string; description?: string; content?: string }) =>
      ipcRenderer.invoke('skill:createManual', payload),
    installFromGit: (url: string) => ipcRenderer.invoke('skill:installFromGit', { url }),
  },
  agency: {
    listCatalog: () => ipcRenderer.invoke('agency:listCatalog'),
    checkUpdates: (token?: string) => ipcRenderer.invoke('agency:checkUpdates', token),
    refreshCatalog: (token?: string) => ipcRenderer.invoke('agency:refreshCatalog', token),
    clearCatalog: () => ipcRenderer.invoke('agency:clearCatalog'),
    listZhNames: () => ipcRenderer.invoke('agency:listZhNames'),
    previewAgent: (payload: { agentId: string }) => ipcRenderer.invoke('agency:previewAgent', payload),
    downloadBatch: (payload: { agentIds: string[] }) => ipcRenderer.invoke('agency:downloadBatch', payload),
    getTranslation: (payload: { contentHash: string; sourceId?: string }) =>
      ipcRenderer.invoke('agency:getTranslation', payload),
    getTranslationByPrefix: (payload: { shaPrefix: string; sourceId?: string }) =>
      ipcRenderer.invoke('agency:getTranslationByPrefix', payload),
    saveTranslation: (payload: {
      record: { contentHash: string } & Record<string, unknown>;
      sourceId?: string;
    }) => ipcRenderer.invoke('agency:saveTranslation', payload),
    listTranslationIndex: (payload?: { sourceId?: string }) =>
      ipcRenderer.invoke('agency:listTranslationIndex', payload),
    translationStats: (payload?: { sourceId?: string }) =>
      ipcRenderer.invoke('agency:translationStats', payload),
    pruneTranslations: (payload?: { sourceId?: string }) =>
      ipcRenderer.invoke('agency:pruneTranslations', payload),
    clearTranslations: (payload?: { sourceId?: string }) =>
      ipcRenderer.invoke('agency:clearTranslations', payload),
    getAgentSourceSummary: (payload: { agentId: string; sourceId?: string }) =>
      ipcRenderer.invoke('agency:getAgentSourceSummary', payload),
    readOverride: (payload: { agentId: string }) => ipcRenderer.invoke('agency:readOverride', payload),
    saveOverride: (payload: { agentId: string; content: string; description?: string }) =>
      ipcRenderer.invoke('agency:saveOverride', payload),
    restoreOverride: (payload: { agentId: string; version: number }) =>
      ipcRenderer.invoke('agency:restoreOverride', payload),
    clearOverride: (payload: { agentId: string }) => ipcRenderer.invoke('agency:clearOverride', payload),
    listOverrideIndex: (payload?: { sourceId?: string }) =>
      ipcRenderer.invoke('agency:listOverrideIndex', payload),
  },
  sources: {
    list: () => ipcRenderer.invoke('sources:list'),
    switch: (sourceId: string) => ipcRenderer.invoke('sources:switch', { sourceId }),
    setEnabled: (sourceId: string, enabled: boolean) =>
      ipcRenderer.invoke('sources:setEnabled', { sourceId, enabled }),
    refresh: (sourceId: string, token?: string) =>
      ipcRenderer.invoke('sources:refresh', { sourceId, token }),
    checkUpdate: (sourceId: string, token?: string) =>
      ipcRenderer.invoke('sources:checkUpdate', { sourceId, token }),
    add: (payload: unknown) => ipcRenderer.invoke('sources:add', payload),
    remove: (sourceId: string) => ipcRenderer.invoke('sources:remove', { sourceId }),
    clearCache: (sourceId: string) => ipcRenderer.invoke('sources:clearCache', { sourceId }),
  },
  github: {
    fetchDrafts: (inputs: string[]) => ipcRenderer.invoke('github:fetchDrafts', { inputs }),
    searchRepos: (query: string, perPage?: number, token?: string, raw?: boolean, page?: number) =>
      ipcRenderer.invoke('github:searchRepos', { query, perPage, token, raw, page }),
    refreshRepos: (inputs: string[], token?: string) =>
      ipcRenderer.invoke('github:refreshRepos', { inputs, token }),
    readLegacyData: () => ipcRenderer.invoke('github:readLegacyData'),
  },
  workbuddy: {
    listSkills: (pageNum?: number, pageSize?: number, categories?: string[], sortBy?: string, keyword?: string) =>
      ipcRenderer.invoke('workbuddy:listSkills', { pageNum, pageSize, categories, sortBy, keyword }),
    categoryCounts: (keys: string[]) =>
      ipcRenderer.invoke('workbuddy:categoryCounts', { keys }),
    downloadUrl: (skillId: string) => ipcRenderer.invoke('workbuddy:downloadUrl', skillId),
    install: (skillId: string, rootDir?: string, categoryDir?: string, version?: string, categories?: string[]) =>
      ipcRenderer.invoke('workbuddy:install', { skillId, rootDir, categoryDir, version, categories }),
    /** 适配安装：按目标 Agent 规范用 AI 改写后落到 {统一根}/{agentDir}/ 下 */
    adaptInstall: (
      skillId: string,
      agentId: string,
      rootDir?: string,
      categoryDir?: string,
      version?: string,
      categories?: string[],
      ai?: { apiUrl?: string; apiKey?: string; model?: string }
    ) =>
      ipcRenderer.invoke('workbuddy:adaptInstall', {
        skillId, agentId, rootDir, categoryDir, version, categories, ai,
      }),
    batchInstall: (skillIds: string[], rootDir?: string, concurrency?: number, rate?: string) =>
      ipcRenderer.invoke('workbuddy:batchInstall', { skillIds, rootDir, concurrency, rate }),
    /** 枚举商城全量清单（可选按分类），rootDir 用于把清单缓存放到共享盘 */
    enumerateAll: (categories?: string[], force?: boolean, rootDir?: string) =>
      ipcRenderer.invoke('workbuddy:enumerateAll', { categories, force, rootDir }),
    /** 一键下载整个商店（或指定分类）到自定义目录，按官方分类分目录落盘 + 指纹去重 */
    installAll: (rootDir: string, category?: string, concurrency?: number, rate?: string) =>
      ipcRenderer.invoke('workbuddy:installAll', { rootDir, category, concurrency, rate }),
    /** 共享下载进度（Z 盘 .wb-sync）：已完成/本机完成/被占用 */
    syncStats: (rootDir?: string) => ipcRenderer.invoke('workbuddy:syncStats', { rootDir }),
    /** 指纹索引（已下载技能数） */
    fingerprintIndex: (roots?: string[]) =>
      ipcRenderer.invoke('workbuddy:fingerprintIndex', { roots }),
    clearPartials: (rootDir?: string) => ipcRenderer.invoke('workbuddy:clearPartials', { rootDir }),
    /** 订阅批量下载进度，返回取消订阅函数 */
    onBatchProgress: (callback: (progress: {
      completed: number;
      total: number;
      skillId: string;
      ok: boolean;
      error?: string;
      skipped?: boolean;
      busy?: boolean;
    }) => void) => {
      const listener = (_e: unknown, progress: {
        completed: number;
        total: number;
        skillId: string;
        ok: boolean;
        error?: string;
        skipped?: boolean;
        busy?: boolean;
      }) => callback(progress);
      ipcRenderer.on('workbuddy:batchProgress', listener);
      return () => ipcRenderer.removeListener('workbuddy:batchProgress', listener);
    },
    /** 订阅单文件字节级下载进度（断点续传/百分比/速度），返回取消订阅函数 */
    onDownloadProgress: (callback: (progress: {
      skillId: string;
      name?: string;
      received: number;
      total: number;
      percent: number;
      speed: number;
      resumedFrom: number;
      phase: 'downloading' | 'extracting';
    }) => void) => {
      const listener = (_e: unknown, progress: {
        skillId: string;
        name?: string;
        received: number;
        total: number;
        percent: number;
        speed: number;
        resumedFrom: number;
        phase: 'downloading' | 'extracting';
      }) => callback(progress);
      ipcRenderer.on('workbuddy:downloadProgress', listener);
      return () => ipcRenderer.removeListener('workbuddy:downloadProgress', listener);
    },
    /** 订阅全量目录枚举进度（分片枚举 15 个分类时用），返回取消订阅函数 */
    onCatalogProgress: (callback: (progress: {
      done: number;
      total: number;
      label: string;
    }) => void) => {
      const listener = (_e: unknown, progress: { done: number; total: number; label: string }) =>
        callback(progress);
      ipcRenderer.on('workbuddy:catalogProgress', listener);
      return () => ipcRenderer.removeListener('workbuddy:catalogProgress', listener);
    },
    authStatus: () => ipcRenderer.invoke('workbuddy:authStatus'),
    /** 本机 WorkBuddy 账号清单（含健康状态），供商城切换账号 */
    accounts: () => ipcRenderer.invoke('workbuddy:accounts'),
    /** 切换商城使用的账号 */
    setAccount: (id: string) => ipcRenderer.invoke('workbuddy:setAccount', { id }),
    defaultRoot: () => ipcRenderer.invoke('workbuddy:defaultRoot'),
    // 本地已下载技能库（索引式对接 H:\workbuddy）
    localScan: (root?: string, force?: boolean) =>
      ipcRenderer.invoke('workbuddy:localScan', { root, force }),
    localList: (opts?: {
      root?: string
      query?: string
      category?: string
      page?: number
      pageSize?: number
    }) => ipcRenderer.invoke('workbuddy:localList', opts),
    localCategories: (root?: string) => ipcRenderer.invoke('workbuddy:localCategories', { root }),
    localStatus: (root?: string) => ipcRenderer.invoke('workbuddy:localStatus', { root }),
    localDetail: (dir: string) => ipcRenderer.invoke('workbuddy:localDetail', dir),
  },
  agentProjects: {
    scan: (options?: { fingerprint?: boolean }) => ipcRenderer.invoke('agent-projects:scan', options),
    list: () => ipcRenderer.invoke('agent-projects:list'),
    remoteList: () => ipcRenderer.invoke('agent-projects:remoteList'),
    publishSnapshot: (projects: unknown[]) => ipcRenderer.invoke('agent-projects:publishSnapshot', projects),
    open: (dirPath: string) => ipcRenderer.invoke('agent-projects:open', dirPath),
    openFolder: (dirPath: string) => ipcRenderer.invoke('agent-projects:openFolder', dirPath),
    clearEmpty: (options?: { yes?: boolean }) => ipcRenderer.invoke('agent-projects:clearEmpty', options),
    cleanTemp: (options?: import('../shared/types/clean-plan').CleanTempOptions) =>
      ipcRenderer.invoke('agent-projects:cleanTemp', options),
    recalcSizes: () => ipcRenderer.invoke('agent-projects:recalcSizes'),
    intro: (projectPath: string, aiConfig?: { apiUrl?: string; apiKey?: string; model?: string }) =>
      ipcRenderer.invoke('agent-projects:intro', { projectPath, aiConfig }),
    context: (projectPath: string) => ipcRenderer.invoke('agent-projects:context', projectPath),
    checkEnv: (options?: { force?: boolean }) =>
      ipcRenderer.invoke('agent-projects:checkEnv', options),
  },
  // Shell 功能
  shell: {
    openPath: (path: string) => ipcRenderer.invoke('shell:open-path', path),
    openExternal: (url: string) => ipcRenderer.invoke('shell:open-external', url),
  },
  // 网络代理管理
  proxy: {
    getSystemProxyInfo: () => ipcRenderer.invoke('proxy:get-system-info'),
    refreshSystemProxyInfo: () => ipcRenderer.invoke('proxy:refresh-system-info'),
    testConnectionRealTime: (proxyConfig?: any) => ipcRenderer.invoke('proxy:test-connection-real-time', proxyConfig),
    getProxyInfo: (url?: string) => ipcRenderer.invoke('proxy:get-info', url),
    setProxyMode: (mode: 'direct' | 'system' | 'manual', config?: any) => ipcRenderer.invoke('proxy:set-mode', mode, config),
    onTestProgress: (callback: (result: any) => void) => {
      const listener = (_: any, result: any) => callback(result);
      ipcRenderer.on('proxy:test-progress', listener);
      return () => ipcRenderer.removeListener('proxy:test-progress', listener);
    }
  }
});
