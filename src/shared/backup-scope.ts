/**
 * 备份范围（scope）的分组定义与工具函数。
 *
 * 设计要点：
 * - 只暴露 4 个用户可理解的业务组，底层 IndexedDB store 名不外泄。
 * - 组内字段强绑定：勾选一个组会带上它依赖的全部字段，避免残缺数据。
 * - syncTombstones 是云同步专用的删除标记，不暴露给用户，也不进备份组。
 * - 本文件位于 shared 层，不依赖 renderer / main，避免层级倒置。
 */

/**
 * 备份范围分组 id。
 *
 * 注意：'agentProjects' 已不在 BACKUP_GROUP_DEFINITIONS 里（本机磁盘快照，跨机恢复无意义），
 * 但类型里保留它——旧备份文件的 scope 元数据可能还带着这个 id，
 * 删掉会导致 isBackupScope 判定非法、整份旧备份读不出来。保留 id 只是兼容读取，
 * 不会再有任何分组数据被它带进新备份。
 */
export type BackupScopeGroup =
  | 'prompts'
  | 'categories'
  | 'aiConfigs'
  | 'settings'
  | 'github'
  | 'skills'
  | 'agentProjects'
  | 'specs';

export interface BackupGroupDefinition {
  id: BackupScopeGroup;
  /** 该组包含的底层数据字段名（对应 RESTORABLE_DATA_FIELDS 的子集） */
  fields: readonly string[];
  /** i18n 文案 key，由 UI 层翻译 */
  labelKey: string;
  descriptionKey: string;
  /** 该组是否包含明文 API Key，用于触发安全提示与二次确认 */
  containsApiKeys?: boolean;
}

export const BACKUP_GROUP_DEFINITIONS: readonly BackupGroupDefinition[] = [
  {
    id: 'prompts',
    fields: ['prompts', 'promptVariables', 'promptHistories'],
    labelKey: 'dataBackup.scope.prompts',
    descriptionKey: 'dataBackup.scope.promptsDesc'
  },
  {
    id: 'categories',
    fields: ['categories'],
    labelKey: 'dataBackup.scope.categories',
    descriptionKey: 'dataBackup.scope.categoriesDesc'
  },
  {
    id: 'aiConfigs',
    fields: ['aiConfigs', 'quickOptimizationConfigs', 'aiHistory'],
    labelKey: 'dataBackup.scope.aiConfigs',
    descriptionKey: 'dataBackup.scope.aiConfigsDesc',
    containsApiKeys: true
  },
  {
    id: 'settings',
    fields: ['settings'],
    labelKey: 'dataBackup.scope.settings',
    descriptionKey: 'dataBackup.scope.settingsDesc'
  },
  {
    id: 'github',
    fields: ['githubProjects', 'githubCategories'],
    labelKey: 'dataBackup.scope.github',
    descriptionKey: 'dataBackup.scope.githubDesc'
  },
  {
    id: 'skills',
    fields: ['installedSkills', 'skillStoreSources'],
    labelKey: 'dataBackup.scope.skills',
    descriptionKey: 'dataBackup.scope.skillsDesc'
  },
  {
    id: 'specs',
    fields: ['specOrigins', 'specLinks'],
    labelKey: 'dataBackup.scope.specs',
    descriptionKey: 'dataBackup.scope.specsDesc'
  }
];

/** 勾选的组集合。空数组表示未选择任何组。 */
export type BackupScope = BackupScopeGroup[];

/** 完整备份（所有组）。每次返回新数组，避免调用方意外修改常量。 */
export function fullBackupScope(): BackupScope {
  return BACKUP_GROUP_DEFINITIONS.map(group => group.id);
}

/** 取某个组的定义。 */
export function getBackupGroup(id: BackupScopeGroup): BackupGroupDefinition | undefined {
  return BACKUP_GROUP_DEFINITIONS.find(group => group.id === id);
}

/** scope 展开为底层字段名（去重、保持定义顺序）。 */
export function getFieldsForScope(scope: BackupScope): string[] {
  const fields: string[] = [];
  for (const id of scope) {
    const group = getBackupGroup(id);
    if (!group) continue;
    for (const field of group.fields) {
      if (!fields.includes(field)) fields.push(field);
    }
  }
  return fields;
}

/**
 * 从备份 data 里推断它包含哪些组。
 * 只要某组任一字段出现（且为数组）就认为该组存在，兼容旧版部分导出。
 */
export function inferScopeFromData(data: unknown): BackupScope {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const record = data as Record<string, unknown>;
  return BACKUP_GROUP_DEFINITIONS
    .filter(group => group.fields.some(field => Array.isArray(record[field])))
    .map(group => group.id);
}

/**
 * 已废弃、但仍需被旧备份文件识别的分组 id。
 * 只用于「读旧文件不报错」，不会出现在新备份的可选组里，也不会带出任何数据。
 */
const LEGACY_SCOPE_IDS: readonly string[] = ['agentProjects'];

/** 校验是否为结构合法的 scope（允许空数组；不校验是否为空）。 */
export function isBackupScope(value: unknown): value is BackupScope {
  if (!Array.isArray(value)) return false;
  const validIds = new Set<string>([
    ...BACKUP_GROUP_DEFINITIONS.map(group => group.id),
    ...LEGACY_SCOPE_IDS
  ]);
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || !validIds.has(item) || seen.has(item)) return false;
    seen.add(item);
  }
  return true;
}

/** scope 是否至少包含一组。 */
export function hasAnyGroup(scope: BackupScope | undefined): boolean {
  return !!scope && scope.length > 0;
}

/** scope 是否包含明文密钥组。 */
export function scopeContainsApiKeys(scope: BackupScope | undefined): boolean {
  return !!scope && scope.some(id => getBackupGroup(id)?.containsApiKeys === true);
}

/** 按 scope 裁剪数据：只保留勾选组涉及的字段（且只取 data 里实际存在的）。 */
export function filterDataByScope<T extends Record<string, unknown>>(
  data: T,
  scope: BackupScope
): Partial<T> {
  const fields = new Set(getFieldsForScope(scope));
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (fields.has(key)) result[key] = value;
  }
  return result as Partial<T>;
}
