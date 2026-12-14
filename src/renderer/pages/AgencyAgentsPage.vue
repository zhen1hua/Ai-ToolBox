<script setup lang="ts">
import { onMounted } from 'vue'
import { NAlert, NButton, NEmpty, NIcon, NInput, NSpin, NTag } from 'naive-ui'
import { CloudDownload, Refresh, Search } from '@vicons/tabler'
import { AGENCY_ALL_DIVISIONS, useAgencyAgents } from '~/composables/useAgencyAgents'
import { useAgencyTranslation } from '~/composables/useAgencyTranslation'
import { formatAgentSize } from '@shared/agency-agents-group'
import type { AgencyAgentView } from '@shared/agency-agents-names'
import AgencyAgentPreviewModal from '~/components/agency/AgencyAgentPreviewModal.vue'

const {
  groups,
  visibleGroups,
  totalCount,
  filteredCount,
  zhNameCount,
  zhNamesFailed,
  zhNamesLoading,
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
} = useAgencyAgents()

onMounted(() => {
  void loadCatalog()
  // 已导入标记读不到时只是没有标记，不影响浏览
  void loadImported()
})

/** 卡片主标题：上游有中文名就用中文，否则保留英文名 */
function agentDisplayName(agent: AgencyAgentView): string {
  return agent.nameZh || agent.nameFromPath
}

// 译文只读派生：与入库流程完全分开，切换角色或关闭弹窗都要作废在途结果
const {
  contentZh,
  isTranslating,
  progressLabel,
  translateError,
  failedChunks,
  hasTranslation,
  translate,
  reset: resetTranslation,
} = useAgencyTranslation()

function handleOpenPreview(agent: AgencyAgentView): void {
  resetTranslation()
  void openPreview(agent)
}

function handleTranslate(): void {
  void translate(previewDraft.value)
}

/** 弹窗关闭（取消 / Esc / 遮罩）统一走 closePreview，顺带作废在途下载与翻译 */
function handlePreviewShow(value: boolean): void {
  if (!value) {
    resetTranslation()
    closePreview()
  }
}

function retryPreview(): void {
  if (previewEntry.value) void openPreview(previewEntry.value)
}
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
          <span class="agency-page__stats">
            <template v-if="isFiltering">匹配 {{ filteredCount }} / 共 {{ totalCount }} 个角色</template>
            <template v-else>共 {{ totalCount }} 个角色</template>
          </span>
          <NButton v-if="isFiltering" size="tiny" quaternary @click="clearFilters">清除筛选</NButton>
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
            <template v-else>上游中文名 {{ zhNameCount }}/{{ totalCount }}，其余显示英文名</template>
          </span>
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
                  role="button"
                  tabindex="0"
                  :aria-label="`预览 ${agentDisplayName(agent)}`"
                  @click="handleOpenPreview(agent)"
                  @keydown.enter.prevent="handleOpenPreview(agent)"
                >
                  <div class="ui-card__head">
                    <div class="ui-card__titles">
                      <span class="ui-card__title" :title="agentDisplayName(agent)">{{ agentDisplayName(agent) }}</span>
                      <span class="ui-card__subtitle" :title="agent.path">
                        {{ agent.nameZh ? agent.nameFromPath : agent.path }}
                      </span>
                    </div>
                  </div>
                  <div v-if="agent.descriptionZh" class="ui-card__body">
                    <div class="ui-card__clamp">{{ agent.descriptionZh }}</div>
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
      :translating="isTranslating"
      :translate-progress="progressLabel"
      :translate-error="translateError"
      :translate-failed-chunks="failedChunks"
      :has-translation="hasTranslation"
      @update:show="handlePreviewShow"
      @confirm="confirmImport"
      @retry="retryPreview"
      @translate="handleTranslate"
    />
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

/* 「已导入」标签与体积同处卡片右下角，标签不参与省略 */
.agent-card__trailing {
  display: flex;
  align-items: center;
  gap: 6px;
}
</style>
