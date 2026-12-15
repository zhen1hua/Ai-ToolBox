<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { NAlert, NButton, NCheckbox, NEmpty, NIcon, NInput, NModal, NPopconfirm, NSpin, NSwitch, NTag } from 'naive-ui'
import { Check, CloudDownload, Refresh, Search, Trash } from '@vicons/tabler'
import { AGENCY_ALL_DIVISIONS, useAgencyAgents } from '~/composables/useAgencyAgents'
import { useAgencyTranslation } from '~/composables/useAgencyTranslation'
import { useAgencyPreTranslate } from '~/composables/useAgencyPreTranslate'
import { formatAgentSize } from '@shared/agency-agents-group'
import { displayAgentDescription, displayAgentTitle, type AgencyAgentView } from '@shared/agency-agents-names'
import AgencyAgentPreviewModal from '~/components/agency/AgencyAgentPreviewModal.vue'

const {
  groups,
  visibleGroups,
  totalCount,
  filteredCount,
  zhNameCount,
  zhNamesFailed,
  zhNamesLoading,
  translationIndex,
  applyTranslation,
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

/** 卡片主标题：官方中文名 > 本机 AI 预翻译 > 英文原名 */
function agentDisplayName(agent: AgencyAgentView): string {
  return displayAgentTitle(agent)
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
  onTranslated: (contentHash, patch) => applyTranslation(contentHash, patch),
})

/** 清单与官方中文名都就绪后再排队，避免拿英文名白翻一遍官方已收录的 */
const canPreTranslate = computed(() => hasCatalog.value && !zhNamesLoading.value)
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
const preTranslateStopped = preTranslate.stoppedReason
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
  return `本轮已翻译 ${preTranslate.done.value} 条，还有 ${preTranslate.budgetRest.value} 条待续`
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
    cacheMessage.value = '当前版本不支持读取译文缓存'
    return
  }
  try {
    cacheStats.value = await agency.translationStats()
  } catch {
    cacheMessage.value = '读取译文缓存失败'
  }
}

async function pruneTranslationCache(): Promise<void> {
  const agency = window.electronAPI?.agency
  if (!agency?.pruneTranslations) return
  isCacheBusy.value = true
  cacheMessage.value = ''
  try {
    const res = await agency.pruneTranslations()
    if (res.error) cacheMessage.value = res.error
    else cacheMessage.value = `已清理 ${res.removed} 篇过期译文，回收 ${formatAgentSize(res.bytes)}`
    cacheStats.value = await agency.translationStats()
  } catch {
    cacheMessage.value = '清理失败，请稍后重试'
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
    const res = await agency.clearTranslations()
    cacheMessage.value = res.error
      ? res.error
      : `已清除 ${res.removed} 篇译文，释放 ${formatAgentSize(res.bytes)}`
    cacheStats.value = await agency.translationStats()
  } catch {
    cacheMessage.value = '清除失败，请稍后重试'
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
  return `后台翻译 ${preTranslate.done.value}/${preTranslate.total.value}`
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
        <h2 class="agency-page__title">角色库</h2>
        <p class="agency-page__subtitle">
          来自 agency-agents 开源角色提示词库（MIT）· 按需下载，不随安装包分发
        </p>
      </div>
      <div class="agency-page__actions">
        <NButton
          size="small"
          quaternary
          title="译文缓存"
          aria-label="译文缓存"
          @click="openTranslationCache"
        >
          <template #icon><NIcon :component="Trash" /></template>
        </NButton>
        <NButton size="small" :loading="isChecking" :disabled="isRefreshing" @click="checkUpdates">
          <template #icon><NIcon :component="CloudDownload" /></template>
          检查更新
        </NButton>
        <NButton size="small" type="primary" :loading="isRefreshing" @click="refreshCatalog">
          <template #icon><NIcon :component="Refresh" /></template>
          刷新清单
        </NButton>
      </div>
    </header>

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
      <NButton size="tiny" quaternary @click="retryPreTranslate">重试</NButton>
    </NAlert>

    <!-- 预算用完：告诉用户还剩多少，要不要继续花额度由用户决定 -->
    <NAlert
      v-else-if="preTranslateBudgetHint"
      class="agency-page__alert"
      type="info"
      :bordered="false"
    >
      {{ preTranslateBudgetHint }}
      <NButton size="tiny" quaternary @click="continuePreTranslate">继续翻译</NButton>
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
        <div class="batch-report__title">{{ batchFailures.length }} 个角色没能导入</div>
        <ul class="batch-report__list">
          <li v-for="(item, index) in batchFailures.slice(0, MAX_VISIBLE_FAILURES)" :key="index">
            <span class="batch-report__name">{{ item.title }}</span>
            <span class="batch-report__reason">{{ item.reason }}</span>
          </li>
        </ul>
        <div v-if="batchFailures.length > MAX_VISIBLE_FAILURES" class="batch-report__more">
          等 {{ batchFailures.length }} 个
        </div>
      </div>
    </NAlert>

    <div class="agency-page__body">
      <aside class="division-nav" aria-label="部门筛选">
        <div class="division-nav__heading">部门</div>
        <button
          type="button"
          class="division-nav__item"
          :class="{ 'is-active': activeDivision === AGENCY_ALL_DIVISIONS }"
          @click="setActiveDivision(AGENCY_ALL_DIVISIONS)"
        >
          <span class="division-nav__dot is-all" />
          <span class="division-nav__name">全部</span>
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
          <span class="division-nav__dot" :style="{ background: group.color || 'var(--content-tertiary)' }" />
          <span class="division-nav__name">{{ group.labelZh }}</span>
          <span class="division-nav__badge">{{ group.count }}</span>
        </button>
      </aside>

      <section class="agency-page__content">
        <div class="agency-page__toolbar">
          <NInput
            v-model:value="searchText"
            clearable
            placeholder="搜索角色名（中英均可）或路径"
            style="width: 260px"
          >
            <template #prefix><NIcon :component="Search" /></template>
          </NInput>
          <NCheckbox
            :checked="isSelectMode"
            :disabled="isBatchImporting"
            @update:checked="toggleSelectMode"
          >
            批量选择
          </NCheckbox>
          <span class="agency-page__stats">
            <template v-if="batchProgressLabel">{{ batchProgressLabel }}</template>
            <template v-else-if="isFiltering">匹配 {{ filteredCount }} / 共 {{ totalCount }} 个角色</template>
            <template v-else>共 {{ totalCount }} 个角色</template>
          </span>
          <template v-if="isSelectMode">
            <NButton v-if="isFiltering" size="tiny" quaternary :disabled="isBatchImporting" @click="clearFilters">
              清除筛选
            </NButton>
            <NButton
              size="tiny"
              quaternary
              :disabled="isBatchImporting || filteredCount === 0"
              @click="selectAllVisible"
            >
              全选当前（{{ filteredCount }}）
            </NButton>
            <NButton
              size="tiny"
              quaternary
              :disabled="isBatchImporting || selectedCount === 0"
              @click="clearSelection"
            >
              清空
            </NButton>
            <NButton
              size="tiny"
              type="primary"
              :loading="isBatchImporting"
              :disabled="selectedCount === 0"
              @click="runBatchImport"
            >
              导入选中（{{ selectedCount }}）
            </NButton>
          </template>
          <NButton v-else-if="isFiltering" size="tiny" quaternary @click="clearFilters">清除筛选</NButton>
          <span v-else-if="hasCatalog" class="agency-page__zh-hint">
            <template v-if="zhNamesLoading">中文名加载中…</template>
            <NButton
              v-else-if="zhNamesFailed"
              size="tiny"
              quaternary
              @click="loadZhNames"
            >
              中文名表未获取，点此重试
            </NButton>
            <template v-else-if="preTranslateLabel">
              {{ preTranslateLabel }} · 上游中文名 {{ zhNameCount }}/{{ totalCount }}
            </template>
            <template v-else>上游中文名 {{ zhNameCount }}/{{ totalCount }}，其余显示英文名</template>
          </span>
          <label v-if="hasCatalog" class="agency-page__switch">
            <NSwitch v-model:value="preTranslateEnabled" size="small" />
            <span class="agency-page__switch-label">后台翻译</span>
          </label>
        </div>

        <NSpin :show="isLoading">
          <div v-if="!hasCatalog" class="agency-page__empty">
            <NEmpty description="本地还没有角色清单，点「刷新清单」从上游获取部门与角色列表">
              <template #extra>
                <NButton size="small" :loading="isRefreshing" @click="refreshCatalog">刷新清单</NButton>
              </template>
            </NEmpty>
          </div>
          <div v-else-if="visibleGroups.length === 0" class="agency-page__empty">
            <NEmpty description="没有匹配的角色，换个关键词或部门试试" />
          </div>
          <div v-else class="agency-page__groups">
            <section v-for="group in visibleGroups" :key="group.id" class="division-block">
              <div class="division-block__head">
                <span class="division-block__dot" :style="{ background: group.color || 'var(--content-tertiary)' }" />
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
                  :aria-label="isSelectMode ? `选择 ${agentDisplayName(agent)}` : `预览 ${agentDisplayName(agent)}`"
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
                      <span class="ui-card__subtitle" :title="agent.path">
                        {{ agentDisplayName(agent) !== agent.nameFromPath ? agent.nameFromPath : agent.path }}
                      </span>
                    </div>
                  </div>
                  <div v-if="displayAgentDescription(agent)" class="ui-card__body">
                    <div class="ui-card__clamp">{{ displayAgentDescription(agent) }}</div>
                  </div>
                  <div class="ui-card__foot">
                    <span class="ui-card__meta">Markdown 提示词</span>
                    <span class="ui-card__trailing agent-card__trailing">
                      <NTag v-if="isAgentImported(agent)" size="tiny" type="success">已导入</NTag>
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
      :show="isPreviewOpen"
      :agent="previewEntry"
      :draft="previewDraft"
      :loading="isPreviewLoading"
      :error="previewError"
      :importing="isImporting"
      :import-error="importError"
      :already-imported="isPreviewImported"
      :content-zh="contentZh"
      :title-zh="titleZh"
      :description-zh="descriptionZh"
      :translating="isTranslating"
      :translating-title="isTranslatingMeta"
      :translate-progress="progressLabel"
      :translate-error="translateError"
      :translate-failed-chunks="failedChunks"
      :has-translation="hasTranslation"
      @update:show="handlePreviewShow"
      @confirm="confirmImport"
      @retry="retryPreview"
      @translate="handleRetranslate"
    />

    <!-- 译文缓存：看得见占用，删得掉过期；「全部清除」要二次确认 -->
    <NModal
      v-model:show="isCacheOpen"
      preset="card"
      title="译文缓存"
      class="cache-modal"
      style="width: 460px"
    >
      <div class="cache-panel">
        <template v-if="cacheStats">
          <p class="cache-panel__line">
            已缓存 {{ cacheStats.count }} 篇译文，占用 {{ formatAgentSize(cacheStats.bytes) }}
          </p>
          <p v-if="cacheStats.orphanCount" class="cache-panel__hint">
            其中 {{ cacheStats.orphanCount }} 篇对应上游已更新或删除的角色（{{
              formatAgentSize(cacheStats.orphanBytes)
            }}），可以清理。
          </p>
          <p v-else class="cache-panel__hint">没有过期译文。</p>
        </template>
        <p v-else-if="!cacheMessage" class="cache-panel__hint">读取中…</p>
        <p v-if="cacheMessage" class="cache-panel__msg">{{ cacheMessage }}</p>
        <p class="cache-panel__note">
          译文只用于阅读，不写回正文。清除后再次打开对应角色会重新翻译，会再消耗一次模型额度。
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
            清理过期
          </NButton>
          <NPopconfirm @positive-click="clearTranslationCache">
            <template #trigger>
              <NButton size="small" type="error" ghost :disabled="!cacheStats?.count">全部清除</NButton>
            </template>
            清除全部译文？已翻好的角色下次打开要重新翻译。
          </NPopconfirm>
          <NButton size="small" quaternary @click="isCacheOpen = false">关闭</NButton>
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
