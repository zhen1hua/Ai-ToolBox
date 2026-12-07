<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, computed, watch, nextTick, h } from 'vue'
import {
  NButton, NDataTable, NSpin, NEmpty, NTag,
  NModal, NInput, NInputNumber, useMessage, NSpace, NAlert, NPopconfirm, NProgress, NCheckboxGroup, NCheckbox,
  NSelect, NDropdown,
  type DataTableColumns,
} from 'naive-ui'
import { NIcon } from 'naive-ui'
import { Refresh, Trash, Folder, Bolt, Pencil, Eraser, AlertTriangle, LayoutSidebarLeftCollapse, LayoutSidebarLeftExpand, Search, FileDiff, History, CloudDownload } from '@vicons/tabler'
import { api } from '~/lib/api'
import { streamGeneration } from '~/lib/utils/ai-request'
import { useAgentProjects, displayName, isGenericName } from '~/composables/useAgentProjects'
import type { AgentProjectRow } from '~/composables/useAgentProjects'
import { useProjectBackup, pathKey } from '~/composables/useProjectBackup'
import { useSpecSync } from '~/composables/useSpecSync'
import { useStatusBarFeed } from '~/composables/useStatusBarFeed'
import type { SyncReport } from '~/composables/useSpecSync'
import type { AgentProject, AgentScanTool } from '@shared/types/database'
import type { CleanPlan } from '@shared/types/clean-plan'
import { normalizeProjectScope } from '@shared/clean-plan-utils'
import { DEFAULT_CLEAN_STALE_DAYS, cleanFreshHintText, isFreshCleanTarget } from '@shared/clean-freshness'
import type { LocalFreshness, PrecheckResult, RemoteStatus } from '@shared/types/project-backup'
import { isOpaqueRepoName, repoNameFor } from '@shared/repo-name'
import { toRepositoryWebUrl } from '@shared/repo-url'
import ProjectBackupDrawer from '@/components/project-backup/ProjectBackupDrawer.vue'

const message = useMessage()
const {
  isLoading,
  isScanning,
  activeTool,
  sourceFilter,
  projects,
  filteredProjects,
  toolCounts,
  sourceOptions,
  sourceScopedRows,
  totalSizeFormatted,
  emptyProjects,
  loadProjects,
  loadRemoteProjects,
  publishSnapshot,
  setSourceFilter,
  scanProjects,
  deleteProject,
  clearEmptyProjects,
  setActiveTool,
  setIntro,
  setCustomName,
  recalcSizes,
  humanSize,
} = useAgentProjects()

// 扫描器环境状态
const envOk = ref<boolean | null>(null)
const envMessage = ref('')

const toolOptions = computed(() => [
  { label: '全部', value: 'all' as const, count: sourceScopedRows.value.length },
  ...Object.entries(toolCounts.value).map(([tool, count]) => ({
    label: tool,
    value: tool as AgentScanTool | 'all',
    count,
  })),
])

// ─── 界面状态持久化：重启后保持上次关闭时的样子，并随设置同步跨设备 ───────
// localStorage 键已登记进 settings-sync-registry（id: agent-projects-ui，policy=sync），
// MySQL / WebDAV / 便携配置包三条通道都会自动带上它。
const UI_STATE_KEY = 'xiaoma-guohe:agent-projects-ui'

interface AgentProjectsUiState {
  navCollapsed: boolean
  activeTool: string
  searchText: string
  /** 用户拖拽调整后的列宽（列 key → 像素），未拖过的列不在里面。 */
  colWidths: Record<string, number>
  /**
   * 清理临时文件：最近多少天内动过的项目默认不勾选。0 = 不按新鲜度过滤。
   * 默认 180 天——半年没碰的项目，构建产物清掉基本不会影响手上的活。
   */
  cleanStaleDays: number
}

const DEFAULT_UI_STATE: AgentProjectsUiState = {
  navCollapsed: false,
  activeTool: 'all',
  searchText: '',
  colWidths: {},
  cleanStaleDays: DEFAULT_CLEAN_STALE_DAYS,
}

function loadAgentProjectsUiState(): AgentProjectsUiState {
  try {
    const raw = localStorage.getItem(UI_STATE_KEY)
    if (!raw) return { ...DEFAULT_UI_STATE }
    const parsed = JSON.parse(raw) as Partial<AgentProjectsUiState>
    const colWidths: Record<string, number> = {}
    if (parsed.colWidths && typeof parsed.colWidths === 'object') {
      for (const [key, value] of Object.entries(parsed.colWidths)) {
        if (typeof value === 'number' && value >= 40 && value <= 1200) colWidths[key] = Math.round(value)
      }
    }
    return {
      navCollapsed: parsed.navCollapsed === true,
      activeTool: typeof parsed.activeTool === 'string' ? parsed.activeTool : 'all',
      searchText: typeof parsed.searchText === 'string' ? parsed.searchText : '',
      colWidths,
      cleanStaleDays:
        typeof parsed.cleanStaleDays === 'number' &&
        parsed.cleanStaleDays >= 0 &&
        parsed.cleanStaleDays <= 3650
          ? Math.round(parsed.cleanStaleDays)
          : DEFAULT_UI_STATE.cleanStaleDays,
    }
  } catch {
    return { ...DEFAULT_UI_STATE }
  }
}

const savedUiState = loadAgentProjectsUiState()
const navCollapsed = ref(savedUiState.navCollapsed)
// searchText 必须在下面的 watch 之前声明：watch 的侦听源数组在注册时就会求值，
// 放到后面会触发 TDZ（Cannot access before initialization），整个页面白屏。
const searchText = ref(savedUiState.searchText)
const colWidths = ref<Record<string, number>>({ ...savedUiState.colWidths })
/** 清理临时文件：最近 N 天内动过的项目默认不勾（0 = 关闭该规则）。默认 180 天。 */
const cleanStaleDays = ref<number>(savedUiState.cleanStaleDays)

const feed = useStatusBarFeed()

// 拖列宽时 colWidths 会每帧变化，攒一下再落盘，避免拖动过程中反复写 localStorage
let uiStateSaveTimer: ReturnType<typeof setTimeout> | null = null
function flushUiState(): void {
  if (uiStateSaveTimer) {
    clearTimeout(uiStateSaveTimer)
    uiStateSaveTimer = null
  }
  try {
    const state: AgentProjectsUiState = {
      navCollapsed: navCollapsed.value,
      activeTool: String(activeTool.value),
      searchText: searchText.value,
      colWidths: { ...colWidths.value },
      cleanStaleDays: cleanStaleDays.value,
    }
    localStorage.setItem(UI_STATE_KEY, JSON.stringify(state))
  } catch {
    // localStorage 不可用时界面状态存不进去就算了，不影响功能。
  }
}

watch(
  [navCollapsed, activeTool, searchText, colWidths, cleanStaleDays],
  () => {
    if (uiStateSaveTimer) clearTimeout(uiStateSaveTimer)
    uiStateSaveTimer = setTimeout(flushUiState, 300)
  },
  { deep: true }
)

// 恢复上次的工具筛选（activeTool 在 composable 里，setup 阶段直接 set 即可，
// 项目列表晚一点加载也不影响——过滤是响应式的）。
if (savedUiState.activeTool && savedUiState.activeTool !== 'all') {
  setActiveTool(savedUiState.activeTool as AgentScanTool)
}

const showIntroModal = ref(false)
const introTarget = ref<AgentProject | null>(null)
/** 弹窗里的显示名（保存时才写 custom_name） */
const introName = ref('')
/** 名称输入框：双击改名打开弹窗后自动聚焦，键盘可直接输入 */
const introNameRef = ref<{ focus: () => void } | null>(null)
/** 弹窗形态：已有简介默认展示，没有简介默认编辑；展示态点「编辑」切到编辑态 */
const introMode = ref<'view' | 'edit'>('edit')
const introText = ref('')
const isGeneratingIntro = ref(false)
const cleaningTemp = ref(false)
const clearingEmpty = ref(false)

// ─── 项目管理页整合规范同步：搜索 → 勾选 → 批量挂载并同步 ───────────────
const checkedPaths = ref<string[]>([])
const spec = useSpecSync()
const showSpecModal = ref(false)
const selectedOriginIds = ref<number[]>([])
const specReport = ref<SyncReport | null>(null)
const showSpecReport = ref(false)

// ─── Git 备份：勾选去向 + 一键批量 ─────────────────────────────────────
const pb = useProjectBackup()
// 模板只解包顶层 ref，pb 里的 computed 要单独取出来用
const pbBackupRoot = pb.backupRoot
const pbGithubConnected = pb.githubConnected
const pbGithubLogin = pb.githubLogin
const backupBusy = ref(false)

// ─── 只读检查更新（远端走 GitHub API，本地比 statusMatrix，两边都不写东西） ──
const remoteStatuses = ref<Record<string, RemoteStatus>>({})
const localFreshnesses = ref<Record<string, LocalFreshness>>({})
const remoteChecking = ref(false)

/** 检查远端有没有比本地更新的提交 + 本地备份是否最新；force=false 时主进程有 60 秒缓存。 */
async function checkRemoteUpdates(force = false, quiet = false) {
  const backupApi = window.electronAPI?.projectBackup
  if (!backupApi?.checkRemote || remoteChecking.value) return
  remoteChecking.value = true
  try {
    const [remoteSettled, localSettled] = await Promise.allSettled([
      backupApi.checkRemote(undefined, force),
      backupApi.checkLocal ? backupApi.checkLocal(undefined, force) : Promise.resolve([])
    ])

    if (localSettled.status === 'fulfilled' && Array.isArray(localSettled.value)) {
      const nextLocal: Record<string, LocalFreshness> = {}
      for (const fresh of localSettled.value) nextLocal[pathKey(fresh.path)] = fresh
      localFreshnesses.value = nextLocal
    }

    if (remoteSettled.status === 'fulfilled' && Array.isArray(remoteSettled.value)) {
      const list = remoteSettled.value
      const localList = localSettled.status === 'fulfilled' && Array.isArray(localSettled.value) ? localSettled.value : []
      if (list.length === 0 && localList.length === 0) {
        // 什么都没启用时给个说明，否则点了按钮像没反应。
        if (!quiet) message.info('还没有启用 Git 备份的项目：先勾选项目，点「Git 备份」加入并选择去向')
        return
      }
      const next: Record<string, RemoteStatus> = {}
      for (const status of list) next[pathKey(status.path)] = status
      remoteStatuses.value = next
    }
  } catch (error) {
    console.warn('[checkRemoteUpdates] 检查更新失败:', error)
  } finally {
    remoteChecking.value = false
  }
}

interface RemoteBadge {
  text: string
  type: 'default' | 'success' | 'warning' | 'info' | 'error'
  title: string
}

/** 未查成的原因 → 一个短标签，避免整列都是空白看不出为什么。 */
const REMOTE_REASON_LABEL: Record<string, string> = {
  'no-git': '非 git',
  'no-remote': '无远端',
  'not-github': '非 GitHub',
  'empty-repo': '无提交',
  'no-branch': '分支不一致',
  'need-token': '需 Token',
  error: '检查失败',
}

function remoteBadge(projectPath: string): RemoteBadge | null {
  const status = remoteStatuses.value[pathKey(projectPath)]
  if (!status) return null

  if (!status.checked) {
    // 「非 git / 无远端」是绝大多数项目的常态，显示成短横线，别让整列都是标签。
    if (status.reason === 'no-git' || status.reason === 'no-remote') {
      return { text: '—', type: 'default', title: status.message ?? '' }
    }
    return {
      text: REMOTE_REASON_LABEL[status.reason ?? 'error'] ?? '未检查',
      type: 'default',
      title: status.message ?? '没有检查',
    }
  }

  const behind = status.behindBy
  const ahead = status.aheadBy
  const commit = status.latestCommit
  const commitHint = commit
    ? `${commit.message || '(无说明)'}\n${commit.author} · ${commit.date ? new Date(commit.date).toLocaleString() : ''}`.trim()
    : ''

  if (status.upToDate) {
    return { text: '已最新', type: 'success', title: `与远端 ${status.branch} 一致\n${commitHint}`.trim() }
  }

  // 本地有未推送的提交、远端又没有新提交：这不是「两边有差异」，只是还没推。
  if (status.localHasUnpushed && status.behindBy === 0) {
    return {
      text: '待推送',
      type: 'info',
      title: `本地有提交还没推上去\n与远端 ${status.branch} 相比没有新提交`
    }
  }

  const parts: string[] = []
  if (behind && behind > 0) parts.push(`↓${behind}`)
  if (ahead && ahead > 0) parts.push(`↑${ahead}`)

  if (parts.length === 0) {
    // 指向不同提交但算不出差多少（本地提交还没推、远端历史对不上）。
    return { text: '有差异', type: 'warning', title: status.message ?? '两边历史不一致' }
  }

  const lines: string[] = []
  if (behind && behind > 0) lines.push(`远端有 ${behind} 个新提交，可以拉下来`)
  if (ahead && ahead > 0) lines.push(`本地有 ${ahead} 个提交还没推上去`)
  if (status.localHasUnpushed && !(ahead && ahead > 0)) lines.push('本地也有提交还没推上去')
  if (commitHint) lines.push(commitHint)

  return {
    text: parts.join(' '),
    type: behind && behind > 0 ? 'warning' : 'info',
    title: lines.join('\n\n'),
  }
}

/** 批量备份前统一确认去向（本次操作的选择，不覆盖各行的长期设置）。 */
const showTargetsModal = ref(false)
const targetLocal = ref(true)
const targetGithub = ref(false)

/** 首次备份要起名：一次把所有未命名的项目列出来让用户填。 */
const showNameModal = ref(false)
const nameDrafts = ref<{ path: string; name: string }[]>([])
const pendingBackupPaths = ref<string[]>([])

/** 首次推 GitHub 前的预检：会建成什么仓名、账号里有没有长得像的旧备份仓。 */
const showPrecheckModal = ref(false)
const precheckBusy = ref(false)
const precheckResult = ref<PrecheckResult | null>(null)
const precheckPath = ref('')
/** 除了当前展示的这个，还有几个项目会各自新建仓库。 */
const precheckRestCount = ref(0)
const precheckRuleText = computed(() =>
  precheckResult.value?.localEntries.length
    ? precheckResult.value.localEntries.slice(0, 6).join('、') +
      (precheckResult.value.localEntries.length > 6
        ? ` 等 ${precheckResult.value.localEntries.length} 项`
        : '')
    : '（读不到根目录）'
)

const drawerOpen = ref(false)
const drawerPath = ref('')
const drawerName = ref('')
const drawerRules = ref<string | null>(null)

/** 备份状态文案：一行字说明这个项目备到哪、备过几次。 */
function backupStatusText(item: ReturnType<typeof pb.itemFor>): string {
  if (!item) return '未加入备份'
  if (item.versionCount > 0) {
    const when = item.lastBackupAt ? new Date(item.lastBackupAt) : null
    const stamp = when
      ? `${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
      : ''
    return `${item.versionCount} 个版本${stamp ? ` · ${stamp}` : ''}`
  }
  if (!item.localEnabled && !item.githubEnabled) return '未选择备份去向'
  return '尚未备份'
}

/** 点「备份所选」：先确认这次备到哪，再处理起名，最后串行执行。 */
function openBackupTargets() {
  if (!pb.available) {
    message.error('当前环境不支持项目备份')
    return
  }
  if (checkedPaths.value.length === 0) {
    message.warning('先勾选要备份的项目')
    return
  }
  if (!pb.backupRoot.value && !pb.githubConnected.value) {
    message.warning('还没有设置备份目录，也没有填 GitHub Token：请先到 设置 → 项目备份 里配一个')
    return
  }
  // 默认值取所选项目现有的勾选：都勾过 GitHub 就默认带 GitHub。
  const items = checkedPaths.value.map((p) => pb.itemFor(p))
  targetLocal.value = pb.backupRoot.value
    ? !(items.length > 0 && items.every((i) => i && !i.localEnabled && i.githubEnabled))
    : false
  targetGithub.value = items.length > 0 && items.every((i) => !!i?.githubEnabled)
  showTargetsModal.value = true
}

/**
 * 首次推 GitHub 前的预检。
 *
 * @returns true 表示可以直接继续备份；false 表示已经弹出预检面板，等用户确认。
 * 预检本身失败（限流、网络）不阻断备份，只提示一下。
 */
async function maybePrecheck(paths: string[]): Promise<boolean> {
  if (!targetGithub.value) return true
  const pending = paths.filter((p) => {
    const item = pb.itemFor(p)
    return Boolean(item && item.githubEnabled && !item.githubRepo)
  })
  if (pending.length === 0) return true

  const api = window.electronAPI?.projectBackup
  if (!api?.precheck) return true
  precheckBusy.value = true
  try {
    const result = await api.precheck(pending[0])
    if (!result || 'success' in result) {
      const reason = (result as { error?: string } | null)?.error ?? '未知原因'
      message.warning(`备份前预检没跑成（${reason}），已直接继续备份`)
      return true
    }
    precheckResult.value = result as PrecheckResult
    precheckPath.value = pending[0]
    precheckRestCount.value = pending.length - 1
    showPrecheckModal.value = true
    return false
  } catch (e) {
    message.warning(`备份前预检失败：${e instanceof Error ? e.message : String(e)}，已直接继续备份`)
    return true
  } finally {
    precheckBusy.value = false
  }
}

/** 起名弹窗里实时显示「这个项目会建成哪个仓库」，避免全中文名悄悄变成哈希。 */
function draftRepoName(draft: { path: string; name: string }): string {
  const repo = repoNameFor(draft.name.trim() || 'project', draft.path)
  const owner = pbGithubLogin.value
  return owner ? `${owner}/${repo}` : repo
}

function draftRepoIsOpaque(draft: { path: string; name: string }): boolean {
  return isOpaqueRepoName(repoNameFor(draft.name.trim() || 'project', draft.path))
}

/** 预检面板里的时间与大小展示。 */
function formatIsoTime(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatRepoSize(kb: number): string {
  if (!kb || kb <= 0) return '空仓库'
  if (kb < 1024) return `${kb} KB`
  return `${(kb / 1024).toFixed(1)} MB`
}

/** 预检面板：用已有的仓库。 */
async function useExistingRepo(fullName: string) {
  const api = window.electronAPI?.projectBackup
  if (!api?.bindRepo) return
  try {
    const result = await api.bindRepo(precheckPath.value, fullName)
    if (result && !result.success) throw new Error(result.error ?? '绑定失败')
    await pb.load()
    showPrecheckModal.value = false
    message.success(`已改为推送到 ${fullName}`)
    await runBackup(pendingBackupPaths.value.length > 0 ? pendingBackupPaths.value : [precheckPath.value])
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  }
}

/** 预检面板：按新仓名继续。 */
async function confirmPrecheck() {
  showPrecheckModal.value = false
  const paths = pendingBackupPaths.value.length > 0 ? pendingBackupPaths.value : [precheckPath.value]
  await runBackup(paths)
}

async function confirmBackupTargets() {
  if (!targetLocal.value && !targetGithub.value) {
    message.warning('本地和 GitHub 至少要勾一个')
    return
  }
  // 没设备份目录时不拦：勾了「本地」也自动降级为只推 GitHub，备份目录以后补设即可。
  const localOn = targetLocal.value && !!pb.backupRoot.value
  if (targetLocal.value && !localOn) {
    message.info('未设置备份目录，本次只推 GitHub')
  }
  const paths = checkedPaths.value.slice()
  showTargetsModal.value = false
  backupBusy.value = true
  try {
    // 1) 未加入的项目自动加入，并把这次选定的去向写进所有目标项目（一次写盘）。
    await pb.prepareBatch(paths, { local: localOn, github: targetGithub.value })

    // 2) 首次备份必须先起名。
    const unnamed = paths
      .map((p) => ({ path: p, item: pb.itemFor(p) }))
      .filter((entry) => entry.item && !entry.item.nameConfirmed)
    if (unnamed.length > 0) {
      nameDrafts.value = unnamed.map((entry) => ({ path: entry.path, name: entry.item?.name ?? '' }))
      pendingBackupPaths.value = paths
      showNameModal.value = true
      return
    }
    if (!(await maybePrecheck(paths))) return
    await runBackup(paths)
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  } finally {
    backupBusy.value = false
  }
}

/** 批量备份：串行执行，结果按成功/失败汇总，失败带第一条原因。 */
async function runBackup(paths: string[]) {
  backupBusy.value = true
  // 进度常驻底部状态栏（不再用悬浮 toast）：备份没结束就一直显示。
  feed.setBackup({ text: `正在备份 ${paths.length} 个项目...`, kind: 'running' })
  try {
    const results = await pb.backupMany(paths)
    const ok = results.filter((r) => r.ok).length
    const failed = results.filter((r) => !r.ok)
    // 每个失败项目都挂到状态栏常驻错误区（用户点 × 才消失）。
    // 远端冲突时本地其实备份成功了，只是推送被跳过——不能误报「备份失败」。
    for (const item of failed) {
      const err = item.error ?? '未知原因'
      feed.pushError(
        err.includes('本地备份已完成')
          ? `推送已跳过：${item.name}（${err}）`
          : `备份失败：${item.name}（${err}）`
      )
    }
    if (failed.length === 0) {
      feed.setBackup({ text: `备份完成：${ok} 个成功`, kind: 'done' })
    } else {
      feed.setBackup({ text: `备份完成：成功 ${ok}，失败 ${failed.length}（详情见右侧）`, kind: 'error' })
    }
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e)
    feed.setBackup({ text: `备份失败：${text}`, kind: 'error' })
    feed.pushError(text)
  } finally {
    backupBusy.value = false
    // 备份会改写本地备份仓和远端，无论成败都强刷一次两列状态
    //（force 绕过 60 秒缓存，quiet 不弹「没有启用项目」提示）。
    void checkRemoteUpdates(true, true)
  }
}

/** 起名弹窗确认：逐个改名，然后继续备份。 */
async function confirmNames() {
  const drafts = nameDrafts.value
  const invalid = drafts.find((d) => d.name.trim() === '')
  if (invalid) {
    message.warning('项目名不能为空')
    return
  }
  showNameModal.value = false
  const paths = pendingBackupPaths.value.slice()
  try {
    const errors = await pb.renameMany(drafts.map((d) => ({ path: d.path, name: d.name.trim() })))
    if (errors.length > 0) {
      message.warning(`${errors.length} 个项目改名失败：${errors[0].error}`)
    }
    // 改名失败的项目不进入这次备份（备份时会要求先起名）。
    const failed = new Set(errors.map((e) => e.path))
    const rest = paths.filter((p) => !failed.has(p))
    pendingBackupPaths.value = rest
    if (!(await maybePrecheck(rest))) return
    await runBackup(rest)
  } catch (e) {
    message.error(e instanceof Error ? e.message : String(e))
  } finally {
    pendingBackupPaths.value = []
  }
}

function openDrawer(row: AgentProject) {
  const item = pb.itemFor(row.path)
  drawerPath.value = row.path
  drawerName.value = item?.name ?? row.name
  drawerRules.value = item?.customRulesText ?? null
  drawerOpen.value = true
}


/** 搜索按显示名 / 原名 / 路径 / 简介过滤，与左侧工具分类叠加 */
const searchedProjects = computed(() => {
  const q = searchText.value.trim().toLowerCase()
  if (!q) return filteredProjects.value
  return filteredProjects.value.filter((p) =>
    [displayName(p), p.custom_name || '', p.name, p.path, p.intro || ''].some((s) =>
      s.toLowerCase().includes(q)
    )
  )
})

const selectedProjects = computed(() =>
  searchedProjects.value.filter((p) => checkedPaths.value.includes(p.path))
)

/** 每个项目的规范同步状态：未同步 / 已同步 vN / 有冲突 N */
const specStatusByPath = computed(() => {
  const map = new Map<string, { type: 'none' | 'synced' | 'conflict'; version: number; conflicts: number }>()
  const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  for (const link of spec.links.value) {
    const key = norm(link.projectPath)
    const prev = map.get(key) || { type: 'none' as const, version: 0, conflicts: 0 }
    if (link.conflictState) {
      prev.type = 'conflict'
      prev.conflicts += (link.conflicts || []).length || 1
    } else if (prev.type !== 'conflict') {
      prev.type = 'synced'
      prev.version = Math.max(prev.version, link.baseVersion)
    }
    map.set(key, prev)
  }
  return map
})

function specStatus(path: string) {
  return specStatusByPath.value.get(path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase())
}

function toggleAllChecked() {
  checkedPaths.value = checkedPaths.value.length === searchedProjects.value.length
    ? []
    : searchedProjects.value.map((p) => p.path)
}

function openSpecModal() {
  if (!selectedProjects.value.length) {
    message.warning('请先勾选要同步的项目')
    return
  }
  selectedOriginIds.value = []
  specReport.value = null
  showSpecModal.value = true
}

async function handleSpecSync() {
  if (!selectedOriginIds.value.length) {
    message.warning('请勾选要同步过去的原稿文件')
    return
  }
  const loading = message.loading('正在挂载并同步规范文件...', { duration: 0 })
  try {
    const paths = selectedProjects.value.map((p) => p.path)
    const report = await spec.syncOriginsToProjects(selectedOriginIds.value.slice(), paths)
    await spec.loadAll()
    specReport.value = report
    showSpecModal.value = false
    showSpecReport.value = true
    const ok = report.items.filter((i) => i.status === 'synced' || i.status === 'unchanged').length
    const bad = report.items.filter((i) => i.status === 'error' || i.status === 'conflict').length
    message.success(`同步完成：成功 ${ok}，冲突/失败 ${bad}`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '同步失败')
  } finally {
    loading.destroy()
  }
}

async function handleAddOrigin() {
  const result = await spec.addOrigin()
  if (!result.message) return
  if (result.ok) {
    message.success(result.message)
    await spec.loadAll()
  } else {
    message.warning(result.message)
  }
}

/** 检查 Python 扫描器是否可用；失败时把「试过哪些位置、各自为什么失败」一起带出来。 */
const envDetail = ref<{ attempts: { bin: string; ok: boolean; detail: string }[]; bundledDirs: string[] } | null>(null)
const envChecking = ref(false)

async function checkEnv(force = false) {
  envChecking.value = true
  try {
    const info = await window.electronAPI?.agentProjects?.checkEnv({ force })
    envOk.value = Boolean(info?.scriptExists) && Boolean(info?.pythonVersion)
    envDetail.value = info ? { attempts: info.attempts ?? [], bundledDirs: info.bundledDirs ?? [] } : null
    if (!info?.scriptExists) {
      envMessage.value = `找不到扫描脚本：${info?.scriptPath || '(空)'}`
    } else if (!info?.pythonVersion) {
      envMessage.value = 'Python 运行时没能启动（应用自带的运行时也没有起来）'
    } else {
      envMessage.value = ''
    }
    // 首次失败自动再试一次：便携版刚解压时 python.exe 可能被杀软临时锁住，几秒后就正常。
    if (!envOk.value && !force) {
      setTimeout(() => {
        if (!envOk.value) void checkEnv(true)
      }, 2500)
    }
  } catch (e) {
    envOk.value = false
    envMessage.value = e instanceof Error ? e.message : String(e)
  } finally {
    envChecking.value = false
  }
}

/** 扫描器在没有 Everything 时 file_count 恒为 0，此时不显示该列 */
const hasFileCount = computed(() => filteredProjects.value.some((p) => (p.file_count ?? 0) > 0))

// ─── 列宽自定义：拖过的列用保存的宽度，没拖过的用默认 ────────────────────
/**
 * 取用户保存的列宽；没有返回 undefined（走默认宽度）。
 *
 * 注意读的是**非响应式快照**：naive-ui 拖拽时列宽由它内部的 resizableWidths 负责，
 * 若这里跟着 colWidths 变，columns 会在拖动过程中每帧重建，导致表头重渲染、拖动抖动。
 * 保存下来的宽度只用于「下次打开时作为初始列宽」。
 */
const initialColWidths: Record<string, number> = { ...savedUiState.colWidths }
function savedWidth(key: string): number | undefined {
  return initialColWidths[key]
}

const columns = computed<DataTableColumns<AgentProjectRow>>(() => [
  {
    type: 'selection',
    fixed: 'left',
    width: 44,
    // 他机记录只读：不能勾选，避免误参与「同步规范 / Git 备份 / 删除」
    disabled: (row: AgentProjectRow) => row.sourceKind === 'remote',
  },
  {
    title: '项目名',
    key: 'name',
    // 始终给固定宽度 + resizable：否则 naive-ui 不在该列右边缘渲染拖拽把手，
    // 用户看到「项目名和开发工具之间没有间隔」，两列之间无法调宽。
    width: savedWidth('name') ?? 180,
    minWidth: 120,
    resizable: true,
    render: (row) => {
      const shown = displayName(row)
      // 起过中文名时，副标题保留原目录名，方便认出这是哪个目录、也方便判断 AI 起得对不对
      const sub = shown !== row.name ? `${row.name} · ${row.path}` : row.path
      const remote = row.sourceKind === 'remote'
      return h(
        'div',
        {
          style: 'display:flex;flex-direction:column',
          // 双击项目名直接改名：入口比藏在「简介」按钮里直观得多
          title: remote ? `来自 ${row.sourceDeviceName}，只能查看` : '双击修改显示名',
          onDblclick: () => {
            if (!remote) openIntroModal(row)
          },
        },
        [
          h('strong', shown),
          h(
            'span',
            { style: 'font-size:11px;color:var(--n-text-color-3);word-break:break-all' },
            sub
          ),
        ]
      )
    },
  },
  {
    title: '来源',
    key: 'source',
    width: savedWidth('source') ?? 96,
    resizable: true,
    render: (row) =>
      h(
        NTag,
        {
          size: 'small',
          bordered: false,
          type: row.sourceKind === 'local' ? 'success' : 'default',
          title:
            row.sourceKind === 'local'
              ? '本机扫描到的项目，可正常操作'
              : `来自 ${row.sourceDeviceName}，路径在本机不存在，只能查看`,
        },
        { default: () => (row.sourceKind === 'local' ? '本机' : row.sourceDeviceName) }
      ),
  },
  {
    title: '开发工具',
    key: 'tools',
    width: savedWidth('tools') ?? 110,
    resizable: true,
    render: (row) =>
      row.tools.map((t) =>
        h(NTag, { size: 'small', style: 'margin-right:4px', type: 'info' }, { default: () => t })
      ),
  },
  {
    title: '占用空间',
    key: 'size_bytes',
    width: savedWidth('size_bytes') ?? 88,
    resizable: true,
    sorter: (a, b) => a.size_bytes - b.size_bytes,
    render: (row) => humanSize(row.size_bytes),
  },
  ...(hasFileCount.value
    ? [{
        title: '文件数',
        key: 'file_count',
        width: savedWidth('file_count') ?? 64,
        resizable: true,
        render: (row: AgentProject) =>
          row.file_count != null && row.file_count > 0 ? row.file_count.toLocaleString() : '-',
      }]
    : []),
  {
    title: '最后修改',
    key: 'modified',
    width: savedWidth('modified') ?? 108,
    resizable: true,
    sorter: (a, b) => new Date(a.modified).getTime() - new Date(b.modified).getTime(),
    render: (row) => {
      if (!row.modified) return '-'
      const d = new Date(row.modified)
      return h('div', { style: 'display:flex;flex-direction:column;line-height:1.35' }, [
        h('span', { style: 'font-size:12px' }, d.toLocaleDateString()),
        h('span', { style: 'font-size:11px;color:var(--n-text-color-3)' }, d.toLocaleTimeString()),
      ])
    },
  },
  {
    title: '规范同步',
    key: 'specStatus',
    width: savedWidth('specStatus') ?? 92,
    resizable: true,
    render: (row) => {
      const s = specStatus(row.path)
      if (!s || s.type === 'none') return h(NTag, { size: 'small', bordered: false }, { default: () => '未同步' })
      if (s.type === 'conflict') {
        return h(NTag, { size: 'small', type: 'warning', bordered: false }, { default: () => `冲突 ${s.conflicts}` })
      }
      return h(NTag, { size: 'small', type: 'success', bordered: false }, { default: () => `已同步 v${s.version}` })
    },
  },
  {
    title: 'Git 备份',
    key: 'backup',
    width: savedWidth('backup') ?? 150,
    resizable: true,
    // 本地备份状态 + 是否最新（对照「远端」列）。去向勾选走工具栏「Git 备份」弹窗。
    render: (row) => {
      const item = pb.itemFor(row.path)
      if (!item) {
        return h('span', { style: 'font-size:11px;color:var(--n-text-color-3)' }, '未加入备份')
      }
      const lines = [
        h(
          'div',
          { style: 'font-size:11px;color:var(--n-text-color-3)' },
          backupStatusText(item)
        )
      ]
      const fresh = localFreshnesses.value[pathKey(row.path)]
      if (fresh?.joined && fresh.repoExists && typeof fresh.upToDate === 'boolean') {
        if (fresh.upToDate) {
          lines.push(
            h(NTag, { size: 'small', type: 'success', bordered: false }, { default: () => '已最新' })
          )
        } else {
          lines.push(
            h(
              NTag,
              {
                size: 'small',
                type: 'warning',
                bordered: false,
                title: `工作区有 ${fresh.changedFiles ?? '?'} 个文件还没备份`
              },
              { default: () => `${fresh.changedFiles ?? '?'} 项改动` }
            )
          )
        }
      }
      return h(
        'div',
        { style: 'display:flex;flex-direction:column;gap:2px;align-items:flex-start' },
        lines
      )
    },
  },
  {
    title: '远端',
    key: 'remote',
    width: savedWidth('remote') ?? 84,
    resizable: true,
    render: (row) => {
      const badge = remoteBadge(row.path)
      if (!badge) {
        return h('span', { style: 'font-size:11px;color:var(--n-text-color-3)' }, '—')
      }
      // title 用原生 tooltip：内容是多行提交摘要，比 NTooltip 省事且不占 DOM。
      return h(
        NTag,
        { size: 'small', type: badge.type, bordered: false, title: badge.title, style: 'cursor:help' },
        { default: () => badge.text }
      )
    },
  },
  {
    title: '操作',
    key: 'actions',
    width: 224,
    fixed: 'right',
    render: (row) => {
      // 他机项目路径本机不存在：打开/历史/简介/删除全部不可用，只提示去那台机器操作
      if (row.sourceKind === 'remote') {
        return h(
          'span',
          { style: 'font-size:11px;color:var(--n-text-color-3)' },
          `请在 ${row.sourceDeviceName} 上操作`
        )
      }
      return h(NSpace, { size: 4, wrap: false, align: 'center' }, {
        default: () => [
          h(
            NDropdown,
            {
              trigger: 'click',
              placement: 'bottom-start',
              options: openMenuOptions(),
              onSelect: (key: string | number) => handleOpenSelect(String(key), row),
            },
            {
              default: () =>
                h(
                  NButton,
                  { size: 'tiny' },
                  { icon: () => h(Folder), default: () => '打开' }
                ),
            }
          ),
          h(
            NButton,
            { size: 'tiny', onClick: () => openDrawer(row) },
            { icon: () => h(History), default: () => '历史' }
          ),
          h(
            NButton,
            { size: 'tiny', type: 'primary', onClick: () => openIntroModal(row) },
            { icon: () => h(Bolt), default: () => '简介' }
          ),
          h(
            NPopconfirm,
            { onPositiveClick: () => handleDelete(row.id) },
            {
              trigger: () =>
                h(NButton, { size: 'tiny', type: 'error' }, { icon: () => h(Trash) }),
              default: () => `确定删除 ${row.name} 的记录？（不会删除磁盘文件）`,
            }
          ),
        ],
      })
    },
  },
])

/** 各列宽度之和（以 columns 里的 width 为准）。 */
function sumColumnWidths(): number {
  return columns.value.reduce((sum, col) => {
    const w = (col as { width?: number | string }).width
    return sum + (typeof w === 'number' ? w : 0)
  }, 0)
}

/**
 * 表格总宽 = 各列宽度之和。
 *
 * 不能写死：table-layout: fixed 下，table 宽度大于列宽总和时，浏览器会把富余的那部分
 * 按比例摊给每一列；于是拖动任意一列，富余重新分配，所有列的视觉宽度都跟着跳
 * —— 这就是「拖一处、处处变」的根源。总宽与列宽之和严格相等，拖一列才只变一列。
 *
 * 用 ref 而不是 computed：拖动中由 handleUnstableColumnResize 直接增减总宽，
 * 避免 columns 跟着重建（columns 重建会让表头重渲染、拖动发抖）。
 */
const tableScrollX = ref(sumColumnWidths())

// 列集合本身变化（例如出现文件数列）时，重算一次基准总宽
watch(hasFileCount, () => {
  tableScrollX.value = sumColumnWidths()
})

/**
 * naive-ui 拖拽列宽的官方回调（column 级的 onResizeWidth 在 2.44 并不存在）。
 * 这里只做两件事：把总宽同步到新列宽；把宽度记进 colWidths 供下次打开使用。
 */
function handleUnstableColumnResize(
  _resizedWidth: number,
  limitedWidth: number,
  column: { key?: string | number },
  getColumnWidth: (key: string | number) => number | undefined
): void {
  if (!column || !('key' in column) || column.key == null) return
  const key = String(column.key)
  const next = Math.max(40, Math.round(limitedWidth))
  // 回调触发时 naive 内部还没写入新宽度，此刻取到的就是改之前的宽度
  const prev = Math.round(getColumnWidth(column.key) ?? initialColWidths[key] ?? next)
  if (prev !== next) {
    tableScrollX.value += next - prev
  }
  if (colWidths.value[key] !== next) {
    colWidths.value = { ...colWidths.value, [key]: next }
  }
}

function openFolder(path: string) {
  window.electronAPI?.agentProjects?.open(path)
}

/** 「打开」按钮的下拉项：项目目录 / 本地 git 备份目录 / 仓库网页。 */
function openMenuOptions() {
  return [
    { label: '打开项目目录', key: 'project' },
    { label: '打开本地 git 备份目录', key: 'backup' },
    { label: '打开 GitHub 仓库地址', key: 'repo' },
  ]
}

function handleOpenSelect(key: string, row: AgentProjectRow) {
  if (key === 'project') {
    openFolder(row.path)
    return
  }
  if (key === 'backup') {
    openBackupDir(row)
    return
  }
  if (key === 'repo') {
    openRepoPage(row)
  }
}

/**
 * 本地 git 备份目录（裸仓库）。
 *
 * 目录名带同名消歧哈希，规则在主进程，这里只取 overview 里算好的路径，
 * 不自己拼——自己拼会在「两个项目同名」时指到别人的仓库。
 */
function openBackupDir(row: AgentProjectRow) {
  const dir = pb.itemFor(row.path)?.localRepoDir
  if (!dir) {
    message.warning('这个项目还没有本地 git 备份，先在「Git 备份」里启用')
    return
  }
  window.electronAPI?.shell.openPath(dir)
}

/** 仓库网页：优先用备份配置里绑定的仓库，其次项目自身 .git 的 origin。 */
function openRepoPage(row: AgentProjectRow) {
  const item = pb.itemFor(row.path)
  const url =
    item?.githubUrl ||
    toRepositoryWebUrl(item?.remoteUrl) ||
    toRepositoryWebUrl(row.git_origin)
  if (!url) {
    message.warning('没有找到这个项目的仓库地址')
    return
  }
  window.electronAPI?.shell.openExternal(url)
}

async function openIntroModal(row: AgentProject) {
  introTarget.value = row
  introName.value = displayName(row)
  introText.value = row.intro || ''
  // 有简介就先给人看，没有就直接进编辑——同一个弹窗，两种形态
  introMode.value = introText.value.trim() ? 'view' : 'edit'
  showIntroModal.value = true
  // 双击改名时直接就能输入，不用再点一下输入框
  await nextTick()
  if (introMode.value === 'edit') introNameRef.value?.focus()
}

/** 展示态点「编辑」：切到编辑态并聚焦名称框 */
async function switchToEdit() {
  introMode.value = 'edit'
  await nextTick()
  introNameRef.value?.focus()
}

/** 获取用户默认启用的 AI 配置（走主进程完整 provider，支持多协议/回退） */
async function getAIModel(): Promise<{ config: any; model: string } | null> {
  try {
    const cfg = await api.aiConfigs.getPreferred.query()
    if (!cfg) return null
    const model = cfg.defaultModel || cfg.customModel || (cfg.models || [])[0] || ''
    if (!model) return null
    return { config: cfg, model }
  } catch { return null }
}

/**
 * 构造提示词：一次调用同时产出「中文项目名」和「项目简介」。
 * 用固定的两行标记输出，前端解析；解析失败时退化为「整段当简介」，不影响原有功能。
 */
function buildIntroPrompt(name: string, context: string): string {
  return [
    '根据以下项目信息，用中文完成两件事：',
    '1. 起一个简短的中文项目名：4-12 个字，概括项目用途，不要书名号/引号、不要标点结尾；',
    '2. 写一段项目简介：先用一句话说清整体是做什么的；',
    '   如果包含多个功能或模块，再逐条列出每个核心功能（每条一句，以「·」开头）。',
    '',
    '严格按下面格式输出（前两行标记必须保留，简介可以多行）：',
    '名称：<中文项目名>',
    '简介：<简介正文>',
    '',
    '只描述功能本身，不要技术细节、维护状态、安装命令、编号；简介总长度控制在 160 字以内。',
    '',
    `项目目录名: ${name}`,
    context,
  ].join('\n')
}

/**
 * 解析模型输出。兼容模型不老实、把标记写成「**名称：**」或「### 简介：」的情况。
 * 拿不到标记时把整段当简介、名称留空——不能让改名把简介生成搞坏。
 */
function parseIntroResult(raw: string): { name: string; intro: string } {
  const text = (raw || '').replace(/\r\n/g, '\n').trim()
  if (!text) return { name: '', intro: '' }

  const cleanLine = (s: string) =>
    s.replace(/^[\s#*>-]+/, '').replace(/[*_`]+/g, '').replace(/^[「『"']|[」』"']$/g, '').trim()

  const nameMatch = text.match(/^\s*[#*>\-]*\s*名称\s*[:：]\s*(.+)$/m)
  const introMatch = text.match(/^\s*[#*>\-]*\s*简介\s*[:：]\s*([\s\S]*)$/m)

  const name = nameMatch ? cleanLine(nameMatch[1]) : ''
  let intro = introMatch ? introMatch[1] : ''

  if (!intro) {
    // 没有「简介：」标记：若识别到「名称：」，把名称那一行去掉，其余当简介；
    // 若一个标记都没有，整段就是简介。
    intro = name
      ? text.replace(/^\s*[#*>\-]*\s*名称\s*[:：].*$/m, '')
      : text
  }
  return { name: name.slice(0, 20), intro: intro.trim() }
}

/** 生成单个项目的简介与名称：宿主 AI 优先，失败回退 Python 本地摘要（单条与批量共用） */
async function generateIntroText(
  project: AgentProject,
  ai: { config: any; model: string } | null
): Promise<{ name: string; intro: string }> {
  const electron = window.electronAPI?.agentProjects
  if (!electron?.intro) throw new Error('当前环境不支持 AI 简介')

  // 首选：宿主 provider 调模型（自动处理 URL 拼接、多协议、密钥、回退）
  if (ai) {
    try {
      const ctx = await electron.context(project.path)
      const res = await streamGeneration({
        config: ai.config,
        model: ai.model,
        prompt: buildIntroPrompt(ctx.name, ctx.context),
        topic: '项目简介生成',
      })
      const parsed = parseIntroResult(res.generatedPrompt || '')
      if (parsed.intro) return parsed
    } catch (e) {
      console.warn('[intro] 宿主 AI 调用失败，回退本地摘要:', e)
    }
  }

  // 回退：Python 扫描器（可能用其内置 AI，也可能给本地摘要）。这条路只出简介、不出名称。
  const result = await electron.intro(project.path, ai ? {
    apiUrl: ai.config.baseURL,
    apiKey: ai.config.apiKey || '',
    model: ai.model,
  } : undefined)
  const aiLine = [...result.lines]
    .reverse()
    .find((l) => l.startsWith('[AI 简介]') && !l.includes('调用模型生成中'))
  const text = aiLine
    ? aiLine.replace(/^\[AI 简介\]\s*/, '').trim()
    : result.lines.join('\n').trim()
  return { name: '', intro: text }
}

/** AI 生成简介（单条）：名称与简介都填进弹窗，用户确认后保存 */
async function generateIntro() {
  if (!introTarget.value) return
  isGeneratingIntro.value = true
  try {
    const ai = await getAIModel()
    if (!ai) message.warning('未配置 AI 模型，将使用本地摘要')
    const { name, intro } = await generateIntroText(introTarget.value, ai)
    if (intro) {
      introText.value = intro
      // 已经人工/AI 起过名的，别被这次 AI 的名字顶掉（用户人工改过的名字必须留住）
      const adoptName =
        !!name && !introTarget.value.custom_name && isGenericName(introTarget.value.name)
      if (adoptName) introName.value = name as string
      message.success(adoptName ? `已生成：${name}` : '已生成简介')
    } else {
      message.warning('未生成内容，请检查 AI 配置')
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '生成失败')
  } finally {
    isGeneratingIntro.value = false
  }
}

// ─── 一键批量生成简介 ───────────────────────────────────────────────
const batchRunning = ref(false)
const batchStop = ref(false)
const batchTotal = ref(0)
const batchDone = ref(0)
const batchOk = ref(0)
const batchFail = ref(0)

/** 当前视图中缺少简介的本机项目（一键生成的目标；他机只读，不参与） */
const missingIntroProjects = computed(() =>
  filteredProjects.value.filter(
    (p) => p.sourceKind === 'local' && (!p.intro || !p.intro.trim())
  )
)

/** 一键批量生成：有限并发（3 路），实时进度，可随时停止 */
async function handleBatchGenerate() {
  const targets = missingIntroProjects.value.slice()
  if (!targets.length) {
    message.info('当前视图没有缺少简介的项目')
    return
  }
  const ai = await getAIModel()
  if (!ai) {
    message.warning('请先配置 AI 模型，再进行一键生成')
    return
  }
  const chosenAi = ai
  const confirmed = window.confirm(
    `将为当前视图中的 ${targets.length} 个缺少简介的项目调用 AI 生成简介。\n` +
    `名字是日期/时间戳这类无意义名称的，会顺带起一个中文项目名（有意义的名字不动）。\n` +
    `每个项目会读取其 README/.md 并请求一次模型，可能产生少量 token 消耗。\n\n是否继续？`
  )
  if (!confirmed) return

  batchRunning.value = true
  batchStop.value = false
  batchTotal.value = targets.length
  batchDone.value = 0
  batchOk.value = 0
  batchFail.value = 0
  let renamed = 0

  let cursor = 0
  const worker = async () => {
    while (!batchStop.value) {
      const idx = cursor++
      if (idx >= targets.length) return
      const project = targets[idx]
      try {
        const { name, intro } = await generateIntroText(project, chosenAi)
        if (intro) {
          // 只在「没起过名 + 原名没信息量」时改名：
          // 既避免把 yolov5-7.0 这类名字改掉，也不让批量把用户人工改好的名字覆盖掉
          if (name && !project.custom_name && isGenericName(project.name)) {
            await setCustomName(project.path, name)
            renamed++
          }
          await setIntro(project.path, intro)
          batchOk.value++
        } else {
          batchFail.value++
        }
      } catch (e) {
        console.warn('[batch intro] 生成失败:', project.path, e)
        batchFail.value++
      } finally {
        batchDone.value++
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(3, targets.length) }, () => worker())
  )
  batchRunning.value = false
  const renameNote = renamed > 0 ? `，其中 ${renamed} 个起了中文名` : ''
  if (batchStop.value) {
    message.info(`已停止：完成 ${batchDone.value}/${batchTotal.value}，成功 ${batchOk.value}${renameNote}，失败 ${batchFail.value}`)
  } else {
    message.success(`一键生成完成：成功 ${batchOk.value}${renameNote}，失败 ${batchFail.value}`)
  }
}

async function saveIntro() {
  if (!introTarget.value) return
  const target = introTarget.value
  const trimmedName = introName.value.trim()
  // 名字没改动就不写，避免无意义地给他机快照重写一遍
  if (trimmedName !== displayName(target)) {
    await setCustomName(target.path, trimmedName)
  }
  await setIntro(target.path, introText.value)
  message.success('已保存')
  // 存下内容就切回展示态，让用户当场看到保存结果；清空简介则直接关窗
  if (introText.value.trim()) {
    introMode.value = 'view'
  } else {
    showIntroModal.value = false
  }
}

async function handleScan() {
  try {
    const count = await scanProjects()
    message.success(`扫描完成，共 ${count} 个项目`)
    emptyProjects.value // 触发响应式刷新
  } catch (e) {
    message.error(e instanceof Error ? e.message : '扫描失败')
  }
}

async function handleDelete(id?: number) {
  if (id == null) return
  await deleteProject(id)
  message.success('已删除')
}

async function handleClearEmpty() {
  clearingEmpty.value = true
  try {
    const api = window.electronAPI?.agentProjects
    if (!api?.clearEmpty) {
      message.error('当前环境不支持该操作')
      return
    }
    // 先 dry-run 拿到待删清单，再用阻塞式确认框逐条列出，用户明确确认后才删。
    // 只有「100% 空目录」(递归整树无任何文件，含隐藏)才会进清单，绝不会碰含源文件的目录。
    const preview = await api.clearEmpty({ yes: false })
    const paths = preview.lines
      .filter((l) => l.trim().startsWith('-'))
      .map((l) => l.replace(/^\s*-\s*/, '').trim())
    const list = paths.length ? paths.join('\n') : preview.lines.slice(-8).join('\n')
    const ok = window.confirm(
      `即将删除 ${paths.length || emptyProjects.value.length} 个空项目目录。\n\n` +
      `已逐个校验：这些目录递归整棵树内没有任何文件（含隐藏文件），删除不影响任何项目源文件。\n\n` +
      `将删除：\n${list}\n\n确认删除？此操作不可撤销。`
    )
    if (!ok) {
      message.info('已取消，未做任何删除')
      return
    }
    await api.clearEmpty({ yes: true })
    await clearEmptyProjects()
    await loadProjects()
    message.success('已清理空项目')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '清理失败')
  } finally {
    clearingEmpty.value = false
  }
}

// ─── 清理临时文件：计划预览（逐条列出，可勾选） ───────────────────────────
const cleanModalVisible = ref(false)
const cleanPlan = ref<CleanPlan | null>(null)
const cleanSelected = ref<Set<string>>(new Set())
const cleanRunning = ref(false)
const cleanSkippedOpen = ref(false)
/** 本次计划的项目范围：勾选了项目就是这些路径，没勾选是 undefined（全部） */
const cleanScope = ref<string[] | undefined>(undefined)
/** 范围的可读文案，弹窗里告诉他这次扫了哪几个项目 */
const cleanScopeLabel = ref('')

/** 把勾选的项目路径转成「A、B 等 3 个项目」，避免弹窗里塞一长串路径 */
function describeCleanScope(scopePaths: string[]): string {
  const names = scopePaths.map((p) => {
    const hit = projects.value.find((item) => item.path === p)
    return hit ? displayName(hit) : p.split(/[\\/]/).filter(Boolean).pop() || p
  })
  if (names.length <= 3) return names.join('、')
  return `${names.slice(0, 2).join('、')} 等 ${names.length} 个项目`
}

/** 项目最近一次活动距今多少天（不足 1 天算 0）；时间未知返回 null */
/** 按当前阀值重算默认勾选：safe + caution 里够旧的才勾，risky 永远不自动勾 */
function recomputeCleanDefaults(): void {
  const plan = cleanPlan.value
  if (!plan) return
  cleanSelected.value = new Set(
    plan.targets
      .filter((target) => target.level !== 'risky' && !isFreshCleanTarget(target.lastActive, cleanStaleDays.value))
      .map((target) => target.path)
  )
}

/** 弹窗里改「最近 N 天」：立刻按新口径重算默认勾选，用户手动的勾选会被重置 */
function applyStaleDays(value: number | null): void {
  const next = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0
  if (next === cleanStaleDays.value) return
  cleanStaleDays.value = next
  recomputeCleanDefaults()
  message.info(next > 0 ? `已按「最近 ${next} 天」重算默认勾选` : '已关闭新鲜度过滤，可清理项全部默认勾选')
}

const CLEAN_LEVEL_META: Record<string, { label: string; tone: 'ok' | 'warn' | 'danger'; hint: string }> = {
  safe: { label: '可安全清理', tone: 'ok', hint: '纯缓存，删了自动重建' },
  caution: { label: '建议清理', tone: 'warn', hint: '构建产物，删了需重新构建' },
  risky: { label: '高风险', tone: 'danger', hint: '依赖目录，删了要重新安装' },
}

function formatCleanBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return i === 0 ? `${Math.round(v)} B` : `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`
}

const cleanGroups = computed(() => {
  const plan = cleanPlan.value
  if (!plan) return []
  const order: Array<'safe' | 'caution' | 'risky'> = ['safe', 'caution', 'risky']
  return order
    .map((level) => ({
      level,
      meta: CLEAN_LEVEL_META[level],
      items: plan.targets.filter((t) => t.level === level),
    }))
    .filter((g) => g.items.length > 0)
})

const cleanSelectedBytes = computed(() => {
  const plan = cleanPlan.value
  if (!plan) return 0
  return plan.targets
    .filter((t) => cleanSelected.value.has(t.path))
    .reduce((sum, t) => sum + t.size, 0)
})

function cleanGroupChecked(level: string): boolean {
  const plan = cleanPlan.value
  if (!plan) return false
  const items = plan.targets.filter((t) => t.level === level)
  return items.length > 0 && items.every((t) => cleanSelected.value.has(t.path))
}

function toggleCleanGroup(level: string, checked: boolean): void {
  const plan = cleanPlan.value
  if (!plan) return
  const next = new Set(cleanSelected.value)
  for (const t of plan.targets) {
    if (t.level !== level) continue
    if (checked) next.add(t.path)
    else next.delete(t.path)
  }
  cleanSelected.value = next
}

function toggleCleanOne(path: string, checked: boolean): void {
  const next = new Set(cleanSelected.value)
  if (checked) next.add(path)
  else next.delete(path)
  cleanSelected.value = next
}

function closeCleanModal(): void {
  if (cleanRunning.value) return
  cleanModalVisible.value = false
}

function showCleanPlan(plan: CleanPlan): void {
  cleanPlan.value = plan
  // 默认勾选规则：safe + caution 里「够旧」的才勾；
  // risky（node_modules 等依赖）必须用户手动勾；最近 N 天还在动的项目也默认不勾。
  recomputeCleanDefaults()
  cleanSkippedOpen.value = false
  cleanModalVisible.value = true
}

async function runClean(): Promise<void> {
  const plan = cleanPlan.value
  const api = window.electronAPI?.agentProjects
  if (!plan || !api?.cleanTemp) return
  const paths = Array.from(cleanSelected.value)
  if (paths.length === 0) {
    message.info('没有勾选任何目录')
    return
  }
  const hasRisky = plan.targets.some((t) => t.level === 'risky' && cleanSelected.value.has(t.path))

  cleanRunning.value = true
  try {
    const res = await api.cleanTemp({
      yes: true,
      paths,
      includeRisky: hasRisky,
      // 与生成计划时同一范围：不传就会重新全量扫一遍，慢且可能多出范围外的失败项
      projectPaths: cleanScope.value,
    })
    cleanModalVisible.value = false

    if (res.failed.length > 0) {
      const first = res.failed[0]
      message.warning(
        `已移入回收站 ${res.trashed.length} 项（${formatCleanBytes(res.freedBytes)}），` +
        `${res.failed.length} 项未处理：${first.error}`
      )
    } else {
      message.success(`已把 ${res.trashed.length} 项移入回收站，约 ${formatCleanBytes(res.freedBytes)}`)
    }

    if (res.trashed.length > 0) {
      const loadingMsg = message.loading('正在重新统计项目占用...', { duration: 0 })
      try {
        const count = await recalcSizes()
        loadingMsg.destroy()
        if (count > 0) message.success(`已刷新 ${count} 个项目的占用统计`)
      } catch (recalcErr) {
        loadingMsg.destroy()
        console.warn('[cleanTemp] 重算占用失败:', recalcErr)
        message.warning('已清理，但刷新统计失败，可点「扫描」手动更新')
      }
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '清理失败')
  } finally {
    cleanRunning.value = false
  }
}

async function handleCleanTemp() {
  cleaningTemp.value = true
  try {
    const api = window.electronAPI?.agentProjects
    if (!api?.cleanTemp) {
      message.error('当前环境不支持该操作')
      return
    }
    // 只构建计划，不删任何东西。判据由扫描器算：生态清单 + git 证据 + 源码特征。
    // 项目列表里勾了项目就只扫这些项目；没勾选才全量扫描（全量要遍历每个项目的构建产物，慢）。
    const normalizedScope = normalizeProjectScope(checkedPaths.value)
    const scope = normalizedScope.length > 0 ? normalizedScope : undefined
    const res = await api.cleanTemp({ yes: false, projectPaths: scope })
    const plan = res.plan
    if (!plan) {
      message.error('没有拿到清理计划')
      return
    }
    if (plan.error) {
      message.warning(plan.message || '暂无扫描结果，请先点「扫描」')
      return
    }
    if (plan.targets.length === 0) {
      const skipped = plan.skipped.length
      // 限定范围时要把范围说出来：否则用户会以为「整个机子都没东西可清」
      const scopeText = scope ? `本次只扫了勾选的 ${describeCleanScope(scope)}；` : ''
      message.info(
        skipped > 0
          ? `${scopeText}没有可清理的目录（${skipped} 项因含源码/被 git 跟踪/无法确认而跳过）`
          : `${scopeText}没有发现可清理的临时文件目录`
      )
      return
    }
    // 范围要在打开弹窗前落地：弹窗里的「本次范围」提示和后续执行都读它
    cleanScope.value = scope
    cleanScopeLabel.value = scope ? describeCleanScope(scope) : ''
    showCleanPlan(plan)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '扫描清理计划失败')
  } finally {
    cleaningTemp.value = false
  }
}

// ─── 底部状态栏：项目统计（本页挂载时才显示，卸载即清） ───────────────────
watch(
  [searchedProjects, totalSizeFormatted, checkedPaths],
  () => {
    feed.setProjectStats({
      count: searchedProjects.value.length,
      size: totalSizeFormatted.value,
      checked: checkedPaths.value.length,
    })
  },
  { immediate: true }
)

onMounted(async () => {
  await checkEnv()
  await loadProjects()
  // 打开页面就把本机这份快照写出去（主进程按内容哈希去重，没变化不重复写库）。
  // 以前只在「扫描」「改名」后发布，导致另一台机只要不点扫描就永远看不到这台机，
  // 跨机总览的「来源」列形同虚设。
  void publishSnapshot()
  // 他机快照：未配置共享目录时返回空，界面自然退化为「仅本机」
  void loadRemoteProjects()
  await spec.loadAll()
  await pb.load()
  // 打开页面后台查一次远端更新：多机协作时「有没有新提交」一眼可见。
  // 延迟执行，避免和列表渲染抢时间；主进程侧有 60 秒缓存，来回切页不会重复打 API。
  setTimeout(() => void checkRemoteUpdates(false, true), 1200)
})

onBeforeUnmount(() => {
  feed.setProjectStats(null)
  // 切走时把攒着的界面状态（含刚拖完的列宽）立刻落盘
  flushUiState()
})
</script>

<template>
  <div class="agentprojects-page">
    <div class="agentprojects-page__body">
      <!-- 左侧二级菜单：开发工具分类 -->
      <aside class="tool-nav" :class="{ 'tool-nav--collapsed': navCollapsed }">
        <div class="tool-nav__top">
          <NButton class="tool-nav__collapse" size="tiny" quaternary @click="navCollapsed = !navCollapsed">
            <template #icon>
              <NIcon :component="navCollapsed ? LayoutSidebarLeftExpand : LayoutSidebarLeftCollapse" />
            </template>
          </NButton>
          <template v-if="!navCollapsed">
            <div class="tool-nav__heading"><NIcon :component="Folder" /> AI 项目</div>
            <div class="tool-nav__subtitle">可管理本地 · DB/JSONL 全盘二次扫描</div>
          </template>
        </div>
        <div v-if="!navCollapsed" class="tool-nav__group">
          开发工具 <span class="tool-nav__group-count">{{ toolOptions.length }}</span>
        </div>
        <div
          v-for="opt in toolOptions"
          :key="opt.value"
          class="tool-nav__item"
          :class="{ 'tool-nav__item--active': (activeTool as string) === opt.value }"
          :title="opt.label"
          @click="setActiveTool(opt.value as AgentScanTool | 'all')"
        >
          <NIcon :component="Folder" class="tool-nav__icon" />
          <span v-if="!navCollapsed" class="tool-nav__name">{{ opt.label }}</span>
          <span v-if="!navCollapsed" class="tool-nav__badge">{{ opt.count }}</span>
        </div>
      </aside>

      <!-- 右侧内容 -->
      <div class="agentprojects-page__content">
        <NAlert
          v-if="envOk === false"
          type="warning"
          :bordered="false"
          style="margin-bottom: 12px"
          closable
        >
          <template #icon><NIcon :component="AlertTriangle" /></template>
          <div class="agentprojects-page__env">
            <span>扫描器未就绪：{{ envMessage }}</span>
            <span v-if="envDetail?.bundledDirs?.length" class="agentprojects-page__env-detail">
              随包运行时目录：{{ envDetail.bundledDirs.join('、') }}
            </span>
            <span v-if="envDetail?.attempts?.length" class="agentprojects-page__env-detail">
              已尝试 {{ envDetail.attempts.length }} 个位置：{{
                envDetail.attempts.map((a) => `${a.bin}（${a.detail}）`).join('；')
              }}
            </span>
            <div>
              <NButton size="tiny" :loading="envChecking" @click="checkEnv(true)">重新检测</NButton>
            </div>
          </div>
        </NAlert>

        <div class="agentprojects-page__toolbar">
          <NInput
            v-model:value="searchText"
            clearable
            placeholder="搜索项目名、路径或简介"
            style="width: 220px"
          >
            <template #prefix><NIcon :component="Search" /></template>
          </NInput>
          <NSelect
            :value="sourceFilter"
            :options="sourceOptions"
            style="width: 140px"
            :title="'按来源机器筛选：全部电脑 / 仅本机 / 某一台电脑'"
            @update:value="(v: string) => setSourceFilter(v)"
          />
          <NSpace :size="8">
            <NButton size="small" quaternary @click="toggleAllChecked">
              {{ checkedPaths.length === searchedProjects.length && searchedProjects.length > 0 ? '取消全选' : '全选' }}
            </NButton>
            <NButton
              type="primary"
              :disabled="checkedPaths.length === 0"
              @click="openSpecModal"
            >
              <template #icon><NIcon :component="FileDiff" /></template>
              同步规范<span v-if="checkedPaths.length"> ({{ checkedPaths.length }})</span>
            </NButton>
            <NButton
              type="primary"
              ghost
              :loading="backupBusy"
              :disabled="checkedPaths.length === 0 || !pb.available"
              :title="pbBackupRoot ? `备份到 ${pbBackupRoot}` : '还没有设置备份目录'"
              @click="openBackupTargets"
            >
              <template #icon><NIcon :component="History" /></template>
              Git 备份<span v-if="checkedPaths.length"> ({{ checkedPaths.length }})</span>
            </NButton>
            <NButton
              ghost
              :loading="remoteChecking"
              title="只读检查已启用备份的项目在 GitHub 上有没有比你新的提交（不改动本地仓库）"
              @click="checkRemoteUpdates(true)"
            >
              <template #icon><NIcon :component="CloudDownload" /></template>
              检查更新
            </NButton>
            <NButton
              v-if="!batchRunning"
              :disabled="missingIntroProjects.length === 0 || envOk === false"
              :title="`为当前视图中 ${missingIntroProjects.length} 个缺少简介的项目批量生成`"
              @click="handleBatchGenerate"
            >
              <template #icon><NIcon :component="Bolt" /></template>
              一键生成简介 ({{ missingIntroProjects.length }})
            </NButton>
            <NButton v-else type="warning" @click="batchStop = true">
              停止生成 ({{ batchDone }}/{{ batchTotal }})
            </NButton>
            <NButton type="primary" :loading="isScanning" :disabled="envOk === false" @click="handleScan">
              <template #icon><NIcon :component="Refresh" /></template>
              扫描
            </NButton>
            <NButton :loading="cleaningTemp" @click="handleCleanTemp">
              <template #icon><NIcon :component="Eraser" /></template>
              清理临时文件
            </NButton>
            <NButton
              v-if="emptyProjects.length > 0"
              type="warning"
              :loading="clearingEmpty"
              @click="handleClearEmpty"
            >
              清除空项目 ({{ emptyProjects.length }})
            </NButton>
          </NSpace>
        </div>

        <!-- 批量生成进度 -->
        <div v-if="batchRunning" class="agentprojects-page__batch">
          <NProgress
            type="line"
            :percentage="batchTotal ? Math.round((batchDone / batchTotal) * 100) : 0"
            :height="8"
            :show-indicator="false"
          />
          <span class="agentprojects-page__batch-text">
            已处理 {{ batchDone }}/{{ batchTotal }} · 成功 {{ batchOk }} · 失败 {{ batchFail }}
          </span>
        </div>

        <div class="agentprojects-page__table">
          <NSpin :show="isLoading" style="height: 100%">
            <div v-if="searchedProjects.length === 0" class="agentprojects-page__empty">
              <NEmpty description="暂无项目，点击「扫描」发现本机 AI 开发项目">
                <template #extra>
                  <NButton type="primary" :loading="isScanning" :disabled="envOk === false" @click="handleScan">
                    立即扫描
                  </NButton>
                </template>
              </NEmpty>
            </div>
            <NDataTable
              v-else
              :columns="columns"
              :data="searchedProjects"
              v-model:checked-row-keys="checkedPaths"
              :scroll-x="tableScrollX"
              :on-unstable-column-resize="handleUnstableColumnResize"
              :row-key="(row: AgentProject) => row.path"
              size="small"
              flex-height
              style="height: 100%"
            />
          </NSpin>
        </div>

      </div>
    </div>

    <!-- 规范同步弹窗：勾选原稿 → 写入勾选项目 -->
    <NModal v-model:show="showSpecModal" preset="card" title="同步规范到选中项目" style="width: 560px">
      <NAlert type="info" :bordered="false" style="margin-bottom: 12px">
        将把勾选的原稿写入 {{ selectedProjects.length }} 个项目的根目录（文件名与原稿一致）。
        已有同名文件会先备份，不会直接丢弃；已挂载过的项目会按规范同步的三方合并流程更新。
      </NAlert>
      <div class="spec-modal__section-title">选择要同步过去的原稿</div>
      <div class="spec-modal__origins">
        <NCheckboxGroup v-model:value="selectedOriginIds">
          <NSpace vertical :size="8">
            <NCheckbox
              v-for="origin in spec.origins.value"
              :key="origin.id"
              :value="origin.id!"
              :label="origin.name"
            >
              <template #default>
                <div class="spec-modal__origin">
                  <span class="spec-modal__origin-name">{{ origin.name }}</span>
                  <span class="spec-modal__origin-meta">
                    v{{ origin.currentVersion }} · {{ origin.diskPath }}
                  </span>
                </div>
              </template>
            </NCheckbox>
          </NSpace>
        </NCheckboxGroup>
        <NEmpty v-if="spec.origins.value.length === 0" description="还没有原稿，请先添加">
          <template #extra>
            <NButton size="small" type="primary" @click="handleAddOrigin">添加原稿</NButton>
          </template>
        </NEmpty>
      </div>
      <div v-if="spec.origins.value.length" class="spec-modal__hint">
        <NButton size="tiny" quaternary @click="handleAddOrigin">+ 添加新原稿</NButton>
      </div>
      <div class="spec-modal__section-title">目标项目（{{ selectedProjects.length }}）</div>
      <div class="spec-modal__projects">
        <span v-for="p in selectedProjects" :key="p.path" class="spec-modal__project">{{ p.name }}</span>
      </div>
      <div style="display: flex; gap: 8px; margin-top: 16px; justify-content: flex-end">
        <NButton @click="showSpecModal = false">取消</NButton>
        <NButton
          type="primary"
          :loading="spec.isSyncing.value"
          :disabled="selectedOriginIds.length === 0"
          @click="handleSpecSync"
        >
          开始同步
        </NButton>
      </div>
    </NModal>

    <!-- 同步结果 -->
    <NModal v-model:show="showSpecReport" preset="card" title="同步结果" style="width: 600px">
      <div v-if="specReport?.items.length" class="spec-report">
        <div v-for="(item, i) in specReport.items" :key="i" class="spec-report__item">
          <NTag
            size="small"
            :type="item.status === 'synced' ? 'success' : item.status === 'conflict' ? 'warning' : item.status === 'error' ? 'error' : 'default'"
            :bordered="false"
          >
            {{ item.status === 'synced' ? '已同步' : item.status === 'conflict' ? '冲突' : item.status === 'error' ? '失败' : '无变化' }}
          </NTag>
          <div class="spec-report__detail">
            <span>{{ item.originName || '原稿' }} → {{ item.projectPath }}</span>
            <span class="spec-report__msg">{{ item.message }}</span>
          </div>
        </div>
      </div>
      <NEmpty v-else description="所有项目已是最新" />
      <template #footer>
        <div style="display: flex; justify-content: flex-end">
          <NButton type="primary" @click="showSpecReport = false">完成</NButton>
        </div>
      </template>
    </NModal>

    <!-- 名称 + 简介弹窗：有简介先展示，没有直接进编辑；展示态可切回编辑 -->
    <NModal
      v-model:show="showIntroModal"
      preset="card"
      :title="introMode === 'view' ? '项目简介' : '项目名称与简介'"
      class="intro-modal"
      :style="{ width: 'min(600px, 94vw)' }"
    >
      <!-- 展示态 -->
      <div v-if="introMode === 'view'" class="intro-pane">
        <div class="intro-view__name">{{ introName }}</div>
        <div class="intro-target">{{ introTarget?.path }}</div>
        <div class="intro-view__body">{{ introText }}</div>
        <div class="intro-pane__footer">
          <NButton @click="switchToEdit">
            <template #icon><NIcon :component="Pencil" /></template>
            编辑
          </NButton>
          <NButton type="primary" @click="showIntroModal = false">关闭</NButton>
        </div>
      </div>
      <!-- 编辑态 -->
      <div v-else class="intro-pane">
        <div class="intro-field">
          <div class="intro-field__label">项目名</div>
          <NInput
            ref="introNameRef"
            v-model:value="introName"
            placeholder="中文项目名，例如「小红书笔记采集」"
            maxlength="40"
            show-count
          />
          <div class="intro-field__hint">
            只改这里的显示名，不会重命名磁盘目录；下次扫描也不会被目录名冲掉。
          </div>
        </div>
        <div class="intro-target">{{ introTarget?.path }}</div>
        <NInput
          v-model:value="introText"
          type="textarea"
          class="intro-pane__textarea"
          placeholder="项目简介..."
        />
        <div class="intro-pane__footer">
          <NButton v-if="(introTarget?.intro || '').trim()" @click="introMode = 'view'">
            返回展示
          </NButton>
          <NButton @click="generateIntro" :loading="isGeneratingIntro">
            <template #icon><NIcon :component="Bolt" /></template>
            AI 生成
          </NButton>
          <NButton type="primary" @click="saveIntro">保存</NButton>
        </div>
      </div>
    </NModal>

    <!-- 批量备份：确认这次备到哪 -->
    <NModal v-model:show="showTargetsModal" preset="card" title="Git 备份" style="width: 520px">
      <p class="backup-modal__lead">
        将备份勾选的 <strong>{{ checkedPaths.length }}</strong> 个项目。未加入备份的项目会先自动加入。
      </p>
      <div class="backup-modal__targets">
        <NCheckbox v-model:checked="targetLocal">
          本地{{ pbBackupRoot ? `（${pbBackupRoot}）` : '（未设置备份目录，将只推 GitHub）' }}
        </NCheckbox>
        <NCheckbox v-model:checked="targetGithub" :disabled="!pbGithubConnected">
          GitHub{{ pbGithubConnected ? `（${pbGithubLogin || '已连接'}）` : '（未配置 Token）' }}
        </NCheckbox>
      </div>
      <p class="ui-help backup-modal__hint">
        两边至少勾一个就能进行；没设置备份目录时勾「本地」也不会拦，自动只推 GitHub，备份目录以后补设即可。
      </p>
      <p class="ui-help backup-modal__hint">
        两个都勾就是先本地提交、再推 GitHub。这里的选择会同时写进这些项目的长期设置，勾一次以后定时备份也按它跑。
      </p>
      <template #footer>
        <div style="display: flex; gap: 8px; justify-content: flex-end">
          <NButton @click="showTargetsModal = false">取消</NButton>
          <NButton type="primary" :loading="backupBusy" @click="confirmBackupTargets">开始备份</NButton>
        </div>
      </template>
    </NModal>

    <!-- 首次备份：给项目起名（决定备份文件夹名） -->
    <NModal v-model:show="showNameModal" preset="card" title="给项目起个备份名称" style="width: 560px">
      <p class="ui-help backup-modal__hint">
        首次备份要确定它在备份目录里的文件夹名{{ targetGithub ? '（也是 GitHub 仓库名）' : '' }}。之后想换名会丢历史，所以先起好。
      </p>
      <div class="backup-modal__names">
        <div v-for="draft in nameDrafts" :key="draft.path" class="backup-modal__name-row">
          <div class="backup-modal__name-line">
            <span class="backup-modal__name-path">{{ draft.path }}</span>
            <NInput v-model:value="draft.name" size="small" placeholder="备份名称" class="backup-modal__name-input" />
          </div>
          <div
            v-if="targetGithub && draft.name.trim()"
            class="backup-modal__name-repo"
            :class="{ 'is-opaque': draftRepoIsOpaque(draft) }"
          >
            GitHub 上将创建：{{ draftRepoName(draft) }}
            <template v-if="draftRepoIsOpaque(draft)">
              · 名字里没有可读的英文，建议改成英文名，否则在 GitHub 上对不上是哪个项目
            </template>
          </div>
        </div>
      </div>
      <template #footer>
        <div style="display: flex; gap: 8px; justify-content: flex-end">
          <NButton @click="showNameModal = false">取消</NButton>
          <NButton type="primary" @click="confirmNames">确定并备份</NButton>
        </div>
      </template>
    </NModal>

    <!-- 清理临时文件：逐条明细 + 勾选，执行走系统回收站 -->
    <NModal
      v-model:show="cleanModalVisible"
      preset="card"
      title="清理临时文件"
      :style="{ width: 'min(780px, 94vw)' }"
      :mask-closable="false"
      @close="closeCleanModal"
    >
      <template #header-extra>
        <span class="clean-modal__total">
          已选 {{ cleanSelected.size }} 项 · {{ formatCleanBytes(cleanSelectedBytes) }}
        </span>
      </template>

      <div class="clean-modal">
        <div class="clean-modal__stale">
          <span>最近</span>
          <NInputNumber
            :value="cleanStaleDays"
            :min="0"
            :max="3650"
            :step="30"
            size="small"
            style="width: 100px"
            @update:value="applyStaleDays"
          />
          <span>天内动过的项目默认不勾选（0 = 关闭这条规则）</span>
        </div>
        <p v-if="cleanScopeLabel" class="clean-modal__lead clean-modal__lead--scope">
          本次只扫描你勾选的 <strong>{{ cleanScopeLabel }}</strong>；未勾选的项目没有参与。
        </p>
        <p class="clean-modal__lead">
          下面每一条都由「项目清单 + git 索引 + 源码特征」共同判定，不是只看目录名。
          清理后统一移入<strong>系统回收站</strong>，随时可以还原。
        </p>

        <div v-for="group in cleanGroups" :key="group.level" class="clean-group">
          <label class="clean-group__head">
            <NCheckbox
              :checked="cleanGroupChecked(group.level)"
              @update:checked="toggleCleanGroup(group.level, $event)"
            />
            <span :class="['clean-badge', `clean-badge--${group.meta.tone}`]">{{ group.meta.label }}</span>
            <span class="clean-group__hint">{{ group.meta.hint }}</span>
            <span class="clean-group__count">
              {{ group.items.length }} 项 ·
              {{ formatCleanBytes(group.items.reduce((sum, item) => sum + item.size, 0)) }}
            </span>
          </label>

          <div class="clean-list">
            <label v-for="item in group.items" :key="item.path" class="clean-item">
              <NCheckbox
                :checked="cleanSelected.has(item.path)"
                @update:checked="toggleCleanOne(item.path, $event)"
              />
              <div class="clean-item__body">
                <div class="clean-item__line">
                  <span class="clean-item__size">{{ formatCleanBytes(item.size) }}</span>
                  <span class="clean-item__name">{{ item.project }} / {{ item.kind }}</span>
                </div>
                <div class="clean-item__path" :title="item.path">{{ item.path }}</div>
                <div class="clean-item__reason">{{ item.reason }}</div>
                <div v-if="cleanFreshHintText(item.lastActive, cleanStaleDays)" class="clean-item__stale">{{ cleanFreshHintText(item.lastActive, cleanStaleDays) }}</div>
                <div class="clean-item__rebuild">删了这样恢复：{{ item.rebuild }}</div>
              </div>
            </label>
          </div>
        </div>

        <div v-if="cleanPlan && cleanPlan.skipped.length" class="clean-skipped">
          <button type="button" class="clean-skipped__toggle" @click="cleanSkippedOpen = !cleanSkippedOpen">
            🛡 已保护 {{ cleanPlan.skipped.length }} 项（含源码 / 被 git 跟踪 / 无法确认）
            {{ cleanSkippedOpen ? '收起' : '展开查看' }}
          </button>
          <ul v-if="cleanSkippedOpen" class="clean-skipped__list">
            <li v-for="item in cleanPlan.skipped.slice(0, 60)" :key="item.path">
              <span class="clean-skipped__path" :title="item.path">{{ item.path }}</span>
              <span class="clean-skipped__why">{{ item.reasonText }}</span>
            </li>
          </ul>
          <p v-if="cleanSkippedOpen && cleanPlan.skipped.length > 60" class="clean-skipped__more">
            另有 {{ cleanPlan.skipped.length - 60 }} 项未列出
          </p>
        </div>
      </div>

      <template #footer>
        <div class="clean-modal__footer">
          <span class="clean-modal__note">空间要等清空回收站才真正释放。</span>
          <div class="clean-modal__actions">
            <NButton :disabled="cleanRunning" @click="closeCleanModal">取消</NButton>
            <NButton
              type="primary"
              :loading="cleanRunning"
              :disabled="cleanSelected.size === 0"
              @click="runClean"
            >
              移入回收站（{{ cleanSelected.size }} 项）
            </NButton>
          </div>
        </div>
      </template>
    </NModal>

    <!-- 首次推 GitHub 前的预检：会建成什么名字、账号里有没有同一个项目的旧备份仓 -->
    <NModal v-model:show="showPrecheckModal" preset="card" title="备份前预检" style="width: 660px">
      <NSpin :show="precheckBusy">
        <div v-if="precheckResult" class="precheck">
          <p class="backup-modal__lead">
            将把 <strong>{{ precheckPath }}</strong> 备份到 GitHub 仓库
            <strong>{{ pbGithubLogin ? `${pbGithubLogin}/` : '' }}{{ precheckResult.repoName }}</strong>
          </p>

          <NAlert v-if="precheckResult.githubError" type="warning" :bordered="false" class="precheck__alert">
            没能查询 GitHub：{{ precheckResult.githubError }}
            <template v-if="precheckResult.githubError.includes('Token')">
              下面只有本机信息，账号里有没有同名仓库<strong>还没确认</strong>。
            </template>
            <template v-else>
              先按本机信息给结论，账号里有没有同名仓库<strong>还没确认</strong>。
            </template>
          </NAlert>

          <NAlert v-if="precheckResult.git.originFullName" type="info" :bordered="false" class="precheck__alert">
            这个项目本身已经有 GitHub 仓库
            <strong>{{ precheckResult.git.originFullName }}</strong>（当前分支
            {{ precheckResult.git.branch || '未知' }}）。备份会另外新建一个仓库，不会改动它。
          </NAlert>

          <NAlert v-if="precheckResult.exists" type="warning" :bordered="false" class="precheck__alert">
            这个仓名已经存在：{{ precheckResult.existing?.fullName }}，
            最后更新 {{ formatIsoTime(precheckResult.existing?.updatedAt || '') }}，
            大小 {{ formatRepoSize(precheckResult.existing?.sizeKb || 0) }}。
            继续备份会以本机快照覆盖它的全部历史。
          </NAlert>

          <div class="precheck__section">
            <div class="precheck__section-title">比对依据</div>
            <div class="precheck__basis">
              <span class="precheck__chip">
                根目录：{{ precheckRuleText }}
              </span>
              <span v-if="precheckResult.localPackageName" class="precheck__chip">
                package.json 的 name：{{ precheckResult.localPackageName }}
              </span>
            </div>
          </div>

          <div class="precheck__section">
            <div class="precheck__section-title">
              账号里可能相关的仓库
              <span class="precheck__count">
                （共扫了 {{ precheckResult.scanned }} 个，比对了 {{ precheckResult.compared }} 个）
              </span>
            </div>
            <p v-if="precheckResult.candidates.length === 0" class="ui-help">
              {{ precheckResult.githubError
                ? '没能读取仓库列表，这一项没有检查。'
                : '没找到像是同一个项目的旧仓库。可以直接新建。' }}
            </p>
            <div v-for="repo in precheckResult.candidates" :key="repo.fullName" class="precheck__repo">
              <div class="precheck__repo-main">
                <div class="precheck__repo-name">
                  {{ repo.fullName }}
                  <NTag v-if="repo.similarity >= 60" type="warning" size="small" :bordered="false">
                    很可能就是它
                  </NTag>
                  <NTag v-else-if="repo.similarity >= 45" type="warning" size="small" :bordered="false">
                    内容高度重合
                  </NTag>
                  <NTag v-else-if="repo.nameHint" size="small" :bordered="false">仅名字相近</NTag>
                  <NTag v-else size="small" :bordered="false">内容部分重合</NTag>
                </div>
                <div class="precheck__repo-meta">
                  {{ repo.reasons.join('；') }} · 更新于
                  {{ formatIsoTime(repo.updatedAt) }} · {{ formatRepoSize(repo.sizeKb) }}
                </div>
              </div>
              <NPopconfirm
                positive-text="覆盖并继续"
                negative-text="再想想"
                @positive-click="useExistingRepo(repo.fullName)"
              >
                <template #trigger>
                  <NButton size="small" quaternary>用这个仓库</NButton>
                </template>
                会用本机快照覆盖 {{ repo.fullName }} 的全部历史，且不可恢复。确定吗？
              </NPopconfirm>
            </div>
          </div>

          <p v-if="precheckResult.warning" class="ui-help precheck__warn">
            {{ precheckResult.warning }}
          </p>
          <p v-if="precheckRestCount > 0" class="ui-help">
            另外还有 {{ precheckRestCount }} 个项目没有建过 GitHub 仓库，会各自新建一个。
          </p>
        </div>
      </NSpin>
      <template #footer>
        <div style="display: flex; gap: 8px; justify-content: flex-end">
          <NButton @click="showPrecheckModal = false">取消</NButton>
          <NButton
            :type="precheckResult?.exists ? 'warning' : 'primary'"
            :loading="backupBusy"
            @click="confirmPrecheck"
          >
            {{ precheckResult?.exists ? '仍然覆盖并备份' : '新建仓库并备份' }}
          </NButton>
        </div>
      </template>
    </NModal>

    <!-- 版本历史 / diff / 排除规则 -->
    <ProjectBackupDrawer
      :show="drawerOpen"
      :project-path="drawerPath"
      :project-name="drawerName"
      :custom-rules-text="drawerRules"
      @close="drawerOpen = false"
    />

  </div>
</template>

<style scoped lang="scss">
.agentprojects-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  padding: var(--spacing-md);
  min-height: 0;
  box-sizing: border-box;

  &__table {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;

    :deep(.n-spin-container) {
      height: 100%;
    }

    :deep(.n-spin-content) {
      height: 100%;
    }
  }

  &__env {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  &__env-detail {
    font-size: 12px;
    color: var(--n-text-color-3);
    word-break: break-all;
  }

  &__toolbar {
    display: flex;
    gap: var(--spacing-sm);
    margin-bottom: var(--spacing-md);
    align-items: center;
    flex-wrap: wrap;
  }

  &__stats {
    font-size: 13px;
    color: var(--n-text-color-3);
    flex: 1;
  }

  &__empty {
    display: flex;
    justify-content: center;
    align-items: center;
    height: 300px;
  }

  &__batch {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: var(--spacing-md);
    padding: 8px 12px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-small);
    background: var(--surface-secondary);

    :deep(.n-progress) {
      flex: 1;
    }
  }

  &__batch-text {
    flex: none;
    font-size: 12px;
    color: var(--content-secondary);
    white-space: nowrap;
  }
}

.intro-field {
  margin-bottom: 10px;

  &__label {
    font-size: 12px;
    color: var(--n-text-color-2);
    margin-bottom: 4px;
  }

  &__hint {
    font-size: 11px;
    color: var(--n-text-color-3);
    margin-top: 4px;
  }
}

/* 弹窗内容区：按 1200×800 的窗口留出标题栏与内边距后撑满，长简介/长编辑区在内部滚动 */
.intro-pane {
  /* 600×800 的窗口：内容区 + 标题栏/内边距（约 82）≈ 800，窗口不够高时自适应收缩 */
  height: min(718px, calc(100vh - 120px));
  display: flex;
  flex-direction: column;
  min-height: 0;

  /* 编辑态的 textarea 吃掉剩余高度，而不是固定 6 行 */
  &__textarea {
    flex: 1;
    min-height: 0;

    :deep(.n-input-wrapper) {
      height: 100%;
    }

    :deep(.n-input__textarea-el) {
      height: 100% !important;
      resize: none;
    }
  }

  &__footer {
    display: flex;
    gap: 8px;
    margin-top: 12px;
    justify-content: flex-end;
    flex-shrink: 0;
  }
}

/* 简介展示态：保留换行，正文吃满剩余高度并在内部滚动 */
.intro-view {
  &__name {
    font-size: 15px;
    font-weight: 600;
    margin-bottom: 4px;
    word-break: break-word;
  }

  &__body {
    flex: 1;
    min-height: 0;
    margin-top: 10px;
    padding: 2px 0 2px 12px;
    border-left: 3px solid var(--n-border-color);
    font-size: 13px;
    line-height: 1.7;
    color: var(--n-text-color-2);
    white-space: pre-wrap;
    word-break: break-word;
    overflow-y: auto;
  }
}

.intro-target {
  font-size: 12px;
  color: var(--n-text-color-3);
  margin-bottom: 8px;
  word-break: break-all;
}

.spec-modal {
  &__section-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--content-primary);
    margin-bottom: 8px;
  }
  &__origins {
    max-height: 220px;
    overflow-y: auto;
    padding: 4px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-small);
  }
  &__origin { display: flex; flex-direction: column; line-height: 1.35; }
  &__origin-name { font-size: 13px; }
  &__origin-meta { font-size: 11px; color: var(--n-text-color-3); word-break: break-all; }
  &__hint { margin-top: 6px; text-align: right; }
  &__projects {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    max-height: 120px;
    overflow-y: auto;
  }
  &__project {
    font-size: 12px;
    padding: 3px 8px;
    border-radius: var(--radius-small);
    background: var(--surface-tertiary);
    color: var(--content-secondary);
  }
}

.spec-report {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 420px;
  overflow-y: auto;
  &__item { display: flex; gap: 10px; align-items: flex-start; }
  &__detail { display: flex; flex-direction: column; min-width: 0; font-size: 12px; word-break: break-all; }
  &__msg { color: var(--n-text-color-3); }
}

/* 左侧二级菜单（与规范同步页同宽同款） */
.agentprojects-page__body { display: flex; flex: 1; min-height: 0; gap: var(--spacing-md); }
.agentprojects-page__content { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
.tool-nav { width: 186px; flex: none; display: flex; flex-direction: column; min-height: 0; padding: 8px 6px; border: 1px solid var(--border-default); border-radius: var(--radius-panel); background: var(--surface-secondary); overflow-y: auto; }
.tool-nav__top { padding: 2px 4px 8px; border-bottom: 1px solid var(--border-default); margin-bottom: 8px; }
.tool-nav__collapse { margin-bottom: 6px; }
.tool-nav__heading { display: flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 600; color: var(--content-primary); }
.tool-nav__subtitle { margin-top: 4px; font-size: 11px; line-height: 1.4; color: var(--content-tertiary); }
.tool-nav__group { display: flex; align-items: center; gap: 6px; padding: 4px 8px 8px; font-size: 12px; font-weight: 600; color: var(--content-tertiary); }
.tool-nav__group-count { margin-left: auto; font-weight: 400; }
.tool-nav__item { display: flex; align-items: center; gap: 7px; padding: 8px 8px; margin-bottom: 2px; border-radius: var(--radius-small); cursor: pointer; transition: background .15s; }
.tool-nav__item:hover { background: var(--surface-tertiary); }
.tool-nav__item--active { background: var(--accent-soft); color: var(--accent-primary); }
.tool-nav__icon { color: var(--accent-primary); flex: none; }
.tool-nav__name { flex: 1; min-width: 0; font-size: 13px; color: var(--content-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tool-nav__badge { flex: none; min-width: 18px; height: 18px; padding: 0 5px; line-height: 18px; text-align: center; font-size: 11px; border-radius: 9px; background: var(--surface-tertiary); color: var(--content-secondary); }
.tool-nav__item--active .tool-nav__badge { background: var(--accent-primary); color: #fff; }

/* Git 备份相关的两个弹窗 */
.backup-modal__lead { margin: 0 0 12px; font-size: 13px; color: var(--content-primary); }
.backup-modal__targets { display: flex; flex-direction: column; gap: 10px; padding: 12px; border: 1px solid var(--border-default); border-radius: var(--radius-small); background: var(--surface-secondary); }
.backup-modal__hint { margin: 10px 0 0; font-size: 12px; line-height: 1.6; color: var(--content-tertiary); }
.backup-modal__names { display: flex; flex-direction: column; gap: 8px; max-height: 320px; overflow: auto; margin-top: 10px; }
.backup-modal__name-row { display: flex; flex-direction: column; align-items: stretch; gap: 4px; padding: 8px 0; }
.backup-modal__name-row + .backup-modal__name-row { border-top: 1px dashed var(--border-default); }
.backup-modal__name-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--content-tertiary); }

.backup-modal__name-line { display: flex; align-items: center; gap: 10px; }
.backup-modal__name-input { flex: 0 0 200px; }
.backup-modal__name-repo { margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--content-tertiary); }
.backup-modal__name-repo.is-opaque { color: var(--accent-warning); }
.precheck__alert { margin-bottom: 12px; }
.precheck__section { margin-top: 16px; }
.precheck__section-title { margin-bottom: 8px; font-size: 13px; font-weight: 500; color: var(--content-primary); }
.precheck__count { font-size: 12px; font-weight: 400; color: var(--content-tertiary); }
.precheck__basis { display: flex; flex-wrap: wrap; gap: 6px; }
.precheck__chip { padding: 2px 8px; border: 1px solid var(--border-default); border-radius: 999px; background: var(--surface-secondary); font-size: 12px; color: var(--content-tertiary); }
.precheck__repo { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; padding: 10px 12px; border: 1px solid var(--border-default); border-radius: var(--radius-small); }
.precheck__repo-main { min-width: 0; }
.precheck__repo-name { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--content-primary); }
.precheck__repo-meta { margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--content-tertiary); }
.precheck__warn { color: var(--accent-warning); }

/* ── 清理临时文件弹窗 ───────────────────────────────────────────── */
.clean-modal__total { font-size: 12px; color: var(--content-tertiary); }
.clean-modal__lead { margin: 0 0 12px; font-size: 12px; line-height: 1.7; color: var(--content-tertiary); }
.clean-modal__lead--scope {
  padding: 6px 10px;
  border-radius: 6px;
  border-left: 3px solid var(--accent-primary);
  background: var(--surface-secondary);
  color: var(--content-secondary);
}
.clean-modal { max-height: min(560px, 62vh); overflow: auto; padding-right: 4px; }
.clean-group + .clean-group { margin-top: 16px; }
.clean-group__head { display: flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; }
.clean-group__hint { font-size: 12px; color: var(--content-tertiary); }
.clean-group__count { margin-left: auto; font-size: 12px; color: var(--content-tertiary); }
.clean-badge { padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; white-space: nowrap; }
.clean-badge--ok { background: rgba(24, 160, 88, 0.14); color: #18a058; }
.clean-badge--warn { background: rgba(240, 160, 32, 0.16); color: #c47a06; }
.clean-badge--danger { background: rgba(208, 48, 80, 0.14); color: #d03050; }
.clean-list { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
.clean-item { display: flex; gap: 10px; padding: 8px 10px; border: 1px solid var(--border-default); border-radius: var(--radius-small); cursor: pointer; }
.clean-item:hover { background: var(--surface-secondary); }
.clean-item__body { min-width: 0; flex: 1; }
.clean-item__line { display: flex; align-items: baseline; gap: 8px; }
.clean-item__size { font-size: 13px; font-weight: 600; color: var(--content-primary); }
.clean-item__name { font-size: 12px; color: var(--content-primary); opacity: 0.85; }
.clean-item__path { margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--content-tertiary); }
.clean-item__reason { margin-top: 3px; font-size: 11px; line-height: 1.5; color: var(--content-tertiary); }
.clean-item__stale {
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--accent-warning);
}
.clean-modal__stale {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--content-secondary);
}
.clean-item__rebuild { margin-top: 2px; font-size: 11px; line-height: 1.5; color: var(--content-tertiary); opacity: 0.85; }
.clean-skipped { margin-top: 16px; padding-top: 12px; border-top: 1px dashed var(--border-default); }
.clean-skipped__toggle { padding: 0; border: 0; background: none; font-size: 12px; color: var(--content-tertiary); cursor: pointer; }
.clean-skipped__toggle:hover { color: var(--content-primary); }
.clean-skipped__list { display: flex; flex-direction: column; gap: 6px; max-height: 200px; overflow: auto; margin: 8px 0 0; padding: 0; list-style: none; }
.clean-skipped__list li { display: flex; flex-direction: column; gap: 1px; }
.clean-skipped__path { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--content-tertiary); }
.clean-skipped__why { font-size: 11px; color: var(--accent-warning); }
.clean-skipped__more { margin: 6px 0 0; font-size: 11px; color: var(--content-tertiary); }
.clean-modal__footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.clean-modal__note { font-size: 11px; color: var(--content-tertiary); }
.clean-modal__actions { display: flex; gap: 8px; }
</style>
