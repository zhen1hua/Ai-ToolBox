/**
 * 数据库相关类型定义 - 统一管理
 * 从各个分散的类型定义文件整合而来
 */

// 导入 AI 相关类型
import type { AIConfig, AIGenerationHistory } from './ai';
// 导入数据管理相关类型
import type { ExportResult, ImportResult } from './data-management';
// 导入通用类型
import type { PaginationResult } from './common';

export * from './ai';

/**
 * 分类数据模型
 */
export interface Category {
  id?: number;
  uuid: string; // 全局唯一标识符，用于WebDAV同步
  name: string;
  description?: string;
  color?: string;  
  icon?: string;
  parentId?: number;
  isActive: boolean;
  sortOrder?: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 提示词数据模型
 */
export interface Prompt {
  id?: number;
  uuid: string; // 全局唯一标识符，用于WebDAV同步
  title: string;
  content: string;
  description?: string;
  categoryId?: number;
  tags: string[] | string; // 支持数组或字符串格式
  variables?: PromptVariable[];
  isFavorite: boolean;
  useCount: number;
  /** 最近一次复制使用的时间。使用不算修改：不改 updatedAt，也不单独触发云同步 (#488) */
  lastUsedAt?: Date | string;
  version?: number;
  isActive: boolean;
  isJinjaTemplate?: boolean; // 是否为 Jinja 模板
  imageBlobs?: Blob[]; // 图片数据数组，支持多张图片

  /** @deprecated 仅用于迁移旧数据；新快捷键绑定保存在本机偏好设置中。 */
  shortcutKey?: string;
  /** @deprecated 仅用于迁移旧数据。 */
  isShortcutTrigger?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 提示词变量数据模型
 */
export interface PromptVariable {
  id?: number;
  uuid: string; // 全局唯一标识符，用于WebDAV同步
  promptId: number;
  name: string;
  type: 'text' | 'textarea' | 'select' | 'number' | 'boolean' | 'str' | 'int' | 'float' | 'bool' | 'list' | 'dict';
  defaultValue?: string;
  options?: string[];
  required: boolean;
  placeholder?: string;
  description?: string;
  validation?: {
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    min?: number;
    max?: number;
  };
  sortOrder?: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 应用设置数据模型
 */
export interface AppSettings {
  id?: number;
  key: string;
  value: any;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description?: string;
  category?: string;
  isSystem: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 扩展的提示词数据模型
 */
export interface PromptWithRelations extends Prompt {
  category?: Category;
  variableValues?: Record<string, any>;
}

/**
 * 扩展的分类数据模型
 */
export interface CategoryWithRelations extends Category {
  prompts?: Prompt[];
  children?: Category[];
  parent?: Category;
}

/**
 * 提示词查询过滤条件
 */
export interface PromptFilters {
  categoryId?: number | null;
  tags?: string;
  isFavorite?: boolean;
  isActive?: boolean;
  search?: string;
  searchText?: string;
  sortBy?: 'timeDesc' | 'timeAsc' | 'useCount' | 'favorite' | 'title' | 'createdAt' | 'updatedAt';
  page?: number;
  limit?: number;
}

/**
 * 分页查询结果 - 使用统一的 PaginationResult 类型
 */
export type PaginatedResult<T> = PaginationResult<T>;

/**
 * 数据库健康检查结果
 */
export interface DatabaseHealthStatus {
  healthy: boolean;
  missingStores?: string[];
  corruptedStores?: string[];
  repairSuggestions?: string[];
}

/**
 * 数据导出结果 - 使用统一的 ExportResult 类型
 */
export type DatabaseExportResult = ExportResult;

/**
 * 数据导入结果 - 使用统一的 ImportResult 类型
 */
export type DatabaseImportResult = ImportResult;

/**
 * 提示词历史记录数据模型
 */
export interface PromptHistory {
  id?: number;
  uuid: string; // 全局唯一标识符，用于WebDAV同步
  promptId: number;
  title: string;
  content: string;
  description?: string;
  categoryId?: number;
  tags?: string;
  variables?: string;
  isJinjaTemplate?: boolean; // 是否为 Jinja 模板
  imageBlobs?: Blob[]; // 图片数据数组，支持多张图片
  version: number;
  changeDescription?: string; // 变更描述
  createdAt: Date;
}

/**
 * 同步删除标记。
 * 业务表仍然执行硬删除；同步层依靠 tombstone 将删除传播到其他设备。
 */
export interface SyncTombstone {
  id?: number;
  storeName: string;
  collectionName: string;
  recordKey: string;
  recordUuid?: string;
  deletedAt: Date;
  recordSnapshot?: any;
}

/**
 * 提示词填充结果
 */
export interface PromptFillResult {
  originalContent: string;
  filledContent: string;
  variables: Record<string, string>;
  promptVariables: PromptVariable[];
}

/**
 * AI生成历史查询选项
 */
export interface AIGenerationHistoryOptions {
  configId?: string;
  topic?: string;
  status?: 'success' | 'error' | 'pending';
  sortBy?: 'createdAt' | 'topic' | 'status';
  sortOrder?: 'asc' | 'desc';
  page?: number;
  limit?: number;
  search?: string;
}

/**
 * AI生成历史统计信息
 */
export interface AIGenerationHistoryStats {
  total: number;
  successful: number;
  failed: number;
  pending: number;
  totalByConfig: Record<string, number>;
  mostUsedConfigs: {
    configId: string;
    count: number;
  }[];
}

/**
 * 用户数据模型
 * @deprecated 不再使用，保留仅为了向后兼容
 */
export interface User {
  id?: number;
  email: string;
  name?: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 文章数据模型
 * @deprecated 不再使用，保留仅为了向后兼容
 */
export interface Post {
  id?: number;
  title: string;
  content?: string;
  published: boolean;
  authorId: number;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================================================
// 迁移自 PromptHub：GitHub 项目库 / 技能商店 / Agent 项目
// 字段风格对齐 小马过河Ai-ToolBox（id / uuid / createdAt / updatedAt）
// ============================================================================

// ─── GitHub 项目库 ───────────────────────────────────────────────────────────
export type GithubSummarySource = 'ai' | 'github' | 'readme' | 'manual';
export type GithubSort = 'stars' | 'forks' | 'createdAt' | 'updatedAt' | 'name';

export interface GithubProject {
  id?: number;
  uuid: string;
  ownerRepo: string;
  name: string;
  titleZh: string;
  url: string;
  description: string;
  summary: string;
  summarySource: GithubSummarySource;
  categoryId: number | null;
  categoryName: string | null;
  tags: string[];
  stars: number;
  forks: number;
  license: string | null;
  language: string | null;
  topics: string[];
  archived: boolean;
  homepage: string | null;
  readmeExcerpt: string;
  hasSkill: boolean;
  /** GitHub 仓库最后一次代码推送时间（pushed_at）；未知为 null。区别于本地入库/修改时间 */
  pushedAt: Date | null;
  fetchedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface GithubCategory {
  id?: number;
  uuid: string;
  name: string;
  sort: number;
  projectCount: number;
  createdAt: Date;
  updatedAt: Date;
}

/** 抓取/搜索返回的项目草稿（尚未落库，无 id/uuid/时间戳） */
export interface GithubDraft {
  ownerRepo: string;
  name: string;
  titleZh: string;
  url: string;
  description: string;
  summary: string;
  summarySource: GithubSummarySource;
  tags: string[];
  stars: number;
  forks: number;
  license: string | null;
  language: string | null;
  topics: string[];
  archived: boolean;
  homepage: string | null;
  readmeExcerpt: string;
  hasSkill: boolean;
  /** GitHub 仓库最后一次代码推送时间（pushed_at）；未知为 null */
  pushedAt: Date | null;
  /** 导入时指定归属分类（搜索结果可选分类导入） */
  categoryId?: number | null;
  categoryName?: string | null;
  existing?: boolean;
  error?: string;
}

/** 一键更新：主进程「轻量刷新」返回的单个仓库元数据（只来自 GET /repos，不含 README/项目内容） */
export interface GithubRepoMetadata {
  ownerRepo: string;
  stars: number;
  forks: number;
  pushedAt: Date | null;
  description: string;
  language: string | null;
  license: string | null;
  topics: string[];
  archived: boolean;
  homepage: string | null;
}

/** 单个仓库刷新结果：成功带 data，失败带 error，逐条独立不中断整批 */
export interface GithubRefreshResult {
  ownerRepo: string;
  ok: boolean;
  data?: GithubRepoMetadata;
  error?: string;
}

/** WorkBuddy 官方商城技能条目（远程返回结构） */
export interface WbSkillItem {
  skill_id: string;
  name: string;
  display_name_zh?: string;
  display_name_en?: string;
  description?: string;
  description_zh?: string;
  version?: string;
  icon?: string;
  lifecycle_status?: string;
  category?: string;
  /** 官方分类标识数组（与本地库一级目录同名） */
  categories?: string[];
  source?: string;
  tags?: string[];
  /**
   * 使用统计（接口 /skill/list 原样返回）：use_count=使用人数，install_count=安装量。
   * 实测每条都带；用于卡片双数字展示与 use_count / install_count 排序。
   */
  use_stat?: { use_count?: number; install_count?: number };
}

/** 本地已下载技能库条目（索引式对接 H:\workbuddy，不复制文件） */
export interface WbLocalSkillEntry {
  /** 技能安装目录（绝对路径） */
  dir: string;
  /** 技能相对 root 的目录名 */
  folder: string;
  /** 一级分类目录名 */
  categoryDir: string;
  skillId: string;
  name: string;
  version: string;
  categories: string[];
  author: string;
  description: string;
  tags: string[];
  displayNameEn: string;
  pluginName: string;
  license: string;
  homepage: string;
  pkgHash: string;
  downloadedAt: number;
  hasSkillMd: boolean;
  mtimeMs: number;
}

// ─── 技能商店 ─────────────────────────────────────────────────────────────────
export type SkillCategory =
  | 'general' | 'office' | 'dev' | 'ai' | 'data'
  | 'management' | 'deploy' | 'design' | 'security' | 'meta';

export type SkillStoreSourceType =
  | 'official' | 'community' | 'marketplace-json' | 'git-repo' | 'local-dir';

export interface InstalledSkill {
  id?: number;
  uuid: string;
  slug: string;
  name: string;
  description: string;
  content: string;
  source_url?: string;
  source_id?: string;
  source_label?: string;
  source_branch?: string;
  source_directory?: string;
  category: SkillCategory;
  tags: string[];
  icon_url?: string;
  icon_emoji?: string;
  icon_background?: string;
  author?: string;
  version?: string;
  installed_content_hash?: string;
  is_favorite: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SkillStoreSource {
  id?: number;
  uuid: string;
  name: string;
  type: SkillStoreSourceType;
  url: string;
  branch?: string;
  directory?: string;
  enabled: boolean;
  order?: number;
  createdAt: Date;
  updatedAt: Date;
}

/** 远端商店缓存条目（按 sourceId 索引，keyPath 为 id，索引 sourceId） */
export interface RemoteStoreCacheEntry {
  id?: number;
  uuid: string;
  sourceId: string;
  loadedAt: Date;
  catalogComplete: boolean;
  skills: {
    slug: string;
    name: string;
    description: string;
    category: SkillCategory;
    author: string;
    source_url: string;
    source_branch?: string;
    source_directory?: string;
    tags: string[];
    version: string;
    content: string;
    icon_url?: string;
  }[];
  totalCount: number;
  createdAt: Date;
  updatedAt: Date;
}

// ─── Agent 项目 ───────────────────────────────────────────────────────────────
export type AgentScanTool =
  | 'claude-code' | 'cursor' | 'windsurf' | 'codex'
  | 'gemini-cli' | 'kiro' | 'trae' | 'roo-code';

export interface AgentProject {
  id?: number;
  uuid: string;
  /** 扫描器按目录名给的名字（WorkBuddy 会话目录会是 2026-11-14-12-12-28 这种） */
  name: string;
  /**
   * 用户或 AI 起的显示名（中文项目名）。
   * 单独一个字段而不是直接改 name：扫描入库会对已存在记录做全字段覆盖（含 name），
   * 直接改会被下次扫描打回目录名；扫描结果里不带本字段，所以它天然不会被覆盖。
   */
  custom_name?: string;
  path: string;
  tools: AgentScanTool[];
  size_bytes: number;
  file_count?: number;
  is_complete: boolean;
  intro?: string;
  created: string;
  modified: string;
  /** 项目自身 git 远端的 origin（扫描时只读 .git/config 得到）。 */
  git_origin?: string | null;
  /** package.json 的 name；项目改名后它常常还保留着旧值，可用来认亲。 */
  package_name?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * 跨机总览用的「他机项目快照」——只读，不代表本机磁盘上有这个目录。
 *
 * 为什么单独开一个类型而不在 AgentProject 上加 deviceId：
 * agentProjects 表的 path 是唯一索引，且 7 处业务（清理空项目/统计/搬家认亲/规范同步/
 * Git 备份等）都默认「这表全是本机」。把别机记录塞进同一张表会全局误伤。
 * 所以本机记录仍存 agentProjects 表，他机记录只走共享盘 + 内存态展示。
 */
export interface AgentRemoteProject {
  /** 来源机器标识（hostname-xxxxxx，与商城主进程共用） */
  deviceId: string;
  /** 来源主机名，界面展示用 */
  deviceName: string;
  /** 该机器上的绝对路径（在本机打不开） */
  path: string;
  name: string;
  /** 该机器上的显示名（用户/AI 起的中文名；没起过时等于 name） */
  display_name?: string;
  tools: AgentScanTool[];
  size_bytes: number;
  file_count?: number;
  is_complete: boolean;
  created: string;
  modified: string;
  git_origin?: string | null;
  package_name?: string | null;
}

/** 每台机器在共享盘 .wb-sync/agent-projects/<deviceId>.json 写一份的快照 */
export interface AgentRemoteSnapshot {
  schemaVersion: 1;
  deviceId: string;
  deviceName: string;
  /** 该机器最近一次扫描时间（ISO），用于界面提示数据新鲜度 */
  scannedAt: string;
  projects: AgentRemoteProject[];
}

/**
 * 写跨机快照所需的最小字段集。
 * 扫描结果 JSON 与 IndexedDB 记录都满足；比整个 AgentProject 轻，
 * 也明确「只搬这些字段」——不会把 id/createdAt 这类本机元数据带出去。
 */
export type AgentProjectSnapshotInput = Pick<
  AgentProject,
  'name' | 'path' | 'tools' | 'size_bytes' | 'is_complete' | 'created' | 'modified'
> &
  Partial<Pick<AgentProject, 'file_count' | 'git_origin' | 'package_name' | 'custom_name'>>;

// ─── 规范文件同步（三方合并）─────────────────────────────────────────────────

/** 原稿的单个历史版本快照（内容存于软件内部，不依赖磁盘原文件） */
export interface SpecOriginVersion {
  version: number;
  content: string;
  /** 内容哈希，用于「同步时自动检测原稿变化」判定是否生成新版本 */
  hash: string;
  createdAt: Date;
}

/** 原稿：磁盘路径 + 内部版本快照库 */
export interface SpecOrigin {
  id?: number;
  uuid: string;
  name: string;
  /** 用户上传时保存的原稿磁盘路径（便于「打开原稿」与自动检测变化） */
  diskPath: string;
  currentVersion: number;
  versions: SpecOriginVersion[];
  createdAt: Date;
  updatedAt: Date;
}

/** 冲突中的单处（一段同一位置的原稿与项目内容） */
export interface SpecConflictBlock {
  index: number;
  origin: string;
  target: string;
  /** 用户裁决结果，null 表示尚未处理 */
  resolution: 'origin' | 'target' | 'both' | null;
}

/** 项目—原稿挂载关系（baseVersion 为整套机制的灵魂） */
export interface SpecLink {
  id?: number;
  uuid: string;
  /** 项目标识：自选磁盘目录的绝对路径（同时作为项目展示名来源） */
  projectId: string;
  /** 项目目录绝对路径 */
  projectPath: string;
  /** 原稿标识（SpecOrigin.id） */
  originFileId: number;
  /** 项目内规范文件的相对路径，如 docs/DEV_GUIDE.md */
  targetPath: string;
  /** 该项目上次成功同步到的原稿版本号；有未解决冲突时不推进 */
  baseVersion: number;
  /** 该项目累计成功同步（含裁决后写回）的次数，用于列表「更新次数」列 */
  syncCount?: number;
  lastSyncAt: Date | null;
  /** 是否存在未解决冲突 */
  conflictState: boolean;
  /** 未解决冲突块（含用户裁决进度），无冲突时为空 */
  conflicts: SpecConflictBlock[];
  createdAt: Date;
  updatedAt: Date;
}
