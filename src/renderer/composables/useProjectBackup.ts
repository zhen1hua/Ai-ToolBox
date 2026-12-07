/**
 * 项目备份的渲染层状态：把主进程的 overview 映射成「按项目路径查」的视图，
 * 并提供勾选去向、起名、单个/批量备份等动作。
 *
 * 单独抽出来是因为这些状态要同时被项目管理页的表格、工具栏和抽屉用到，
 * 每个地方各拉一次 overview 会出现「勾了这里、那里没变」的割裂感。
 */

import { computed, ref } from 'vue'

import type {
  ProjectBackupActionResult,
  ProjectBackupOverview,
  ProjectBackupResult,
  ProjectBackupTargets
} from '@shared/types/project-backup'

export interface ProjectBackupViewItem {
  path: string
  name: string
  nameConfirmed: boolean
  enabled: boolean
  localEnabled: boolean
  githubEnabled: boolean
  githubRepo: string | null
  githubUrl: string | null
  lastBackupAt: number | null
  versionCount: number
  lastMessage: string | null
  customRulesText: string | null
  remoteUrl: string | null
  /** 本地备份仓库（裸仓库）目录；还没建过为 null。 */
  localRepoDir: string | null
}

function isFailure(result: unknown): result is ProjectBackupActionResult {
  return !!result && typeof result === 'object' && 'success' in result && (result as ProjectBackupActionResult).success === false
}

const IS_WINDOWS = typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)

/**
 * 路径比较用的规范化 key。
 *
 * 项目列表里的路径来自扫描器/数据库，备份配置里的来自主进程，两者的分隔符
 * （`\` 与 `/`、`//`）和大小写都可能不一致；主进程查找已经规范化，渲染层也必须一致，
 * 否则会出现「明明加了备份却查不到、起名弹窗也不弹」的错位。
 */
export function pathKey(value: string): string {
  const normalized = value.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '')
  return IS_WINDOWS ? normalized.toLowerCase() : normalized
}

function errorOf(result: unknown, fallback: string): string {
  if (result && typeof result === 'object' && 'error' in result && typeof (result as { error?: string }).error === 'string') {
    return (result as { error: string }).error
  }
  return fallback
}

export function useProjectBackup() {
  const api = window.electronAPI?.projectBackup
  const available = !!api

  const overview = ref<ProjectBackupOverview | null>(null)
  const loading = ref(false)
  const lastError = ref('')

  /** 路径 → 备份配置（未加入备份的项目不在里面）。 */
  const byPath = computed(() => {
    const map = new Map<string, ProjectBackupViewItem>()
    for (const item of overview.value?.projects ?? []) {
      map.set(pathKey(item.path), item as ProjectBackupViewItem)
    }
    return map
  })

  const backupRoot = computed(() => overview.value?.backupRoot ?? '')
  const githubConnected = computed(() => overview.value?.githubConnected ?? false)
  const githubLogin = computed(() => overview.value?.githubLogin ?? '')

  async function load(): Promise<void> {
    if (!api) return
    loading.value = true
    try {
      const data = await api.getOverview()
      if (isFailure(data)) {
        lastError.value = data.error ?? '读取备份配置失败'
        return
      }
      overview.value = data
      lastError.value = ''
    } finally {
      loading.value = false
    }
  }

  function itemFor(projectPath: string): ProjectBackupViewItem | null {
    return byPath.value.get(pathKey(projectPath)) ?? null
  }

  /** 勾选备份去向（本地 / GitHub）。 */
  async function setTargets(projectPath: string, targets: ProjectBackupTargets): Promise<void> {
    if (!api) throw new Error('当前环境不支持项目备份')
    const result = await api.setTargets(projectPath, targets)
    if (isFailure(result)) throw new Error(result.error ?? '保存备份去向失败')
    await load()
  }

  /** 首次备份前确认项目名。 */
  async function rename(projectPath: string, name: string): Promise<void> {
    if (!api) throw new Error('当前环境不支持项目备份')
    const result = await api.renameProject(projectPath, name)
    if (isFailure(result)) throw new Error(result.error ?? '保存项目名失败')
    await load()
  }

  /** 把扫描到的项目纳入备份（默认仅本地，名字待确认）。 */
  async function addProject(projectPath: string): Promise<void> {
    if (!api) throw new Error('当前环境不支持项目备份')
    const result = await api.addProject(projectPath)
    if (isFailure(result)) throw new Error(result.error ?? '加入备份失败')
    await load()
  }

  /**
   * 批量备份。返回逐项结果（失败项带原因），调用方负责汇总提示。
   * 未加入备份的项目由调用方先 addProject。
   */
  async function backupMany(paths: string[]): Promise<ProjectBackupResult[]> {
    if (!api) throw new Error('当前环境不支持项目备份')
    const result = await api.backupMany(paths)
    if (isFailure(result)) throw new Error(result.error ?? '备份失败')
    await load()
    return result
  }

  /**
   * 批量备份前的准备：加入未加入的项目 + 统一下次去向。
   * 只写一次配置，避免逐个项目 setTargets 触发 N 次 overview 重算。
   */
  async function prepareBatch(paths: string[], targets: ProjectBackupTargets): Promise<void> {
    if (!api) throw new Error('当前环境不支持项目备份')
    const result = await api.prepareBatch(paths, targets)
    if (isFailure(result)) throw new Error(result.error ?? '准备备份失败')
    await load()
  }

  /** 批量起名（首次备份弹窗）。 */
  async function renameMany(items: { path: string; name: string }[]): Promise<{ path: string; error: string }[]> {
    if (!api) throw new Error('当前环境不支持项目备份')
    const result = await api.renameMany(items)
    if (isFailure(result)) throw new Error(result.error ?? '保存项目名失败')
    await load()
    return result.errors
  }

  async function removeProject(projectPath: string): Promise<void> {
    if (!api) throw new Error('当前环境不支持项目备份')
    const result = await api.removeProject(projectPath)
    if (isFailure(result)) throw new Error(result.error ?? '移除失败')
    await load()
  }

  return {
    available,
    overview,
    loading,
    lastError,
    byPath,
    backupRoot,
    githubConnected,
    githubLogin,
    load,
    itemFor,
    setTargets,
    rename,
    renameMany,
    prepareBatch,
    addProject,
    backupMany,
    removeProject,
    errorOf
  }
}
