<template>
  <div class="card-grid-wrap">
    <div v-if="!prompts.length" class="card-grid__empty">
      <UiEmptyState :title="t('promptLibrary.noResults')" :description="scopeHint || t('promptBrowse.noResultsHint')">
        <template #icon><NIcon :size="18"><Search /></NIcon></template>
        <!-- 只看「最近 / 收藏」时搜不到，给一个到全部里找的入口，免得以为提示词不见了 -->
        <template v-if="scopeHint" #actions>
          <NButton @click="filters.scope = 'all'">{{ t('promptBrowse.searchAll') }}</NButton>
        </template>
      </UiEmptyState>
    </div>
    <div v-else class="card-grid">
      <article v-for="prompt in visible" :key="prompt.id" class="ui-card ui-card--interactive prompt-card" tabindex="0" role="button"
        :aria-label="prompt.title" @click="emit('open', prompt)" @keydown.enter.prevent="emit('open', prompt)">
        <div class="ui-card__head prompt-card__head">
          <div class="ui-card__titles prompt-card__titles">
            <span class="ui-card__title">{{ prompt.title }}</span>
            <span v-if="prompt.description" class="ui-card__subtitle">{{ prompt.description }}</span>
          </div>
          <NIcon v-if="prompt.isFavorite" :size="14" class="prompt-card__star" :aria-label="t('promptLibrary.favorited')"><Star /></NIcon>
          <!-- 编辑不藏在「更多」里：卡片模式也要有看得见的编辑入口 -->
          <NTooltip :show-arrow="false">
            <template #trigger>
              <NButton quaternary size="tiny" class="prompt-card__edit"
                :aria-label="t('promptBrowse.edit')" @click.stop="emit('action', 'edit', prompt)">
                <template #icon><NIcon :size="14"><Edit /></NIcon></template>
              </NButton>
            </template>
            {{ t('promptBrowse.edit') }}
          </NTooltip>
          <NDropdown trigger="click" placement="bottom-end" :options="menu(prompt, Boolean(shortcuts[prompt.uuid]))"
            @select="key => emit('action', key as PromptMenuAction, prompt)">
            <NButton quaternary size="tiny" class="ui-card__hover-action prompt-card__more" :aria-label="t('promptBrowse.actionsFor', { title: prompt.title })"
              @click.stop>
              <template #icon><NIcon :size="14"><Dots /></NIcon></template>
            </NButton>
          </NDropdown>
        </div>
        <div class="ui-card__body prompt-card__snippet"><PromptSnippet :content="prompt.content" /></div>
        <div class="ui-card__foot prompt-card__foot">
          <span class="ui-card__meta prompt-card__taxonomy">
            <span class="ui-tag prompt-card__category" :title="categoryName(prompt)">
              <UiCategoryDot :color="category(prompt)?.color" /><span class="ui-tag__text">{{ categoryName(prompt) }}</span>
            </span>
            <UiKbd v-if="shortcuts[prompt.uuid]">{{ shortcuts[prompt.uuid] }}</UiKbd>
          </span>
          <span class="ui-card__trailing prompt-card__uses">{{ t('promptPage.usedTimes', { count: prompt.useCount || 0 }) }}</span>
        </div>
      </article>
    </div>
    <div v-if="visible.length < prompts.length" class="card-grid__more">
      <NButton quaternary size="small" @click="limit += PAGE_SIZE">{{ t('promptBrowse.loadMore') }}</NButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NDropdown, NIcon, NTooltip } from 'naive-ui'
import { Dots, Edit, Search, Star } from '@vicons/tabler'
import type { Category, PromptWithRelations } from '@shared/types/database'
import UiCategoryDot from '@/components/ui/UiCategoryDot.vue'
import UiEmptyState from '@/components/ui/UiEmptyState.vue'
import UiKbd from '@/components/ui/UiKbd.vue'
import { usePromptLibraryFilters } from '@/composables/prompt/usePromptLibraryFilters'
import { usePromptMenu, type PromptMenuAction } from '@/composables/prompt/usePromptMenu'
import PromptSnippet from './PromptSnippet.vue'

const PAGE_SIZE = 60

const props = defineProps<{
  prompts: PromptWithRelations[]
  categories: Category[]
  /** 提示词 uuid → 显示用的快捷键 */
  shortcuts: Record<string, string>
  canSetShortcut: boolean
}>()

const emit = defineEmits<{
  open: [prompt: PromptWithRelations]
  action: [action: PromptMenuAction, prompt: PromptWithRelations]
}>()

const { t } = useI18n()
const { filters } = usePromptLibraryFilters()
const menu = usePromptMenu(props.canSetShortcut, () => props.categories)
const limit = ref(PAGE_SIZE)
const visible = computed(() => props.prompts.slice(0, limit.value))
const categoryById = computed(() => new Map(props.categories.map(item => [item.id, item])))
const category = (prompt: PromptWithRelations) => (prompt.categoryId ? categoryById.value.get(prompt.categoryId) : undefined)
const categoryName = (prompt: PromptWithRelations) => category(prompt)?.name || t('promptLibrary.uncategorized')

const scopeHint = computed(() => (filters.scope === 'all' ? '' : t('promptBrowse.noResultsInScope', {
  scope: t(filters.scope === 'recent' ? 'promptLibrary.scopeRecent' : 'promptLibrary.scopeFavorites'),
})))

// 只在搜索、范围、分类、标签或排序变了时收回到第一页；删除、移动一张卡片时保留已经加载的数量，看的位置不会跳走
watch(() => JSON.stringify([filters.query, filters.scope, filters.categoryId, filters.tags, filters.sortBy, filters.sortOrder]), () => {
  limit.value = PAGE_SIZE
})
</script>

<style scoped>
.card-grid-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 20px var(--page-padding-list);
}

.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(280px, 100%), 1fr));
  gap: 16px;
}

.card-grid__empty {
  display: flex;
  justify-content: center;
  padding-top: 60px;
}

.card-grid__more {
  display: flex;
  justify-content: center;
  padding-top: 16px;
}

/* 外壳（圆角 / 边框 / 底色 / 阴影 / 悬停抬起）统一在全局 .ui-card，见 assets/scss/design-system.scss，
   这里只留提示词卡片自己的细节。 */
.prompt-card {
  min-width: 0;
}

.prompt-card__head {
  align-items: flex-start;
}

.prompt-card__star {
  flex: none;
  margin-top: 3px;
  color: var(--accent-favorite);
}

.prompt-card__star :deep(svg) {
  fill: currentColor;
}

.prompt-card__more {
  width: 22px;
  margin: -2px -6px 0 0;
  padding: 0;
}

/* 编辑按钮常显（不跟随悬停），颜色压到次要层级，鼠标移上去才提亮 */
.prompt-card__edit {
  flex: none;
  width: 22px;
  margin: -2px -2px 0 0;
  padding: 0;
  color: var(--content-tertiary);
}

.prompt-card__edit:hover {
  color: var(--accent-soft-text);
}

.prompt-card__snippet {
  padding: 8px 10px;
}

.prompt-card__foot {
  justify-content: space-between;
}

/* 分类名太长时在这里省略，「使用 N 次」始终完整显示 */
.prompt-card__taxonomy {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.prompt-card__uses {
  flex: none;
}
</style>
