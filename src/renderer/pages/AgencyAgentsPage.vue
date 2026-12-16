<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NAlert, NButton, NCheckbox, NEmpty, NIcon, NInput, NModal, NPopconfirm, NSpin, NSwitch, NTag } from 'naive-ui'
import { Check, CloudDownload, Refresh, Search, Trash } from '@vicons/tabler'
import { AGENCY_ALL_DIVISIONS, useAgencyAgents } from '~/composables/useAgencyAgents'
import { useAgencyTranslation } from '~/composables/useAgencyTranslation'
import { useAgencyPreTranslate } from '~/composables/useAgencyPreTranslate'
import { formatAgentSize } from '@shared/agency-agents-group'
import { displayAgentDescription, displayAgentTitle, type AgencyAgentView } from '@shared/agency-agents-names'
import AgencyAgentPreviewModal from '~/components/agency/AgencyAgentPreviewModal.vue'
import AgencyOverrideHistoryModal from '~/components/agency/AgencyOverrideHistoryModal.vue'
import PromptSourceBar from '~/components/agency/PromptSourceBar.vue'
import { useConfirmDialog } from '~/composables/useConfirmDialog'

const { t } = useI18n()

const {
  groups,
  visibleGroups,
  totalCount,
  filteredCount,
  zhNameCount,
  zhNamesFailed,
  zhNamesLoading,
  translationIndex,
  translationIndexLoading,
  activeSourceId,
  applyTranslation,
  setTranslationIndex,
  agentViews,
  hasCatalog,
  isFiltering,
  isLoading,
  isRefreshing,
  isChecking,
  error,
  notice,
  searchText,
  activeDivision,
  setActiveDivision,
  clearFilters,
  loadCatalog,
  loadZhNames,
  refreshCatalog,
  checkUpdates,
  isPreviewOpen,
  previewEntry,
  previewDraft,
  isPreviewLoading,
  isImporting,
  previewError,
  importError,
  isPreviewImported,
  isAgentImported,
  loadImported,
  openPreview,
  closePreview,
  confirmImport,
  previewImported,
  previewUpdateStatus,
  hasUpstreamUpdate,
  isUpdating,
  updateError,
  overwriteWithUpstream,
  markCurrentAsBaseline,
  // 本地副本（就地编辑与修改记录）
  previewOverride,
  previewOverrideVersion,
  previewOverrideVersionCount,
  previewOverrideSavedAt,
  previewOverrideContent,
  isSavingOverride,
  isRestoringOverride,
  overrideError,
  isOverrideHistoryOpen,
  hasOverride,
  loadOverrideIndex,
  saveOverrideContent,
  restoreOverrideVersion,
  clearOverrideFor,
  openOverrideHistory,
  closeOverrideHistory,
  isSelectMode,
  selectedCount,
  isBatchImporting,
  batchProgressLabel,
  batchFailures,
  batchSkipped,
  isSelected,
  toggleSelect,
  toggleSelectMode,
  selectAllVisible,
  clearSelection,
  clearBatchReport,
  runBatchImport,
} = useAgencyAgents()

onMounted(() => {
  void loadCatalog()
  // 已导入标记读不到时只是没有标记，不影响浏览
  void loadImported()
})

/** 来源切换/刷新后：重新加载清单并复位筛选，让新来源的分类立即生效 */
async function onSourceChanged() {
  // 旧来源的后台队列继续在后台跑（写回它自己的来源目录），这里只解绑界面并作废预览翻译，
  // 避免旧来源的进度/译文回填到新来源的列表与索引里
  preTranslate.detach()
  resetTranslation()
  clearFilters()
  await loadCatalog()
  void loadImported()
  // 副本按来源目录存放，切源后角标必须跟着换，否则旧来源的「已改」会留在卡片上
  void loadOverrideIndex()
}

/** 卡片主标题：官方中文名 > 本机 AI 预翻译 > 英文原名 */
function agentDisplayName(agent: AgencyAgentView): string {
  return displayAgentTitle(agent)
}

/**
 * 分组圆点颜色。
 * agency-agents 的部门带上游品牌色；Fabric / awesome-prompts 的分类没有颜色，
 * 回落成灰点会让它们的列表看起来和「最初的源」不是一个东西。这里按分类 id
 * 稳定取一个主题色（同一分类在侧栏和分组标题里颜色一致），配色走主题令牌，
 * 深浅色都跟着变。
 */
const DIVISION_FALLBACK_COLORS = [
  'var(--category-blue)',
  'var(--category-orange)',
  'var(--category-violet)',
  'var(--category-teal)',
  'var(--category-pink)',
  'var(--category-green)',
  'var(--category-amber)',
]

function divisionColor(color: string, id: string): string {
  if (color) return color
  let hash = 0
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 9973
  return DIVISION_FALLBACK_COLORS[hash % DIVISION_FALLBACK_COLORS.length]
}

// 译文只读派生：与入库流程完全分开，切换角色或关闭弹窗都要作废在途结果
const {
  contentZh,
  titleZh,
  descriptionZh,
  isTranslating,
  isTranslatingMeta,
  progressLabel,
  translateError,
  failedChunks,
  hasTranslation,
  prepare: prepareTranslation,
  retranslate,
  reset: resetTranslation,
} = useAgencyTranslation()

// 卡片标题/简介的后台预翻译：只在空闲时跑，翻好一条落一条
const preTranslate = useAgencyPreTranslate({
  getCandidates: () => agentViews.value,
  getIndex: () => translationIndex.value,
  // 队列按来源独立注册：保存固定写到清单所属来源目录，切来源旧队列继续跑完旧来源
  getSourceId: () => activeSourceId.value,
  onTranslated: (contentHash, patch) => applyTranslation(contentHash, patch),
  // 队列启动前会用磁盘索引校准，避免切源竞态把已翻过的卡片当没翻过
  onIndexLoaded: (index) => setTranslationIndex(index),
})

// 离开页面只由 composable 解绑界面回调，不取消后台队列：切到其它页面/最小化都继续翻，
// 回来后 attach 到同一来源队列，看到的是继续后的进度而不是从 0 重来

/** 清单、官方中文名与已落盘译文都就绪后再排队，避免拿英文名白翻一遍官方已收录的，
 *  也避免译文索引还没读到就把已翻过的当成没翻过重新请求 */
const canPreTranslate = computed(
  () => hasCatalog.value && !zhNamesLoading.value && !translationIndexLoading.value
)
watch(
  canPreTranslate,
  (ready) => { if (ready) preTranslate.start() },
  { immediate: true }
)

/** 开关走 computed：拨一下立即生效并记住，不必等下次进页面 */
const preTranslateEnabled = computed({
  get: () => preTranslate.enabled.value,
  set: (value: boolean) => preTranslate.setEnabled(value),
})
/** 停因（没配模型 / 连续失败）要显示出来，否则用户只看到进度条消失 */
const preTranslateStopped = computed(() => {
  if (preTranslate.stopCode.value === 'noModel') return t('agency.pretranslate.stoppedNoModel')
  if (preTranslate.stopCode.value === 'failures')
    return t('agency.pretranslate.stoppedFailures', { count: preTranslate.stopFailures.value })
  return ''
})
function retryPreTranslate(): void {
  preTranslate.retry()
}

/**
 * 单轮预算用完。
 * 与「失败停下」分开表达：这是按设计停在额度边界上，不是出错，
 * 所以用 info 而不是 warning，文案也只说进度、不说失败。
 */
const preTranslateBudgetHint = computed(() => {
  if (!preTranslate.budgetReached.value) return ''
  return t('agency.pretranslate.budgetHint', {
    done: preTranslate.done.value,
    rest: preTranslate.budgetRest.value,
  })
})
function continuePreTranslate(): void {
  preTranslate.continueBatch()
}

/**
 * 译文缓存清理。
 *
 * 译文按上游 blob SHA 落盘，清单刷新后旧 SHA 的译文再也不会被命中，
 * 只留在磁盘上占地方，所以给用户一个看得见、删得掉的入口。
 * 「清理过期」只删当前清单里找不到的，「全部清除」才会把还能用的译文一起删，
 * 后者必须靠文案讲清代价。
 */
const isCacheOpen = ref(false)
const isCacheBusy = ref(false)
const cacheStats = ref<{ count: number; bytes: number; orphanCount: number; orphanBytes: number } | null>(null)
const cacheMessage = ref('')

async function openTranslationCache(): Promise<void> {
  isCacheOpen.value = true
  cacheMessage.value = ''
  cacheStats.value = null
  const agency = window.electronAPI?.agency
  if (!agency?.translationStats) {
    cacheMessage.value = t('agency.cache.unsupported')
    return
  }
  try {
    cacheStats.value = await agency.translationStats({ sourceId: activeSourceId.value })
  } catch {
    cacheMessage.value = t('agency.cache.readFailed')
  }
}

async function pruneTranslationCache(): Promise<void> {
  const agency = window.electronAPI?.agency
  if (!agency?.pruneTranslations) return
  isCacheBusy.value = true
  cacheMessage.value = ''
  try {
    const res = await agency.pruneTranslations({ sourceId: activeSourceId.value })
    if (res.error) cacheMessage.value = res.error
    else
      cacheMessage.value = t('agency.cache.pruned', {
        count: res.removed,
        size: formatAgentSize(res.bytes),
      })
    cacheStats.value = await agency.translationStats({ sourceId: activeSourceId.value })
  } catch {
    cacheMessage.value = t('agency.cache.pruneFailed')
  } finally {
    isCacheBusy.value = false
  }
}

async function clearTranslationCache(): Promise<void> {
  const agency = window.electronAPI?.agency
  if (!agency?.clearTranslations) return
  isCacheBusy.value = true
  cacheMessage.value = ''
  try {
    const res = await agency.clearTranslations({ sourceId: activeSourceId.value })
    cacheMessage.value = res.error
      ? res.error
      : t('agency.cache.cleared', { count: res.removed, size: formatAgentSize(res.bytes) })
    cacheStats.value = await agency.translationStats({ sourceId: activeSourceId.value })
  } catch {
    cacheMessage.value = t('agency.cache.clearFailed')
  } finally {
    isCacheBusy.value = false
  }
}

// 正文下载完再开始翻：预览打开即自动补标题/简介/正文，命中缓存则一次请求都不发
watch(
  () => previewDraft.value?.contentHash,
  (hash) => {
    if (hash && isPreviewOpen.value) void prepareTranslation(previewDraft.value)
  }
)

/** 关闭或失败时不要留下上一轮的队列状态 */
const preTranslateLabel = computed(() => {
  if (!preTranslate.isRunning.value) return ''
  return t('agency.pretranslate.label', {
    done: preTranslate.done.value,
    total: preTranslate.total.value,
  })
})

function handleOpenPreview(agent: AgencyAgentView): void {
  resetTranslation()
  // 正文翻译优先：后台预翻译先让路，关掉弹窗再继续
  preTranslate.pause()
  void openPreview(agent)
}

function handleRetranslate(): void {
  void retranslate(previewDraft.value)
}

/** 弹窗关闭（取消 / Esc / 遮罩）统一走 closePreview，顺带作废在途下载与翻译 */
function handlePreviewShow(value: boolean): void {
  if (!value) {
    resetTranslation()
    closePreview()
    preTranslate.resume()
  }
}

function retryPreview(): void {
  if (previewEntry.value) void openPreview(previewEntry.value)
}

const confirmDialog = useConfirmDialog()

/**
 * 用上游最新正文覆盖本机那条提示词。
 * 「本机也改过」这一档必须再确认一次：覆盖会直接丢掉用户对正文的修改，
 * 一个按钮就动手不叫效率，叫数据丢失。
 */
async function handleOverwrite(): Promise<void> {
  if (previewUpdateStatus.value === 'both-changed') {
    const ok = await confirmDialog({
      title: t('agency.update.confirmTitle'),
      content: t('agency.update.confirmBoth'),
      positiveText: t('agency.update.overwrite'),
    })
    if (!ok) return
  }
  await overwriteWithUpstream()
}

/** 早期导入没有版本锚点：以「当前本机正文 + 上游当前版本」为基准补记一次 */
async function handleBaseline(): Promise<void> {
  await markCurrentAsBaseline()
}

// ─── 本地副本：就地编辑与修改记录 ──────────────────────────────────────────
/** 保存成功后由弹窗自己退出编辑态；失败时留在编辑态，改动不丢 */
const previewModalRef = ref<InstanceType<typeof AgencyAgentPreviewModal> | null>(null)

async function handleSaveOverride(payload: { content: string; description: string }): Promise<void> {
  const ok = await saveOverrideContent(payload.content, payload.description)
  if (ok) previewModalRef.value?.exitEdit()
}

/** 还原上游原文会连同修改记录一起删掉，必须二次确认 */
async function handleClearOverride(): Promise<void> {
  const entry = previewEntry.value
  if (!entry) return
  const ok = await confirmDialog({
    title: t('agency.override.clearTitle'),
    content: t('agency.override.clearConfirm'),
    positiveText: t('agency.override.revert'),
  })
  if (!ok) return
  await clearOverrideFor(entry.id)
}

/** 恢复历史版本：存成新版本，记录里留下「恢复自 vN」 */
async function handleRestoreOverride(version: number): Promise<void> {
  await restoreOverrideVersion(version)
}

/** 修改记录弹窗头部用的角色名：与卡片同一套优先级，不另起一套显示逻辑 */
const previewHistoryTitle = computed(
  () => titleZh.value || previewDraft.value?.title || previewEntry.value?.nameFromPath || ''
)

/**
 * 卡片主操作随模式切换：浏览时点开预览，批量模式下点选/取消。
 * 两种模式共用一个点击入口，避免在同一张卡片上叠两个热区。
 */
function handleCardActivate(agent: AgencyAgentView): void {
  if (isSelectMode.value) toggleSelect(agent.id)
  else handleOpenPreview(agent)
}

/** 失败明细最多直接列出 5 条，其余只报个数，避免提示条把列表挤没 */
const MAX_VISIBLE_FAILURES = 5
</script>

<template>
  <div class="agency-page">
    <header class="agency-page__head">
      <div class="agency-page__title-group">
        <h2 class="agency-page__title">{{ t('agency.page.title') }}</h2>
        <p class="agency-page__subtitle">
          {{ t('agency.page.subtitle') }}
        </p>
      </div>
      <div class="agency-page__actions">
        <NButton
          size="small"
          quaternary
          :title="t('agency.actions.translationCache')"
          :aria-label="t('agency.actions.translationCache')"
          @click="openTranslationCache"
        >
          <template #icon><NIcon :component="Trash" /></template>
        </NButton>
        <NButton size="small" :loading="isChecking" :disabled="isRefreshing" @click="checkUpdates">
          <template #icon><NIcon :component="CloudDownload" /></template>
          {{ t('agency.actions.checkUpdates') }}
        </NButton>
        <NButton size="small" type="primary" :loading="isRefreshing" @click="refreshCatalog">
          <template #icon><NIcon :component="Refresh" /></template>
          {{ t('agency.actions.refresh') }}
        </NButton>
      </div>
    </header>

    <!-- 来源切换与管理：切源后重新拉取清单，下游分类/预览/下载/译文自动跟随 -->
    <PromptSourceBar @changed="onSourceChanged" />

    <NAlert v-if="error" class="agency-page__alert" type="error" :bordered="false" closable>
      {{ error }}
    </NAlert>
    <NAlert v-else-if="notice" class="agency-page__alert" type="info" :bordered="false" closable>
      {{ notice }}
    </NAlert>

    <!-- 后台预翻译停了要讲清原因：否则用户只看到进度条消失，以为是卡住了 -->
    <NAlert
      v-if="preTranslateStopped"
      class="agency-page__alert"
      type="warning"
      :bordered="false"
    >
      {{ preTranslateStopped }}
      <NButton size="tiny" quaternary @click="retryPreTranslate">{{ t('agency.actions.retry') }}</NButton>
    </NAlert>

    <!-- 预算用完：告诉用户还剩多少，要不要继续花额度由用户决定 -->
    <NAlert
      v-else-if="preTranslateBudgetHint"
      class="agency-page__alert"
      type="info"
      :bordered="false"
    >
      {{ preTranslateBudgetHint }}
      <NButton size="tiny" quaternary @click="continuePreTranslate">{{ t('agency.actions.continueTranslate') }}</NButton>
    </NAlert>

    <!-- 批量导入的失败明细：逐条给出角色与原因，不只报一个数字 -->
    <NAlert
      v-if="batchFailures.length"
      class="agency-page__alert"
      type="warning"
      :bordered="false"
      closable
      @close="clearBatchReport"
    >
      <div class="batch-report">
        <div class="batch-report__title">{{ t('agency.batch.failures', { count: batchFailures.length }) }}</div>
        <ul class="batch-report__list">
          <li v-for="(item, index) in batchFailures.slice(0, MAX_VISIBLE_FAILURES)" :key="index">
            <span class="batch-report__name">{{ item.title }}</span>
            <span class="batch-report__reason">{{ item.reason }}</span>
          </li>
        </ul>
        <div v-if="batchFailures.length > MAX_VISIBLE_FAILURES" class="batch-report__more">
          {{ t('agency.batch.more', { count: batchFailures.length }) }}
        </div>
      </div>
    </NAlert>

    <div class="agency-page__body">
      <aside class="division-nav" :aria-label="t('agency.nav.filterAria')">
        <div class="division-nav__heading">{{ t('agency.nav.department') }}</div>
        <button
          type="button"
          class="division-nav__item"
          :class="{ 'is-active': activeDivision === AGENCY_ALL_DIVISIONS }"
          @click="setActiveDivision(AGENCY_ALL_DIVISIONS)"
        >
          <span class="division-nav__dot is-all" />
          <span class="division-nav__name">{{ t('agency.nav.all') }}</span>
          <span class="division-nav__badge">{{ totalCount }}</span>
        </button>
        <button
          v-for="group in groups"
          :key="group.id"
          type="button"
          class="division-nav__item"
          :class="{ 'is-active': activeDivision === group.id }"
          :title="group.label"
          @click="setActiveDivision(group.id)"
        >
          <span class="division-nav__dot" :style="{ background: divisionColor(group.color, group.id) }" />
          <span class="division-nav__name">{{ group.labelZh }}</span>
          <span class="division-nav__badge">{{ group.count }}</span>
        </button>
      </aside>

      <section class="agency-page__content">
        <div class="agency-page__toolbar">
          <NInput
            v-model:value="searchText"
            clearable
            :placeholder="t('agency.search.placeholder')"
            style="width: 260px"
          >
            <template #prefix><NIcon :component="Search" /></template>
          </NInput>
          <NCheckbox
            :checked="isSelectMode"
            :disabled="isBatchImporting"
            @update:checked="toggleSelectMode"
          >
            {{ t('agency.toolbar.batchSelect') }}
          </NCheckbox>
          <span class="agency-page__stats">
            <template v-if="batchProgressLabel">{{ batchProgressLabel }}</template>
            <template v-else-if="isFiltering">{{ t('agency.toolbar.filtered', { matched: filteredCount, total: totalCount }) }}</template>
            <template v-else>{{ t('agency.toolbar.total', { total: totalCount }) }}</template>
          </span>
          <template v-if="isSelectMode">
            <NButton v-if="isFiltering" size="tiny" quaternary :disabled="isBatchImporting" @click="clearFilters">
              {{ t('agency.toolbar.clearFilters') }}
            </NButton>
            <NButton
              size="tiny"
              quaternary
              :disabled="isBatchImporting || filteredCount === 0"
              @click="selectAllVisible"
            >
              {{ t('agency.toolbar.selectAll', { count: filteredCount }) }}
            </NButton>
            <NButton
              size="tiny"
              quaternary
              :disabled="isBatchImporting || selectedCount === 0"
              @click="clearSelection"
            >
              {{ t('agency.toolbar.clearSelection') }}
            </NButton>
            <NButton
              size="tiny"
              type="primary"
              :loading="isBatchImporting"
              :disabled="selectedCount === 0"
              @click="runBatchImport"
            >
              {{ t('agency.toolbar.importSelected', { count: selectedCount }) }}
            </NButton>
          </template>
          <NButton v-else-if="isFiltering" size="tiny" quaternary @click="clearFilters">{{ t('agency.toolbar.clearFilters') }}</NButton>
          <span v-else-if="hasCatalog" class="agency-page__zh-hint">
            <template v-if="zhNamesLoading">{{ t('agency.zhNames.loading') }}</template>
            <NButton
              v-else-if="zhNamesFailed"
              size="tiny"
              quaternary
              @click="loadZhNames"
            >
              {{ t('agency.zhNames.retry') }}
            </NButton>
            <template v-else-if="preTranslateLabel">
              {{ t('agency.zhNames.coverage', { label: preTranslateLabel, zh: zhNameCount, total: totalCount }) }}
            </template>
            <template v-else>{{ t('agency.zhNames.hint', { zh: zhNameCount, total: totalCount }) }}</template>
          </span>
          <label v-if="hasCatalog" class="agency-page__switch">
            <NSwitch v-model:value="preTranslateEnabled" size="small" />
            <span class="agency-page__switch-label">{{ t('agency.pretranslate.switch') }}</span>
          </label>
        </div>

        <NSpin :show="isLoading">
          <div v-if="!hasCatalog" class="agency-page__empty">
            <NEmpty :description="t('agency.empty.noCatalog')">
              <template #extra>
                <NButton size="small" :loading="isRefreshing" @click="refreshCatalog">{{ t('agency.actions.refresh') }}</NButton>
              </template>
            </NEmpty>
          </div>
          <div v-else-if="visibleGroups.length === 0" class="agency-page__empty">
            <NEmpty :description="t('agency.empty.noMatch')" />
          </div>
          <div v-else class="agency-page__groups">
            <section v-for="group in visibleGroups" :key="group.id" class="division-block">
              <div class="division-block__head">
                <span class="division-block__dot" :style="{ background: divisionColor(group.color, group.id) }" />
                <span class="division-block__name">{{ group.labelZh }}</span>
                <span class="division-block__raw">{{ group.label }}</span>
                <span class="division-block__count">{{ group.count }}</span>
              </div>
              <div class="agent-grid">
                <article
                  v-for="agent in group.agents"
                  :key="agent.id"
                  class="ui-card ui-card--interactive agent-card"
                  :class="{
                    'is-selected': isSelectMode && isSelected(agent.id),
                    'is-selecting': isSelectMode,
                  }"
                  :role="isSelectMode ? 'checkbox' : 'button'"
                  :aria-checked="isSelectMode ? isSelected(agent.id) : undefined"
                  :aria-label="
                      isSelectMode
                        ? t('agency.card.selectAria', { name: agentDisplayName(agent) })
                        : t('agency.card.previewAria', { name: agentDisplayName(agent) })
                    "
                  tabindex="0"
                  @click="handleCardActivate(agent)"
                  @keydown.enter.prevent="handleCardActivate(agent)"
                >
                  <!-- 批量模式的勾选圈：固定右上角，不参与标题宽度计算 -->
                  <span
                    v-if="isSelectMode"
                    class="agent-card__check"
                    :class="{ 'is-checked': isSelected(agent.id) }"
                    aria-hidden="true"
                  >
                    <NIcon v-if="isSelected(agent.id)" :size="12"><Check /></NIcon>
                  </span>
                  <div class="ui-card__head">
                    <div class="ui-card__titles">
                      <span class="ui-card__title" :title="agentDisplayName(agent)">{{ agentDisplayName(agent) }}</span>
                      <!-- 副标题放第二身份信息：有英文原名就显示原名，没有就显示文件名（slug）。
                           各来源的路径深度不一样（engineering/x.md 对 data/patterns/x/system.md），
                           直接显示 path 会让新来源的卡片被截成一串省略号 -->
                      <span class="ui-card__subtitle" :title="agent.path">
                        {{ agentDisplayName(agent) !== agent.nameFromPath ? agent.nameFromPath : agent.role }}
                      </span>
                    </div>
                  </div>
                  <!-- 卡片是「标题行 / 正文块 / 脚注行」三段式：新来源没有简介，正文块也要占位，
                       否则卡片比 agency-agents 矮一截、整行高度参差 -->
                  <div class="ui-card__body">
                    <div v-if="displayAgentDescription(agent)" class="ui-card__clamp">{{ displayAgentDescription(agent) }}</div>
                    <div v-else class="ui-card__clamp agent-card__no-desc">{{ t('agency.card.noDescription') }}</div>
                  </div>
                  <div class="ui-card__foot">
                    <span class="ui-card__meta">{{ t('agency.card.meta') }}</span>
                    <span class="ui-card__trailing agent-card__trailing">
                      <!-- 「已改」放最前：卡片上最容易被忽略的就是「这条和上游不一样了」 -->
                      <NTag v-if="hasOverride(agent)" size="tiny" type="warning">{{ t('agency.override.cardBadge') }}</NTag>
                      <NTag v-if="isAgentImported(agent)" size="tiny" type="success">{{ t('agency.card.imported') }}</NTag>
                      <NTag v-if="hasUpstreamUpdate(agent)" size="tiny" type="warning">{{ t('agency.card.upstreamUpdate') }}</NTag>
                      <span>{{ formatAgentSize(agent.size) }}</span>
                    </span>
                  </div>
                </article>
              </div>
            </section>
          </div>
        </NSpin>
      </section>
    </div>

    <AgencyAgentPreviewModal
      ref="previewModalRef"
      :show="isPreviewOpen"
      :agent="previewEntry"
      :draft="previewDraft"
      :loading="isPreviewLoading"
      :error="previewError"
      :importing="isImporting"
      :import-error="importError"
      :already-imported="isPreviewImported"
      :update-status="previewUpdateStatus"
      :updating="isUpdating"
      :update-error="updateError"
      :content-zh="contentZh"
      :title-zh="titleZh"
      :description-zh="descriptionZh"
      :translating="isTranslating"
      :translating-title="isTranslatingMeta"
      :translate-progress="progressLabel"
      :translate-error="translateError"
      :translate-failed-chunks="failedChunks"
      :has-translation="hasTranslation"
      :override-version="previewOverrideVersion"
      :override-version-count="previewOverrideVersionCount"
      :override-saved-at="previewOverrideSavedAt"
      :override-content="previewOverrideContent"
      :override-error="overrideError"
      :saving-override="isSavingOverride"
      @update:show="handlePreviewShow"
      @confirm="confirmImport"
      @overwrite="handleOverwrite"
      @baseline="handleBaseline"
      @retry="retryPreview"
      @translate="handleRetranslate"
      @save-override="handleSaveOverride"
      @open-history="openOverrideHistory"
      @clear-override="handleClearOverride"
    />

    <!-- 修改记录：查看每一版、恢复某一版；恢复也是存成新版本，记录不会丢 -->
    <AgencyOverrideHistoryModal
      :show="isOverrideHistoryOpen"
      :record="previewOverride"
      :agent-title="previewHistoryTitle"
      :restoring="isRestoringOverride"
      :error="overrideError"
      @update:show="(value: boolean) => (value ? openOverrideHistory() : closeOverrideHistory())"
      @restore="handleRestoreOverride"
    />

    <!-- 译文缓存：看得见占用，删得掉过期；「全部清除」要二次确认 -->
    <NModal
      v-model:show="isCacheOpen"
      preset="card"
      :title="t('agency.cache.title')"
      class="cache-modal"
      style="width: 460px"
    >
      <div class="cache-panel">
        <template v-if="cacheStats">
          <p class="cache-panel__line">
            {{
              t('agency.cache.count', {
                count: cacheStats.count,
                size: formatAgentSize(cacheStats.bytes),
              })
            }}
          </p>
          <p v-if="cacheStats.orphanCount" class="cache-panel__hint">
            {{
              t('agency.cache.orphans', {
                count: cacheStats.orphanCount,
                size: formatAgentSize(cacheStats.orphanBytes),
              })
            }}
          </p>
          <p v-else class="cache-panel__hint">{{ t('agency.cache.noOrphans') }}</p>
        </template>
        <p v-else-if="!cacheMessage" class="cache-panel__hint">{{ t('agency.cache.loading') }}</p>
        <p v-if="cacheMessage" class="cache-panel__msg">{{ cacheMessage }}</p>
        <p class="cache-panel__note">
          {{ t('agency.cache.note') }}
        </p>
      </div>
      <template #footer>
        <div class="cache-panel__footer">
          <NButton
            size="small"
            :loading="isCacheBusy"
            :disabled="!cacheStats?.orphanCount"
            @click="pruneTranslationCache"
          >
            {{ t('agency.cache.prune') }}
          </NButton>
          <NPopconfirm @positive-click="clearTranslationCache">
            <template #trigger>
              <NButton size="small" type="error" ghost :disabled="!cacheStats?.count">{{ t('agency.cache.clearAll') }}</NButton>
            </template>
            {{ t('agency.cache.confirmClear') }}
          </NPopconfirm>
          <NButton size="small" quaternary @click="isCacheOpen = false">{{ t('agency.cache.close') }}</NButton>
        </div>
      </template>
    </NModal>
  </div>
</template>

<style scoped lang="scss">
.agency-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  padding: var(--spacing-md);
  box-sizing: border-box;
}

.agency-page__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--spacing-md);
  margin-bottom: var(--spacing-md);
}

.agency-page__title-group {
  min-width: 0;
}

.agency-page__title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--content-primary);
}

.agency-page__subtitle {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--content-tertiary);
}

.agency-page__actions {
  display: flex;
  flex: none;
  gap: var(--spacing-sm);
}

.agency-page__alert {
  margin-bottom: var(--spacing-md);
}

.agency-page__body {
  display: flex;
  flex: 1;
  gap: var(--spacing-md);
  min-height: 0;
}

.agency-page__content {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}

/* NSpin 包的两层 div 默认是 block，会把 .agency-page__content 的高度约束截断：
   分组容器因此长到内容高度（实测 18000+px），外层 app-shell__content 又是
   overflow:hidden，直接裁掉下半截，滚轮找不到任何可滚动的祖先 —— 表现为列表
   完全滚不动、看不到底下的角色。让两层都继承高度并成为列 flex 后，
   .agency-page__groups 的 flex:1 + min-height:0 才真正生效。 */
.agency-page__content :deep(.n-spin-container),
.agency-page__content :deep(.n-spin-content) {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
}

.agency-page__toolbar {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  margin-bottom: var(--spacing-md);
}

.agency-page__stats {
  flex: 1;
  font-size: 12px;
  color: var(--content-tertiary);
}

/* 中文名覆盖情况：如实说明上游收录了多少，避免用户以为其余卡片是漏翻 */
.agency-page__zh-hint {
  flex: none;
  font-size: 11px;
  color: var(--content-tertiary);
}

/* 后台预翻译开关：与覆盖说明同一行，开关本身不带文字，标签由外层给 */
.agency-page__switch {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.agency-page__switch-label {
  font-size: 11px;
  color: var(--content-tertiary);
  user-select: none;
}

.agency-page__empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 300px;
}

.agency-page__groups {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 2px;
}

.division-nav {
  display: flex;
  flex: none;
  flex-direction: column;
  width: 186px;
  min-height: 0;
  padding: 8px 6px;
  overflow-y: auto;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-panel);
  background: var(--surface-secondary);
}

.division-nav__heading {
  padding: 4px 8px 8px;
  border-bottom: 1px solid var(--border-default);
  margin-bottom: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--content-tertiary);
}

.division-nav__item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 8px;
  margin-bottom: 2px;
  border: 0;
  border-radius: var(--radius-small);
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background .15s;
}

.division-nav__item:hover {
  background: var(--surface-tertiary);
}

.division-nav__item.is-active {
  background: var(--accent-soft);
}

.division-nav__dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.division-nav__dot.is-all {
  background: var(--content-tertiary);
}

.division-nav__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-size: 13px;
  color: var(--content-primary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.division-nav__item.is-active .division-nav__name {
  color: var(--accent-primary);
}

.division-nav__badge {
  flex: none;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9px;
  background: var(--surface-tertiary);
  font-size: 11px;
  line-height: 18px;
  text-align: center;
  color: var(--content-secondary);
}

.division-block + .division-block {
  margin-top: var(--spacing-md);
}

.division-block__head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
}

.division-block__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
}

.division-block__name {
  font-size: 13px;
  font-weight: 600;
  color: var(--content-primary);
}

.division-block__raw {
  font-size: 11px;
  color: var(--content-tertiary);
}

.division-block__count {
  margin-left: auto;
  font-size: 11px;
  color: var(--content-tertiary);
}

.agent-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
  gap: var(--spacing-lg);
}

.agent-card:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

/* 勾选圈要浮在卡片右上角，外壳本身没有定位上下文 */
.agent-card {
  position: relative;
  /* 268 张卡片分部门成组、多列网格，分组高度不等，换成列表式虚拟滚动会破坏
     分组结构、选中态与键盘顺序。这里交给 Chromium 的渲染窗口化：屏幕外的卡片
     跳过布局与绘制，DOM 与交互语义完全不变；auto 会记住已渲染过的真实高度。 */
  content-visibility: auto;
  contain-intrinsic-size: auto 160px;
}

/* 批量模式下标题给勾选圈让位，否则长标题会钻到圈底下 */
.agent-card.is-selecting .ui-card__titles {
  padding-right: 24px;
}

.agent-card__check {
  position: absolute;
  top: 10px;
  right: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  box-sizing: border-box;
  border: 1px solid var(--border-strong);
  border-radius: 50%;
  background: var(--surface-primary);
  color: var(--content-inverse);
}

.agent-card__check.is-checked {
  border-color: var(--accent-primary);
  background: var(--accent-primary);
}

/* 批量导入的失败明细：名字与原因分两段，原因允许折行 */
.batch-report__title {
  font-size: 12px;
  font-weight: 600;
}

.batch-report__list {
  margin: 6px 0 0;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.6;
}

.batch-report__name {
  margin-right: 6px;
  color: var(--content-primary);
}

.batch-report__reason {
  color: var(--content-secondary);
  overflow-wrap: anywhere;
}

.batch-report__more {
  margin-top: 4px;
  font-size: 11px;
  color: var(--content-tertiary);
}

/* 新来源没有简介：正文块照样占位，用最浅的一级文字说明，卡片高度与其它来源齐平 */
.agent-card__no-desc {
  color: var(--content-muted);
}

/* 「已导入」标签与体积同处卡片右下角，标签不参与省略 */
.agent-card__trailing {
  display: flex;
  align-items: center;
  gap: 6px;
}

/* 译文缓存弹窗：占用数字、说明、提示分三层，避免一堆同级文字 */
.cache-panel {
  font-size: 13px;
  line-height: 1.6;
}

.cache-panel__line {
  margin: 0 0 6px;
  color: var(--content-primary);
}

.cache-panel__hint {
  margin: 0 0 6px;
  font-size: 12px;
  color: var(--content-secondary);
}

.cache-panel__msg {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--content-primary);
}

.cache-panel__note {
  margin: 12px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--content-tertiary);
}

.cache-panel__footer {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
</style>
