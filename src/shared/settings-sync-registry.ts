/**
 * 设置同步登记表（全量设置的单一真相源）
 *
 * 目标：应用里任何「设置 / 配置 / 偏好 / 凭据」的新增，都必须先在这里登记，
 * 再决定它走哪条同步策略。`test/settings/settings-sync-registry.test.ts`
 * 会扫描源码里的存储点，未登记的新设置会让测试变红——这是「后续新功能
 * 自动纳入同步」的落地手段。
 *
 * 三批实施：
 *   第一批（本文件）：登记 + 分类 + 防漏测试 + 冲突裁决纯函数
 *   第二批：云通道（读登记表 → 采集 → 应用级口令加密 → 上传）
 *   第三批：局域网通道 + 双通道冲突回放
 *
 * 同步策略（syncPolicy）语义：
 *   - sync        走设置同步通道，跨设备同步
 *   - device-local 机器专属，永不同步（本机身份 / 本机路径 / 凭据）
 *   - runtime      运行时状态或派生产物，不同步
 *   - data-sync    已由现有数据同步 / 备份通道覆盖，设置通道不重复搬运
 *
 * 敏感字段（secretFields）用点号路径表示数组元素，如 `configs[].password`；
 * 凡带 secretFields 的条目，同步前一律用「应用级口令 + PBKDF2 + AES-GCM」
 * 加密（第二批实现），不复用各存储层自己的 DPAPI / safeStorage 密文——
 * 那些密文换一台机器解不开。
 */

/** 同步策略 */
export type SettingsSyncPolicy = 'sync' | 'device-local' | 'runtime' | 'data-sync';

/** 存储载体类型 */
export type SettingsStorageKind =
  | 'userData-json'
  | 'home-json'
  | 'localStorage'
  | 'indexeddb-store'
  /** settings / syncMetadata 表里的单条键值（不是整张表） */
  | 'app-setting-key';

export interface SettingsSyncEntry {
  /** 稳定唯一 id，协议里用它做键，改名视为破坏性变更 */
  id: string;
  /** 中文显示名，写死不放 i18n：这是开发者维护的清单，不进用户界面 */
  label: string;
  /** 同步策略 */
  policy: SettingsSyncPolicy;
  /** 存储载体 */
  storage: SettingsStorageKind;
  /**
   * 统一定位串：`file:<文件名>` / `localStorage:<key>` / `indexeddb:<store>` /
   * `setting:<表内键>`。防漏测试以它比对源码扫描结果。
   */
  locator: string;
  /** 需要应用级口令加密的字段路径；空表示全明文 */
  secretFields: string[];
  /** 同一配置内机器专属、同步时必须剔除的字段路径 */
  deviceLocalFields: string[];
  /** device-local / runtime / data-sync 必填，说明为什么不同步 */
  reason?: string;
  /** 定义 / 读写该设置的源码文件，便于人工核对 */
  source: string[];
}

const entry = (
  id: string,
  label: string,
  policy: SettingsSyncPolicy,
  storage: SettingsStorageKind,
  locator: string,
  options: Partial<Pick<SettingsSyncEntry, 'secretFields' | 'deviceLocalFields' | 'reason' | 'source'>> = {}
): SettingsSyncEntry => ({
  id,
  label,
  policy,
  storage,
  locator,
  secretFields: options.secretFields ?? [],
  deviceLocalFields: options.deviceLocalFields ?? [],
  ...(options.reason ? { reason: options.reason } : {}),
  source: options.source ?? []
});

/** 登记表版本；同步协议变化时递增 */
export const SETTINGS_SYNC_REGISTRY_VERSION = 1;

/**
 * 全量设置存储点。新增设置时：先加条目，再跑 `yarn test:run test/settings/settings-sync-registry.test.ts`。
 */
export const SETTINGS_SYNC_REGISTRY: readonly SettingsSyncEntry[] = Object.freeze([
  // ── 桌面端配置文件（userData） ────────────────────────────────────────────
  entry('preferences', '用户偏好', 'sync', 'userData-json', 'file:user-preferences.json', {
    deviceLocalFields: [
      'windowSize', 'windowPosition', 'autoLaunch', 'autoStartup',
      'dataSync.lastSyncTime', 'themeSource'
    ],
    source: ['src/main/electron/preferences-manager.ts', 'src/renderer/lib/platform/preferences.ts']
  }),
  entry('workbuddy-account', '账号偏好', 'device-local', 'userData-json', 'file:workbuddy-account.json', {
    reason: '本机选中的登录账号，账号本身由本机凭据管理',
    source: ['src/main/electron/workbuddy-store-ipc.ts']
  }),
  entry('workbuddy-local-index', '本地技能索引缓存', 'runtime', 'userData-json', 'file:workbuddy-local-index.json', {
    reason: '可由技能目录重建的本地索引，不同步',
    source: ['src/main/electron/workbuddy-store-ipc.ts']
  }),
  entry('agency-agents-catalog', 'Agent 角色清单缓存', 'runtime', 'userData-json', 'file:agency-agents-catalog.json', {
    reason: '可由 GitHub 上游重建的角色清单，含临时缓存目录，不同步',
    source: ['src/main/electron/agency-catalog-cache.ts', 'src/main/electron/agency-ipc.ts']
  }),

  // ── 桌面端配置文件（~/.xiaoma-guohe） ────────────────────────────────────
  entry('cloud-storage', '云存储配置', 'sync', 'home-json', 'file:cloud-config.json', {
    secretFields: ['configs[].password'],
    reason: undefined,
    source: ['src/main/cloud/cloud-backup-manager.ts', 'src/main/cloud/storage-config-secrets.ts']
  }),
  entry('mysql-sync-config', '数据库同步配置', 'sync', 'home-json', 'file:mysql-sync-config.json', {
    secretFields: ['password'],
    source: ['src/main/mysql/mysql-config-store.ts']
  }),
  entry('lan-clipboard-config', '局域网剪贴板配置', 'device-local', 'home-json', 'file:lan-clipboard-config.json', {
    secretFields: ['peers[].secret'],
    reason: '含本机 deviceId、监听端口与配对密钥；设备名录由「名录+担保」绑定机制单独同步',
    source: ['src/main/lan-clipboard/config.ts']
  }),
  entry('project-backup-config', '项目备份配置', 'device-local', 'home-json', 'file:project-backup-config.json', {
    secretFields: ['projects[].remoteToken', 'github.token'],
    reason: 'backupRoot / watchDirs / 项目路径强绑定本机磁盘布局',
    source: ['src/main/project-backup/config.ts']
  }),
  entry('cli-bridge', 'CLI 桥接运行时', 'device-local', 'home-json', 'file:cli-bridge.json', {
    secretFields: ['token'],
    reason: '本机回环端口与一次性 token，跨机无意义',
    source: ['src/main/electron/cli-bridge-manager.ts']
  }),
  /**
   * 密钥库：分类、来源（含自定义校验接口/认证方式）、剪贴板偏好、密钥值一起走同步。
   *
   * 密钥值不能同步落盘密文——那份密文的主密钥由系统钥匙串 / DPAPI 保护，
   * 换机解不开。所以整包由主进程用「备份口令」重新 AES-GCM 封印后传输
   * （VaultSyncPackage，见 src/main/vault/vault-store.ts exportSyncPackage），
   * 到对端再用对端主密钥加密落盘。
   *
   * secretFields 故意留空：载荷里只有 encryption 与 sealedValue 两个字段，
   * 值已经是密文，字段级加密器按字段名判断，这里既没有可识别的敏感字段名，
   * 也不应该被再包一层。要加新字段，必须塞进封印包内部，不能平铺到外层。
   */
  entry('vault', '密钥库', 'sync', 'home-json', 'file:vault.json', {
    source: ['src/main/vault/vault-store.ts', 'src/main/electron/vault-ipc.ts']
  }),
  entry('wb-accounts', '账号列表', 'device-local', 'home-json', 'file:accounts.json', {
    secretFields: ['accessToken', 'refreshToken'],
    reason: '登录凭据保存在本机，跨设备同步会扩大泄露面',
    source: ['src/main/electron/workbuddy-store-ipc.ts']
  }),
  entry('wb-category-counts', '分类计数缓存', 'runtime', 'home-json', 'file:category-counts.json', {
    reason: '服务端计数缓存，可由接口重建',
    source: ['src/main/electron/workbuddy-store-ipc.ts']
  }),
  entry('wb-skill-catalog', '技能目录缓存', 'runtime', 'home-json', 'file:skill-catalog.json', {
    reason: '技能市场目录缓存，可由服务端重建',
    source: ['src/main/electron/workbuddy-store-ipc.ts']
  }),
  entry('agent-projects', 'Agent 项目扫描输出', 'runtime', 'home-json', 'file:agent_projects.json', {
    reason: '扫描器派生产物，含本机路径，不同步',
    source: ['src/main/electron/skill-store-ipc.ts']
  }),

  // ── 渲染进程 localStorage ────────────────────────────────────────────────
  entry('web-preferences', 'Web 端偏好', 'sync', 'localStorage', 'localStorage:xiaoma-guohe:web:user-preferences', {
    deviceLocalFields: ['windowSize', 'windowPosition', 'autoLaunch', 'autoStartup', 'dataSync.lastSyncTime'],
    source: ['src/renderer/lib/platform/preferences.ts']
  }),
  entry('web-cloud-storage', 'Web 端云存储配置', 'sync', 'localStorage', 'localStorage:xiaoma-guohe:web:cloud-storage-configs', {
    secretFields: ['[].password'],
    source: ['src/renderer/lib/services/web-cloud-backup.service.ts']
  }),
  entry('web-local-backups', 'Web 本地备份记录', 'runtime', 'localStorage', 'localStorage:xiaoma-guohe:web:local-backups', {
    reason: '备份记录是数据，由备份通道负责，不属于设置',
    source: ['src/renderer/lib/services/local-backup.service.ts']
  }),
  entry('quick-opt-seeded', '快捷优化初始标记', 'runtime', 'localStorage', 'localStorage:xiaoma-guohe:quick-optimization-defaults-seeded', {
    reason: '一次性 seed 标记，与本机数据库状态绑定',
    source: ['src/renderer/lib/services/quick-optimization.service.ts']
  }),
  entry('prompt-import-hint', '提示词导入提示已读', 'sync', 'localStorage', 'localStorage:xiaoma-guohe:prompt-import-hint-dismissed', {
    source: ['src/renderer/components/prompts/PromptEmptyState.vue']
  }),
  entry('theme-legacy', '遗留主题键', 'sync', 'localStorage', 'localStorage:theme', {
    source: ['src/renderer/composables/useTheme.ts', 'src/renderer/main.ts']
  }),
  entry('prompt-display-mode', '提示词显示模式', 'sync', 'localStorage', 'localStorage:prompt_display_mode_v2', {
    source: ['src/renderer/pages/PromptsPage.vue']
  }),
  entry('agency-pretranslate-enabled', '角色名后台预翻译开关', 'sync', 'localStorage', 'localStorage:agency.pretranslate.enabled', {
    source: ['src/renderer/composables/useAgencyPreTranslate.ts']
  }),
  entry('prompt-workspace-last-id', '上次工作区', 'sync', 'localStorage', 'localStorage:prompt_workspace_last_id', {
    source: ['src/renderer/pages/PromptsPage.vue']
  }),
  entry('mobile-prompt-view-mode', '移动端提示词视图', 'sync', 'localStorage', 'localStorage:mobilePromptViewMode', {
    source: ['src/renderer/pages/mobile/MobilePromptPage.vue']
  }),
  entry('prompt-auto-save', '生成后自动保存', 'sync', 'localStorage', 'localStorage:prompt_generation_auto_save', {
    source: ['src/renderer/composables/prompt/usePromptGeneration.ts', 'src/renderer/pages/mobile/MobileAIGeneratorPage.vue']
  }),
  entry('prompt-library-sort', '提示词库排序字段', 'sync', 'localStorage', 'localStorage:prompt_library_sort', {
    source: ['src/renderer/composables/prompt/usePromptLibraryFilters.ts']
  }),
  entry('prompt-library-sort-order', '提示词库排序方向', 'sync', 'localStorage', 'localStorage:prompt_library_sort_order', {
    source: ['src/renderer/composables/prompt/usePromptLibraryFilters.ts']
  }),
  entry('agent-projects-ui', '项目管理页界面状态', 'sync', 'localStorage', 'localStorage:xiaoma-guohe:agent-projects-ui', {
    source: ['src/renderer/pages/AgentProjectsPage.vue']
  }),
  entry('skill-download-rate', '技能下载限速', 'sync', 'localStorage', 'localStorage:xiaomaGuohe.skillDownloadRate', {
    source: ['src/renderer/pages/SkillStorePage.vue']
  }),
  entry('locale', '界面语言', 'sync', 'localStorage', 'localStorage:locale', {
    source: ['src/renderer/i18n/locale-detection.ts']
  }),
  entry('locale-source', '语言来源', 'sync', 'localStorage', 'localStorage:locale-source', {
    source: ['src/renderer/i18n/locale-detection.ts']
  }),
  entry('ai-config-workspace-last-id', '上次 AI 配置', 'sync', 'localStorage', 'localStorage:ai_config_workspace_last_id', {
    source: ['src/renderer/composables/ai/useAIConfigWorkspace.ts']
  }),
  entry('mobile-ai-connection-status', '移动端 AI 连接状态', 'device-local', 'localStorage', 'localStorage:mobile_ai_connection_status', {
    reason: '本机连接状态，跨机无意义',
    source: ['src/renderer/components/mobile/models/connection-status.ts']
  }),
  entry('swipe-back-enabled', '侧滑返回', 'sync', 'localStorage', 'localStorage:swipeBackEnabled', {
    source: ['src/renderer/components/mobile/useSwipeBackGuard.ts']
  }),
  entry('cloud-sync-manifest-repair', '同步清单修复标记', 'runtime', 'app-setting-key', 'setting:__cloudSyncManifestRepair', {
    reason: '同步基础设施元数据，不同步',
    source: ['src/shared/cloud-sync-manifest.ts']
  }),
  entry('settings-sync-checksum-meta', '设置同步改动检测元数据', 'runtime', 'app-setting-key', 'setting:settingsSync.checksumMeta', {
    reason: '设置同步自身的改动检测基线；记录了各条设置的时间戳，跨设备复制会破坏冲突裁决',
    source: ['src/renderer/lib/services/settings-sync-electron-adapter.ts']
  }),
  entry('debug-cloud-backup', '云备份调试开关', 'runtime', 'localStorage', 'localStorage:xiaoma-guohe.debug.cloud-backup', {
    reason: '开发者调试标记，不进同步',
    source: ['src/renderer/lib/services/mobile-cloud-backup.service.ts']
  }),
  entry('debug-database', '数据库调试开关', 'runtime', 'localStorage', 'localStorage:xiaoma-guohe.debug.database', {
    reason: '开发者调试标记，不进同步',
    source: ['src/renderer/lib/services/base-database.service.ts', 'src/renderer/lib/services/database-manager.service.ts']
  }),
  entry('cloud-sync-conflict-log', '云同步冲突日志', 'runtime', 'localStorage', 'localStorage:xiaoma_guohe_cloud_sync_conflict_log', {
    reason: '同步基础设施自身的可观测数据',
    source: ['src/renderer/lib/services/cloud-sync.service.ts']
  }),
  entry('cloud-sync-device-id', '本机同步设备 ID', 'device-local', 'localStorage', 'localStorage:xiaoma_guohe_cloud_sync_device_id', {
    reason: '同步协议用本机身份，跨设备复制会破坏冲突裁决',
    source: ['src/renderer/lib/services/cloud-sync.service.ts']
  }),
  entry('cloud-sync-last-attempt', '上次自动同步尝试', 'runtime', 'localStorage', 'localStorage:xiaoma_guohe_cloud_sync_last_auto_attempt_at', {
    reason: '本机调度状态，不同步',
    source: ['src/renderer/lib/services/cloud-sync.service.ts']
  }),
  entry('cloud-sync-pending-change', '待同步变更标记', 'runtime', 'localStorage', 'localStorage:xiaoma_guohe_cloud_sync_pending_change', {
    reason: '本机调度状态，不同步',
    source: ['src/renderer/lib/services/cloud-sync.service.ts']
  }),
  entry('cloud-sync-restore-suspension', '恢复暂停标记', 'runtime', 'localStorage', 'localStorage:xiaoma_guohe_cloud_sync_restore_suspensions', {
    reason: '本机调度状态，不同步',
    source: ['src/renderer/lib/services/cloud-sync.service.ts']
  }),

  // ── IndexedDB 配置类 store ───────────────────────────────────────────────
  entry('settings-store', '通用设置表', 'data-sync', 'indexeddb-store', 'indexeddb:settings', {
    secretFields: ['value'],
    reason: 'settings 表已在既有数据同步 / 备份通道内，设置通道不重复搬运',
    source: ['src/renderer/lib/services/app-settings.service.ts', 'src/renderer/lib/services/base-database.service.ts']
  }),
  entry('ai-configs', 'AI 模型配置', 'data-sync', 'indexeddb-store', 'indexeddb:ai_configs', {
    secretFields: ['apiKey', 'secretKey'],
    reason: 'AI 配置随业务数据同步；API Key 必须走应用级口令加密',
    source: ['src/renderer/lib/services/ai-config.service.ts', 'src/renderer/lib/services/base-database.service.ts']
  }),
  entry('quick-optimization-configs', '快捷优化配置', 'data-sync', 'indexeddb-store', 'indexeddb:quick_optimization_configs', {
    reason: '随业务数据同步',
    source: ['src/renderer/lib/services/quick-optimization.service.ts', 'src/renderer/lib/services/base-database.service.ts']
  }),
  entry('sync-tombstones', '同步删除标记', 'runtime', 'indexeddb-store', 'indexeddb:syncTombstones', {
    reason: '同步元数据，不同步',
    source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('sync-metadata', '同步元数据表', 'runtime', 'indexeddb-store', 'indexeddb:syncMetadata', {
    reason: '同步协议基线状态，不同步',
    source: ['src/renderer/lib/services/base-database.service.ts', 'src/renderer/lib/services/database-manager.service.ts']
  }),
  entry('web-backups', 'Web 备份记录表', 'runtime', 'indexeddb-store', 'indexeddb:backups', {
    reason: '备份数据由备份通道负责，不属于设置',
    source: ['src/renderer/lib/services/local-backup.service.ts']
  }),

  // ── settings / syncMetadata 表内的单条设置键 ───────────────────────────────
  entry('setting-backup-directory', '备份目录', 'device-local', 'app-setting-key', 'setting:backup.directory', {
    reason: '本机磁盘路径，跨机无意义',
    source: ['src/shared/backup-directory.ts', 'src/renderer/lib/services/backup-location.service.ts']
  }),
  entry('setting-backup-device-id', '备份同步本机标识', 'device-local', 'app-setting-key', 'setting:backup.device.id', {
    reason: '本机备份同步身份，跨机复制会导致序号冲突',
    source: ['src/renderer/lib/services/local-backup.service.ts']
  }),
  entry('setting-backup-sync-counter', '备份同步序号', 'device-local', 'app-setting-key', 'setting:backup.sync.counter', {
    reason: '本机备份同步序号，设备专属',
    source: ['src/renderer/lib/services/local-backup.service.ts']
  }),
  entry('setting-backup-sync-checkpoint', '备份同步进度', 'device-local', 'app-setting-key', 'setting:backup.sync.checkpoint', {
    reason: '本机已读备份进度，按设备分别记录',
    source: ['src/shared/backup-sync.ts']
  }),
  entry('setting-auto-backup-enabled', '自动备份开关', 'sync', 'app-setting-key', 'setting:cloud.backup.auto.enabled', {
    source: ['src/renderer/lib/services/automatic-backup.service.ts']
  }),
  entry('setting-auto-backup-interval', '自动备份间隔', 'sync', 'app-setting-key', 'setting:cloud.backup.auto.intervalMinutes', {
    source: ['src/renderer/lib/services/automatic-backup.service.ts']
  }),
  entry('setting-auto-backup-retention', '自动备份保留数', 'sync', 'app-setting-key', 'setting:cloud.backup.auto.retention', {
    source: ['src/renderer/lib/services/cloud-retention-settings.ts']
  }),
  entry('setting-settings-sync-enabled', '设置自动同步开关', 'sync', 'app-setting-key', 'setting:settings.sync.auto.enabled', {
    source: ['src/renderer/lib/services/settings-sync-scheduler.ts']
  }),
  entry('setting-settings-sync-interval', '设置自动同步间隔', 'sync', 'app-setting-key', 'setting:settings.sync.auto.intervalMinutes', {
    source: ['src/renderer/lib/services/settings-sync-scheduler.ts']
  }),
  entry('setting-cloud-sync-enabled', '云同步开关', 'sync', 'app-setting-key', 'setting:cloud.sync.enabled', {
    source: ['src/renderer/lib/services/cloud-sync.service.ts']
  }),
  entry('setting-cloud-sync-interval', '云同步间隔', 'sync', 'app-setting-key', 'setting:cloud.sync.intervalMinutes', {
    source: ['src/renderer/lib/services/cloud-sync.service.ts']
  }),
  entry('setting-github-tag-zh-lastrun', '标签中文化上次运行', 'runtime', 'app-setting-key', 'setting:github.tagZh.lastRun', {
    reason: '本机节流时间戳，不同步',
    source: ['src/renderer/pages/GithubProjectsPage.vue']
  }),
  entry('setting-mysql-sync-state', '数据库同步本地状态', 'runtime', 'app-setting-key', 'setting:mysqlSync.state', {
    reason: '本机同步游标状态，不同步',
    source: ['src/renderer/lib/services/mysql-sync.service.ts']
  }),
  entry('setting-mysql-sync-baseline', '数据库同步基线', 'runtime', 'app-setting-key', 'setting:mysqlSync.baseline', {
    reason: '本机记录索引基线，不同步',
    source: ['src/renderer/lib/services/mysql-sync.service.ts']
  }),

  // ── IndexedDB 业务数据 store（显式登记，说明由数据同步负责） ──────────────
  entry('data-categories', '分类', 'data-sync', 'indexeddb-store', 'indexeddb:categories', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-prompts', '提示词', 'data-sync', 'indexeddb-store', 'indexeddb:prompts', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-prompt-variables', '提示词变量', 'data-sync', 'indexeddb-store', 'indexeddb:promptVariables', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-prompt-histories', '提示词历史', 'data-sync', 'indexeddb-store', 'indexeddb:promptHistories', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-ai-history', 'AI 生成历史', 'data-sync', 'indexeddb-store', 'indexeddb:ai_generation_history', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-github-projects', 'GitHub 项目库', 'data-sync', 'indexeddb-store', 'indexeddb:githubProjects', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-github-categories', 'GitHub 项目分类', 'data-sync', 'indexeddb-store', 'indexeddb:githubCategories', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-installed-skills', '已安装技能', 'data-sync', 'indexeddb-store', 'indexeddb:installedSkills', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-skill-store-sources', '技能来源', 'data-sync', 'indexeddb-store', 'indexeddb:skillStoreSources', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-remote-store-cache', '远端商店缓存', 'runtime', 'indexeddb-store', 'indexeddb:remoteStoreCache', {
    reason: '服务端数据缓存，可重建', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-agent-projects', 'Agent 项目', 'device-local', 'indexeddb-store', 'indexeddb:agentProjects', {
    reason: '本机磁盘快照（path 只在本机有效）；跨机总览走共享盘 .wb-sync/agent-projects 只读汇总，不参与逐条合并',
    source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-spec-origins', '规格来源', 'data-sync', 'indexeddb-store', 'indexeddb:specOrigins', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  }),
  entry('data-spec-links', '规格链接', 'data-sync', 'indexeddb-store', 'indexeddb:specLinks', {
    reason: '业务数据，由既有数据同步负责', source: ['src/renderer/lib/services/base-database.service.ts']
  })
]);

/** 源码扫描时的豁免清单：这些是构建产物 / 第三方标记文件，不是设置存储点 */
export const SETTINGS_SYNC_SCAN_EXCLUSIONS: readonly { locator: string; reason: string }[] = Object.freeze([
  { locator: 'file:backup-manifest.json', reason: '云备份产物清单' },
  { locator: 'file:manifest.json', reason: '云同步产物清单' },
  { locator: 'file:manifest.backup.json', reason: '云同步产物清单备份' },
  { locator: 'file:sync-manifest.json', reason: '云同步产物清单' },
  { locator: 'file:sync-manifest.backup.json', reason: '云同步产物清单备份' },
  { locator: 'file:.next.json', reason: '索引双缓冲落盘的临时文件名（rename 前的中转），不是设置文件' },
  { locator: 'file:composer.json', reason: '项目扫描器识别第三方 PHP 项目的标记文件' },
  { locator: 'file:package.json', reason: '项目扫描器识别 Node 项目的标记文件 / 应用自身依赖清单' },
  { locator: 'file:plugin.json', reason: '第三方插件元数据' },
  { locator: 'file:_meta.json', reason: '技能包元数据' },
  { locator: 'file:.part.json', reason: '下载过程临时文件' },
  { locator: 'file:legacy-github.json', reason: '旧版 GitHub 缓存，只读迁移用' },
  { locator: 'file:catalog.json', reason: '技能目录运行时索引' },
  { locator: 'file:master-key.enc', reason: '密钥存储主密钥，由系统钥匙串加密，禁止同步' },
  { locator: 'file:update-state.json', reason: '更新检查的缓存（上次检查时间与版本），可重建，不是设置' },
  { locator: 'file:sources.json', reason: '提示词来源清单的运行时缓存（远端提交、拉取时间），可重建，不是设置' },
  { locator: 'file:error.json', reason: '来源拉取失败的运行时错误缓存，下次刷新即覆盖，不是设置' },
  { locator: 'file:translations-index.json', reason: '角色译文索引映射（blob SHA → 中文标题/简介）的运行时缓存，可由译文目录重建，不是设置' },
  { locator: 'file:zh-names.json', reason: '上游中文名表的本地缓存，按清单 commit 重建，不是设置' },
  { locator: 'localStorage:xiaoma-demo:prompt-ids', reason: '演示数据标记：记录本应用写入的演示提示词 id，清理时只删自己写的，不是设置' },
  { locator: 'localStorage:master-key.enc', reason: '源码扫描对密钥文件名的误报，实际不写 localStorage' }
]);

/** 仅取走设置同步通道需要搬运的条目 */
export function getSyncableSettings(): SettingsSyncEntry[] {
  return SETTINGS_SYNC_REGISTRY.filter(item => item.policy === 'sync');
}

/** 取所有需要应用级口令加密的字段路径（按条目分组） */
export function getSecretFieldEntries(): { id: string; locator: string; fields: string[] }[] {
  return SETTINGS_SYNC_REGISTRY
    .filter(item => item.secretFields.length > 0)
    .map(item => ({ id: item.id, locator: item.locator, fields: item.secretFields }));
}

export function findSettingByLocator(locator: string): SettingsSyncEntry | undefined {
  return SETTINGS_SYNC_REGISTRY.find(item => item.locator === locator);
}

export function findSettingById(id: string): SettingsSyncEntry | undefined {
  return SETTINGS_SYNC_REGISTRY.find(item => item.id === id);
}

/**
 * 登记表自检。返回问题列表，空数组表示健康。
 * 防漏测试会调用它，避免「写了条目但漏填理由 / id 重复」这类低级错误。
 */
export function validateSettingsSyncRegistry(): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const locators = new Set<string>();

  for (const item of SETTINGS_SYNC_REGISTRY) {
    if (!item.id || ids.has(item.id)) problems.push(`id 重复或为空: ${item.id}`);
    ids.add(item.id);
    if (!item.locator || locators.has(item.locator)) problems.push(`locator 重复或为空: ${item.locator}`);
    locators.add(item.locator);
    if (!item.label) problems.push(`${item.id}: 缺少中文名`);
    if (item.policy !== 'sync' && !item.reason) {
      problems.push(`${item.id}: policy=${item.policy} 必须填写不同步理由`);
    }
    if (item.policy === 'sync' && item.reason) {
      problems.push(`${item.id}: policy=sync 不应带 reason`);
    }
    if (item.policy === 'runtime' && item.secretFields.length > 0) {
      problems.push(`${item.id}: runtime 条目不应声明 secretFields`);
    }
    if (item.storage === 'localStorage' && !item.locator.startsWith('localStorage:')) {
      problems.push(`${item.id}: localStorage 存储 locator 前缀错误`);
    }
    if ((item.storage === 'home-json' || item.storage === 'userData-json') && !item.locator.startsWith('file:')) {
      problems.push(`${item.id}: 文件存储 locator 前缀错误`);
    }
    if (item.storage === 'indexeddb-store' && !item.locator.startsWith('indexeddb:')) {
      problems.push(`${item.id}: IndexedDB 存储 locator 前缀错误`);
    }
    if (item.storage === 'app-setting-key' && !item.locator.startsWith('setting:')) {
      problems.push(`${item.id}: 表内键 locator 前缀错误`);
    }
  }
  return problems;
}

/** 一次同步写入的冲突裁决输入 */
export interface SettingConflictInput {
  id: string;
  /** ISO 8601 时间戳；解析失败视为最早 */
  updatedAt: string;
  /** 设备 ID，用于时间戳相同时的稳定裁决 */
  deviceId: string;
}

/**
 * 冲突裁决：时间戳优先，时间相同则按 deviceId 字典序取大者。
 * 纯函数，无副作用，云通道与局域网通道共用，保证双通道裁决一致。
 */
export function resolveSettingConflict<T extends SettingConflictInput>(local: T, remote: T): T {
  if (local.id !== remote.id) {
    throw new Error(`冲突裁决要求同一设置项：${local.id} vs ${remote.id}`);
  }
  const localTime = Date.parse(local.updatedAt);
  const remoteTime = Date.parse(remote.updatedAt);
  const l = Number.isFinite(localTime) ? localTime : 0;
  const r = Number.isFinite(remoteTime) ? remoteTime : 0;
  if (l !== r) return l > r ? local : remote;
  return local.deviceId >= remote.deviceId ? local : remote;
}
