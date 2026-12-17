/**
 * Electron API 类型定义
 * 用于 Main 进程和 Renderer 进程之间的类型共享
 */

// 导入共享的 AI 类型
import type { 
  AIConfig, 
  AIGenerationRequest, 
  AIGenerationResult,
  AIConfigTestResult,
  AIModelListResult
} from './ai';

// 导入云端备份类型
import type {
  CloudStorageConfig,
  CloudBackupInfo,
  CloudBackupCreateOptions,
  CloudBackupDeleteTarget,
  ICloudAvailability
} from './cloud-backup';
import type { PendingInstall, UpdateDownloadResult, UpdateProgress } from '../update-install';
import type { DiagnosticLogEntry } from '../diagnostic-log';
import type { AgencyCatalog } from '../agency-agents-catalog';
import type { AgencyPromptDraft } from '../agency-agents-agent';
import type {
  LanClipboardActionResult,
  LanClipboardConfigPatch,
  LanClipboardConfigView,
  LanClipboardStatus,
  LanClipboardWebAccessView
} from './lan-clipboard';
import type {
  VaultCategory,
  VaultClipboardCandidate,
  VaultProbeAuth,
  VaultProbeResult,
  VaultSecret,
  VaultSecretInput,
  VaultSnapshot,
  VaultSource,
  VaultStatus,
  VaultSyncImportResult,
  VaultSyncPackage
} from './vault';
import type { AppLockActionResult, AppLockStatus } from './app-lock';
import type {
  BackupOutcome,
  BackupVersionEntry,
  DiffLineRow,
  DiscoveredProject,
  GithubTestResult,
  GithubTokenSaveResult,
  LocalFreshness,
  PrecheckResult,
  PreviewChangesResult,
  ProjectBackupActionResult,
  ProjectBackupOverview,
  ProjectBackupResult,
  ProjectBackupSchedule,
  ProjectBackupTargets,
  RemoteStatus,
  VersionDiffResult
} from './project-backup';
import type {
  CloudSyncManifest,
  CloudSyncManifestSaveOptions,
  CloudSyncManifestSaveResult
} from '../cloud-sync-manifest';
import type {
  CloudSyncRemoteSnapshotInfo
} from '../cloud-sync-snapshots';

/**
 * 共享下载进度（存放于技能根目录 .wb-sync，随 Z 盘共享，多台电脑共用）
 */
export interface WbSyncStats {
  /** 共享流水里已完成的技能数 */
  done: number
  /** 其中本机完成的 */
  mine: number
  /** 当前正被某台机下载的条数 */
  claimed: number
  /** 参与过下载的机器标识 */
  machines: string[]
  /** 共享状态目录绝对路径 */
  dir: string
}
import type {
  CloudSyncSnapshot
} from '../cloud-sync-engine';
import type {
  PasteCapability,
  PasteUnavailableReason,
  PromptShortcutBinding,
  SupportedLocale,
  ShortcutCommandId,
  ShortcutExecutionRequest,
  ShortcutInvocation,
  ShortcutState,
} from './preferences';
import type {
  CloudSyncV2ObjectWriteOptions,
  CloudSyncV2ObjectWriteResult,
  CloudSyncV2StoredObject,
  CloudSyncV2StoredObjectInfo
} from '../cloud-sync-v2-repository';
import type { ShortcutErrorCode } from '../shortcut-errors';
import type { ProxyTestOverall, ProxyTestSiteResult } from './network-proxy';
import type {
  MysqlEnsureSchemaResult,
  MysqlListDatabasesResult,
  MysqlSyncConfigInput,
  MysqlSyncConfigForSync,
  MysqlSyncConfigSnapshot,
  MysqlSyncPullRequest,
  MysqlSyncPullResult,
  MysqlSyncPushRequest,
  MysqlSyncPushResult,
  MysqlSyncResult,
  MysqlTestConnectionResult,
} from './mysql-sync';
import type {
  CliBridgeRequest,
  CliBridgeResponse,
  CliBridgeStatus,
} from './cli-bridge';

/**
 * 更新检查结果：由主进程拉 GitHub Releases 最新发布后与当前版本比较得出。
 * 只描述「有没有新版、装哪个包」，不涉及下载与安装。
 */
export interface UpdateCheckResult {
  status: 'up-to-date' | 'update-available' | 'error'
  /** 本机当前版本 */
  currentVersion: string
  /** 远端最新版本（已去掉 v 前缀） */
  latestVersion?: string
  releaseName?: string
  /** Release 页面地址，用于「查看更新说明」 */
  releaseUrl?: string
  /** 安装包直链：优先 Windows 安装版，其次便携版；都没有时退化为 Release 页面 */
  downloadUrl?: string
  downloadName?: string
  downloadSize?: number
  /** GitHub 给的资产摘要（`sha256:…`），老发布里没有；下载后据此校验完整性 */
  downloadDigest?: string
  publishedAt?: string
  /** 失败原因，仅 status === 'error' 时有值 */
  error?: string
}

/**
 * Electron API 接口定义
 */
export default interface ElectronApi {
  sendMessage: (message: string) => void
  
  preferences: {
    get: () => Promise<any>
    set: (prefs: any) => Promise<any>
    reset: () => Promise<any>
    /** 只有桌面端有：上报当前界面语言，给托盘和系统对话框用 */
    setUiLocale?: (locale: SupportedLocale) => Promise<boolean>
  }
  
  window: {
    show: () => Promise<void>
    hideToTray: () => Promise<void>
    getSize: () => Promise<{ width: number; height: number } | null>
    getContentSize: () => Promise<{ width: number; height: number } | null>
  }

  lifecycle: {
    onFlushRequested: (callback: (options: { reason: string; timeoutMs: number }) => Promise<any>) => () => void
  }
  
  theme: {
    getCurrent: () => Promise<'light' | 'dark' | 'system'>
    getInfo: () => Promise<{
      currentTheme: 'light' | 'dark' | 'system'
      isDarkTheme: boolean
      isHighContrastTheme: boolean
      themeSource: string
      shouldUseDarkColors: boolean
      shouldUseHighContrastColors: boolean
      shouldUseInvertedColorScheme: boolean
    }>
    setSource: (source: 'system' | 'light' | 'dark') => Promise<'light' | 'dark' | 'system'>
    isDark: () => Promise<boolean>
    onThemeChanged: (callback: (data: {
      theme: 'light' | 'dark' | 'system'
      themeInfo: any
    }) => void) => () => void
  }
  
  ai: {
    getConfigs: () => Promise<AIConfig[]>
    getEnabledConfigs: () => Promise<AIConfig[]>
    addConfig: (config: AIConfig) => Promise<AIConfig>
    updateConfig: (id: string, config: Partial<AIConfig>) => Promise<AIConfig | null>
    removeConfig: (id: string) => Promise<boolean>
    testConfig: (config: AIConfig) => Promise<AIConfigTestResult>
    /** prompt：渲染层按界面语言给的测试提示词；不传时后端用默认 */
    testModel: (config: AIConfig, model: string, prompt?: string) => Promise<{ success: boolean; error?: string; model?: string; response?: string }>
    getModels: (config: AIConfig) => Promise<AIModelListResult>
    generatePrompt: (request: AIGenerationRequest, config: AIConfig) => Promise<AIGenerationResult>
    generatePromptStream: (request: AIGenerationRequest, config: AIConfig, onProgress: (charCount: number, partialContent?: string) => boolean) => Promise<AIGenerationResult>
    intelligentTest: (config: AIConfig, prompt?: string) => Promise<AIConfigTestResult>
    stopGeneration: () => Promise<{ success: boolean; message: string }>
    debugPrompt: (prompt: string, config: AIConfig) => Promise<AIGenerationResult>
  }

  data: {
    selectImportFile: (format: string) => Promise<string | null>
    selectExportPath: (defaultName: string) => Promise<string | null>
    writeFile: (filePath: string, content: string) => Promise<{ success: boolean; error?: string }>
    readFile: (filePath: string) => Promise<{ success: boolean; content?: string; error?: string }>
    selectBackupDirectory: () => Promise<string | null>
    checkBackupDirectory: (dirPath: string) => Promise<import('../backup-directory').BackupDirectoryValidation>
    getLegacyBackupCount: () => Promise<number>
    migrateLegacyBackups: (targetDir: string) => Promise<{ copied: number; skipped: number; error?: string }>
    /** 备份口令状态：是否已设置、系统加密是否可用 */
    getBackupPasswordStatus: () => Promise<{
      configured: boolean
      encryptionAvailable: boolean
      unavailableReason?: string
    }>
    /** 读取本机口令；未设置返回 null */
    getBackupPassword: () => Promise<string | null>
    setBackupPassword: (password: string) => Promise<{
      configured: boolean
      encryptionAvailable: boolean
      unavailableReason?: string
    }>
    clearBackupPassword: () => Promise<{
      configured: boolean
      encryptionAvailable: boolean
      unavailableReason?: string
    }>
  }

  // 文件操作
  fs: {
    readFile: (filePath: string) => Promise<string>
    writeFile: (filePath: string, content: string) => Promise<{ success: boolean }>
    ensureDir: (dirPath: string) => Promise<{ success: boolean }>
    stat: (filePath: string) => Promise<{ size: number; mtime: Date }>
    readdir: (dirPath: string) => Promise<string[]>
    unlink: (filePath: string) => Promise<{ success: boolean }>
  }

  // 规范文件同步（三方合并）
  specSync: {
    merge: (base: string, origin: string, target: string) => Promise<{
      merged: string
      conflicts: { index: number; origin: string; target: string }[]
      hasConflict: boolean
    }>
    parseConflicts: (text: string) => Promise<{ index: number; origin: string; target: string }[]>
    resolveConflicts: (
      text: string,
      decisions: { index: number; choice: 'origin' | 'target' | 'both' }[]
    ) => Promise<{ resolved: string; remaining: number }>
    readWithHash: (filePath: string) => Promise<{ content: string; hash: string }>
    hash: (content: string) => Promise<string>
    atomicWrite: (filePath: string, content: string) => Promise<{ success: boolean }>
    backup: (linkId: string, filePath: string) => Promise<string | null>
    listBackups: (linkId: string) => Promise<{ path: string; mtime: Date }[]>
    restore: (backupPath: string, targetPath: string) => Promise<{ success: boolean }>
    /** 探测路径状态，不抛错；用于区分「文件不存在」与「空文件」 */
    probePath: (filePath: string) => Promise<{
      exists: boolean
      isDirectory: boolean
      isFile: boolean
      size: number
    }>
    selectFile: () => Promise<string | null>
    selectDirectory: () => Promise<string | null>
  }

  // 云端备份功能
  cloud: {
    checkICloudAvailability: () => Promise<ICloudAvailability>
    getStorageConfigs: () => Promise<CloudStorageConfig[]>
    addStorageConfig: (config: Omit<CloudStorageConfig, 'id' | 'createdAt' | 'updatedAt'>) => Promise<{ success: boolean; config?: CloudStorageConfig; error?: string; errorCode?: 'CONNECTION_FAILED' }>
    updateStorageConfig: (id: string, config: Partial<CloudStorageConfig>) => Promise<{ success: boolean; config?: CloudStorageConfig; error?: string; errorCode?: 'CONNECTION_FAILED' }>
    deleteStorageConfig: (id: string) => Promise<{ success: boolean; error?: string }>
    testStorageConnection: (config: CloudStorageConfig) => Promise<{ success: boolean; error?: string }>
    getBackupList: (storageId: string) => Promise<CloudBackupInfo[]>
    createBackup: (storageId: string, options?: string | CloudBackupCreateOptions) => Promise<{ success: boolean; message: string; backupInfo?: CloudBackupInfo; error?: string; localFailure?: boolean }>
    restoreBackup: (storageId: string, backupId: string) => Promise<{ success: boolean; message: string; backupInfo?: CloudBackupInfo; error?: string; localFailure?: boolean }>
    deleteBackup: (storageId: string, backup: CloudBackupDeleteTarget) => Promise<{ success: boolean; message?: string; error?: string }>
    getSyncManifest: (storageId: string) => Promise<
      CloudSyncManifest |
      {
        success: true
        manifest: CloudSyncManifest
        /** 下一次检查这个存储时，云端没变的话能否不下载整份 manifest (#487) */
        cheapCheckAvailable?: boolean
      } |
      { success: false; error?: string }
    >
    saveSyncManifest: (
      storageId: string,
      manifest: CloudSyncManifest,
      options?: CloudSyncManifestSaveOptions
    ) => Promise<CloudSyncManifestSaveResult>
    listSyncSnapshots: (storageId: string) => Promise<
      { success: true; snapshots: CloudSyncRemoteSnapshotInfo[] } |
      { success: false; error?: string }
    >
    readSyncSnapshot: (
      storageId: string,
      snapshot: CloudSyncRemoteSnapshotInfo | string
    ) => Promise<
      { success: true; snapshot: CloudSyncSnapshot } |
      { success: false; error?: string }
    >
    saveSyncSnapshot: (
      storageId: string,
      snapshot: CloudSyncSnapshot
    ) => Promise<{ success: boolean; error?: string }>
    deleteSyncSnapshot: (
      storageId: string,
      snapshot: CloudSyncRemoteSnapshotInfo | string
    ) => Promise<{ success: boolean; error?: string }>
    readCloudSyncV2Object: (storageId: string, path: string) => Promise<CloudSyncV2StoredObject | null>
    writeCloudSyncV2Object: (
      storageId: string,
      path: string,
      data: Uint8Array,
      options?: CloudSyncV2ObjectWriteOptions
    ) => Promise<CloudSyncV2ObjectWriteResult>
    listCloudSyncV2Objects: (storageId: string, prefix: string) => Promise<CloudSyncV2StoredObjectInfo[]>
    deleteCloudSyncV2Object: (storageId: string, path: string) => Promise<void>
  }

  // MySQL 同步通道：连接信息与密码只存在主进程，读取配置不会返回明文密码
  mysqlSync: {
    getConfig: () => Promise<MysqlSyncConfigSnapshot | null>
    /** 设置同步专用：含明文密码，仅供采集后立即加密上传 */
    getConfigForSync: () => Promise<MysqlSyncConfigForSync | null>
    saveConfig: (config: MysqlSyncConfigInput) => Promise<{
      success: boolean
      config?: MysqlSyncConfigSnapshot
      error?: string
    }>
    testConnection: (config: MysqlSyncConfigInput) => Promise<MysqlTestConnectionResult>
    /** 只列该账号可访问的库，用于纠正库名 */
    listDatabases: (config: MysqlSyncConfigInput) => Promise<MysqlListDatabasesResult>
    ensureSchema: (config: MysqlSyncConfigInput) => Promise<MysqlEnsureSchemaResult>
    /** 增量拉取；workspace 由主进程按已保存配置决定 */
    pull: (request: MysqlSyncPullRequest) => Promise<MysqlSyncPullResult>
    /** 批量推送；返回服务端游标 */
    push: (request: MysqlSyncPushRequest) => Promise<MysqlSyncPushResult>
    clearConfig: () => Promise<MysqlSyncResult>
    /** 写入本机 Agent 项目快照（独立表，不进同步合并） */
    publishAgentSnapshot: (
      row: import('./mysql-sync').MysqlAgentSnapshotInput
    ) => Promise<import('./mysql-sync').MysqlAgentSnapshotWriteResult>
    /** 读取他机 Agent 项目快照，排除本机与历史遗留 ID */
    listAgentSnapshots: (
      excludeDeviceIds: string[]
    ) => Promise<import('./mysql-sync').MysqlAgentSnapshotListResult>
  }

  /** 局域网剪贴板共享：只暴露状态与动作，端口与剪贴板读写都在主进程 */
  lanClipboard: {
    getStatus: () => Promise<LanClipboardStatus>
    getConfig: () => Promise<LanClipboardConfigView | null>
    updateConfig: (patch: LanClipboardConfigPatch) => Promise<LanClipboardActionResult>
    pair: (deviceId: string) => Promise<LanClipboardActionResult>
    confirmPair: (deviceId: string) => Promise<LanClipboardActionResult>
    /** 名录里推荐的设备：一键免码绑定（走担保票据，不输 6 位码）。 */
    pairDirectory: (deviceId: string) => Promise<LanClipboardActionResult>
    cancelPair: (deviceId: string) => Promise<LanClipboardActionResult>
    unpair: (deviceId: string) => Promise<LanClipboardActionResult>
    sendCurrent: () => Promise<LanClipboardActionResult>
    copyHistory: (id: number) => Promise<LanClipboardActionResult>
    clearHistory: () => Promise<LanClipboardActionResult>
    connectManual: (address: string, port?: number) => Promise<LanClipboardActionResult>
    /** 手机浏览器接入的二维码、访问地址与配对码 */
    getWebInfo: () => Promise<LanClipboardWebAccessView>
    /** 广播已加密的设置快照给所有已配对设备 */
    sendSettingsSync: (contentBase64: string) => Promise<LanClipboardActionResult>
    /** 收到对端设置快照（base64 加密字节 + 来源设备 id） */
    onSettingsSync: (callback: (payloadBase64: string, sourceDeviceId: string) => void) => () => void
    onStatus: (callback: (status: LanClipboardStatus) => void) => () => void
  }

  /** 项目 git 备份：扫描、配置、备份动作、版本时间线与 diff */
  projectBackup: {
    getOverview: () => Promise<ProjectBackupOverview | ProjectBackupActionResult>
    scan: (watchDirs?: string[]) => Promise<DiscoveredProject[] | ProjectBackupActionResult>
    setBackupRoot: (root: string) => Promise<ProjectBackupActionResult>
    setWatchDirs: (dirs: string[]) => Promise<ProjectBackupActionResult>
    setSchedule: (schedule: ProjectBackupSchedule) => Promise<ProjectBackupActionResult>
    addProject: (projectPath: string) => Promise<ProjectBackupActionResult>
    removeProject: (projectPath: string) => Promise<ProjectBackupActionResult>
    setEnabled: (projectPath: string, enabled: boolean) => Promise<ProjectBackupActionResult>
    setCustomRules: (projectPath: string, rulesText: string) => Promise<ProjectBackupActionResult>
    /** 设置备份去向：本地 / GitHub 可分别勾选 */
    setTargets: (projectPath: string, targets: ProjectBackupTargets) => Promise<ProjectBackupActionResult>
    /** 首次备份前确认项目名 */
    renameProject: (projectPath: string, name: string) => Promise<ProjectBackupActionResult>
    /** 批量起名（首次备份弹窗一次填完） */
    renameMany: (items: { path: string; name: string }[]) =>
      Promise<{ renamed: number; errors: { path: string; error: string }[] } | ProjectBackupActionResult>
    /** 批量备份前准备：加入未加入的项目 + 统一设置去向 */
    prepareBatch: (projectPaths: string[], targets: ProjectBackupTargets) =>
      Promise<{ added: number; updated: number } | ProjectBackupActionResult>
    /** 保存 GitHub Token（会先校验 token，成功才落盘） */
    setGithubToken: (token: string) => Promise<GithubTokenSaveResult>
    /** 测试已保存的 GitHub Token */
    testGithub: () => Promise<GithubTestResult | ProjectBackupActionResult>
    /** 批量备份（串行），返回逐项结果 */
    backupMany: (projectPaths: string[]) => Promise<ProjectBackupResult[] | ProjectBackupActionResult>
    precheck: (projectPath: string) => Promise<PrecheckResult | ProjectBackupActionResult>
    bindRepo: (projectPath: string, fullName: string) => Promise<ProjectBackupActionResult>
    backupNow: (projectPath: string, message?: string) => Promise<BackupOutcome | ProjectBackupActionResult>
    listVersions: (projectPath: string, depth?: number) => Promise<BackupVersionEntry[] | ProjectBackupActionResult>
    diffVersions: (projectPath: string, from: string, to: string) => Promise<VersionDiffResult | ProjectBackupActionResult>
    diffFile: (projectPath: string, from: string, to: string, filepath: string) =>
      Promise<{ rows: DiffLineRow[]; tooLarge: boolean } | ProjectBackupActionResult>
    /** 只读检查远端更新（GitHub API，不写本地 .git）；不传路径则检查全部已启用项目 */
    checkRemote: (projectPaths?: string[], force?: boolean) =>
      Promise<RemoteStatus[] | ProjectBackupActionResult>
    checkLocal: (projectPaths?: string[], force?: boolean) => Promise<LocalFreshness[]>
    previewChanges: (projectPath: string) => Promise<PreviewChangesResult | ProjectBackupActionResult>
    setRemote: (projectPath: string, url: string, token?: string) => Promise<ProjectBackupActionResult>
    setAiEnabled: (enabled: boolean) => Promise<ProjectBackupActionResult>
    onAutoBackup: (callback: (event: { projectPath: string; projectName: string; ok: boolean; detail: string }) => void) => () => void
  }

  // 应用信息和更新
  app: {
    isMacAppStore: boolean
    getVersion: () => Promise<string>
    /** 本机主机名（os.hostname()），用作云同步里的设备名；取不到时为空字符串 */
    getDeviceName: () => Promise<string>
    getPath: (name: string) => Promise<string>
    openDownloadPage: (url: string) => Promise<{ success: boolean; error?: string }>
    /** 拉 GitHub Releases 最新版并与当前版本比较；只查不下载，失败时 status 为 error */
    checkUpdate: () => Promise<UpdateCheckResult>
    /** 下载最新安装包到 userData/updates 并校验；没有可更新的版本时直接返回失败 */
    downloadUpdate: () => Promise<UpdateDownloadResult>
    /** 取消正在进行的下载（已下载完成的包保留） */
    cancelUpdate: () => Promise<{ success: boolean }>
    /** 静默安装已下载的安装包：先退出应用，装完自动拉起新版 */
    installUpdate: () => Promise<{ started: boolean; error?: string; needsElevation?: boolean }>
    /** 当前下载进度 + 上次安装是否失败（界面挂载时拉一次） */
    getUpdateState: () => Promise<{
      progress: UpdateProgress
      pendingInstall: PendingInstall | null
      /** install 表示下完能自己装；download-only 表示只能下载（便携版/开发态/非 Windows） */
      installMode: 'install' | 'download-only'
      /** 装在 Program Files 这类目录时为 true：安装前要先说清楚会弹系统授权窗口 */
      needsElevation: boolean
    }>
    /** 下载进度推送，返回取消订阅的函数 */
    onUpdateProgress: (callback: (progress: UpdateProgress) => void) => () => void
    /** 被用户忽略的版本号，空字符串表示没有忽略过 */
    getDismissedVersion: () => Promise<string>
    /** 记录「稍后再说」的版本，之后不再自动提示同一版 */
    dismissUpdate: (version: string) => Promise<{ success: boolean }>
    /** 卸载时是否清除本机配置数据（默认 false，即保留） */
    getUninstallPreference: () => Promise<boolean>
    /** 写入卸载偏好；实际落到 userData 的标记文件，卸载器据此决定弹窗默认按钮 */
    setUninstallPreference: (enabled: boolean) => Promise<{ success: boolean }>
    /** 把导入失败的底层原因追加到 userData/logs/import-error.log，便于离线排查 */
    logImportError: (payload: {
      phase: string
      message: string
      stack?: string
      file?: string
    }) => Promise<{ ok: boolean; path?: string; error?: string }>
    /** 一键复制诊断日志：返回本机最近 7 天、已脱敏的日志文本 */
    collectDiagnosticLogs: () => Promise<{
      ok: boolean
      text?: string
      files?: string[]
      bytes?: number
      error?: string
    }>
    /** 清理超过 7 天的诊断日志 */
    clearDiagnosticLogs: () => Promise<{ ok: boolean; removed?: number; error?: string }>
    /** 在系统文件管理器中打开日志目录 */
    openLogsDir: () => Promise<{ success: boolean; error?: string }>
    /** 渲染层把 console.* 转发到主进程统一日志 */
    logDiagnostic: (level: string, scope: string, args: unknown[]) => void
    /** 取最近一段日志，给设置页流水框打底 */
    getRecentDiagnosticLogs: (limit?: number) => Promise<{
      ok: boolean
      entries: DiagnosticLogEntry[]
      error?: string
    }>
    /** 订阅实时日志，返回取消订阅函数 */
    onDiagnosticLog: (callback: (entry: DiagnosticLogEntry) => void) => () => void
  }
  
  // Shell 功能
  shell: {
    openPath: (path: string) => Promise<{ success: boolean; error?: string }>
    openExternal: (url: string) => Promise<{ success: boolean; error?: string }>
  }

  // 技能商店 & GitHub & Agent 项目
  skillStore: {
    /** 主进程代理网络请求，拉取远程 SKILL.md 等内容（绕 CORS） */
    fetchRemoteContent: (url: string) => Promise<string>
    /** 手动创建技能：写 SKILL.md 到技能目录 */
    createManual: (payload: {
      name: string
      description?: string
      content?: string
    }) => Promise<{ dir: string; slug: string; name: string }>
    /** 从 Git 仓库安装技能 */
    installFromGit: (url: string) => Promise<{ dir: string; slug: string; name: string }>
  }

  /** agency-agents 角色清单：清单缓存与更新检测，正文按需下载（阶段 2 接入） */
  agency: {
    /** 读本地清单缓存，不联网 */
    listCatalog: () => Promise<AgencyCatalog | null>
    /** 只比对 commit SHA，不下载正文；error 不为空 = 检查失败，界面直接展示该文案。
     *  token 可选：带 GitHub 密钥配额 5000 次/小时，不带则匿名 60 次/小时 */
    checkUpdates: (token?: string) => Promise<{
      hasUpdate: boolean
      localSha: string | null
      remoteSha: string
      error?: string
    }>
    /** 拉取上游清单并重建缓存；token 含义同 checkUpdates */
    refreshCatalog: (token?: string) => Promise<AgencyCatalog>
    /** 清空清单缓存 */
    clearCatalog: () => Promise<void>
    /** 上游中文名表（按清单 commitSha 内存缓存）；ok=false 时由界面给重试入口 */
    listZhNames: () => Promise<{
      ok: boolean
      names: import('../agency-agents-agent').AgentZhNames
      error?: string
    }>
    /** 单篇下载：返回入库草稿但不入库，供预览后由用户确认 */
    previewAgent: (payload: { agentId: string }) => Promise<{
      agentId: string
      ok: boolean
      draft?: AgencyPromptDraft
      error?: string
    }>
    /** 批量下载：跳过预览，返回全部草稿（仍由渲染层入库） */
    downloadBatch: (payload: { agentIds: string[] }) => Promise<{
      items: { agentId: string; ok: boolean; draft?: AgencyPromptDraft; error?: string }[]
      error?: string
    }>
    /** 读已落盘的译文（按上游正文 blob SHA）；没有或损坏返回 null。
     *  sourceId 可选：显式绑定来源目录，切源瞬间的在途请求不会读错目录 */
    getTranslation: (payload: { contentHash: string; sourceId?: string }) => Promise<
      import('../agency-agents-translation').AgencyTranslationRecord | null
    >
    /** 按 blob 前缀读译文：提示词库只存了 12 位锚点，按前缀命中缓存文件 */
    getTranslationByPrefix: (payload: { shaPrefix: string; sourceId?: string }) => Promise<
      import('../agency-agents-translation').AgencyTranslationRecord | null
    >
    /** 增量写译文：非空字段才覆盖，标题与正文的先后顺序不影响结果。
     *  sourceId 可选：落盘到发起请求时那份清单所属的来源目录 */
    saveTranslation: (payload: {
      record: Partial<import('../agency-agents-translation').AgencyTranslationRecord> & { contentHash: string }
      sourceId?: string
    }) => Promise<import('../agency-agents-translation').AgencyTranslationRecord | null>
    /** 标题/简介索引：列表用，避免把全部正文读进内存 */
    listTranslationIndex: (payload?: { sourceId?: string }) => Promise<
      import('../agency-agents-translation').AgencyTranslationIndex
    >
    /** 译文缓存占用与孤儿篇数（清单未加载时孤儿按 0 报） */
    translationStats: (payload?: { sourceId?: string }) => Promise<
      import('../agency-agents-translation').AgencyTranslationCacheStats
    >
    /** 回收当前清单之外的译文；拿不到清单时返回 error 而不执行 */
    pruneTranslations: (payload?: { sourceId?: string }) => Promise<
      import('../agency-agents-translation').AgencyTranslationCleanupResult
    >
    /** 清空全部译文 */
    clearTranslations: (payload?: { sourceId?: string }) => Promise<
      import('../agency-agents-translation').AgencyTranslationCleanupResult
    >
    /** 原文素材：frontmatter 的 name/description，简介缺失时另给正文摘录 excerpt */
    getAgentSourceSummary: (payload: { agentId: string; sourceId?: string }) => Promise<{
      ok: boolean
      name: string
      description: string
      excerpt: string
      error?: string
    }>
    /** 读某角色的本地副本（含版本历史）；没有或损坏返回 null */
    readOverride: (payload: { agentId: string }) => Promise<
      import('../agency-agents-override').AgencyOverrideRecord | null
    >
    /** 保存一版本地副本；内容没变时 changed=false，不生成新版本 */
    saveOverride: (payload: { agentId: string; content: string; description?: string }) => Promise<{
      ok: boolean
      changed?: boolean
      record?: import('../agency-agents-override').AgencyOverrideRecord
      error?: string
    }>
    /** 恢复某个历史版本（生成新版本，不删历史） */
    restoreOverride: (payload: { agentId: string; version: number }) => Promise<
      import('../agency-agents-override').AgencyOverrideRecord | null
    >
    /** 删除本地副本 = 还原上游原文 */
    clearOverride: (payload: { agentId: string }) => Promise<{ ok: boolean }>
    /** 全部副本摘要：卡片「已改」角标用 */
    listOverrideIndex: () => Promise<import('../agency-agents-override').AgencyOverrideIndex>
  }

  /** 提示词来源管理：内置源 + 自定义源，按源隔离缓存 */
  sources: {
    list: () => Promise<{
      ok: boolean
      sources: import('../prompt-sources').PromptSource[]
      statuses: import('../prompt-sources').PromptSourceStatus[]
      activeId: string
      error?: string
    }>
    switch: (sourceId: string) => Promise<{ ok: boolean; error?: string; activeId?: string }>
    setEnabled: (sourceId: string, enabled: boolean) => Promise<{
      ok: boolean
      error?: string
      sources?: import('../prompt-sources').PromptSource[]
    }>
    refresh: (sourceId: string, token?: string) => Promise<{ ok: boolean; error?: string; count?: number }>
    checkUpdate: (sourceId: string, token?: string) => Promise<{
      hasUpdate: boolean
      localSha: string
      remoteSha: string
      error?: string
    }>
    add: (payload: unknown) => Promise<{
      ok: boolean
      error?: string
      sources?: import('../prompt-sources').PromptSource[]
    }>
    remove: (sourceId: string) => Promise<{
      ok: boolean
      error?: string
      sources?: import('../prompt-sources').PromptSource[]
    }>
    clearCache: (sourceId: string) => Promise<{ ok: boolean; error?: string }>
  }

  github: {
    /** 按链接批量抓取仓库元数据（主进程，无需 Token） */
    fetchDrafts: (inputs: string[]) => Promise<import('./database').GithubDraft[]>
    /** 自然语言搜索仓库（token 可选，raw=true 跳过规则解析） */
    searchRepos: (
      query: string,
      perPage?: number,
      token?: string,
      raw?: boolean,
      page?: number
    ) => Promise<{
      query: string;
      totalCount: number;
      page: number;
      items: import('./database').GithubDraft[];
    }>
    /** 一键更新：只刷新卡片元数据（GET /repos），不下载 README/SKILL/项目内容 */
    refreshRepos: (
      inputs: string[],
      token?: string
    ) => Promise<import('./database').GithubRefreshResult[]>
    /** 读取随包分发的旧版（PromptHub）GitHub 数据 */
    readLegacyData: () => Promise<{
      file: string
      categories: { name?: string; sort?: number }[]
      projects: unknown[]
    }>
  }

  workbuddy: {
    /** 分页拉取 WorkBuddy 官方商城技能（可按分类筛选） */
    listSkills: (
      pageNum?: number,
      pageSize?: number,
      categories?: string[],
      sortBy?: string,
      keyword?: string
    ) => Promise<{ total: number; skills: import('./database').WbSkillItem[] }>
    /** 商城各分类技能数量（当日缓存：当日首次拉取后缓存，当天不再重算） */
    categoryCounts: (keys: string[]) => Promise<{
      counts: Record<string, number>
      date: string
      cached: boolean
    }>
    /** 获取技能下载地址 */
    downloadUrl: (skillId: string) => Promise<string>
    /** 下载并解压安装技能（支持断点续传） */
    install: (
      skillId: string,
      rootDir?: string,
      categoryDir?: string,
      version?: string,
      categories?: string[]
    ) => Promise<{
      dir: string
      files: string[]
      resumedFrom: number
      bytes: number
      pkgHash: string
    }>
    /** 适配安装：按目标 Agent 规范用 AI 改写后落到 {统一根}/{agentDir}/ 下 */
    adaptInstall: (
      skillId: string,
      agentId: string,
      rootDir?: string,
      categoryDir?: string,
      version?: string,
      categories?: string[],
      ai?: { apiUrl?: string; apiKey?: string; model?: string }
    ) => Promise<{
      dir: string
      adapted: boolean
      entryFile: string
      warning?: string
    }>
    /** 批量下载（并发 2，逐条返回结果，含指纹去重跳过数） */
    batchInstall: (
      skillIds: string[],
      rootDir?: string,
      concurrency?: number,
      rate?: 'safe' | 'balanced' | 'fast'
    ) => Promise<{
      total: number
      ok: number
      skipped: number
      failed: { skillId: string; error: string }[]
      done: { skillId: string; dir: string; files: number; resumedFrom: number }[]
    }>
    /** 枚举商城全量清单（可选按分类），rootDir 决定清单缓存落在哪个盘（共享盘可多机复用） */
    enumerateAll: (categories?: string[], force?: boolean, rootDir?: string) => Promise<{
      total: number
      skills: import('./database').WbSkillItem[]
      /** 撞到接口 10000 上限的分类（可能仍有未纳入的技能） */
      saturated: string[]
      /** 是否命中当日目录缓存 */
      cached: boolean
      elapsedMs: number
    }>
    /** 一键下载整个商店（或指定分类）到自定义目录，按官方分类分目录落盘 + 指纹去重 */
    installAll: (
      rootDir: string,
      category?: string,
      concurrency?: number,
      rate?: 'safe' | 'balanced' | 'fast'
    ) => Promise<{
      total: number
      ok: number
      skipped: number
      failed: { skillId: string; error: string }[]
      done: { skillId: string; dir: string; files: number }[]
      /** 撞到接口上限、可能仍未取全的分类 */
      saturated: string[]
      /** 是否复用了目录缓存 */
      cachedCatalog: boolean
      /** 因别的电脑正在下载而跳过的条数 */
      busy: number
      /** 本次因触发限流自动降速的次数（>0 说明服务端在限流） */
      throttled: number
      /** 下载结束时的共享进度概览（Z 盘 .wb-sync） */
      sync: WbSyncStats
    }>
    /** 共享下载进度：已完成 / 本机完成 / 正被占用 / 参与机器 */
    syncStats: (rootDir?: string) => Promise<WbSyncStats>
    /** 指纹索引（已下载技能数） */
    fingerprintIndex: (roots?: string[]) => Promise<{ count: number }>
    /** 清理未完成的分片缓存 */
    clearPartials: (rootDir?: string) => Promise<{ removed: number }>
    /** 订阅批量下载进度，返回取消订阅函数 */
    onBatchProgress: (callback: (progress: {
      completed: number
      total: number
      skillId: string
      ok: boolean
      error?: string
      /** 该条是否被跳过（已下载 / 别的电脑正在下载） */
      skipped?: boolean
      /** 该条是否因别的电脑正在下载而跳过 */
      busy?: boolean
    }) => void) => () => void
    /** 订阅单文件字节级下载进度（断点续传/百分比/速度），返回取消订阅函数 */
    onDownloadProgress: (callback: (progress: {
      skillId: string
      /** 展示名（主进程已带清单，避免前端回退成 skill_xxx） */
      name?: string
      /** 已写入字节（含续传起点） */
      received: number
      /** 文件总字节；0 表示远端未告知 */
      total: number
      /** 0-100；total 未知时为 -1 */
      percent: number
      /** 瞬时速度（字节/秒） */
      speed: number
      /** 本次续传起点，>0 表示确实续传了 */
      resumedFrom: number
      phase: 'downloading' | 'extracting'
    }) => void) => () => void
    /** 订阅全量目录枚举进度（按分类分片枚举时用），返回取消订阅函数 */
    onCatalogProgress: (callback: (progress: {
      done: number
      total: number
      label: string
    }) => void) => () => void
    /** 检查 WorkBuddy 登录态 */
    authStatus: () => Promise<{
      ok: boolean
      email: string
      nickname: string
      domain: string
      expiresAt: number | null
      /** 当前使用的账号 id */
      accountId?: string
      /** 本机账号总数 / 可用账号数 */
      totalAccounts?: number
      usableAccounts?: number
      /** 有账号被自动跳过时的提示 */
      warning?: string
      error?: string
    }>
    /** 本机 WorkBuddy 账号清单（含健康状态），供商城切换账号 */
    accounts: () => Promise<{
      accounts: {
        id: string
        uid: string
        nickname: string
        email: string
        domain: string
        enterpriseName: string
        expiresAt: number | null
        expired: boolean
        needsRelogin: boolean
        reason: string
        rejected: boolean
        healthy: boolean
        active: boolean
      }[]
      error?: string
    }>
    /** 切换商城使用的账号（写本机偏好） */
    setAccount: (id: string) => Promise<{ ok: boolean; total?: number; error?: string }>
    /** 默认技能安装根目录 */
    defaultRoot: () => Promise<string>
    // ── 本地已下载技能库（索引式对接 H:\workbuddy）─────────────────────────
    /** 扫描/重建本地技能索引 */
    localScan: (root?: string, force?: boolean) => Promise<{
      root: string
      /** 统一技能根（self-heal 后的真实路径） */
      unifiedRoot: string
      /** 设置里配置的原始路径（可能已失效） */
      configuredRoot: string
      rootExists: boolean
      total: number
      builtAt: number
      elapsedMs: number
    }>
    /** 本地索引分页查询（支持 query/category 过滤） */
    localList: (opts?: {
      root?: string
      query?: string
      category?: string
      page?: number
      pageSize?: number
    }) => Promise<{
      root: string
      initialized: boolean
      total: number
      page: number
      skills: import('./database').WbLocalSkillEntry[]
    }>
    /** 索引状态（不触发扫描） */
    localStatus: (root?: string) => Promise<{
      root: string
      unifiedRoot: string
      rootExists: boolean
      initialized: boolean
      total: number
      builtAt: number
    }>
    /** 本地分类聚合 */
    localCategories: (root?: string) => Promise<{
      root: string
      initialized: boolean
      categories: { category: string; count: number }[]
    }>
    /** 读取本地技能详情（SKILL.md + 元数据） */
    localDetail: (
      dir: string
    ) => Promise<{
      dir: string
      content: string
      meta: Record<string, unknown> | null
      plugin: Record<string, unknown> | null
      files: string[]
    }>
  }

  agentProjects: {
    /** 扫描本机 AI 开发项目（Python 扫描器，fingerprint 可选） */
    scan: (options?: { fingerprint?: boolean }) => Promise<import('./database').AgentProject[]>
    /** 读取上次扫描结果，不重新扫描 */
    list: () => Promise<import('./database').AgentProject[]>
    /** 读取其它机器的扫描快照（只读；未配置共享目录时为空） */
    remoteList: () => Promise<{
      projects: import('./database').AgentRemoteProject[]
      devices: { deviceId: string; deviceName: string; scannedAt: string; count: number }[]
    }>
    /** 把本机项目列表（含显示名）写到自己那份共享盘快照；未配置备份目录时 written=false */
    publishSnapshot: (
      projects: import('./database').AgentProjectSnapshotInput[]
    ) => Promise<{ written: boolean; error?: string }>
    /** 在资源管理器中打开项目 */
    open: (dirPath: string) => Promise<{ success: boolean; error?: string }>
    /** 打开项目文件夹（兼容旧调用） */
    openFolder: (dirPath: string) => Promise<void>
    /** 清空空项目（yes=true 才实际删除） */
    clearEmpty: (options?: { yes?: boolean }) => Promise<{ stdout: string; lines: string[] }>
    /** 清理临时文件（yes=true 才实际清理） */
    cleanTemp: (options?: import('./clean-plan').CleanTempOptions) => Promise<import('./clean-plan').CleanTempResult>
    /** 只重算现有项目占用大小（清理后刷新统计，保留简介等用户数据） */
    recalcSizes: () => Promise<import('./database').AgentProject[]>
    /** AI 生成项目简介 */
    intro: (
      projectPath: string,
      aiConfig?: { apiUrl?: string; apiKey?: string; model?: string }
    ) => Promise<{ stdout: string; lines: string[] }>
    /** 只取项目上下文，不调 AI */
    context: (projectPath: string) => Promise<{ name: string; path: string; context: string }>
    /** 检查 Python 运行时与扫描器是否就绪 */
    checkEnv: (options?: { force?: boolean }) => Promise<{
      scriptExists: boolean
      scriptPath: string
      pythonVersion: string
      /** 实际使用的解释器路径；不可用时为空串。 */
      pythonBin: string
      /** 每个候选的探测结果（为什么不可用）。 */
      attempts: { bin: string; ok: boolean; detail: string }[]
      /** 随包 Python 的候选目录（存在才算）。 */
      bundledDirs: string[]
    }>
  }

  // 网络代理管理
  proxy: {
    getSystemProxyInfo: () => Promise<{
      hasProxy: boolean;
      proxyConfig?: string;
      proxyAddress?: string;
    }>
    refreshSystemProxyInfo: () => Promise<{
      hasProxy: boolean;
      proxyConfig?: string;
      proxyAddress?: string;
      lastRefreshTime: string;
    }>
    testConnectionRealTime: (proxyConfig?: {
      mode: 'direct' | 'system' | 'manual';
      manualConfig?: {
        httpProxy?: string;
        httpsProxy?: string;
        noProxy?: string;
      };
    }) => Promise<{
      overall: ProxyTestOverall;
      results: ProxyTestSiteResult[];
    }>
    getProxyInfo: (url?: string) => Promise<string>
    setProxyMode: (mode: 'direct' | 'system' | 'manual', config?: any) => Promise<{
      success: boolean;
      error?: string;
    }>
    onTestProgress: (callback: (result: ProxyTestSiteResult) => void) => () => void
  }

  // 快捷键管理
  shortcuts: ShortcutsAPI

  // 本地 CLI 桥接
  cliBridge: CliBridgeAPI

  // 密钥存储
  vault: {
    status: () => Promise<VaultStatus>
    snapshot: () => Promise<VaultSnapshot>
    catalog: () => Promise<{ categories: VaultCategory[]; sources: VaultSource[] }>
    addSecret: (input: VaultSecretInput) => Promise<VaultSecret>
    updateSecret: (id: string, patch: Partial<VaultSecretInput>) => Promise<VaultSecret>
    revealSecret: (id: string) => Promise<string>
    deleteSecret: (id: string) => Promise<void>
    /** 密钥已写进系统剪贴板：让主进程登记内容指纹，局域网剪贴板跳过本轮广播（只传 id） */
    markSecretCopied: (id: string) => Promise<void>
    /** 导出跨设备同步包：整包用备份口令封印，未设置口令时返回 null */
    exportSyncPackage: () => Promise<VaultSyncPackage | null>
    /** 导入跨设备同步包：解封并按 id 合并（本机改过的目录项与更新的密钥优先） */
    importSyncPackage: (pkg: VaultSyncPackage) => Promise<VaultSyncImportResult>
    /** 测试密钥是否有效：只调用各平台的只读接口，不消耗额度；结论同时写入该密钥的 lastCheck */
    probeSecret: (id: string) => Promise<VaultProbeResult>
    addCategory: (name: string) => Promise<VaultCategory>
    updateCategory: (id: string, patch: { name?: string; hidden?: boolean }) => Promise<VaultCategory>
    deleteCategory: (id: string) => Promise<void>
    addSource: (input: { name: string; url?: string; note?: string; probeUrl?: string; probeAuth?: VaultProbeAuth; probeHeader?: string }) => Promise<VaultSource>
    updateSource: (id: string, patch: { name?: string; url?: string; hidden?: boolean; note?: string; pattern?: string; probeUrl?: string; probeAuth?: VaultProbeAuth; probeHeader?: string }) => Promise<VaultSource>
    deleteSource: (id: string) => Promise<void>
    getClipboardWatchEnabled: () => Promise<boolean>
    setClipboardWatchEnabled: (enabled: boolean) => Promise<boolean>
    getClipboardModalAlwaysOnTop: () => Promise<boolean>
    setClipboardModalAlwaysOnTop: (enabled: boolean) => Promise<boolean>
    /** 弹窗置顶保持时长（毫秒），到点自动取消置顶，默认 1000 */
    getClipboardModalOnTopMs: () => Promise<number>
    setClipboardModalOnTopMs: (ms: number) => Promise<number>
    /** 告知主进程弹窗显示状态，用于按设置临时置顶窗口 */
    setClipboardModalVisible: (visible: boolean) => void
    onClipboardCandidate: (callback: (candidate: VaultClipboardCandidate) => void) => () => void
    /** 渲染层挂载后取一次「因窗口加载中而没送出去」的候选，没有则 null */
    peekClipboardCandidate: () => Promise<VaultClipboardCandidate | null>
    getCalibrationSamples: (sourceId: string) => Promise<{ id: string; name: string; value: string }[]>
    applyCalibration: (input: { sourceId: string; mode: 'source' | 'per-secret'; pattern?: string; perSecret?: { id: string; pattern: string }[] }) => Promise<void>
    /** 清空所有密钥值（应用锁忘记密码后「重置」用），返回清掉的条数 */
    clearAllSecrets: () => Promise<number>
  }

  // 应用锁（本地密码）：密码/恢复码只存哈希，明文不落盘
  appLock: {
    status: () => Promise<AppLockStatus>
    setup: (password: string) => Promise<AppLockActionResult>
    unlock: (password: string) => Promise<AppLockActionResult>
    lock: () => Promise<AppLockStatus>
    /** 输一次密码后多少分钟内免输；0 = 每次启动都要输 */
    setUnlockDuration: (minutes: number) => Promise<AppLockActionResult>
    changePassword: (oldPassword: string, newPassword: string) => Promise<AppLockActionResult>
    recover: (recoveryCode: string, newPassword: string) => Promise<AppLockActionResult>
    regenerateRecovery: (password: string) => Promise<AppLockActionResult>
    disable: (password: string) => Promise<AppLockActionResult>
    reset: (confirmText: string) => Promise<AppLockActionResult>
    onLocked: (callback: (status: AppLockStatus) => void) => () => void
  }
}

export interface CliBridgeAPI {
  getStatus: () => Promise<CliBridgeStatus>;
  setEnabled: (enabled: boolean) => Promise<CliBridgeStatus>;
  onInvokeRequest: (callback: (request: CliBridgeRequest) => void) => () => void;
  sendInvokeResponse: (response: CliBridgeResponse) => void;
}

export interface ShortcutsAPI {
  getState: () => Promise<ShortcutState>;
  validate: (accelerator: string, excludeId?: string) => Promise<{ valid: boolean; errorCode?: ShortcutErrorCode }>;
  updateCommand: (commandId: ShortcutCommandId, patch: { accelerator?: string; enabled?: boolean }) => Promise<ShortcutState>;
  upsertPromptBinding: (binding: Omit<PromptShortcutBinding, 'id'> & { id?: string }) => Promise<ShortcutState>;
  removePromptBinding: (id: string) => Promise<ShortcutState>;
  resolveLegacyBinding: (id: string, promptUUID: string) => Promise<void>;
  markInvalidTarget: (id: string) => Promise<void>;
  launcherReady: () => void;
  showLauncher: () => Promise<void>;
  openLauncher: () => Promise<void>;
  hideLauncher: () => Promise<void>;
  executeText: (request: ShortcutExecutionRequest) => Promise<{ success: boolean; pasted: boolean }>;
  navigateMain: (target: 'home' | 'new-prompt' | 'shortcuts', promptUUID?: string) => Promise<void>;
  requestPastePermission: () => Promise<PasteCapability>;
  onLauncherInvocation: (callback: (invocation: ShortcutInvocation) => void) => () => void;
  onNavigateMain: (callback: (payload: { target: 'home' | 'new-prompt' | 'shortcuts'; promptUUID?: string }) => void) => () => void;
  // 注册默认快捷键
  registerDefaults: () => Promise<{ success: boolean; error?: string }>;
  
  // 重新注册快捷键
  reregister: () => Promise<{ success: boolean; error?: string }>;
  
  // 临时禁用快捷键
  temporarilyDisable: () => Promise<{ success: boolean; error?: string }>;
  
  // 恢复快捷键
  restore: () => Promise<{ success: boolean; error?: string }>;
  
  // 检查快捷键是否已注册
  isRegistered: (accelerator: string) => Promise<boolean>;
  
  // 检查快捷键是否可用
  isAvailable: (accelerator: string) => Promise<boolean>;
  
  // 获取已注册的快捷键列表
  getRegistered: () => Promise<string[]>;
  
  // 检查权限并尝试注册快捷键
  checkPermissions: () => Promise<{ hasPermission: boolean; reason?: PasteUnavailableReason }>;
  
  // 监听快捷键事件
  onInsertData: (callback: (promptId?: number) => void) => () => void;
  
  // 监听提示词触发器事件
  onTriggerPrompt: (callback: (promptId: number) => void) => () => void;
}

/**
 * 全局 Window 接口扩展
 */
declare global {
  interface Window {
    electronAPI: ElectronApi,
  }
}
