<script setup lang="ts">
import { ref, onMounted, computed, watch } from 'vue'
import {
  NButton, NInput, NSelect, NTag, NEmpty, NSpin, NCheckbox, NModal,
  useMessage, NSpace, NPopconfirm, NAlert,
} from 'naive-ui'
import { NIcon } from 'naive-ui'
import { Search, Refresh, Trash, Plus, FolderPlus, ExternalLink, Link, Bolt as Sparkles, Language, Settings, ListCheck, LayoutSidebarLeftCollapse, LayoutSidebarLeftExpand } from '@vicons/tabler'
import { useGithubProjects } from '~/composables/useGithubProjects'
import type { GithubDraft } from '@shared/types/database'
import { GITHUB_SEARCH_PAGE_SIZE, maxSearchPage, hasMoreSearch } from '@shared/github-pagination'
import { api } from '~/lib/api'
import { streamGeneration } from '~/lib/utils/ai-request'
import {
  buildPlanPrompt, buildRankPrompt, extractJson, mergeResults, applyRanking,
  type SearchPlan, type RankResult,
} from '~/lib/utils/github-smart-search'
import {
  TAG_ZH_INTERVAL_MS, TAG_BATCH_SIZE, collectEnglishTags, buildTagZhPrompt,
  parseTagMapping, localizeTags, tagsChanged, normalizeZhTags,
} from '~/lib/utils/github-tag-zh'
import { SEARCH_ZH_BATCH_SIZE, buildSearchZhPrompt, parseSearchZh } from '~/lib/utils/github-search-zh'

const message = useMessage()
const {
  projects,
  allProjects,
  categories,
  isLoading,
  selectedIds,
  languageOptions,
  tagOptions,
  filters,
  categoryOptions,
  categoryCounts,
  loadProjects,
  loadCategories,
  applyFilter,
  importDrafts,
  importLegacyData,
  deleteProjects,
  toggleSelect,
  setFilter,
  updateProjectCategory,
  saveTranslation,
  updateProjectTags,
  refreshProjects,
  deleteCategory,
  selectAll,
  clearSelection,
} = useGithubProjects()

const searchInput = ref('')
const showSearchModal = ref(false)
const showLinkModal = ref(false)
const showCategoryModal = ref(false)

// ─── 左侧分类 / 标签导航 ─────────────────────────────────────────────
const navCollapsed = ref(false)
/** 侧边栏分类是否有筛选中的项（与工具栏分类下拉共用 filters.categoryId） */
const isCategoryActive = (v: number | '' | null) => filters.value.categoryId === v
/** 侧边栏标签是否有筛选中的项 */
const isTagActive = (v: string) => filters.value.tag === v

const searchQuery = ref('')
const searchLoading = ref(false)
const searchResults = ref<GithubDraft[]>([])
const searchTotal = ref(0)
const searchRefinedQuery = ref('')
const searchIntent = ref('')
const showQueries = ref(false)
const githubToken = ref('')
const searchStage = ref('')
const searchDegraded = ref(false)
type RankedDraft = GithubDraft & { _score?: number; _reason?: string }
const searchRankNotes = ref<Record<string, { score: number; reason: string }>>({})

/** 搜索分页：GitHub 单页上限 100，搜索最多返回前 1000 条；先展示 30，其余按需加载 */
const SEARCH_FIRST_BATCH = 30
interface SearchContext {
  queries: string[]
  raw: boolean
  page: number
  /** GitHub 返回的真实结果总数（多路时取各路最大值） */
  total: number
  /** 已经出现过的仓库，避免翻页/多路重复 */
  seen: Set<string>
  /** 已抓取但尚未展示的候选 */
  pending: GithubDraft[]
}
const searchContext = ref<SearchContext | null>(null)
const searchLoadingMore = ref(false)
const searchHasMore = computed(() => {
  const ctx = searchContext.value
  if (!ctx) return false
  return hasMoreSearch(ctx.page, ctx.total, ctx.pending.length)
})
function repoKey(item: GithubDraft): string {
  return String(item.ownerRepo || '').toLowerCase()
}

onMounted(() => {
  void loadGithubToken()
})

/** 每次打开搜索弹窗时重新读取 token，避免在设置页改完后这里还是旧值 */
watch(showSearchModal, (open) => {
  if (open) void loadGithubToken()
})

async function loadGithubToken(): Promise<void> {
  try {
    const v = await api.settingValues.string.get.query({ key: 'github.token' })
    githubToken.value = v || ''
  } catch { /* 读取失败时保持原值 */ }
}

/** 获取用户默认启用的 AI 配置，供意图分析/筛选使用 */
async function getAIModel(): Promise<{ config: any; model: string } | null> {
  try {
    const cfg = await api.aiConfigs.getPreferred.query()
    if (!cfg) return null
    const model = cfg.defaultModel || cfg.customModel || (cfg.models || [])[0] || ''
    if (!model) return null
    return { config: cfg, model }
  } catch { return null }
}

async function callLLM(prompt: string): Promise<string> {
  const ai = await getAIModel()
  if (!ai) throw new Error('未配置 AI 模型')
  const res = await streamGeneration({ config: ai.config, model: ai.model, prompt, topic: 'GitHub 智能检索' })
  return res.generatedPrompt || ''
}

const linkInput = ref('')
const linkLoading = ref(false)
const linkDrafts = ref<GithubDraft[]>([])

const newCategoryName = ref('')
const legacyImporting = ref(false)
const legacyHint = ref('')

/** 迁移旧版 PromptHub 的 19 个项目 + 5 个分类 */
async function handleImportLegacy() {
  legacyImporting.value = true
  try {
    const res = await importLegacyData()
    message.success(`已迁移旧版数据：${res.projects} 个项目、${res.categories} 个分类`)
    legacyHint.value = ''
  } catch (e) {
    message.error(e instanceof Error ? e.message : '导入旧版数据失败')
  } finally {
    legacyImporting.value = false
  }
}

/** 当前展示列表 */
const visibleProjects = computed(() => projects.value)

/** 是否当前列表已全选 */
const isAllSelected = computed(
  () =>
    visibleProjects.value.length > 0 &&
    visibleProjects.value.every((p) => p.id != null && selectedIds.value.has(p.id))
)

/** 全选 / 取消全选当前列表 */
function toggleSelectAll() {
  if (isAllSelected.value) {
    clearSelection()
  } else {
    selectAll(visibleProjects.value.map((p) => p.id!).filter((id) => id != null))
  }
}

/** 已导入项目的 ownerRepo 集合，用于搜索结果显示"已导入" */
const importedRepoSet = computed(() => new Set(allProjects.value.map((p) => p.ownerRepo)))

/** 卡片右上角：设置所属分类 */
async function handleCardCategory(projectId: number | undefined, categoryId: number | null) {
  if (projectId == null) return
  try {
    await updateProjectCategory(projectId, categoryId)
    message.success('分类已更新')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '分类设置失败')
  }
}

/** 卡片分类下拉 options（含未分组，带计数） */
const cardCategoryOptions = computed(() => [
  { label: '未分组', value: 0 },
  ...categories.value.map((c) => ({ label: c.name, value: c.id as number })),
])

// ─── 一键翻译已勾选项目（标题 + 简介）─────────────────────────────────
const translating = ref(false)
const translateProgress = ref('')

/** 单条翻译：标题 + 正文（简介）+ 标签一起给模型 */
async function translateOne(project: any): Promise<boolean> {
  const titleSrc = project.titleZh && project.titleZh.trim() ? project.titleZh : project.ownerRepo
  const descSrc = project.description || project.summary || ''
  const tags: string[] = Array.isArray(project.tags) ? project.tags.map((t: unknown) => String(t)) : []
  const prompt = [
    '请把下面的 GitHub 项目信息翻译成简体中文。',
    '只输出一个 JSON 对象，字段：{"zhTitle":"...","zhSummary":"...","zhTags":["..."]}',
    'zhTitle：项目标题的中文译名，简洁（不超过 20 字），根据正文概括，不要音译仓库名；',
    'zhSummary：正文（简介）的中文翻译，保留原意，不超过 120 字；若正文为空则用一句话概括该项目；',
    'zhTags：把标签逐个中文化，数量与顺序必须与输入一致（' + tags.length + ' 个）；',
    '  通用技术专有名词保留通行写法（React、Vue、CLI、API、SDK、LLM、GPU、RAG、MCP、Docker 等不用翻译）。',
    '',
    '标题：' + titleSrc,
    '正文：' + (descSrc || '（空）'),
    '标签：' + (tags.length ? JSON.stringify(tags) : '（空）'),
  ].join('\n')
  try {
    const raw = await callLLM(prompt)
    const obj = extractJson<{ zhTitle: string; zhSummary: string; zhTags?: unknown }>(raw)
    if (!obj || !obj.zhTitle) return false
    // 数量对不上时丢弃标签结果；白名单词（Windows/Python 等）保留原文
    const normalized = normalizeZhTags(tags, obj.zhTags)
    const zhTags: string[] | undefined = normalized ?? undefined
    await saveTranslation(
      project.id,
      String(obj.zhTitle).trim(),
      String(obj.zhSummary || '').trim(),
      zhTags
    )
    return true
  } catch {
    return false
  }
}

/** 一键翻译所有已勾选项目的标题、正文与标签 */
async function handleTranslateSelected() {
  if (selectedIds.value.size === 0) {
    message.warning('请先勾选要翻译的项目')
    return
  }
  // 用全量列表匹配，避免当前筛选只显示部分项目时勾选项被漏掉
  const targets = allProjects.value.filter(
    (p) => p.id != null && selectedIds.value.has(p.id)
  )
  if (targets.length === 0) return
  translating.value = true
  let ok = 0
  let fail = 0
  try {
    for (let i = 0; i < targets.length; i++) {
      translateProgress.value = `正在翻译 ${i + 1}/${targets.length}…`
      const done = await translateOne(targets[i])
      if (done) ok++
      else fail++
    }
    // 刷新全量后重新套用当前筛选，避免列表被重置
    await loadProjects()
    await applyFilter()
    if (fail === 0) message.success(`已翻译 ${ok} 个项目`)
    else message.warning(`翻译完成：成功 ${ok}，失败 ${fail}（未配置 AI 或网络异常）`)
  } finally {
    translating.value = false
    translateProgress.value = ''
  }
}

// ─── 一键更新：同步 GitHub 元数据（星星/更新时间等），不下载项目 ──────
const refreshing = ref(false)

/** 把刷新失败原因里的英文错误码换成中文，便于用户理解 */
const REFRESH_ERROR_ZH: Record<string, string> = {
  API_RATE_LIMITED: '触发 GitHub 限流（未配置 Token 时限 60 次/小时）',
  NOT_FOUND: '仓库不存在或已改名',
  UNAUTHORIZED: 'Token 无效或已过期',
  FORBIDDEN: '无权访问该仓库',
  NETWORK_ERROR: '网络异常',
}
function friendlyRefreshError(err: string): string {
  // 形如 "owner/repo: CODE"，第一个 ": " 前是仓库名，后面是原因
  const cut = err.indexOf(': ')
  if (cut < 0) return REFRESH_ERROR_ZH[err.trim()] || err
  const repo = err.slice(0, cut)
  const reason = err.slice(cut + 2).trim()
  return `${repo}：${REFRESH_ERROR_ZH[reason] || reason}`
}

/** 未勾选 → 更新全部；已勾选 → 只更新选中项（翻译内容不会被覆盖） */
async function handleRefresh() {
  if (refreshing.value) return
  const useSelection = selectedIds.value.size > 0
  refreshing.value = true
  try {
    const summary = await refreshProjects(useSelection ? Array.from(selectedIds.value) : undefined)
    if (summary.success === 0 && summary.failed === 0) {
      message.warning(summary.skipped > 0
        ? `没有可更新的项目（${summary.skipped} 个缺少仓库链接）`
        : '本地库没有可更新的项目')
    } else if (summary.failed === 0) {
      message.success(
        `已更新 ${summary.success} 个项目${summary.skipped ? `，跳过 ${summary.skipped} 个（无仓库链接）` : ''}`
      )
    } else {
      const detail = summary.errors.slice(0, 3).map(friendlyRefreshError).join('；')
      const more = summary.errors.length > 3 ? ` 等 ${summary.errors.length} 项` : ''
      message.warning(
        `更新完成：成功 ${summary.success}，失败 ${summary.failed}${summary.skipped ? `，跳过 ${summary.skipped}` : ''}。${detail}${more}`
      )
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '一键更新失败')
  } finally {
    refreshing.value = false
  }
}

// ─── 标签中文化（每 24 小时最多检测一次）─────────────────────────────
const TAG_ZH_LAST_RUN_KEY = 'github.tagZh.lastRun'
const tagZhRunning = ref(false)

async function readTagZhLastRun(): Promise<number> {
  try {
    const raw = await api.settingValues.string.get.query({ key: TAG_ZH_LAST_RUN_KEY })
    const ts = raw ? Date.parse(raw) : 0
    return Number.isFinite(ts) ? ts : 0
  } catch {
    return 0
  }
}

async function markTagZhRun(): Promise<void> {
  try {
    await api.settingValues.string.set.mutate({
      key: TAG_ZH_LAST_RUN_KEY,
      value: new Date().toISOString(),
      description: 'GitHub 标签中文化最近执行时间',
    })
  } catch { /* 时间戳写入失败不影响主流程 */ }
}

/** 分批请求标签映射，避免单次输出过长被截断 */
async function requestTagMapping(tags: string[]): Promise<Record<string, string> | null> {
  const merged: Record<string, string> = {}
  for (let i = 0; i < tags.length; i += TAG_BATCH_SIZE) {
    const chunk = tags.slice(i, i + TAG_BATCH_SIZE)
    const raw = await callLLM(buildTagZhPrompt(chunk))
    const part = parseTagMapping(raw, chunk)
    if (part) Object.assign(merged, part)
  }
  return Object.keys(merged).length ? merged : null
}

/**
 * 检测并中文化全库英文标签。
 * - 默认按 24 小时节流（时间戳存 settings: github.tagZh.lastRun）
 * - 未配置 AI 时不写入时间戳，配置好后下次进入页面会重试
 */
async function ensureTagLocalization(force = false): Promise<void> {
  if (tagZhRunning.value) return
  if (!force) {
    const last = await readTagZhLastRun()
    if (last > 0 && Date.now() - last < TAG_ZH_INTERVAL_MS) return
  }
  // 白名单词（Windows、Python 等通用技术名）不计入，避免无谓请求
  const english = collectEnglishTags(allProjects.value)
  if (english.length === 0) {
    // 当天不需要翻译：写时间戳，24 小时内不再发起请求
    await markTagZhRun()
    return
  }

  const ai = await getAIModel()
  if (!ai) return

  tagZhRunning.value = true
  try {
    const mapping = await requestTagMapping(english)
    if (!mapping) return
    let changed = 0
    for (const p of allProjects.value) {
      if (p.id == null) continue
      const next = localizeTags(p.tags, mapping)
      if (!tagsChanged(p.tags, next)) continue
      await updateProjectTags(p.id, next)
      changed++
    }
    if (changed > 0) {
      await loadProjects()
      await applyFilter()
      message.success(`已自动中文化 ${changed} 个项目的标签`)
    }
    await markTagZhRun()
  } catch {
    /* 失败不写时间戳，下次进入再试 */
  } finally {
    tagZhRunning.value = false
  }
}

const languageFilterOptions = computed(() => [
  { label: '全部语言', value: '' },
  ...languageOptions.value.map((o) => ({ label: `${o.language} (${o.count})`, value: o.language })),
])

/** 标签下拉：按标签自动分类并显示数量统计 */
const tagFilterOptions = computed(() => [
  { label: `全部标签 (${tagOptions.value.length})`, value: '' },
  ...tagOptions.value.map((o) => ({ label: `${o.tag} (${o.count})`, value: o.tag })),
])

const sortOptions = [
  { label: 'Stars', value: 'stars' },
  { label: 'Forks', value: 'forks' },
  { label: '最近更新', value: 'updatedAt' },
  { label: '名称', value: 'name' },
] as const

async function handleSearchList() {
  setFilter('keyword', searchInput.value)
  await applyFilter()
}

async function handleCategory(v: number | null | '') {
  setFilter('categoryId', v)
  await applyFilter()
}

async function handleLanguage(v: string) {
  setFilter('language', v)
  await applyFilter()
}

async function handleTag(v: string) {
  setFilter('tag', v)
  await applyFilter()
}

async function handleSort(v: string) {
  setFilter('sort', v as (typeof sortOptions)[number]['value'])
  await applyFilter()
}

/** GitHub 搜索 */
async function doSearch() {
  const input = searchQuery.value.trim()
  if (!input) { message.warning('请输入搜索内容'); return }
  const gh = window.electronAPI?.github
  if (!gh) { message.error('当前环境不支持 GitHub 搜索（请在桌面端使用）'); return }
  searchLoading.value = true
  searchDegraded.value = false
  searchRankNotes.value = {}
  searchZh.value = {}
  searchZhLoading.value = {}
  enrichTask = null
  searchContext.value = null
  searchImportCategory.value = {}
  selectedSearchRepos.value = new Set()
  batchSearchCategory.value = null
  const token = githubToken.value.trim()
  try {
    // 1) 意图分析
    searchStage.value = '正在分析意图…'
    let plan: SearchPlan | null = null
    try {
      const today = new Date().toISOString().slice(0, 10)
      const raw = await callLLM(buildPlanPrompt(input, today))
      plan = extractJson<SearchPlan>(raw)
      if (!plan || !Array.isArray(plan.queries) || plan.queries.length === 0) plan = null
    } catch { plan = null }

    if (!plan) {
      // 降级：原规则搜索
      searchDegraded.value = true
      searchStage.value = 'AI 不可用，使用基础搜索…'
      const result = await gh.searchRepos(input, GITHUB_SEARCH_PAGE_SIZE, token, false, 1)
      const first = result.items.slice(0, SEARCH_FIRST_BATCH)
      searchContext.value = {
        queries: [input], raw: false, page: result.page || 1,
        total: result.totalCount,
        seen: new Set(result.items.map(repoKey)),
        pending: result.items.slice(SEARCH_FIRST_BATCH),
      }
      searchResults.value = first
      searchTotal.value = result.totalCount
      scheduleEnrich(first)
      searchIntent.value = '基础搜索（未启用 AI）'
      searchRefinedQuery.value = result.query
      return
    }

    // 2) 多轮搜索（并发，认证后配额 30 次/分钟足够）
    const queries = plan.queries.slice(0, 4)
    searchStage.value = `正在并发搜索 ${queries.length} 路…`
    const groups: GithubDraft[][] = []
    const settled = await Promise.all(
      queries.map((q) =>
        gh.searchRepos(q, GITHUB_SEARCH_PAGE_SIZE, token, true, 1)
          .catch(() => null)
      )
    )
    const responses = settled.filter(
      (r): r is NonNullable<typeof settled[number]> => r !== null
    )
    for (const r of responses) {
      if (r.items.length) groups.push(r.items)
    }
    if (groups.length === 0) {
      // 全部失败（如限流），回退单路基础搜索
      const result = await gh.searchRepos(input, GITHUB_SEARCH_PAGE_SIZE, token, false, 1)
      const first = result.items.slice(0, SEARCH_FIRST_BATCH)
      searchContext.value = {
        queries: [input], raw: false, page: result.page || 1,
        total: result.totalCount,
        seen: new Set(result.items.map(repoKey)),
        pending: result.items.slice(SEARCH_FIRST_BATCH),
      }
      searchResults.value = first
      searchTotal.value = result.totalCount
      scheduleEnrich(first)
      searchIntent.value = '基础搜索（并发搜索失败，已回退）'
      searchRefinedQuery.value = queries.join('\n')
      return
    }
    const merged = mergeResults(groups)
    const firstBatch = merged.slice(0, SEARCH_FIRST_BATCH)
    searchContext.value = {
      queries,
      raw: true,
      page: 1,
      total: responses.reduce((max, r) => Math.max(max, Number(r.totalCount) || 0), 0),
      seen: new Set(merged.map(repoKey)),
      pending: merged.slice(SEARCH_FIRST_BATCH),
    }

    // 3) AI 筛选：只对首批展示的候选精排，避免长上下文拖慢响应
    searchStage.value = '正在 AI 筛选与排序…'
    let ranked: RankedDraft[] = firstBatch
    try {
      const candidates = firstBatch.map((d) => ({
        ownerRepo: d.ownerRepo, description: d.description || '', stars: d.stars || 0,
        language: d.language, topics: d.topics || [],
      }))
      const raw = await callLLM(buildRankPrompt(input, candidates))
      const ranks = extractJson<RankResult[]>(raw)
      if (Array.isArray(ranks)) {
        ranked = applyRanking(firstBatch, ranks)
        const notes: Record<string, { score: number; reason: string }> = {}
        for (const item of ranked) {
          if (item._score != null) notes[item.ownerRepo] = { score: item._score, reason: item._reason || '' }
        }
        searchRankNotes.value = notes
      }
    } catch { /* 筛选失败时保留合并结果 */ }

    searchResults.value = ranked
    searchTotal.value = searchContext.value?.total ?? 0
    // 后台批量中文化：标题 / 正文（润色）/ 标签，不阻塞结果展示
    scheduleEnrich(ranked)
    searchIntent.value = plan.intent
    searchRefinedQuery.value = queries.join('\n')
  } catch (e) {
    message.error(e instanceof Error ? e.message : '搜索失败')
  } finally {
    searchLoading.value = false
    searchStage.value = ''
  }
}

/**
 * 加载更多：先消费已抓取的候选池；池空时继续抓下一页（GitHub 搜索最多前 1000 条）。
 */
async function loadMoreSearch(): Promise<void> {
  const ctx = searchContext.value
  if (!ctx || searchLoading.value || searchLoadingMore.value) return
  const gh = window.electronAPI?.github
  if (!gh) { message.error('当前环境不支持 GitHub 搜索（请在桌面端使用）'); return }

  searchLoadingMore.value = true
  searchStage.value = '正在加载更多结果…'
  try {
    let batch = ctx.pending.splice(0, SEARCH_FIRST_BATCH)

    if (batch.length === 0) {
      const maxPage = maxSearchPage(ctx.total)
      if (ctx.page >= maxPage) {
        message.info('已加载 GitHub 可返回的全部结果（搜索最多返回前 1000 条）')
        return
      }
      const nextPage = ctx.page + 1
      const token = githubToken.value.trim()
      const settled = await Promise.all(
        ctx.queries.map((q) =>
          gh.searchRepos(q, GITHUB_SEARCH_PAGE_SIZE, token, ctx.raw, nextPage).catch(() => null)
        )
      )
      const responses = settled.filter(
        (r): r is NonNullable<typeof settled[number]> => r !== null
      )
      if (responses.length === 0) {
        message.warning('加载更多失败，请稍后重试')
        return
      }
      ctx.page = nextPage
      for (const r of responses) ctx.total = Math.max(ctx.total, Number(r.totalCount) || 0)
      const fresh = mergeResults(responses.map((r) => r.items))
        .filter((d) => !ctx.seen.has(repoKey(d)))
      for (const d of fresh) ctx.seen.add(repoKey(d))
      ctx.pending.push(...fresh)
      batch = ctx.pending.splice(0, SEARCH_FIRST_BATCH)
    }

    if (batch.length === 0) {
      message.info('已经没有更多结果了')
      return
    }
    searchResults.value = [...searchResults.value, ...batch]
    scheduleEnrich(batch)
  } catch (e) {
    message.error(e instanceof Error ? e.message : '加载更多失败')
  } finally {
    searchLoadingMore.value = false
    searchStage.value = ''
  }
}

/** 搜索结果按行选择的导入分类（ownerRepo -> categoryId） */
const searchImportCategory = ref<Record<string, number | null>>({})

// ─── 搜索结果一键批量设置分类 ──────────────────────────────────────────
/** 勾选的搜索结果（ownerRepo 集合） */
const selectedSearchRepos = ref<Set<string>>(new Set())
/** 批量设置用的目标分类（0=未分组） */
const batchSearchCategory = ref<number | null>(null)

/** 当前行是否勾选 */
function isSearchSelected(ownerRepo: string): boolean {
  return selectedSearchRepos.value.has(ownerRepo)
}
/** 切换单行勾选 */
function toggleSearchSelect(ownerRepo: string, checked: boolean): void {
  const next = new Set(selectedSearchRepos.value)
  if (checked) next.add(ownerRepo)
  else next.delete(ownerRepo)
  selectedSearchRepos.value = next
}
/** 是否全选（非空结果且全部勾选） */
const isAllSearchSelected = computed(
  () => searchResults.value.length > 0
    && searchResults.value.every((it) => selectedSearchRepos.value.has(it.ownerRepo))
)
/** 全选 / 取消全选搜索结果 */
function toggleSelectAllSearch(): void {
  if (isAllSearchSelected.value) selectedSearchRepos.value = new Set()
  else selectedSearchRepos.value = new Set(searchResults.value.map((it) => it.ownerRepo))
}
/** 一键批量设置：把勾选的所有搜索结果的导入分类统一设为 batchSearchCategory */
function applyBatchCategoryToSelected(): void {
  const sel = Array.from(selectedSearchRepos.value)
  if (sel.length === 0) {
    message.warning('请先勾选要设置分类的搜索结果')
    return
  }
  const cid = batchSearchCategory.value ?? 0
  const catName = cid === 0 ? '未分组' : categories.value.find((c) => c.id === cid)?.name || ''
  const next = { ...searchImportCategory.value }
  for (const repo of sel) next[repo] = cid
  searchImportCategory.value = next
  message.success(`已为 ${sel.length} 个搜索结果设置分类「${catName}」，点击「导入全部」生效`)
}

/** 搜索结果分类下拉 options */
const searchCategoryOptions = computed(() => [
  { label: '未分组', value: 0 },
  ...categories.value.map((c) => ({ label: c.name, value: c.id as number })),
])

/** 判断某个 ownerRepo 是否已导入本地库 */
function isImported(ownerRepo: string): boolean {
  return importedRepoSet.value.has(ownerRepo)
}

// ─── 搜索结果中文化（标题 / 正文 / 标签）────────────────────────────
interface SearchZhEntry { titleZh: string; summary: string; tags: string[] }
/** ownerRepo -> 中文结果缓存（会话内） */
const searchZh = ref<Record<string, SearchZhEntry>>({})
const searchZhLoading = ref<Record<string, boolean>>({})
/** 进行中的中文化任务：导入前等待它完成，确保译文一起入库 */
let enrichTask: Promise<void> | null = null

/** 展示用标题：优先中文标题 */
function displayTitle(item: GithubDraft): string {
  const zh = searchZh.value[item.ownerRepo]
  return (zh && zh.titleZh) || item.ownerRepo
}

/** 展示用正文：优先中文润色后的简介 */
function displayDesc(item: GithubDraft): string {
  const zh = searchZh.value[item.ownerRepo]
  return (zh && zh.summary) || item.description || '（无描述）'
}

/** 展示用标签：优先中文标签 */
function displayTags(item: GithubDraft): string[] {
  const zh = searchZh.value[item.ownerRepo]
  return zh && zh.tags.length ? zh.tags : item.tags
}

/** 单批中文化请求 */
async function enrichSearchBatch(batch: GithubDraft[]): Promise<void> {
  const inputs = batch.map((d) => ({
    ownerRepo: d.ownerRepo,
    description: d.description || '',
    tags: Array.isArray(d.tags) ? d.tags : [],
  }))
  for (const it of inputs) searchZhLoading.value[it.ownerRepo] = true
  try {
    const raw = await callLLM(buildSearchZhPrompt(inputs))
    const results = parseSearchZh(raw, inputs)
    for (const r of results) {
      searchZh.value[r.ownerRepo] = {
        titleZh: r.zhTitle,
        summary: r.zhSummary,
        tags: r.tags,
      }
    }
  } catch {
    /* 单批失败静默保留原文 */
  } finally {
    for (const it of inputs) searchZhLoading.value[it.ownerRepo] = false
  }
}

/** 搜索结果分批中文化（每批串行、批间并发 3 路，避免限流） */
async function enrichSearchResults(items: GithubDraft[]): Promise<void> {
  const targets = items.filter(
    (d) => !d.error && (d.description || d.tags?.length) && !searchZh.value[d.ownerRepo]
  )
  const batches: GithubDraft[][] = []
  for (let i = 0; i < targets.length; i += SEARCH_ZH_BATCH_SIZE) {
    batches.push(targets.slice(i, i + SEARCH_ZH_BATCH_SIZE))
  }
  const CONCURRENCY = 3
  let cursor = 0
  async function worker(): Promise<void> {
    while (cursor < batches.length) {
      const batch = batches[cursor++]
      await enrichSearchBatch(batch)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, worker))
}

/** 中文化任务串行排队，加载更多后导入时也能等到全部译文 */
function scheduleEnrich(items: GithubDraft[]): void {
  if (items.length === 0) return
  const task = enrichSearchResults(items)
  enrichTask = enrichTask ? enrichTask.catch(() => {}).then(() => task) : task
}

/** 合并搜索结果的中文化结果，导入时一并保留 */
function withZhTranslation(draft: GithubDraft): GithubDraft {
  const zh = searchZh.value[draft.ownerRepo]
  if (!zh) return draft
  return {
    ...draft,
    titleZh: zh.titleZh || draft.titleZh,
    summary: zh.summary || draft.summary,
    summarySource: 'ai',
    tags: zh.tags.length ? zh.tags : draft.tags,
  }
}

/** 从搜索结果导入单个（带可选分类） */
async function importSearchItem(draft: GithubDraft) {
  if (enrichTask) { try { await enrichTask } catch { /* 忽略 */ } }
  const cid = searchImportCategory.value[draft.ownerRepo]
  const cat = cid != null && cid !== 0 ? categories.value.find((c) => c.id === cid) : null
  const patched: GithubDraft = {
    ...withZhTranslation(draft),
    categoryId: cat ? cat.id ?? null : null,
    categoryName: cat ? cat.name : null,
  }
  const count = await importDrafts([patched])
  if (count > 0) {
    message.success(`已导入 ${draft.ownerRepo}${cat ? ' 到「' + cat.name + '」' : ''}`)
  } else {
    message.info('该项目已存在，已更新信息')
  }
}

async function importAllSearch() {
  if (searchResults.value.length === 0) return
  if (enrichTask) { try { await enrichTask } catch { /* 忽略 */ } }
  const patched = searchResults.value.map((d) => {
    const cid = searchImportCategory.value[d.ownerRepo]
    const cat = cid != null && cid !== 0 ? categories.value.find((c) => c.id === cid) : null
    return {
      ...withZhTranslation(d),
      categoryId: cat ? cat.id ?? null : null,
      categoryName: cat ? cat.name : null,
    }
  })
  const count = await importDrafts(patched)
  message.success(`已导入 ${count} 个新项目`)
  showSearchModal.value = false
  resetSearch()
}

/** 按链接抓取 */
async function doFetchLinks() {
  const inputs = linkInput.value
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (inputs.length === 0) {
    message.warning('请粘贴至少一个 GitHub 链接')
    return
  }
  linkLoading.value = true
  try {
    const api = window.electronAPI?.github
    if (!api) {
      message.error('当前环境不支持抓取（请在桌面端使用）')
      return
    }
    linkDrafts.value = await api.fetchDrafts(inputs)
    const failed = linkDrafts.value.filter((d) => d.error).length
    if (failed > 0) {
      message.warning(`${failed} 个链接抓取失败，其余成功`)
    }
  } catch (e) {
    message.error(e instanceof Error ? e.message : '抓取失败')
  } finally {
    linkLoading.value = false
  }
}

async function importLinkDrafts() {
  const ok = linkDrafts.value.filter((d) => !d.error)
  if (ok.length === 0) return
  const count = await importDrafts(ok)
  message.success(`已导入 ${count} 个新项目`)
  showLinkModal.value = false
  linkDrafts.value = []
  linkInput.value = ''
}

async function handleDeleteSelected() {
  if (selectedIds.value.size === 0) return
  const ids = Array.from(selectedIds.value)
  await deleteProjects(ids)
  message.success(`已删除 ${ids.length} 个项目`)
}

async function handleDeleteOne(id?: number) {
  if (id == null) return
  await deleteProjects([id])
  message.success('已删除')
}

async function createCategory() {
  const name = newCategoryName.value.trim()
  if (!name) {
    message.warning('请输入分类名')
    return
  }
  const { githubProjectService } = await import('~/lib/services')
  await githubProjectService.createCategory({ name, sort: categories.value.length, projectCount: 0 })
  await loadCategories()
  newCategoryName.value = ''
  message.success(`已创建分类：${name}`)
}

/** 删除分类：有项目时后端会拒绝并提示；成功后刷新列表 */
const deletingCategoryId = ref<number | null>(null)
async function handleDeleteCategory(id: number | undefined) {
  if (id == null) return
  deletingCategoryId.value = id
  try {
    const res = await deleteCategory(id)
    if (res.ok) {
      message.success('分类已删除')
    } else {
      message.warning(res.reason ?? '删除失败')
    }
  } finally {
    deletingCategoryId.value = null
  }
}

/** 分类下项目数（实时按项目列表统计，含实时刷新） */
function categoryCountOf(id: number | undefined): number {
  if (id == null) return 0
  return categoryCounts.value.get(id) ?? 0
}

function resetSearch() {
  searchQuery.value = ''
  searchContext.value = null
  searchLoadingMore.value = false
  searchResults.value = []
  searchTotal.value = 0
  searchIntent.value = ''
  showQueries.value = false
  searchRefinedQuery.value = ''
  searchZh.value = {}
  searchZhLoading.value = {}
  searchImportCategory.value = {}
  selectedSearchRepos.value = new Set()
  batchSearchCategory.value = null
}

function formatStars(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function formatTime(ts: number | Date | null | undefined): string {
  if (!ts) return ''
  const d = new Date(ts)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString()
}

function openUrl(url: string) {
  window.electronAPI?.shell?.openExternal(url)
}

onMounted(async () => {
  await Promise.all([loadProjects(), loadCategories()])
  // 每 24 小时最多执行一次的标签中文化（后台静默进行）
  void ensureTagLocalization()
})
</script>

<template>
  <div class="github-page">
    <!-- 左侧分类 / 标签导航（宽度与技能商店、项目管理一致：186px） -->
    <aside class="github-nav" :class="{ 'github-nav--collapsed': navCollapsed }">
      <div class="github-nav__top">
        <NButton class="github-nav__collapse" size="tiny" secondary
          :title="navCollapsed ? '展开侧边栏' : '收起侧边栏'"
          @click="navCollapsed = !navCollapsed">
          <template #icon>
            <NIcon :component="navCollapsed ? LayoutSidebarLeftExpand : LayoutSidebarLeftCollapse" />
          </template>
        </NButton>
        <template v-if="!navCollapsed">
          <div class="github-nav__heading">分类</div>
        </template>
      </div>

      <template v-if="!navCollapsed">
        <!-- 分类区：全部 / 未分组 / 各分类 -->
        <div class="github-nav__group">分类 <span class="github-nav__group-count">{{ categories.length + 2 }}</span></div>
        <div
          v-for="opt in categoryOptions"
          :key="'cat-' + String(opt.value)"
          class="github-nav__item"
          :class="{ 'github-nav__item--active': isCategoryActive((opt.value as number | '' | null)) }"
          :title="opt.label"
          @click="handleCategory(opt.value as number | '' | null)"
        >
          <span class="github-nav__name">{{ opt.label }}</span>
        </div>

        <!-- 分隔线 -->
        <div class="github-nav__divider" aria-hidden="true">----------------</div>

        <!-- 标签区：全部标签 / 各标签 -->
        <div class="github-nav__group">标签 <span class="github-nav__group-count">{{ tagOptions.length }}</span></div>
        <div
          v-for="opt in tagFilterOptions"
          :key="'tag-' + String(opt.value)"
          class="github-nav__item"
          :class="{ 'github-nav__item--active': isTagActive(opt.value) }"
          :title="opt.label"
          @click="handleTag(opt.value)"
        >
          <span class="github-nav__name">{{ opt.label }}</span>
        </div>
      </template>
    </aside>

    <div class="github-page__main">
    <div class="github-page__toolbar">
      <NInput
        v-model:value="searchInput"
        placeholder="在本地库中搜索名称、描述..."
        clearable
        style="width: 220px"
        @keyup.enter="handleSearchList"
      >
        <template #prefix><NIcon :component="Search" /></template>
      </NInput>
      <NButton type="primary" @click="handleSearchList">搜索</NButton>

      <NSelect
        :value="filters.categoryId"
        :options="categoryOptions"
        placeholder="分类"
        style="width: 140px"
        @update:value="handleCategory"
      />
      <NSelect
        :value="filters.language"
        :options="languageFilterOptions"
        placeholder="语言"
        style="width: 140px"
        @update:value="handleLanguage"
      />
      <NSelect
        :value="filters.tag"
        :options="tagFilterOptions"
        placeholder="标签"
        filterable
        style="width: 150px"
        @update:value="handleTag"
      />
      <NSelect
        :value="filters.sort"
        :options="[...sortOptions]"
        style="width: 120px"
        @update:value="handleSort"
      />

      <!-- 全选 / 取消全选当前列表 -->
      <NButton
        :type="isAllSelected ? 'default' : 'default'"
        :ghost="isAllSelected"
        @click="toggleSelectAll"
      >
        <template #icon><NIcon :component="ListCheck" /></template>
        {{ isAllSelected ? '取消全选' : '全选' }}
        <span v-if="selectedIds.size > 0" style="margin-left: 4px; opacity: 0.7">
          ({{ selectedIds.size }})
        </span>
      </NButton>

      <NSpace :size="8" style="margin-left: auto">
        <NButton type="primary" @click="showSearchModal = true">
          <template #icon><NIcon :component="Search" /></template>
          搜索 GitHub
        </NButton>
        <NButton :loading="refreshing" title="从 GitHub 同步星星、最近更新时间等元数据；已翻译内容保持不变"
          @click="handleRefresh">
          <template #icon><NIcon :component="Refresh" /></template>
          {{ refreshing ? '更新中…' : (selectedIds.size > 0 ? '更新选中 (' + selectedIds.size + ')' : '一键更新') }}
        </NButton>
        <NButton @click="showLinkModal = true">
          <template #icon><NIcon :component="Link" /></template>
          粘贴链接抓取
        </NButton>
        <NButton @click="showCategoryModal = true">
          <template #icon><NIcon :component="FolderPlus" /></template>
          分类
        </NButton>
        <NButton :loading="tagZhRunning" title="检测英文标签并翻译成中文（自动任务每 24 小时执行一次）"
          @click="ensureTagLocalization(true)">
          标签中文化
        </NButton>
        <NButton :loading="legacyImporting" @click="handleImportLegacy">
          导入旧版数据
        </NButton>
        <NButton
          v-if="selectedIds.size > 0"
          :loading="translating"
          @click="handleTranslateSelected"
        >
          <template #icon><NIcon :component="Language" /></template>
          {{ translating ? translateProgress || '翻译中…' : '翻译 (' + selectedIds.size + ')' }}
        </NButton>
        <NButton
          v-if="selectedIds.size > 0"
          type="error"
          @click="handleDeleteSelected"
        >
          <template #icon><NIcon :component="Trash" /></template>
          删除 ({{ selectedIds.size }})
        </NButton>
      </NSpace>
    </div>

    <NSpin :show="isLoading">
      <div v-if="visibleProjects.length === 0" class="github-page__empty">
        <NEmpty description="本地库还没有项目，先用「搜索 GitHub」「粘贴链接抓取」或「导入旧版数据」">
          <template #extra>
            <NSpace>
              <NButton type="primary" @click="showSearchModal = true">搜索 GitHub</NButton>
              <NButton @click="showLinkModal = true">粘贴链接</NButton>
              <NButton :loading="legacyImporting" @click="handleImportLegacy">
                导入旧版数据
              </NButton>
            </NSpace>
          </template>
        </NEmpty>
      </div>
      <div v-else class="github-page__grid">
        <div
          v-for="project in visibleProjects"
          :key="project.id"
          class="github-card"
          :class="{ 'is-selected': project.id != null && selectedIds.has(project.id) }"
        >
          <div class="github-card__header">
            <NCheckbox
              :checked="project.id != null && selectedIds.has(project.id)"
              @update:checked="() => project.id != null && toggleSelect(project.id)"
            />
            <a class="github-card__name" @click="openUrl(project.url)">
              {{ project.titleZh || project.ownerRepo }}
            </a>
            <NTag v-if="project.hasSkill" size="small" type="success">Skill</NTag>
            <NTag v-if="project.archived" size="small" type="warning">已归档</NTag>
            <!-- 右上角操作区：分类设置 / 打开 / 删除 -->
            <div class="github-card__top-actions">
              <NSelect
                size="tiny"
                class="github-card__category-select"
                :value="project.categoryId ?? 0"
                :options="cardCategoryOptions"
                placeholder="分类"
                @update:value="(v: number) => handleCardCategory(project.id, v === 0 ? null : v)"
              />
              <NButton size="tiny" quaternary title="打开" @click="openUrl(project.url)">
                <template #icon><NIcon :component="ExternalLink" /></template>
              </NButton>
              <NPopconfirm @positive-click="handleDeleteOne(project.id)">
                <template #trigger>
                  <NButton size="tiny" quaternary type="error" title="删除">
                    <template #icon><NIcon :component="Trash" /></template>
                  </NButton>
                </template>
                确定删除 {{ project.ownerRepo }}？
              </NPopconfirm>
            </div>
          </div>
          <p class="github-card__title-zh">{{ project.ownerRepo }}</p>
          <p class="github-card__description">
            {{ project.summary || project.description || '（无描述）' }}
          </p>
          <div class="github-card__meta">
            <span v-if="project.language">{{ project.language }}</span>
            <span>⭐ {{ formatStars(project.stars) }}</span>
            <span>⑂ {{ formatStars(project.forks) }}</span>
            <span v-if="project.categoryName">{{ project.categoryName }}</span>
            <span v-if="project.pushedAt || project.updatedAt" :title="'最近推送 ' + (formatTime(project.pushedAt) || '未知') + (project.updatedAt ? ' · 入库 ' + formatTime(project.updatedAt) : '')">
              {{ formatTime(project.pushedAt) || formatTime(project.updatedAt) }}
            </span>
          </div>
          <div v-if="project.tags && project.tags.length" class="github-card__tags">
            <NTag v-for="tag in project.tags.slice(0, 5)" :key="tag" size="tiny">{{ tag }}</NTag>
          </div>
        </div>
      </div>
    </NSpin>
    </div>

    <!-- 搜索 GitHub 弹窗 -->
    <NModal v-model:show="showSearchModal" preset="card" title="搜索 GitHub 项目" style="width: 760px">
      <NSpace vertical :size="12">
        <NInput
          v-model:value="searchQuery"
          placeholder="例如：手机控制手机 至少 1k 星 最近半年有更新"
          clearable
          @keyup.enter="doSearch"
        >
          <template #prefix><NIcon :component="Sparkles" /></template>
        </NInput>
        <p v-if="!githubToken" class="github-token-hint">
          GitHub Token 未配置，搜索配额较低（10 次/分钟）。可在「设置 → 其它 → GitHub 访问」中配置。
        </p>
        <NSpace>
          <NButton type="primary" :loading="searchLoading" @click="doSearch">搜索</NButton>
          <NButton
            v-if="searchResults.length > 0"
            :loading="isLoading"
            @click="importAllSearch"
          >
            导入全部 ({{ searchResults.length }})
          </NButton>
          <NButton
            v-if="searchHasMore && searchResults.length > 0"
            :loading="searchLoadingMore"
            @click="loadMoreSearch"
          >
            加载更多
          </NButton>
        </NSpace>

        <!-- 一键批量设置分类：勾选结果 -> 选目标分类 -> 应用，再「导入全部」生效 -->
        <NSpace v-if="searchResults.length > 0" :size="8" align="center" class="search-batch">
          <NCheckbox
            :checked="isAllSearchSelected"
            :indeterminate="selectedSearchRepos.size > 0 && !isAllSearchSelected"
            @update:checked="toggleSelectAllSearch"
          >
            全选
          </NCheckbox>
          <span class="search-batch__count">已选 {{ selectedSearchRepos.size }} 项</span>
          <NSelect
            v-model:value="batchSearchCategory"
            size="tiny"
            style="width: 180px"
            :options="searchCategoryOptions"
            placeholder="选择目标分类"
          />
          <NButton size="tiny" type="primary" :disabled="selectedSearchRepos.size === 0" @click="applyBatchCategoryToSelected">
            批量设置分类
          </NButton>
        </NSpace>

        <NAlert v-if="searchStage" type="warning" :bordered="false">{{ searchStage }}</NAlert>
        <NAlert v-if="searchIntent || searchRefinedQuery" type="info" :bordered="false">
          检索分析：{{ searchIntent || '已生成检索式' }}
          <span class="search-analysis__count">（GitHub 共 {{ searchTotal }} 个结果，已展示 {{ searchResults.length }} 个<span v-if="searchTotal > 1000">；搜索最多返回前 1000 个</span>）</span>
          <a v-if="searchRefinedQuery" class="search-analysis__toggle"
            @click="showQueries = !showQueries">{{ showQueries ? '收起检索式' : '查看检索式' }}</a>
          <pre v-if="showQueries" class="search-analysis__queries">{{ searchRefinedQuery }}</pre>
        </NAlert>

        <NSpin :show="searchLoading">
          <div v-if="searchResults.length === 0" class="modal-empty">
            <NEmpty description="输入关键词后点击搜索" />
          </div>
          <div v-else class="search-list">
            <div v-for="item in searchResults" :key="item.ownerRepo" class="search-item">
              <div class="search-item__check">
                <NCheckbox
                  :checked="isSearchSelected(item.ownerRepo)"
                  @update:checked="(v: boolean) => toggleSearchSelect(item.ownerRepo, v)"
                />
              </div>
              <div class="search-item__body">
                <div class="search-item__main">
                  <a class="search-item__name" @click="openUrl(item.url)">{{ displayTitle(item) }}</a>
                  <span v-if="displayTitle(item) !== item.ownerRepo" class="search-item__repo">{{ item.ownerRepo }}</span>
                  <span class="search-item__stars">⭐ {{ formatStars(item.stars) }}</span>
                  <span v-if="item.pushedAt" class="search-item__time" :title="'最后推送 ' + formatTime(item.pushedAt)">
                    🕒 {{ formatTime(item.pushedAt) }}
                  </span>
                  <NTag v-if="item.hasSkill" size="tiny" type="success">Skill</NTag>
                  <NTag v-if="searchRankNotes[item.ownerRepo]" size="tiny" type="warning">匹配 {{ searchRankNotes[item.ownerRepo].score }}</NTag>
                </div>
                <p v-if="searchRankNotes[item.ownerRepo]" class="search-item__reason">AI：{{ searchRankNotes[item.ownerRepo].reason }}</p>
                <p class="search-item__desc">
                  <NSpin v-if="searchZhLoading[item.ownerRepo]" :size="12" style="display:inline-block;vertical-align:middle;margin-right:6px" />
                  {{ displayDesc(item) }}
                </p>
                <NSpace :size="4" v-if="displayTags(item).length">
                  <NTag v-for="t in displayTags(item).slice(0, 5)" :key="t" size="tiny">{{ t }}</NTag>
                </NSpace>
                <div class="search-item__footer">
                  <NSelect
                    size="tiny"
                    class="search-item__category"
                    v-model:value="searchImportCategory[item.ownerRepo]"
                    :options="searchCategoryOptions"
                    placeholder="导入分类"
                    clearable
                  />
                  <NButton
                    v-if="isImported(item.ownerRepo)"
                    size="tiny"
                    type="success"
                    ghost
                    disabled
                  >
                    已导入
                  </NButton>
                  <NButton
                    v-else
                    size="tiny"
                    type="primary"
                    @click="importSearchItem(item)"
                  >
                    导入
                  </NButton>
                </div>
              </div>
            </div>
          </div>
          <div v-if="searchHasMore" class="search-load-more">
            <NButton size="small" :loading="searchLoadingMore" @click="loadMoreSearch">
              加载更多（已展示 {{ searchResults.length }} / {{ searchTotal }}）
            </NButton>
          </div>
        </NSpin>
      </NSpace>
    </NModal>

    <!-- 粘贴链接抓取 -->
    <NModal v-model:show="showLinkModal" preset="card" title="粘贴链接抓取" style="width: 720px">
      <NSpace vertical :size="12">
        <NInput
          v-model:value="linkInput"
          type="textarea"
          :autosize="{ minRows: 4, maxRows: 10 }"
          placeholder="每行一个链接，例如：&#10;https://github.com/yarin-zhang/xiaoma-guohe&#10;facebook/react"
        />
        <NSpace>
          <NButton type="primary" :loading="linkLoading" @click="doFetchLinks">
            <template #icon><NIcon :component="Refresh" /></template>
            抓取
          </NButton>
          <NButton
            v-if="linkDrafts.filter((d) => !d.error).length > 0"
            :loading="isLoading"
            @click="importLinkDrafts"
          >
            导入全部 ({{ linkDrafts.filter((d) => !d.error).length }})
          </NButton>
        </NSpace>

        <NSpin :show="linkLoading">
          <div v-if="linkDrafts.length > 0" class="search-list">
            <div
              v-for="d in linkDrafts"
              :key="d.ownerRepo"
              class="search-item"
              :class="{ 'is-error': d.error }"
            >
              <div class="search-item__main">
                <strong>{{ d.ownerRepo }}</strong>
                <span v-if="d.error" class="search-item__error">{{ d.error }}</span>
                <span v-else class="search-item__stars">⭐ {{ formatStars(d.stars) }}</span>
              </div>
              <p v-if="!d.error" class="search-item__desc">{{ d.description || '（无描述）' }}</p>
              <NButton
                v-if="!d.error"
                size="tiny"
                type="primary"
                style="margin-top: 6px"
                @click="importSearchItem(d)"
              >
                导入
              </NButton>
            </div>
          </div>
        </NSpin>
      </NSpace>
    </NModal>

    <!-- 分类管理 -->
    <NModal v-model:show="showCategoryModal" preset="card" title="分类管理" style="width: 460px">
      <NSpace vertical :size="12">
        <NSpace>
          <NInput v-model:value="newCategoryName" placeholder="新分类名称" @keyup.enter="createCategory" />
          <NButton type="primary" @click="createCategory">
            <template #icon><NIcon :component="Plus" /></template>
            新建
          </NButton>
        </NSpace>
        <div class="category-hint">分类下有项目时不可删除；删除分类后，其项目自动归为「未分组」。</div>
        <div v-if="categories.length === 0" class="modal-empty">
          <NEmpty description="暂无分类" />
        </div>
        <div v-else class="category-list">
          <div v-for="c in categories" :key="c.id" class="category-item">
            <span class="category-item__name">{{ c.name }}</span>
            <span class="category-item__right">
              <NTag size="tiny" :bordered="false">{{ categoryCountOf(c.id) }} 个</NTag>
              <NPopconfirm
                :show="deletingCategoryId === c.id"
                @positive-click="handleDeleteCategory(c.id)"
                @negative-click="deletingCategoryId = null"
              >
                <template #trigger>
                  <NButton
                    size="tiny"
                    quaternary
                    type="error"
                    :disabled="categoryCountOf(c.id) > 0"
                    :title="categoryCountOf(c.id) > 0 ? '分类下有项目，不可删除' : '删除分类'"
                    @click="deletingCategoryId = c.id ?? null"
                  >
                    <template #icon><NIcon :component="Trash" /></template>
                  </NButton>
                </template>
                确定删除分类「{{ c.name }}」？删除后其项目自动归为「未分组」。
              </NPopconfirm>
            </span>
          </div>
        </div>
      </NSpace>
    </NModal>
  </div>
</template>

<style scoped lang="scss">
.github-page {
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
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  &__toolbar {
    display: flex;
    gap: var(--spacing-sm);
    margin-bottom: var(--spacing-md);
    align-items: center;
    flex-wrap: wrap;
    flex-shrink: 0;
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
    grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
    gap: var(--spacing-md);
    overflow-y: auto;
    flex: 1;
    min-height: 0;
    align-content: start;
  }

  /* NSpin 包裹层默认 block + min-height:auto，会阻断 flex 收缩导致整页溢出 */
  :deep(.n-spin-container),
  :deep(.n-spin-content) {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
}

/* 左侧分类 / 标签导航（与技能商店 store-nav、项目管理 tool-nav 同宽 186px） */
.github-nav {
  width: 186px;
  flex: none;
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 8px 6px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-panel);
  background: var(--surface-secondary);
  overflow-y: auto;

  &--collapsed { width: 52px; }

  &__top {
    padding: 2px 4px 8px;
    border-bottom: 1px solid var(--border-default);
    margin-bottom: 8px;
  }
  &__collapse { margin-bottom: 6px; }
  &__heading { font-size: 14px; font-weight: 600; color: var(--content-primary); }
  &__group {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px 8px;
    font-size: 12px;
    font-weight: 600;
    color: var(--content-tertiary);
  }
  &__group-count { margin-left: auto; font-weight: 400; }
  &__item {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 7px 8px;
    margin-bottom: 2px;
    border-radius: var(--radius-small);
    cursor: pointer;
    transition: background .15s;
    &:hover { background: var(--surface-tertiary); }
    &--active { background: var(--accent-soft); }
    &--active &-name { color: var(--accent-primary); font-weight: 600; }
  }
  &__name {
    flex: 1;
    min-width: 0;
    font-size: 13px;
    color: var(--content-primary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  &__divider {
    padding: 8px 4px;
    margin: 4px 0;
    font-size: 10px;
    letter-spacing: 1px;
    color: var(--content-tertiary);
    opacity: 0.5;
    overflow: hidden;
    white-space: nowrap;
    user-select: none;
  }
}

.github-card {
  border: 1px solid var(--n-border-color);
  border-radius: 14px;
  padding: var(--spacing-sm);
  display: flex;
  flex-direction: column;
  /* 每张卡片独立：圆角 + 柔和阴影 + 主题面板底，hover 时轻微抬起 */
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

  &.is-selected {
    border-color: var(--n-primary-color);
    background: rgba(24, 160, 88, 0.05);
    box-shadow:
      0 2px 4px rgba(24, 160, 88, 0.1),
      0 6px 16px rgba(24, 160, 88, 0.12);
  }

  &__header {
    display: flex;
    align-items: center;
    gap: var(--spacing-xs);
    margin-bottom: 2px;
  }

  &__top-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  &__category-select {
    width: 96px;
  }

  &__name {
    font-weight: 600;
    cursor: pointer;
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;

    &:hover {
      color: var(--n-primary-color);
    }
  }

  &__title-zh {
    font-size: 12px;
    color: var(--n-text-color-3);
    margin: 0 0 4px;
  }

  &__description {
    font-size: 13px;
    color: var(--n-text-color-2);
    margin: 0 0 var(--spacing-xs);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    min-height: 36px;
  }

  &__meta {
    display: flex;
    gap: var(--spacing-sm);
    font-size: 12px;
    color: var(--n-text-color-3);
    flex-wrap: wrap;
  }

  &__tags {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin-top: var(--spacing-xs);
  }

}

.modal-empty {
  padding: 24px 0;
  display: flex;
  justify-content: center;
}

.search-batch {
  padding: 6px 8px;
  border: 1px dashed var(--n-border-color);
  border-radius: 8px;
  &__count { font-size: 12px; color: var(--content-tertiary); }
}
.search-list {
  max-height: 420px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.search-load-more {
  display: flex;
  justify-content: center;
  padding-top: 10px;
}

.search-item {
  border: 1px solid var(--n-border-color);
  border-radius: 8px;
  padding: 10px;
  display: flex;
  align-items: flex-start;
  gap: 8px;

  &__check {
    flex: none;
    margin-top: 2px;
  }

  &__body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: stretch;
  }

  &.is-error {
    border-color: rgba(208, 48, 80, 0.4);
  }

  &__main {
    // 内容列内的首行：仓库名 + 星数 + 标签，窄屏时自动换行
    min-width: 0;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  &__name {
    font-weight: 600;
    cursor: pointer;

    &:hover {
      color: var(--n-primary-color);
    }
  }

  &__repo {
    font-size: 12px;
    color: var(--n-text-color-3);
    font-weight: 400;
  }

  &__stars {
    font-size: 12px;
    color: var(--n-text-color-3);
  }

  &__time {
    font-size: 12px;
    color: var(--n-text-color-3);
  }

  &__error {
    font-size: 12px;
    color: var(--n-error-color, #d03050);
  }

  &__desc {
    font-size: 13px;
    color: var(--n-text-color-2);
    margin: 4px 0;
  }

  &__footer {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
  }

  &__category {
    width: 120px;
  }
}

.category-list {
  max-height: 320px;
  overflow-y: auto;
}

.category-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid var(--n-border-color);

  &__name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  &__right {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
}

.category-hint {
  font-size: 12px;
  color: var(--text-tertiary, var(--n-text-color-3));
  line-height: 1.5;
  padding: 6px 8px;
  background: var(--surface-secondary, rgba(128, 128, 128, 0.08));
  border-radius: 6px;
}

.github-token-hint { margin: 0 0 4px; font-size: 12px; color: var(--text-tertiary, var(--n-text-color-3)); }
.search-item__reason { margin: 4px 0 0; font-size: 12px; color: var(--accent-primary); }
</style>
