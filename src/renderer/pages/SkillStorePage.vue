<script setup lang="ts">

const emit = defineEmits<{ 'open-settings': [] }>()
import { ref, onMounted, computed, type Component } from 'vue'
import {
  NButton, NInput, NTag, NEmpty, NSpin, useMessage,
  NTabs, NTabPane, NAlert, NPagination, NPopconfirm,
  NModal, NCard, NScrollbar, NCheckbox, NSelect, NSpace, NProgress, NPopselect,
} from 'naive-ui'
import { NIcon } from 'naive-ui'
import { Search, Download, Trash, Refresh, AlertTriangle, Check, Folder, Eye, Book, BuildingStore, Plug, Puzzle, Code, LayoutSidebarLeftCollapse, LayoutSidebarLeftExpand, Plus, GitBranch, Pencil, User, Gauge } from '@vicons/tabler'
import { useSkillStore } from '~/composables/useSkillStore'
import { api } from '~/lib/api'
import { streamGeneration } from '~/lib/utils/ai-request'
import type { SkillCategory, WbSkillItem, WbLocalSkillEntry } from '@shared/types/database'
import {
  WB_CATEGORIES,
  SKILL_CATEGORY_LABELS,
  wbCategoryLabel,
  wbCategoryToSkillCategory,
} from '@shared/wb-categories'
import { AGENT_TARGETS, getAgentTarget, type AgentTargetDef } from '@shared/agent-targets'
import SkillDownloadMonitor from '~/components/skills/SkillDownloadMonitor.vue'

const message = useMessage()
const {
  installedSkills,
  loadInstalledSkills,
  installSkill,
  updateInstalledSkillContent,
  uninstallSkill,
} = useSkillStore()

const activeTab = ref<'store' | 'local' | 'installed'>('store')

// ─── 左侧商店二级菜单 ───────────────────────────────────────────────────────
type StoreKey = 'workbuddy' | 'codebuddy' | 'claudecode' | 'codex' | 'skillssh' | 'clawhub' | 'add'

interface StoreNavItem { key: StoreKey; name: string; desc: string; icon: Component }

const activeStoreKey = ref<StoreKey>('workbuddy')
const navCollapsed = ref(false)

// ─── 新建技能弹窗（四方式入口，骨架先行）─────────────────────────────────────
const showCreateSkill = ref(false)

type CreateWay = 'ai' | 'git' | 'manual' | 'scan'

const createWays: Array<{ key: CreateWay; title: string; desc: string; icon: Component; badge?: string }> = [
  { key: 'ai', title: 'AI 草稿', desc: '描述你的需求，AI 先生成 SKILL.md 草稿供你确认', icon: Code, badge: 'skill-creator' },
  { key: 'git', title: '从 Git 仓库安装', desc: '粘贴 GitHub、Gitee 或其他自部署 Git 仓库地址安装', icon: GitBranch },
  { key: 'manual', title: '手动创建', desc: '从零开始编写技能', icon: Pencil },
  { key: 'scan', title: '扫描本地', desc: '扫描本地已有的技能', icon: Folder },
]

function handleCreateWay(way: CreateWay) {
  showCreateSkill.value = false
  if (way === 'scan') {
    activeStoreKey.value = 'workbuddy'
    activeTab.value = 'local'
    void scanLocalLibrary(true)
    return
  }
  manualForm.value = { name: '', description: '', content: '' }
  gitUrl.value = ''
  createMode.value = way
  showCreateForm.value = true
}

// ─── 新建技能表单（手动 / Git / AI 草稿）────────────────────────────────────
type CreateMode = 'manual' | 'git' | 'ai'
const showCreateForm = ref(false)
const createMode = ref<CreateMode>('manual')
const manualForm = ref({ name: '', description: '', content: '' })
const gitUrl = ref('')
const creating = ref(false)
const createModeTitles: Record<CreateMode, string> = { manual: '手动创建技能', git: '从 Git 仓库安装技能', ai: 'AI 草稿生成技能' }

/** 把落盘结果写入 IndexedDB 已安装技能表 */
async function registerCreatedSkill(result: { slug: string; name: string; dir: string }, description: string, content: string) {
  await installSkill({
    slug: result.slug,
    name: result.name,
    description,
    content,
    source_url: `manual:${result.slug}`,
    category: 'other' as any,
    author: '手动创建',
    tags: [],
    version: '',
    icon_url: undefined,
  } as any)
  await loadInstalledSkills()
  activeTab.value = 'installed'
}

async function submitCreate() {
  creating.value = true
  try {
    const skillApi = window.electronAPI?.skillStore
    if (!skillApi) throw new Error('当前环境不支持该操作')
    if (createMode.value === 'git') {
      const url = gitUrl.value.trim()
      if (!url) { message.warning('请填写仓库地址'); return }
      message.info('正在克隆仓库…')
      const result = await skillApi.installFromGit(url)
      await registerCreatedSkill(result, `来自 ${url}`, `# ${result.name}`)
      message.success(`已安装：${result.name}`)
    } else if (createMode.value === 'ai') {
      const intent = manualForm.value.content.trim()
      if (!intent) { message.warning('请描述你想要的技能'); return }
      message.info('正在让 AI 生成 SKILL.md 草稿…')
      const preferred = await api.aiConfigs.getPreferred.query()
      if (!preferred) throw new Error('请先在设置里配置 AI 模型')
      const model = preferred.defaultModel || preferred.customModel || (preferred.models || [])[0] || ''
      if (!model) throw new Error('请先在设置里选择模型')
      const result = await streamGeneration({
        config: preferred,
        model,
        prompt: `根据以下需求生成一个 AI 技能说明文件（SKILL.md），使用 Markdown，包含 frontmatter（name, description）和正文用法说明。需求：${intent}`,
        topic: intent,
      })
      const content = result.generatedPrompt || ''
      if (!content) throw new Error('AI 未生成内容')
      const name = manualForm.value.name.trim() || 'AI 技能'
      const created = await skillApi.createManual({ name, description: manualForm.value.description, content })
      await registerCreatedSkill(created, manualForm.value.description, content)
      message.success(`已生成并安装：${created.name}`)
    } else {
      const name = manualForm.value.name.trim()
      if (!name) { message.warning('请填写技能名称'); return }
      const result = await skillApi.createManual({
        name, description: manualForm.value.description, content: manualForm.value.content,
      })
      await registerCreatedSkill(result, manualForm.value.description, manualForm.value.content)
      message.success(`已创建：${result.name}`)
    }
    showCreateForm.value = false
  } catch (e) {
    message.error(e instanceof Error ? e.message : '创建失败')
  } finally {
    creating.value = false
  }
}

const storeNavItems: StoreNavItem[] = [
  { key: 'workbuddy', name: 'WorkBuddy 技能商店', desc: '官方精选技能市场', icon: BuildingStore },
  { key: 'codebuddy', name: 'CodeBuddy 插件', desc: '暂未接入真实 API', icon: Plug },
  { key: 'claudecode', name: 'Claude Code 商店', desc: '暂未接入真实 API', icon: Code },
  { key: 'codex', name: 'OpenAI Codex', desc: '暂未接入真实 API', icon: Puzzle },
  { key: 'skillssh', name: '技能.sh 商店', desc: '暂未接入真实 API', icon: Code },
  { key: 'clawhub', name: 'ClawHub 商店', desc: '暂未接入真实 API', icon: Puzzle },
  { key: 'add', name: '添加商店', desc: '自定义商店源', icon: BuildingStore },
]

const activeStore = computed(() => storeNavItems.find((s) => s.key === activeStoreKey.value) ?? storeNavItems[0])

/**
 * 技能图标：只接受合法 http(s) URL。
 * 商店部分技能的 icon 字段是占位串（如 'letter:auto'），不是可加载的链接，直接塞给 <img> 会裂图；
 * 这里统一过滤，非 http(s) 一律返回空，交由模板渲染占位图标。
 */
function skillIconUrl(icon?: string | null): string {
  const v = (icon || '').trim()
  return /^https?:\/\//i.test(v) ? v : ''
}

/** 图标加载失败的 skill_id 集合（@error 时记录，改渲染占位图标，避免裂图） */
const iconFailedIds = ref<Set<string>>(new Set())
function onIconError(skillId: string) {
  const next = new Set(iconFailedIds.value)
  next.add(skillId)
  iconFailedIds.value = next
}
function iconUsable(skill: WbSkillItem): boolean {
  return !!skillIconUrl(skill.icon) && !iconFailedIds.value.has(skill.skill_id)
}

/** WorkBuddy 项徽标显示当前商店技能总数；其余项显示 — */
function storeBadge(item: StoreNavItem): string {
  if (item.key === 'workbuddy') return wbDisplayTotal.value > 0 ? String(wbDisplayTotal.value) : '—'
  return '—'
}

// ─── 已安装：来源 + 分类筛选 ─────────────────────────────────────────────────

const installedKeyword = ref('')
const installedSource = ref<string | null>(null)
const installedCategory = ref<SkillCategory | null>(null)

/** 来源按 source_url 前缀判定，取不到的算「手动创建」 */
function installedSourceKey(skill: { source_url?: string }): string {
  const url = String(skill.source_url || '')
  if (url.startsWith('workbuddy-local:')) return 'local'
  if (url.startsWith('workbuddy:')) return 'store'
  if (/skills\.sh|skillssh/i.test(url)) return 'skillssh'
  if (/github\.com/i.test(url)) return 'github'
  if (!url) return 'manual'
  return 'other'
}

const INSTALLED_SOURCE_LABELS: Record<string, string> = {
  store: 'WorkBuddy 商店',
  local: '本地技能库',
  skillssh: 'skills.sh',
  github: 'GitHub',
  manual: '手动创建',
  other: '其他',
}

function installedSourceLabel(skill: { source_url?: string }): string {
  return INSTALLED_SOURCE_LABELS[installedSourceKey(skill)] ?? '其他'
}

const installedSourceOptions = computed(() =>
  Array.from(new Set(installedSkills.value.map((s) => installedSourceKey(s))))
    .map((key) => ({ label: INSTALLED_SOURCE_LABELS[key] ?? key, value: key }))
    .sort((a, b) => a.label.localeCompare(b.label))
)

const installedCategoryOptions = computed(() =>
  Array.from(new Set(installedSkills.value.map((s) => s.category)))
    .map((key) => ({ label: SKILL_CATEGORY_LABELS[key] || key, value: key }))
    .sort((a, b) => a.label.localeCompare(b.label))
)

const filteredInstalled = computed(() => {
  const q = installedKeyword.value.trim().toLowerCase()
  return installedSkills.value.filter((skill) => {
    if (installedSource.value && installedSourceKey(skill) !== installedSource.value) return false
    if (installedCategory.value && skill.category !== installedCategory.value) return false
    if (!q) return true
    return (
      String(skill.name || '').toLowerCase().includes(q) ||
      String(skill.description || '').toLowerCase().includes(q)
    )
  })
})

function clearInstalledFilters() {
  installedKeyword.value = ''
  installedSource.value = null
  installedCategory.value = null
}


// ─── WorkBuddy 官方商城 ──────────────────────────────────────────────────────
const wbSkills = ref<WbSkillItem[]>([])
const wbTotal = ref(0)
const wbPage = ref(1)
const wbPageSize = 20 // 官方接口单页上限 20 条
const wbLoading = ref(false)
const wbKeyword = ref('')
const wbKeywordTimer = ref<ReturnType<typeof setTimeout> | null>(null)
const wbAuthed = ref<boolean | null>(null)
const wbAuthMessage = ref('')
/** 有账号被自动跳过时的提示（例如登录态失效的那个） */
const wbAuthWarning = ref('')

/**
 * 商城账号：复用本机 WorkBuddy Shift（~/.workbuddy-shift/accounts.json，
 * 旧版 wb-switch 的 ~/.wb-switch/accounts.json 也兼容）里的登录态。
 * 主进程会跳过 needs_relogin / 已过期的账号，这里把结果列出来，可直接在本页切换。
 */
interface WbAccountRow {
  id: string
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
}
const wbAccounts = ref<WbAccountRow[]>([])
const wbActiveAccount = ref<WbAccountRow | null>(null)
const switchingAccount = ref(false)

const wbAccountLabel = (a: WbAccountRow): string => {
  if (a.healthy) return a.enterpriseName ? `${a.nickname} · ${a.enterpriseName}` : a.nickname
  if (a.needsRelogin) return `${a.nickname}（登录已失效，需重登）`
  if (a.expired) return `${a.nickname}（已过期）`
  if (a.rejected) return `${a.nickname}（本次被服务端拒绝）`
  return a.nickname
}
const wbAccountOptions = computed(() =>
  wbAccounts.value.map((a) => ({ label: wbAccountLabel(a), value: a.id, disabled: !a.healthy }))
)

/** 读取本机账号清单 */
async function loadWbAccounts() {
  try {
    const r = await window.electronAPI?.workbuddy?.accounts?.()
    wbAccounts.value = (r?.accounts ?? []) as WbAccountRow[]
    wbActiveAccount.value =
      wbAccounts.value.find((a) => a.active && a.healthy) ??
      wbAccounts.value.find((a) => a.healthy) ??
      null
  } catch {
    /* 读不到账号清单时不影响商城主体功能 */
  }
}

/** 切换账号：写入本机偏好后立刻用新账号拉一次列表验证 */
async function switchWbAccount(id: string) {
  const api = window.electronAPI?.workbuddy
  if (!api?.setAccount || !id || id === wbActiveAccount.value?.id) return
  switchingAccount.value = true
  try {
    const r = await api.setAccount(id)
    if (!r?.ok) {
      message.error(r?.error || '切换账号失败')
      return
    }
    await loadWbAccounts()
    wbAuthed.value = true
    wbAuthMessage.value = ''
    wbAuthWarning.value = ''
    await loadWbPage(1)
    message.success(`已切换到 ${wbActiveAccount.value?.nickname || '新账号'}`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '切换账号失败')
  } finally {
    switchingAccount.value = false
  }
}

/** 下载速率档位：越低越不容易触发服务端风控 */
type RatePreset = 'safe' | 'balanced' | 'fast'
const RATE_OPTIONS: Array<{ label: string; value: RatePreset }> = [
  { label: '保守（约 2.5 次/秒）', value: 'safe' },
  { label: '均衡（约 5 次/秒）', value: 'balanced' },
  { label: '极速（约 10 次/秒）', value: 'fast' },
]
const RATE_STORAGE_KEY = 'xiaomaGuohe.skillDownloadRate'
function readRatePreset(): RatePreset {
  try {
    const saved = localStorage.getItem(RATE_STORAGE_KEY)
    if (saved === 'safe' || saved === 'balanced' || saved === 'fast') return saved
  } catch {
    /* 隐私模式读不到 localStorage 时用默认档 */
  }
  return 'balanced'
}
const ratePreset = ref<RatePreset>(readRatePreset())
function setRatePreset(v: RatePreset) {
  ratePreset.value = v
  try {
    localStorage.setItem(RATE_STORAGE_KEY, v)
  } catch {
    /* 存不了也不影响本次使用 */
  }
}
/** 本次下载被限流的次数（主进程统计） */
const throttleHits = ref(0)
const installingId = ref<string | null>(null)
/**
 * 商店「已安装」判定集合：直接由 useSkillStore 的已安装列表派生（安装时 slug = skill_id）。
 * 用 computed 而非手动 add/remove，确保软件内卸载后商店状态立即解除、刷新后历史安装也能正确标记。
 */
const installedIds = computed<Set<string>>(
  () => new Set(installedSkills.value.map((s) => s.slug).filter((x): x is string => typeof x === 'string'))
)

// ── 安装时选择目标 Agent + AI 适配 ──────────────────────────────────────
/** 选 Agent 弹窗 */
const showAgentPicker = ref(false)
/** 待安装的技能（弹窗打开期间暂存） */
const pendingInstallSkill = ref<WbSkillItem | null>(null)
/** 选中的目标 Agent id */
const pickedAgentId = ref<string>('workbuddy')
/** 适配安装进行中 */
const adaptingInstall = ref(false)

const pickedAgent = computed<AgentTargetDef>(() => getAgentTarget(pickedAgentId.value))
const agentOptions = AGENT_TARGETS.map((a) => ({ label: a.label, value: a.id }))

const pageCount = computed(() => Math.max(1, Math.ceil(wbTotal.value / wbPageSize)))

/** 商城分类筛选（服务端支持 categories 参数） */
const wbCategory = ref<string | null>(null)
/** 远端排序字段（服务端 sort_by）：默认综合序。改动即触发服务端重新拉取。 */
const wbSortBy = ref<string | null>(null)
/** 排序选项：value 对应接口 sort_by 参数（undefined/null = 服务端默认综合序） */
const wbSortOptions = [
  { label: '综合排序', value: 'score' },
  { label: '使用量', value: 'use_count' },
  { label: '安装量', value: 'install_count' },
  { label: '最新', value: 'updated_at' },
]
/** 使用人数/安装量格式化：无数据显示 —；过万显示 X.X万，过亿显示 X.X亿 */
function formatUseCount(n?: number): string {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return '—'
  if (v >= 100_000_000) return `${(v / 100_000_000).toFixed(1)}亿`
  if (v >= 10_000) return `${(v / 10_000).toFixed(1)}万`
  return String(v)
}
/** 分类数量（当日缓存，主进程提供；空对象表示尚未拿到） */
const wbCategoryCounts = ref<Record<string, number>>({})
/**
 * 展示用总数：服务端 total_count 对单次查询封顶 10000，全部分类时严重偏小。
 * 未选分类时改用「各分类计数之和」还原真实总数（大分类各自也被封顶 10000，之和仍略偏小但远比 10000 准确）；
 * 选了具体分类则用该分类的服务端返回值。pageCount 仍基于 wbTotal（全部分类可翻的上限由服务端决定）。
 */
const wbDisplayTotal = computed(() => {
  if (wbCategory.value) return wbTotal.value
  const sum = Object.values(wbCategoryCounts.value).reduce((a, b) => a + (Number(b) || 0), 0)
  return sum > 0 ? sum : wbTotal.value
})
/**
 * 展示的总数是否只是下限：
 * 接口对单次查询封顶 1 万条，任何分类计数顶到 10000 就说明该分类被截断，
 * 此时「各分类之和」以及服务端 total_count 都只是下限。
 */
const wbTotalIsLowerBound = computed(() => {
  if (wbCategory.value) return wbTotal.value >= 10000
  return Object.values(wbCategoryCounts.value).some((n) => Number(n) >= 10000)
})
/** 选项带数量：有计数时才在 label 后显示 (n) */
const wbCategoryOptions = computed(() =>
  WB_CATEGORIES.map((c) => {
    const n = wbCategoryCounts.value[c.key]
    return {
      label: typeof n === 'number' ? `${c.label} (${n})` : c.label,
      value: c.key,
    }
  })
)

/** 拉取分类数量（当日缓存命中则零请求；失败静默降级，不阻塞列表） */
async function loadCategoryCounts() {
  const api = window.electronAPI?.workbuddy
  if (!api?.categoryCounts) return
  try {
    const r = await api.categoryCounts(WB_CATEGORIES.map((c) => c.key))
    if (r?.counts) wbCategoryCounts.value = r.counts
  } catch {
    /* 计数失败不影响商店使用，下拉退化为不显示数量 */
  }
}

/** 多选 + 一键下载 */
const selectedSkillIds = ref<Set<string>>(new Set())
const batchInstalling = ref(false)
const batchSummary = ref('')
/** 批量下载进度：主进程逐条推送 */
const batchProgress = ref<{ completed: number; total: number; current: string; failed: number } | null>(null)

// ─── 下载明细（字节级进度 / 速度 / 断点续传）─────────────────────────────────
interface DownloadTick {
  skillId: string
  name?: string
  received: number
  total: number
  percent: number
  speed: number
  resumedFrom: number
  phase: 'downloading' | 'extracting'
}

/** 当前活跃下载：skillId -> 进度（并发 2，最多 4 条同时存在） */
const downloadTicks = ref(new Map<string, DownloadTick>())
/** 目录枚举进度（全店按 15 个分类分片枚举时才有） */
const catalogProgress = ref<{ done: number; total: number; label: string } | null>(null)

/** 活跃下载列表（按速度降序，便于用户看到正在跑的任务） */
const activeDownloads = computed(() => {
  const list = [...downloadTicks.value.values()]
  return list.sort((a, b) => {
    if (a.phase !== b.phase) return a.phase === 'extracting' ? 1 : -1
    return b.speed - a.speed
  })
})

/** 合计速度 */
const totalSpeed = computed(() =>
  activeDownloads.value.reduce((sum, t) => sum + (t.phase === 'downloading' ? t.speed : 0), 0)
)

/**
 * 真实总进度：已完成条数 + 正在下载的若干条的部分进度。
 * 只看 completed/total 时，最后几条大包会让进度条长时间不动。
 */
function overallPercent(
  completed: number,
  total: number,
  ticks: DownloadTick[]
): number {
  if (total <= 0) return 0
  const partial = ticks.reduce((sum, t) => {
    const p = t.percent > 0 ? t.percent / 100 : 0
    return sum + Math.min(1, p)
  }, 0)
  return Math.min(100, Math.round(((completed + partial) / total) * 100))
}

function toggleSkillSelect(id: string, checked: boolean) {
  const next = new Set(selectedSkillIds.value)
  if (checked) next.add(id)
  else next.delete(id)
  selectedSkillIds.value = next
}

function selectCurrentPage() {
  const next = new Set(selectedSkillIds.value)
  for (const s of visibleWbSkills.value) next.add(s.skill_id)
  selectedSkillIds.value = next
}

/** 远端列表：keyword/分类/排序均由服务端过滤，前端不再二次过滤（服务端全库生效）。 */
const visibleWbSkills = computed(() => wbSkills.value)

async function checkWbAuth() {
  try {
    const status = await window.electronAPI?.workbuddy?.authStatus()
    wbAuthed.value = Boolean(status?.ok)
    wbAuthMessage.value = status?.ok ? '' : status?.error || 'WorkBuddy 登录态不可用'
    wbAuthWarning.value = status?.ok ? status?.warning || '' : ''
    void loadWbAccounts()
  } catch (e) {
    wbAuthed.value = false
    wbAuthMessage.value = e instanceof Error ? e.message : String(e)
    wbAuthWarning.value = ''
  }
}

async function loadWbPage(page = wbPage.value) {
  const api = window.electronAPI?.workbuddy
  if (!api) {
    message.error('当前环境不支持 WorkBuddy 商城（请在桌面端使用）')
    return
  }
  wbLoading.value = true
  try {
    const result = await api.listSkills(
      page,
      wbPageSize,
      wbCategory.value ? [wbCategory.value] : undefined,
      wbSortBy.value || undefined,
      wbKeyword.value.trim() || undefined
    )
    wbSkills.value = result.skills
    wbTotal.value = result.total
    wbPage.value = page
    wbAuthed.value = true
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    wbAuthed.value = false
    wbAuthMessage.value = msg
    message.error(msg)
  } finally {
    wbLoading.value = false
  }
}

/** 远端搜索：keyword 由服务端全库匹配，防抖后回到第 1 页重新拉取 */
function onWbKeywordInput() {
  if (wbKeywordTimer.value) clearTimeout(wbKeywordTimer.value)
  wbKeywordTimer.value = setTimeout(() => loadWbPage(1), 350)
}

/** 把商城技能写入 小马过河Ai-ToolBox 自己的技能表（保留分类与正文） */
async function saveInstalledSkill(skill: WbSkillItem, dir: string, version: string) {
  const api = window.electronAPI?.workbuddy
  let content = ''
  try {
    const detail = await api?.localDetail(dir)
    content = detail?.content ?? ''
  } catch {
    /* 读取失败则先空着，同步更新可补 */
  }
  const exist = installedSkills.value.find((s) => s.slug === skill.skill_id)
  const catLabels = (skill.categories ?? []).map((c) => wbCategoryLabel(c))
  if (exist?.id != null) {
    await updateInstalledSkillContent(exist.id, content, version)
    return
  }
  await installSkill({
    slug: skill.skill_id,
    name: skill.display_name_zh || skill.name,
    description: skill.description_zh || skill.description || '',
    category: wbCategoryToSkillCategory(skill.categories?.[0]),
    author: 'WorkBuddy',
    source_url: `workbuddy:${skill.skill_id}`,
    tags: [...(skill.tags ?? []), ...catLabels],
    version,
    content,
    icon_url: skill.icon,
  })
}

/** 取软件内配置的首选 AI（用于按目标 Agent 适配技能） */
async function getPreferredAI(): Promise<{ apiUrl: string; apiKey: string; model: string } | null> {
  try {
    const cfg = await api.aiConfigs.getPreferred.query()
    if (!cfg) return null
    const model = cfg.defaultModel || cfg.customModel || (cfg.models || [])[0] || ''
    if (!cfg.baseURL || !model) return null
    return { apiUrl: cfg.baseURL, apiKey: cfg.apiKey || '', model }
  } catch {
    return null
  }
}

/** 点「安装」：先弹目标 Agent 选择，确认后再下载 + 按需 AI 适配 */
function handleInstall(skill: WbSkillItem) {
  const api = window.electronAPI?.workbuddy
  if (!api) {
    message.error('当前环境不支持安装')
    return
  }
  pendingInstallSkill.value = skill
  pickedAgentId.value = 'workbuddy'
  showAgentPicker.value = true
}

/** 确认安装：下载技能，按目标 Agent 规范 AI 适配后落到对应子目录 */
async function confirmAgentInstall() {
  const api = window.electronAPI?.workbuddy
  const skill = pendingInstallSkill.value
  if (!api || !skill) return
  const target = getAgentTarget(pickedAgentId.value)
  showAgentPicker.value = false
  installingId.value = skill.skill_id
  adaptingInstall.value = target.needsAdapt
  try {
    const cat = (skill.category || '').trim()
    const ai = target.needsAdapt ? await getPreferredAI() : null
    if (target.needsAdapt && !ai) {
      message.warning('未配置 AI 模型，将原样复制不进行适配')
    }
    const result = await api.adaptInstall(
      skill.skill_id,
      target.id,
      undefined,
      cat || undefined,
      skill.version,
      // categories 来自响应式列表（Proxy），IPC structuredClone 无法克隆 Proxy，需转纯数组
      skill.categories ? [...skill.categories] : undefined,
      ai ?? undefined
    )
    await saveInstalledSkill(skill, result.dir, skill.version ?? '1.0.0')
    const adaptNote = result.adapted
      ? `（已按 ${target.label} 规范 AI 适配）`
      : result.warning
        ? `（${result.warning}）`
        : ''
    if (result.warning && result.adapted === false && target.needsAdapt) {
      message.warning(`已安装到 ${target.label}，但适配未完成：${result.warning}`)
    } else {
      message.success(`已安装到 ${target.label}：${result.dir}${adaptNote}`)
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '安装失败')
  } finally {
    installingId.value = null
    adaptingInstall.value = false
    pendingInstallSkill.value = null
  }
}

/** 一键下载：批量下载选中的技能（主进程并发 2，支持断点续传，逐条推送进度） */
async function handleBatchInstall() {
  const api = window.electronAPI?.workbuddy
  if (!api) {
    message.error('当前环境不支持安装')
    return
  }
  const ids = Array.from(selectedSkillIds.value)
  if (ids.length === 0) return
  batchInstalling.value = true
  batchSummary.value = ''
  batchProgress.value = { completed: 0, total: ids.length, current: '', failed: 0 }
  downloadTicks.value.clear()
  // 主进程每完成一条推一次，这里只累加，不参与下载流程
  let failedCount = 0
  const off = api.onBatchProgress?.((p) => {
    const name = wbSkillName(p.skillId)
    if (!p.ok) failedCount += 1
    downloadTicks.value.delete(p.skillId)
    batchProgress.value = {
      completed: p.completed,
      total: p.total,
      current: name,
      failed: failedCount,
    }
  })
  // 单文件字节进度：百分比 + 速度 + 是否续传
  const offDl = api.onDownloadProgress?.((p) => {
    downloadTicks.value.set(p.skillId, {
      skillId: p.skillId,
      name: p.name,
      received: p.received,
      total: p.total,
      percent: p.percent,
      speed: p.speed,
      resumedFrom: p.resumedFrom,
      phase: p.phase,
    })
  })
  try {
    throttleHits.value = 0
    const res = await api.batchInstall(ids, undefined, 2, ratePreset.value)
    // 为成功的技能写入 小马过河Ai-ToolBox 技能表（含真实分类与正文）
    const byId = new Map(visibleWbSkills.value.map((s) => [s.skill_id, s]))
    for (const item of res.done) {
      const skill = byId.get(item.skillId)
      if (skill) await saveInstalledSkill(skill, item.dir, skill.version ?? '1.0.0')
    }
    const resumed = res.done.filter((d) => d.resumedFrom > 0).length
    batchSummary.value = `批量下载完成：成功 ${res.ok}/${res.total}${
      resumed ? `（其中 ${resumed} 个走断点续传）` : ''
    }${res.failed.length ? `，失败 ${res.failed.length}` : ''}`
    if (res.failed.length) {
      message.warning(`部分失败：${res.failed.slice(0, 2).map((f) => f.error).join('；')}`)
    }
    selectedSkillIds.value = new Set()
  } catch (e) {
    message.error(e instanceof Error ? e.message : '批量下载失败')
  } finally {
    off?.()
    offDl?.()
    batchInstalling.value = false
    batchProgress.value = null
    downloadTicks.value.clear()
  }
}

// ─── 一键下载整个商店（按官方分类分目录落盘 + 指纹去重）─────────────────────
/** 统一技能根目录（设置项 skillsRoot，所有 Agent 共用；WorkBuddy 技能落在其下 workbuddy 子目录） */
const skillsRoot = ref('')
/** 本地库实际扫描路径（主进程返回的 workbuddy 子目录，仅用于展示） */
const localResolvedRoot = ref('')

/**
 * 盘符被改名后（如 H: → Z:），主进程会自愈出真实路径。
 * 这里把自愈结果写回设置，避免每次扫描都靠探测，也避免设置页显示失效路径。
 * 仅在「原本已配置、且解析结果不同」时写回。
 */
async function syncSkillsRootIfHealed(unifiedRoot?: string) {
  const next = String(unifiedRoot || '').trim()
  const current = skillsRoot.value.trim()
  if (!next || !current) return
  if (next.toLowerCase() === current.toLowerCase()) return
  skillsRoot.value = next
  try {
    await api.settingValues.string.set.mutate({ key: 'skillsRoot', value: next })
  } catch {
    /* 写回失败不影响本次扫描结果 */
  }
}
/** 一键下载运行态 */
const installingAll = ref(false)
const installAllNote = ref('')

/** 就地加载已保存的统一技能根目录（配置项在 设置 → 数据备份 → 技能下载目录） */
async function loadDownloadRoot() {
  try {
    const v = await api.settingValues.string.get.query({ key: 'skillsRoot' })
    skillsRoot.value = v || ''
  } catch {
    /* 读取失败保持为空 */
  }
}

/** 进度条上显示的技能名（列表里没有就退回 ID） */
function wbSkillName(skillId: string): string {
  const hit = visibleWbSkills.value.find((s) => s.skill_id === skillId)
  return hit ? hit.display_name_zh || hit.name : skillId
}

/** 一键下载运行态（独立的进度，避免与勾选批量下载混用） */
const installAllProgress = ref<{
  completed: number
  total: number
  current: string
  failed: number
  skipped: number
  /** 因别的电脑正在下载而跳过 */
  busy: number
} | null>(null)

/** Z 盘共享进度（.wb-sync 流水）：已完成 / 本机完成 / 参与机器 */
const syncStats = ref<{
  done: number
  mine: number
  claimed: number
  machines: string[]
  dir: string
} | null>(null)

/** 下载阶段开始时间（枚举阶段不计入），用于估算剩余时间 */
const downloadStartedAt = ref(0)

/** 剩余时间估算：按「已完成条数 / 已用时长」推算 */
const etaText = computed(() => {
  const p = installAllProgress.value
  if (!p || !downloadStartedAt.value || p.completed <= 0 || p.total <= 0) return ''
  const elapsedSec = (Date.now() - downloadStartedAt.value) / 1000
  if (elapsedSec < 5) return ''
  const remaining = Math.max(0, p.total - p.completed)
  const perItem = elapsedSec / p.completed
  const sec = Math.round(remaining * perItem)
  if (sec <= 0) return ''
  if (sec < 60) return `剩余约 ${sec} 秒`
  if (sec < 3600) return `剩余约 ${Math.round(sec / 60)} 分钟`
  const h = Math.floor(sec / 3600)
  const m = Math.round((sec % 3600) / 60)
  return `剩余约 ${h} 小时${m > 0 ? ` ${m} 分` : ''}`
})

/**
 * 一键下载整个商店（或当前分类）到配置目录。
 * 主进程按 15 个官方分类分片枚举（突破单次 10000 上限）-> 指纹去重 -> 按分类分目录落盘，
 * 枚举与下载都逐条推送进度。
 * 目录未配置时禁用（提示去配置）。
 */
async function handleInstallAll(category?: string) {
  const api = window.electronAPI?.workbuddy
  if (!api?.installAll) {
    message.error('当前环境不支持一键下载')
    return
  }
  const root = skillsRoot.value.trim()
  if (!root) {
    message.warning('请先在 设置 → 数据备份 → 技能根目录 配置目录')
    return
  }
  // 规模提示不再额外枚举一遍：首次枚举在下载流程里带进度展示，之后复用当日缓存
  const scope = category ? `「${wbCategoryLabel(category)}」分类` : '整个商店'
  const confirmed = window.confirm(
    `将一键下载${scope}到：\n${root}\n\n` +
      `· 按 15 个官方分类分片 + 换序枚举，突破接口单次 1 万条上限\n` +
      `· 首次枚举约 10 分钟，之后当天复用同一份清单（多台电脑共用）\n` +
      `· 断点续传分片、下载进度、占用声明全部存在该目录的 .wb-sync / .downloads 下\n` +
      `· 多台电脑可同时下：已完成的跳过、正在被别的电脑下载的自动让开\n` +
      `· 中断后关掉再点，会从没下完的继续\n\n确认开始？`
  )
  if (!confirmed) return

  installingAll.value = true
  installAllNote.value = ''
  installAllProgress.value = { completed: 0, total: 0, current: '', failed: 0, skipped: 0, busy: 0 }
  catalogProgress.value = null
  downloadTicks.value.clear()
  downloadStartedAt.value = 0
  syncStats.value = null
  let failedCount = 0
  let skippedCount = 0
  let busyCount = 0
  const off = api.onBatchProgress?.((p) => {
    const name = wbSkillName(p.skillId)
    if (p.busy) busyCount += 1
    else if (p.skipped) skippedCount += 1
    else if (!p.ok) failedCount += 1
    downloadTicks.value.delete(p.skillId)
    // 第一条完成时开始计时，用于估算剩余时间（枚举阶段不计入）
    if (!downloadStartedAt.value && p.total > 0) downloadStartedAt.value = Date.now()
    installAllProgress.value = {
      completed: p.completed,
      total: p.total,
      current: name,
      failed: failedCount,
      skipped: skippedCount,
      busy: busyCount,
    }
  })
  const offDl = api.onDownloadProgress?.((p) => {
    downloadTicks.value.set(p.skillId, {
      skillId: p.skillId,
      name: p.name,
      received: p.received,
      total: p.total,
      percent: p.percent,
      speed: p.speed,
      resumedFrom: p.resumedFrom,
      phase: p.phase,
    })
  })
  const offCatalog = api.onCatalogProgress?.((p) => {
    catalogProgress.value = p
  })
  try {
    const res = await api.installAll(root, category, 4, ratePreset.value)
    syncStats.value = res.sync ?? null
    throttleHits.value = res.throttled ?? 0
    const saturatedNote = res.saturated?.length
      ? `；${res.saturated.length} 个分类仍有缺口（接口单查上限 1 万条，深度枚举后仍未能穷尽），可换天再跑补齐`
      : ''
    const busyNote = res.busy ? `，${res.busy} 个正被其它电脑下载已跳过` : ''
    // 服务端限流过就提示一次：说明速率档位可以再降一档
    const throttleNote = res.throttled
      ? `；期间被限流 ${res.throttled} 次已自动降速，可把速率调成「保守」`
      : ''
    installAllNote.value =
      `一键下载完成：本次清单 ${res.total} 个，新增 ${res.ok}，跳过已下载 ${res.skipped}` +
      `${busyNote}${res.failed.length ? `，失败 ${res.failed.length}` : ''}${saturatedNote}${throttleNote}`
    if (res.ok > 0) {
      message.success(`新增 ${res.ok} 个${busyNote}`)
      // 重建本地索引以纳入新下载（若下载目录就是本地库则同步刷新）
      void scanLocalLibrary(false).catch(() => undefined)
    } else if (res.skipped > 0) {
      message.info(`清单 ${res.total} 个已全部下载，跳过 ${res.skipped} 个`)
    }
    if (res.failed.length) {
      message.warning(`部分失败：${res.failed.slice(0, 2).map((f) => f.error).join('；')}`)
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '一键下载失败')
  } finally {
    off?.()
    offDl?.()
    offCatalog?.()
    installingAll.value = false
    installAllProgress.value = null
    catalogProgress.value = null
    downloadTicks.value.clear()
  }
}

async function handleUninstall(id: number) {
  await uninstallSkill(id)
  message.success('已从列表移除')
}

function isInstalled(id: string): boolean {
  return installedIds.value.has(id)
}

// ─── 本地已下载技能库（索引式对接统一根目录下的 workbuddy 子目录）─────────────
const localTab = ref<'local-list' | 'local-cat'>('local-list')
const localSkills = ref<WbLocalSkillEntry[]>([])
const localTotal = ref(0)
const localPage = ref(1)
const localPageSize = 60
const localLoading = ref(false)
const localScanning = ref(false)
const localKeyword = ref('')
const localCategory = ref('')
const localCategories = ref<Array<{ category: string; count: number }>>([])
const localImporting = ref<string | null>(null)
const localInitialized = ref(false)
const localRootExists = ref(true)
const localBuiltAt = ref(0)
const localDetailVisible = ref(false)
const localDetailLoading = ref(false)
const localDetailEntry = ref<WbLocalSkillEntry | null>(null)
const localDetailContent = ref('')
const localDetailFiles = ref<string[]>([])
const localQueryTimer = ref<ReturnType<typeof setTimeout> | null>(null)

const localPageCount = computed(() => Math.max(1, Math.ceil(localTotal.value / localPageSize)))

async function scanLocalLibrary(force = false) {
  localScanning.value = true
  const hint = force ? message.loading('正在重建索引（技能多或网络盘可能需要 1-3 分钟）...', { duration: 0 }) : null
  try {
    const api = window.electronAPI?.workbuddy
    if (!api) throw new Error('electronAPI 不可用')
    const res = await api.localScan(skillsRoot.value, force)
    localResolvedRoot.value = res.root || ''
    localTotal.value = res.total
    localInitialized.value = res.total > 0
    localBuiltAt.value = res.builtAt
    if (typeof res.rootExists === 'boolean') localRootExists.value = res.rootExists
    await syncSkillsRootIfHealed(res.unifiedRoot)
    if (res.total === 0) {
      message.warning(
        res.rootExists === false
          ? `目录不存在：${res.root || skillsRoot.value}，请在设置里重新选择技能根目录`
          : `未在 ${res.root} 下找到技能（技能目录需包含 _meta.json 或 SKILL.md）`
      )
    } else {
      message.success(
        `本地库索引完成：${res.total} 个技能（耗时 ${(res.elapsedMs / 1000).toFixed(1)}s）`
      )
    }
    await Promise.all([loadLocalCategories(), loadLocalPage(1)])
  } catch (e) {
    message.error(e instanceof Error ? e.message : '扫描本地库失败')
  } finally {
    hint?.destroy()
    localScanning.value = false
  }
}

async function checkLocalStatus() {
  try {
    const api = window.electronAPI?.workbuddy
    if (!api) return
    const st = await api.localStatus(skillsRoot.value)
    localResolvedRoot.value = st.root || ''
    localRootExists.value = st.rootExists
    localInitialized.value = st.initialized
    localTotal.value = st.total
    localBuiltAt.value = st.builtAt
    await syncSkillsRootIfHealed(st.unifiedRoot)
  } catch {
    /* 静默 */
  }
}

async function loadLocalCategories() {
  try {
    const api = window.electronAPI?.workbuddy
    if (!api) return
    const res = await api.localCategories(skillsRoot.value)
    localCategories.value = res.categories
  } catch {
    /* 静默 */
  }
}

async function loadLocalPage(page = localPage.value) {
  localLoading.value = true
  try {
    const api = window.electronAPI?.workbuddy
    if (!api) throw new Error('electronAPI 不可用')
    const res = await api.localList({
      root: skillsRoot.value,
      query: localKeyword.value.trim() || undefined,
      category: localCategory.value || undefined,
      page,
      pageSize: localPageSize,
    })
    localInitialized.value = res.initialized
    localSkills.value = res.skills
    localTotal.value = res.total
    localPage.value = res.page
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载本地技能失败')
  } finally {
    localLoading.value = false
  }
}

function onLocalKeywordInput() {
  if (localQueryTimer.value) clearTimeout(localQueryTimer.value)
  localQueryTimer.value = setTimeout(() => loadLocalPage(1), 350)
}

function pickLocalCategory(cat: string) {
  localCategory.value = localCategory.value === cat ? '' : cat
  loadLocalPage(1)
}

async function openLocalDetail(entry: WbLocalSkillEntry) {
  localDetailEntry.value = entry
  localDetailVisible.value = true
  localDetailLoading.value = true
  localDetailContent.value = ''
  localDetailFiles.value = []
  try {
    const api = window.electronAPI?.workbuddy
    if (!api) throw new Error('electronAPI 不可用')
    const res = await api.localDetail(entry.dir)
    localDetailContent.value = res.content || ''
    localDetailFiles.value = res.files || []
  } catch (e) {
    message.error(e instanceof Error ? e.message : '读取技能详情失败')
  } finally {
    localDetailLoading.value = false
  }
}

/** 把本地技能导入到 小马过河Ai-ToolBox 技能列表（读取 SKILL.md 内容） */
async function importLocalSkill(entry: WbLocalSkillEntry) {
  localImporting.value = entry.dir
  try {
    const api = window.electronAPI?.workbuddy
    if (!api) throw new Error('electronAPI 不可用')
    const detail = await api.localDetail(entry.dir)
    const slug = entry.skillId || entry.pluginName || entry.folder
    const existing = installedSkills.value.find((s) => s.slug === slug)
    if (existing) {
      message.info(`技能已在列表中：${entry.name}`)
      return
    }
    await installSkill({
      slug,
      name: entry.name,
      description: entry.description,
      content: detail.content || '',
      source_url: `workbuddy-local:${entry.skillId || entry.folder}`,
      category: wbCategoryToSkillCategory(entry.categoryDir),
      author: entry.author || 'WorkBuddy',
      tags: [...entry.tags, wbCategoryLabel(entry.categoryDir)].filter(Boolean),
      version: entry.version,
      icon_url: undefined,
    })
    message.success(`已导入：${entry.name}`)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '导入失败')
  } finally {
    localImporting.value = null
  }
}

const syncing = ref(false)

/** 一键同步更新：重建本地索引 + 把已导入技能的正文/版本更新到最新 */
async function handleSyncUpdates() {
  const api = window.electronAPI?.workbuddy
  if (!api) {
    message.error('当前环境不支持同步')
    return
  }
  syncing.value = true
  try {
    const scan = await api.localScan(skillsRoot.value, true)
    localTotal.value = scan.total
    localInitialized.value = scan.total > 0
    localBuiltAt.value = scan.builtAt

    let checked = 0
    let updated = 0
    for (const sk of installedSkills.value) {
      if (!String(sk.source_url || '').startsWith('workbuddy')) continue
      checked++
      const list = await api.localList({
        root: skillsRoot.value,
        query: sk.slug,
        page: 1,
        pageSize: 1,
      })
      const entry = list.skills[0]
      if (!entry) continue
      const detail = await api.localDetail(entry.dir)
      if (!detail.content) continue
      if (detail.content !== sk.content || entry.version !== sk.version) {
        if (sk.id != null) {
          await updateInstalledSkillContent(sk.id, detail.content, entry.version)
          updated++
        }
      }
    }
    await Promise.all([loadLocalCategories(), loadLocalPage(localPage.value)])
    message.success(
      `同步完成：索引 ${scan.total} 个技能（${(scan.elapsedMs / 1000).toFixed(1)}s），检查 ${checked} 个已导入，更新 ${updated} 个`
    )
  } catch (e) {
    message.error(e instanceof Error ? e.message : '同步失败')
  } finally {
    syncing.value = false
  }
}

function isLocalImported(entry: WbLocalSkillEntry): boolean {
  const slug = entry.skillId || entry.pluginName || entry.folder
  return installedSkills.value.some((s) => s.slug === slug)
}

/** 读取 Z 盘共享进度（.wb-sync 流水），打开页面就能看到别的电脑下了多少 */
async function loadSyncStats() {
  const root = skillsRoot.value.trim()
  if (!root) return
  try {
    const r = await window.electronAPI?.workbuddy?.syncStats?.(root)
    if (r) syncStats.value = r
  } catch {
    /* 共享盘不可读时静默降级 */
  }
}

onMounted(async () => {
  await Promise.all([loadInstalledSkills(), checkWbAuth(), loadDownloadRoot()])
  void loadSyncStats()
  if (wbAuthed.value) {
    await loadWbPage(1)
    // 分类数量走当日缓存，与列表并行加载，不阻塞首屏
    void loadCategoryCounts()
  }
  // 本地库：只用已有落盘索引，不自动全量扫描（4 万目录需手动触发）
  await checkLocalStatus()
  if (localInitialized.value) {
    await Promise.all([loadLocalCategories(), loadLocalPage(1)])
  }
})
</script>

<template>
  <div class="skillstore-page">
    <!-- 左侧二级菜单：商店列表 -->
    <aside class="store-nav" :class="{ 'store-nav--collapsed': navCollapsed }">
      <div class="store-nav__top">
        <NButton class="store-nav__collapse" size="tiny" quaternary @click="navCollapsed = !navCollapsed">
          <template #icon>
            <NIcon :component="navCollapsed ? LayoutSidebarLeftExpand : LayoutSidebarLeftCollapse" />
          </template>
        </NButton>
        <template v-if="!navCollapsed">
          <div class="store-nav__heading"><NIcon :component="BuildingStore" /> 技能商店</div>
          <div class="store-nav__subtitle">浏览、安装与管理各类技能</div>
        </template>
      </div>
      <div v-if="!navCollapsed" class="store-nav__group">
        商店列表 <span class="store-nav__group-count">{{ storeNavItems.length }}</span>
      </div>
      <div
        v-for="item in storeNavItems"
        :key="item.key"
        class="store-nav__item"
        :class="{ 'store-nav__item--active': activeStoreKey === item.key }"
        :title="item.name"
        @click="activeStoreKey = item.key"
      >
        <NIcon :component="item.icon" class="store-nav__icon" />
        <span v-if="!navCollapsed" class="store-nav__name">{{ item.name }}</span>
        <span v-if="!navCollapsed" class="store-nav__badge">{{ storeBadge(item) }}</span>
      </div>
    </aside>

    <!-- 右侧内容：WorkBuddy 原页面 / 其他商店占位 -->
    <div class="skillstore-page__main">
      <!-- 全局工具条：一键更新 + 新建技能 -->
      <div class="skillstore-page__header">
        <div class="skillstore-page__header-title">
          <NIcon :component="activeStore.icon" />
          <span>{{ activeStore.name }}</span>
        </div>
        <NSpace :size="8">
          <NButton :loading="syncing" @click="handleSyncUpdates">
            <template #icon><NIcon :component="Refresh" /></template>
            一键更新
          </NButton>
          <NButton type="primary" @click="showCreateSkill = true">
            <template #icon><NIcon :component="Plus" /></template>
            新建技能
          </NButton>
        </NSpace>
      </div>
      <template v-if="activeStoreKey === 'workbuddy'">
    <NTabs v-model:value="activeTab" type="line">
      <NTabPane name="store" tab="WorkBuddy 技能商店">
        <NAlert
          v-if="wbAuthed === false"
          type="warning"
          :bordered="false"
          style="margin-bottom: 12px"
        >
          <template #icon><NIcon :component="AlertTriangle" /></template>
          <div class="wb-auth-alert">
            <span>{{ wbAuthMessage }}</span>
            <div v-if="wbAccounts.length" class="wb-auth-alert__actions">
              <span class="wb-auth-alert__hint">换个账号试试：</span>
              <NSelect
                :value="wbActiveAccount?.id ?? null"
                :options="wbAccountOptions"
                :loading="switchingAccount"
                size="small"
                style="width: 240px"
                @update:value="switchWbAccount"
              />
            </div>
            <span class="wb-auth-alert__dep">
              技能商店的下载与账号切换依赖本机安装并登录 WorkBuddy Shift（配套账号管理软件），
              账号数据读取自 ~/.workbuddy-shift/accounts.json（旧版 ~/.wb-switch 也兼容）。
            </span>
          </div>
        </NAlert>
        <NAlert
          v-else-if="wbAuthWarning"
          type="info"
          :bordered="false"
          style="margin-bottom: 12px"
        >
          <template #icon><NIcon :component="User" /></template>
          {{ wbAuthWarning }}，已自动改用可用账号。若想固定账号，可在右侧「账号」里选择。
        </NAlert>

        <div class="skillstore-page__toolbar">
          <NInput
            v-model:value="wbKeyword"
            placeholder="搜索技能名称 / 描述..."
            clearable
            style="width: 200px"
            @input="onWbKeywordInput"
            @clear="() => loadWbPage(1)"
          >
            <template #prefix><NIcon :component="Search" /></template>
          </NInput>
          <NSelect
            v-model:value="wbCategory"
            :options="wbCategoryOptions"
            placeholder="全部分类"
            clearable
            style="width: 158px"
            @update:value="() => loadWbPage(1)"
          />
          <NSelect
            v-model:value="wbSortBy"
            :options="wbSortOptions"
            placeholder="综合排序"
            style="width: 132px"
            @update:value="() => loadWbPage(1)"
          />
          <NButton :loading="wbLoading" @click="loadWbPage(wbPage)">
            <template #icon><NIcon :component="Refresh" /></template>
            刷新
          </NButton>
          <NButton
            v-if="selectedSkillIds.size > 0"
            type="primary"
            :loading="batchInstalling"
            @click="handleBatchInstall"
          >
            <template #icon><NIcon :component="Download" /></template>
            一键下载 ({{ selectedSkillIds.size }})
          </NButton>
          <NButton v-else-if="visibleWbSkills.length > 0" @click="selectCurrentPage">
            全选本页
          </NButton>
          <NPopconfirm v-if="skillsRoot.trim()" @positive-click="handleInstallAll()">
            <template #trigger>
              <NButton type="primary" :loading="installingAll" :disabled="wbAuthed !== true">
                <template #icon><NIcon :component="Download" /></template>
                一键下载整个商店
              </NButton>
            </template>
            确认下载整个商店全部技能？已下载过的会自动跳过。
          </NPopconfirm>
          <NButton
            v-else
            type="primary"
            title="点击前往 设置 → 数据备份 → 技能根目录 配置下载目录"
            @click="emit('open-settings')"
          >
            <template #icon><NIcon :component="Download" /></template>
            一键下载整个商店
          </NButton>
          <NButton
            v-if="skillsRoot.trim() && wbCategory"
            :loading="installingAll"
            :disabled="wbAuthed !== true"
            @click="handleInstallAll(wbCategory)"
          >
            下载「{{ wbCategoryLabel(wbCategory) }}」分类
          </NButton>
          <NPopselect
            v-if="wbAccounts.length > 0"
            :value="wbActiveAccount?.id ?? null"
            :options="wbAccountOptions"
            :disabled="switchingAccount || installingAll"
            size="small"
            style="width: 176px"
            @update:value="switchWbAccount"
          >
            <NButton size="small" quaternary :loading="switchingAccount" title="商城使用的 WorkBuddy 账号">
              <template #icon><NIcon :component="User" /></template>
              {{ wbActiveAccount?.nickname || '选择账号' }}
            </NButton>
          </NPopselect>
          <span
            class="skillstore-page__rate"
            title="下载速率：越低越不容易被服务端限流（命中 429 会自动降速重试）"
          >
            <NIcon :component="Gauge" />
            <NSelect
              :value="ratePreset"
              :options="RATE_OPTIONS"
              size="small"
              style="width: 156px"
              :disabled="installingAll || batchInstalling"
              @update:value="setRatePreset"
            />
          </span>
          <span
            class="skillstore-page__stats"
            :title="wbTotalIsLowerBound
              ? '商城接口单次查询最多返回 1 万条，超出部分计数被封顶，这里只能给出下限。一键下载会按分类 + 换序尽量多取。'
              : ''"
          >
            <template v-if="wbTotalIsLowerBound">至少</template> {{ wbDisplayTotal.toLocaleString() }} 个技能 · 第 {{ wbPage }}/{{ pageCount }} 页
            <template v-if="!installingAll && syncStats && syncStats.done > 0">
              <span
                class="skillstore-page__sync"
                title="done.jsonl 流水累计：跨机器、跨时间去重后的历史下载总数，包含已删除的技能，不会因删除而减少。与「已下载本地库」的当前有效数口径不同。"
              >
                · Z 盘历史累计下载 {{ syncStats.done.toLocaleString() }} 个
                <template v-if="syncStats.claimed">，{{ syncStats.claimed }} 个正在被其它电脑下载</template>
              </span>
            </template>
          </span>
        </div>

        <!-- 一键下载进度（工具栏触发后在此显示） -->
        <div v-if="installingAll" class="skillstore-page__progress">
          <!-- 阶段一：按分类分片枚举目录（首次 1–3 分钟，当日缓存） -->
          <template v-if="catalogProgress && (!installAllProgress || installAllProgress.total === 0)">
            <div class="skillstore-page__progress-head">
              <span>正在枚举商店目录 {{ catalogProgress.done }}/{{ catalogProgress.total }}</span>
              <span class="skillstore-page__progress-current">{{ catalogProgress.label }}</span>
            </div>
            <NProgress
              type="line"
              :percentage="Math.round((catalogProgress.done / Math.max(1, catalogProgress.total)) * 100)"
              :height="6"
              :show-indicator="false"
              processing
            />
            <div class="skillstore-page__progress-hint">
              按 15 个官方分类分片 + 三种排序换序枚举，突破接口单次 1 万条上限；清单存在 Z 盘，其它电脑可直接复用
            </div>
          </template>
          <!-- 阶段二：下载（技能条数 + 单包字节进度） -->
          <template v-else-if="installAllProgress">
            <div class="skillstore-page__progress-head">
              <span>
                正在下载 {{ installAllProgress.completed }}/{{ installAllProgress.total }}
                <template v-if="installAllProgress.skipped">（跳过已下载 {{ installAllProgress.skipped }}）</template>
                <template v-if="installAllProgress.busy">（其它电脑在下 {{ installAllProgress.busy }}）</template>
                <template v-if="installAllProgress.failed">（失败 {{ installAllProgress.failed }}）</template>
                <template v-if="etaText"> · {{ etaText }}</template>
              </span>
              <span class="skillstore-page__progress-current">{{ installAllProgress.current }}</span>
            </div>
            <NProgress
              type="line"
              :percentage="overallPercent(installAllProgress.completed, installAllProgress.total, activeDownloads)"
              :height="6"
              :show-indicator="false"
              processing
            />
            <SkillDownloadMonitor
              :ticks="activeDownloads"
              :speed="totalSpeed"
              :name-of="wbSkillName"
            />
          </template>
        </div>
        <div v-else-if="installAllNote" class="installall__note">
          {{ installAllNote }}
          <div v-if="syncStats" class="installall__sync">
            Z 盘共享进度：已完成 {{ syncStats.done.toLocaleString() }} 个（本机 {{ syncStats.mine.toLocaleString() }} 个）
            <template v-if="syncStats.claimed"> · 其它电脑正在下 {{ syncStats.claimed }} 个</template>
            <template v-if="syncStats.machines.length > 1"> · 共 {{ syncStats.machines.length }} 台电脑参与</template>
            <span class="installall__sync-dir">{{ syncStats.dir }}</span>
          </div>
        </div>

        <!-- 批量下载进度：技能条数 + 单包字节进度 -->
        <div v-if="batchInstalling && batchProgress" class="skillstore-page__progress">
          <div class="skillstore-page__progress-head">
            <span>
              正在下载 {{ batchProgress.completed }}/{{ batchProgress.total }}
              <template v-if="batchProgress.failed">（失败 {{ batchProgress.failed }}）</template>
            </span>
            <span class="skillstore-page__progress-current">{{ batchProgress.current }}</span>
          </div>
          <NProgress
            type="line"
            :percentage="overallPercent(batchProgress.completed, batchProgress.total, activeDownloads)"
            :height="6"
            :show-indicator="false"
            processing
          />
          <SkillDownloadMonitor
            :ticks="activeDownloads"
            :speed="totalSpeed"
            :name-of="wbSkillName"
          />
        </div>

        <NAlert v-if="batchSummary" type="success" :bordered="false" closable style="margin-bottom: 10px">
          {{ batchSummary }}
        </NAlert>

        <div v-if="!wbLoading && visibleWbSkills.length === 0" class="skillstore-page__empty">
          <NEmpty :description="wbAuthed === false ? '请先登录 WorkBuddy' : '暂无技能'">
            <template #extra>
              <NButton v-if="wbAuthed" type="primary" @click="loadWbPage(1)">加载</NButton>
            </template>
          </NEmpty>
        </div>

        <NSpin v-else :show="wbLoading">
          <div class="skillstore-page__grid">
            <div
              v-for="skill in visibleWbSkills"
              :key="skill.skill_id"
              class="skill-card"
              :class="{ 'is-selected': selectedSkillIds.has(skill.skill_id) }"
            >
              <div class="skill-card__header">
                <NCheckbox
                  :checked="selectedSkillIds.has(skill.skill_id)"
                  @update:checked="(v: boolean) => toggleSkillSelect(skill.skill_id, v)"
                />
                <img
                  v-if="iconUsable(skill)"
                  :src="skillIconUrl(skill.icon)"
                  class="skill-card__icon"
                  alt=""
                  loading="lazy"
                  @error="onIconError(skill.skill_id)"
                />
                <NIcon v-else :component="Puzzle" class="skill-card__icon skill-card__icon--fallback" />
                <strong class="skill-card__name">
                  {{ skill.display_name_zh || skill.name }}
                </strong>
                <NTag v-if="skill.version" size="tiny">{{ skill.version }}</NTag>
              </div>
              <div v-if="skill.categories && skill.categories.length" class="skill-card__cats">
                <NTag
                  v-for="c in skill.categories.slice(0, 2)"
                  :key="c"
                  size="tiny"
                  type="info"
                >
                  {{ wbCategoryLabel(c) }}
                </NTag>
              </div>
              <p class="skill-card__description">
                {{ skill.description_zh || skill.description || '（无描述）' }}
              </p>
              <div class="skill-card__stats">
                <span class="skill-card__stat" title="使用人数">
                  <NIcon :component="Eye" class="skill-card__stat-icon" />
                  {{ formatUseCount(skill.use_stat?.use_count) }}
                </span>
                <span class="skill-card__stat" title="安装量">
                  <NIcon :component="Download" class="skill-card__stat-icon" />
                  {{ formatUseCount(skill.use_stat?.install_count) }}
                </span>
              </div>
              <div class="skill-card__footer">
                <span class="skill-card__author">{{ skill.name }}</span>
                <NButton
                  v-if="!isInstalled(skill.skill_id)"
                  size="small"
                  type="primary"
                  :loading="installingId === skill.skill_id"
                  @click="handleInstall(skill)"
                >
                  <template #icon><NIcon :component="Download" /></template>
                  安装
                </NButton>
                <NTag v-else size="small" type="success">
                  <template #icon><NIcon :component="Check" /></template>
                  已安装
                </NTag>
              </div>
            </div>
          </div>
        </NSpin>

        <div class="skillstore-page__pager">
          <NPagination
            :page="wbPage"
            :page-count="pageCount"
            :page-size="wbPageSize"
            @update:page="loadWbPage"
          />
        </div>
      </NTabPane>

      <NTabPane name="local" :tab="`已下载本地库${localTotal ? ' (' + localTotal + ')' : ''}`">
        <NAlert type="info" :bordered="false" style="margin-bottom: 12px">
          <template #icon><NIcon :component="Folder" /></template>
          索引方式对接，不复制文件。当前目录：<code>{{ localResolvedRoot }}</code>
          <span v-if="localBuiltAt > 0" class="skillstore-page__stats" style="margin-left: 8px">
            · 索引于 {{ new Date(localBuiltAt).toLocaleString() }}
          </span>
        </NAlert>

        <div class="skillstore-page__toolbar">
          <NInput
            v-model:value="localKeyword"
            placeholder="搜索技能名称 / 描述 / 标签 / skillId..."
            clearable
            style="width: 300px"
            @input="onLocalKeywordInput"
            @clear="loadLocalPage(1)"
          >
            <template #prefix><NIcon :component="Search" /></template>
          </NInput>
          <span
            class="skillstore-page__stats"
            title="本次索引扫描到的当前有效技能目录数，已删除的技能不计入。与远端「Z盘历史累计下载」口径不同。"
          >
            共 {{ localTotal }} 个 · 第 {{ localPage }}/{{ localPageCount }} 页
          </span>
          <NSpace :size="8" style="margin-left: auto">
            <NButton :loading="syncing" type="primary" @click="handleSyncUpdates">
              <template #icon><NIcon :component="Refresh" /></template>
              一键同步更新
            </NButton>
            <NButton :loading="localScanning" @click="scanLocalLibrary(true)">重新扫描</NButton>
          </NSpace>
        </div>

        <div v-if="localCategories.length" class="skillstore-page__cats">
          <NTag
            size="small"
            :type="localCategory === '' ? 'primary' : 'default'"
            style="cursor: pointer"
            @click="pickLocalCategory('')"
          >
            全部
          </NTag>
          <NTag
            v-for="c in localCategories"
            :key="c.category"
            size="small"
            :type="localCategory === c.category ? 'primary' : 'default'"
            style="cursor: pointer"
            @click="pickLocalCategory(c.category)"
          >
            {{ wbCategoryLabel(c.category) }} ({{ c.count }})
          </NTag>
        </div>

        <div v-if="!localLoading && localSkills.length === 0" class="skillstore-page__empty">
          <NEmpty
            :description="
              !localRootExists
                ? `目录不存在：${localResolvedRoot}`
                : !localInitialized
                  ? '尚未建立索引（首次扫描需 10 秒~3 分钟，取决于技能数量与磁盘速度）'
                  : '没有匹配的技能'
            "
          >
            <template #extra>
              <NButton type="primary" :loading="localScanning" @click="scanLocalLibrary(true)">
                {{ localInitialized ? '重新扫描' : '开始扫描' }}
              </NButton>
            </template>
          </NEmpty>
        </div>

        <NSpin v-else :show="localLoading">
          <div class="skillstore-page__grid">
            <div v-for="s in localSkills" :key="s.dir" class="skill-card">
              <div class="skill-card__header">
                <NIcon :component="Book" class="skill-card__icon" />
                <strong class="skill-card__name">{{ s.name }}</strong>
                <NTag v-if="s.version" size="tiny">{{ s.version }}</NTag>
              </div>
              <p class="skill-card__description">
                {{ s.description || '（无描述）' }}
              </p>
              <div class="skill-card__footer">
                <span class="skill-card__author" :title="s.dir">{{ s.folder }}</span>
                <div style="display: flex; gap: 6px">
                  <NButton size="small" @click="openLocalDetail(s)">
                    <template #icon><NIcon :component="Eye" /></template>
                    详情
                  </NButton>
                  <NButton
                    v-if="!isLocalImported(s)"
                    size="small"
                    type="primary"
                    :loading="localImporting === s.dir"
                    @click="importLocalSkill(s)"
                  >
                    <template #icon><NIcon :component="Download" /></template>
                    导入
                  </NButton>
                  <NTag v-else size="small" type="success">
                    <template #icon><NIcon :component="Check" /></template>
                    已导入
                  </NTag>
                </div>
              </div>
            </div>
          </div>
        </NSpin>

        <div class="skillstore-page__pager">
          <NPagination
            :page="localPage"
            :page-count="localPageCount"
            :page-size="localPageSize"
            @update:page="loadLocalPage"
          />
        </div>
      </NTabPane>

      <NTabPane name="installed" :tab="`已安装 (${installedSkills.length})`">
        <div v-if="installedSkills.length" class="skillstore-page__toolbar">
          <NInput v-model:value="installedKeyword" placeholder="按名称或描述筛选..." clearable style="width: 200px">
            <template #prefix><NIcon :component="Search" /></template>
          </NInput>
          <NSelect
            v-model:value="installedSource"
            :options="installedSourceOptions"
            placeholder="全部来源"
            clearable
            style="width: 150px"
          />
          <NSelect
            v-model:value="installedCategory"
            :options="installedCategoryOptions"
            placeholder="全部分类"
            clearable
            style="width: 150px"
          />
          <span class="skillstore-page__stats">
            {{ filteredInstalled.length }} / {{ installedSkills.length }}
          </span>
        </div>

        <div v-if="installedSkills.length === 0" class="skillstore-page__empty">
          <NEmpty description="暂无已安装的技能" />
        </div>
        <div v-else-if="filteredInstalled.length === 0" class="skillstore-page__empty">
          <NEmpty description="没有符合条件的技能">
            <template #extra>
              <NButton size="small" @click="clearInstalledFilters">清除筛选</NButton>
            </template>
          </NEmpty>
        </div>
        <div v-else class="skillstore-page__list">
          <div v-for="skill in filteredInstalled" :key="skill.id" class="installed-skill-item">
            <div class="installed-skill-item__info">
              <div class="installed-skill-item__title">
                <strong>{{ skill.name }}</strong>
                <NTag size="tiny" type="info">{{ SKILL_CATEGORY_LABELS[skill.category] || skill.category }}</NTag>
                <NTag v-if="skill.version" size="tiny">v{{ skill.version }}</NTag>
                <NTag size="tiny">{{ installedSourceLabel(skill) }}</NTag>
              </div>
              <span class="installed-skill-item__desc">{{ skill.description }}</span>
            </div>
            <NPopconfirm @positive-click="skill.id != null && handleUninstall(skill.id)">
              <template #trigger>
                <NButton size="small" type="error">
                  <template #icon><NIcon :component="Trash" /></template>
                  移除
                </NButton>
              </template>
              确定移除 {{ skill.name }}？
            </NPopconfirm>
          </div>
        </div>
      </NTabPane>
    </NTabs>
      </template>
      <div v-else class="store-placeholder">
        <div class="store-placeholder__icon"><NIcon :component="activeStore.icon" /></div>
        <h2 class="store-placeholder__title">{{ activeStore.name }}</h2>
        <p class="store-placeholder__desc">该商店暂未接入真实 API，入口已预留。<br />后续版本将在此提供浏览、安装与更新能力。</p>
        <NButton type="primary" @click="activeStoreKey = 'workbuddy'">返回 WorkBuddy 技能商店</NButton>
      </div>
    </div>

    <NModal
      v-model:show="localDetailVisible"
      preset="card"
      style="width: 760px; max-width: 92vw"
      :title="localDetailEntry?.name || '技能详情'"
      :bordered="false"
    >
      <NSpin :show="localDetailLoading">
        <div v-if="localDetailEntry" class="local-detail">
          <div class="local-detail__meta">
            <NTag size="small">{{ localDetailEntry.categoryDir }}</NTag>
            <NTag v-if="localDetailEntry.version" size="small">v{{ localDetailEntry.version }}</NTag>
            <NTag v-if="localDetailEntry.author" size="small">{{ localDetailEntry.author }}</NTag>
            <NTag v-for="t in localDetailEntry.tags" :key="t" size="small" type="info">{{ t }}</NTag>
          </div>
          <p class="local-detail__path">{{ localDetailEntry.dir }}</p>
          <p v-if="localDetailEntry.description" class="local-detail__desc">
            {{ localDetailEntry.description }}
          </p>
          <div class="local-detail__files">
            <span>文件：</span>
            <code v-for="f in localDetailFiles" :key="f">{{ f }}</code>
          </div>
          <NScrollbar style="max-height: 46vh">
            <pre class="local-detail__content">{{ localDetailContent || '（未找到 SKILL.md）' }}</pre>
          </NScrollbar>
        </div>
      </NSpin>
      <template #footer>
        <div style="display: flex; justify-content: flex-end; gap: 8px">
          <NButton @click="localDetailVisible = false">关闭</NButton>
          <NButton
            v-if="localDetailEntry && !isLocalImported(localDetailEntry)"
            type="primary"
            :loading="localImporting === localDetailEntry.dir"
            @click="localDetailEntry && importLocalSkill(localDetailEntry)"
          >
            <template #icon><NIcon :component="Download" /></template>
            导入到 小马过河Ai-ToolBox
          </NButton>
        </div>
      </template>
    </NModal>

    <!-- 新建技能：四方式入口 -->
    <NModal v-model:show="showCreateSkill" preset="card" title="新建 技能" style="width: 480px; max-width: 92vw" :bordered="false">
      <p class="create-skill__hint">选择添加 技能 的方式：</p>
      <div class="create-skill__list">
        <div
          v-for="way in createWays"
          :key="way.key"
          class="create-skill__item"
          @click="handleCreateWay(way.key)"
        >
          <div class="create-skill__icon"><NIcon :component="way.icon" /></div>
          <div class="create-skill__body">
            <div class="create-skill__title">
              {{ way.title }}
              <span v-if="way.badge" class="create-skill__badge">{{ way.badge }}</span>
            </div>
            <div class="create-skill__desc">{{ way.desc }}</div>
          </div>
        </div>
      </div>
    </NModal>

    <!-- 新建技能：真实表单（手动 / Git / AI 草稿） -->
    <NModal v-model:show="showCreateForm" preset="card" :title="createModeTitles[createMode]" style="width: 560px; max-width: 92vw" :bordered="false">
      <NSpace vertical :size="12">
        <template v-if="createMode === 'git'">
          <NInput v-model:value="gitUrl" placeholder="https://github.com/owner/repo 或 Gitee / GitLab 仓库地址" clearable />
          <span style="font-size:12px;color:var(--content-tertiary)">将克隆仓库并读取其中的 SKILL.md 安装到本地技能目录。</span>
        </template>
        <template v-else>
          <NInput v-model:value="manualForm.name" placeholder="技能名称（必填）" clearable />
          <NInput v-model:value="manualForm.description" placeholder="技能描述" clearable />
          <NInput
            v-model:value="manualForm.content"
            :type="createMode === 'ai' ? 'textarea' : 'textarea'"
            :rows="createMode === 'ai' ? 4 : 10"
            :placeholder="createMode === 'ai' ? '描述你想要的技能，AI 会生成 SKILL.md 草稿…' : 'SKILL.md 正文内容…'"
          />
        </template>
      </NSpace>
      <template #footer>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <NButton @click="showCreateForm = false">取消</NButton>
          <NButton type="primary" :loading="creating" @click="submitCreate">
            {{ createMode === 'ai' ? '生成并安装' : createMode === 'git' ? '安装' : '创建' }}
          </NButton>
        </div>
      </template>
    </NModal>

    <!-- 安装：选择目标 Agent + AI 适配 -->
    <NModal v-model:show="showAgentPicker" preset="card" title="选择安装目标 Agent" style="width: 480px; max-width: 92vw" :bordered="false">
      <NSpace vertical :size="12">
        <div v-if="pendingInstallSkill" style="font-size:13px;color:var(--content-secondary)">
          技能：<strong>{{ pendingInstallSkill.display_name_zh || pendingInstallSkill.name || pendingInstallSkill.skill_id }}</strong>
        </div>
        <NSelect v-model:value="pickedAgentId" :options="agentOptions" placeholder="选择要安装到的 Agent" filterable />
        <NAlert v-if="pickedAgent.needsAdapt" type="info" :show-icon="true">
          将下载技能后，用软件内配置的 AI 按 <strong>{{ pickedAgent.label }}</strong> 的规范（{{ pickedAgent.entryFile }}）自动适配，再落到统一技能目录下的 <code>{{ pickedAgent.dir }}/</code> 子目录。请先在 设置 → AI 配置 里选好模型。
        </NAlert>
        <NAlert v-else type="default" :show-icon="true">
          {{ pickedAgent.label }} 为技能原生格式，无需 AI 适配，直接安装到 <code>{{ pickedAgent.dir }}/</code> 子目录。
        </NAlert>
      </NSpace>
      <template #footer>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <NButton @click="showAgentPicker = false">取消</NButton>
          <NButton type="primary" :loading="adaptingInstall" @click="confirmAgentInstall">
            {{ pickedAgent.needsAdapt ? '适配并安装' : '安装' }}
          </NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>

<style scoped lang="scss">
.skillstore-page {
  height: 100%;
  display: flex;
  flex-direction: row;
  gap: var(--spacing-md);
  padding: var(--spacing-md);
  min-height: 0;
  box-sizing: border-box;

  &__main {
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  /* Tabs 填满可用高度，内容区内部滚动，避免底部大片留白 */
  :deep(.n-tabs) {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  :deep(.n-tabs-pane-wrapper) {
    flex: 1;
    min-height: 0;
  }

  :deep(.n-tab-pane) {
    height: 100%;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  /* NSpin 的包裹层默认 block + min-height:auto，会阻断 flex 收缩导致页面溢出 */
  :deep(.n-spin-container),
  :deep(.n-spin-content) {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  &__toolbar {
    display: flex;
    gap: var(--spacing-sm);
    margin-bottom: var(--spacing-md);
    align-items: center;
    flex-wrap: wrap;
    flex-shrink: 0;
  }

  &__stats {
    font-size: 13px;
    color: var(--n-text-color-3);
  }

  &__sync {
    color: var(--n-text-color-3);
    opacity: 0.9;
  }

  &__empty {
    display: flex;
    justify-content: center;
    align-items: center;
    flex: 1;
    min-height: 200px;
  }

  &__grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
    gap: var(--spacing-md);
    overflow-y: auto;
    flex: 1;
    min-height: 0;
    align-content: start;
  }

  &__list {
    overflow-y: auto;
    flex: 1;
    min-height: 0;
  }

  &__pager {
    display: flex;
    justify-content: center;
    padding: 12px 0 4px;
    flex-shrink: 0;
  }

  &__progress {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex-shrink: 0;
    margin-bottom: 10px;
    padding: 10px 12px;
    border: 1px solid var(--n-border-color);
    border-radius: 8px;
    background: var(--n-color-embedded);
  }

  &__progress-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
  }

  &__progress-current {
    flex: 1;
    overflow: hidden;
    color: var(--n-text-color-3);
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: right;
  }

  &__progress-hint {
    font-size: 11px;
    line-height: 1.5;
    color: var(--n-text-color-3);
  }

  &__installall {
    display: flex;
    flex-direction: column;
    gap: 10px;
    flex-shrink: 0;
    margin-bottom: 12px;
    padding: 12px;
    border: 1px solid var(--n-border-color);
    border-radius: 8px;
    background: var(--n-color-embedded);
  }
}

/* 一键下载面板 */
.installall__root {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.installall__label {
  font-size: 13px;
  color: var(--n-text-color-2);
  flex-shrink: 0;
}

.installall__actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.installall__hint {
  font-size: 12px;
  color: var(--n-text-color-3);
}

.installall__note {
  font-size: 12px;
  color: var(--n-text-color-2);
}

.installall__sync {
  margin-top: 4px;
  font-size: 12px;
  color: var(--n-text-color-3);
}

.installall__sync-dir {
  display: block;
  margin-top: 2px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  opacity: 0.75;
  word-break: break-all;
}

/* 下载速率选择（图标 + 下拉） */
.skillstore-page__rate {
  display: inline-flex;
  gap: 6px;
  align-items: center;
  color: var(--n-text-color-3);
}

/* 登录态失效：给一个就地换账号的入口 */
.wb-auth-alert {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 12px;
  align-items: center;
}

.wb-auth-alert__actions {
  display: flex;
  gap: 8px;
  align-items: center;
}

.wb-auth-alert__hint {
  font-size: 12px;
  opacity: 0.8;
}

/* 依赖声明：说明技能商店为什么要 WorkBuddy Shift 的登录态 */
.wb-auth-alert__dep {
  flex-basis: 100%;
  font-size: 12px;
  line-height: 1.6;
  opacity: 0.75;
}

.installall__actions .n-button {
  flex-shrink: 0;
}

.skill-card {
  border: 1px solid var(--n-border-color);
  border-radius: 14px;
  padding: var(--spacing-sm);
  display: flex;
  flex-direction: column;
  /* 每张卡片独立：圆角 + 柔和阴影 + 主题面板底，hover 轻微抬起 */
  background: var(--surface-primary, var(--n-card-color));
  box-shadow:
    0 1px 2px rgba(0, 0, 0, 0.04),
    0 4px 12px rgba(0, 0, 0, 0.06);
  transition:
    border-color 0.2s,
    box-shadow 0.2s,
    transform 0.2s;

  &:hover {
    border-color: var(--n-primary-color);
    box-shadow:
      0 2px 4px rgba(0, 0, 0, 0.06),
      0 8px 20px rgba(0, 0, 0, 0.1);
    transform: translateY(-2px);
  }

  &__header {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: var(--spacing-xs);
  }

  &__icon {
    width: 22px;
    height: 22px;
    border-radius: 4px;
    object-fit: cover;

    // 图标缺失/加载失败时的占位图标：与图片同尺寸、居中、淡化
    &--fallback {
      display: flex;
      align-items: center;
      justify-content: center;
      flex: none;
      color: var(--content-tertiary);
      background: var(--surface-secondary, rgba(127, 127, 127, 0.12));
    }
  }

  &__cats {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-bottom: 6px;
  }

  &.is-selected {
    border-color: var(--n-primary-color);
    box-shadow:
      0 0 0 1px var(--n-primary-color),
      0 6px 16px rgba(24, 160, 88, 0.12);
  }

  &__name {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__description {
    font-size: 13px;
    color: var(--n-text-color-3);
    margin: 0 0 var(--spacing-sm);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    flex: 1;
    min-height: 38px;
  }

  &__stats {
    display: flex;
    align-items: center;
    gap: 14px;
    margin: 0 0 var(--spacing-sm);
    font-size: 12px;
    color: var(--n-text-color-3);
  }

  &__stat {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
  }

  &__stat-icon {
    font-size: 14px;
    opacity: 0.75;
  }

  &__footer {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }

  &__author {
    font-size: 12px;
    color: var(--n-text-color-3);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.installed-skill-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: var(--spacing-sm);
  border-bottom: 1px solid var(--n-border-color);

  &__info {
    flex: 1;
  }

  &__title {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  &__desc {
    display: block;
    font-size: 12px;
    color: var(--n-text-color-3);
    margin-top: 2px;
  }
}

.skillstore-page__cats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
}

.local-detail {
  &__meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 8px;
  }

  &__path {
    margin: 0 0 8px;
    font-size: 12px;
    color: var(--n-text-color-3);
    word-break: break-all;
  }

  &__desc {
    margin: 0 0 10px;
    color: var(--n-text-color-2);
    line-height: 1.6;
  }

  &__files {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-bottom: 10px;
    font-size: 12px;
    color: var(--n-text-color-3);

    code {
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--n-action-color);
    }
  }

  &__content {
    margin: 0;
    padding: 12px;
    border-radius: 6px;
    background: var(--n-action-color);
    font-family: var(--font-mono, monospace);
    font-size: 12px;
    line-height: 1.6;
    white-space: pre-wrap;
    word-break: break-word;
  }
}

/* 左侧商店二级菜单（与项目规范/AI 项目页同宽同款） */
.store-nav { width: 186px; flex: none; display: flex; flex-direction: column; min-height: 0; padding: 8px 6px; border: 1px solid var(--border-default); border-radius: var(--radius-panel); background: var(--surface-secondary); overflow-y: auto; }
.store-nav--collapsed { width: 52px; }
.store-nav__top { padding: 2px 4px 8px; border-bottom: 1px solid var(--border-default); margin-bottom: 8px; }
.store-nav__collapse { margin-bottom: 6px; }
.store-nav__heading { display: flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 600; color: var(--content-primary); }
.store-nav__subtitle { margin-top: 4px; font-size: 11px; line-height: 1.4; color: var(--content-tertiary); }
.store-nav__group { display: flex; align-items: center; gap: 6px; padding: 4px 8px 8px; font-size: 12px; font-weight: 600; color: var(--content-tertiary); }
.store-nav__group-count { margin-left: auto; font-weight: 400; }
.store-nav__item { display: flex; align-items: center; gap: 7px; padding: 8px 8px; margin-bottom: 2px; border-radius: var(--radius-small); cursor: pointer; transition: background .15s; }
.store-nav__item:hover { background: var(--surface-tertiary); }
.store-nav__item--active { background: var(--accent-soft); color: var(--accent-primary); }
.store-nav__icon { color: var(--accent-primary); flex: none; }
.store-nav__name { flex: 1; min-width: 0; font-size: 13px; color: var(--content-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.store-nav__badge { flex: none; min-width: 18px; height: 18px; padding: 0 5px; line-height: 18px; text-align: center; font-size: 11px; border-radius: 9px; background: var(--surface-tertiary); color: var(--content-secondary); }
.store-nav__item--active .store-nav__badge { background: var(--accent-primary); color: #fff; }

/* 商店占位视图 */
.store-placeholder { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; border: 1px solid var(--border-default); border-radius: var(--radius-panel); background: var(--surface-secondary); text-align: center; }
.store-placeholder__icon { font-size: 40px; color: var(--accent-primary); }
.store-placeholder__title { margin: 0; font-size: 20px; font-weight: 600; color: var(--content-primary); }
.store-placeholder__desc { margin: 0; font-size: 13px; line-height: 1.8; color: var(--content-tertiary); }

/* 全局工具条 */
.skillstore-page__header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex: none; margin-bottom: 10px; }
.skillstore-page__header-title { display: flex; align-items: center; gap: 8px; font-size: 16px; font-weight: 600; color: var(--content-primary); }

/* 新建技能弹窗 */
.create-skill__hint { margin: 0 0 14px; font-size: 13px; color: var(--content-tertiary); }
.create-skill__list { display: flex; flex-direction: column; gap: 10px; }
.create-skill__item { display: flex; align-items: center; gap: 14px; padding: 14px; border: 1px solid var(--border-default); border-radius: var(--radius-panel); cursor: pointer; transition: background .15s, border-color .15s; }
.create-skill__item:hover { background: var(--surface-tertiary); border-color: var(--accent-primary); }
.create-skill__icon { flex: none; width: 40px; height: 40px; display: flex; align-items: center; justify-content: center; font-size: 20px; border-radius: var(--radius-small); background: var(--accent-soft); color: var(--accent-primary); }
.create-skill__body { min-width: 0; }
.create-skill__title { display: flex; align-items: center; gap: 8px; font-size: 14px; font-weight: 600; color: var(--content-primary); }
.create-skill__badge { padding: 1px 6px; font-size: 10px; font-weight: 400; border-radius: 8px; background: var(--accent-soft); color: var(--accent-primary); }
.create-skill__desc { margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--content-tertiary); }
</style>
