<template>
  <div class="model-nav">
    <div class="model-nav__search">
      <NInput v-model:value="search" size="tiny" :placeholder="t('aiConfig.workspace.searchPlaceholder')" clearable>
        <template #prefix><NIcon :size="13"><Search /></NIcon></template>
      </NInput>
    </div>

    <!-- 第二级：全部 / 在线 / 本地 / 自定义 -->
    <div v-for="bucket in buckets" :key="bucket.key" class="model-nav__bucket">
      <button type="button" class="model-nav__bucket-head" :class="{ 'is-active': filter === bucket.key }"
        :aria-expanded="openBucket === bucket.key" @click="pickBucket(bucket.key)">
        <NIcon :size="12" class="model-nav__chevron" :class="{ 'is-open': openBucket === bucket.key }">
          <ChevronRight />
        </NIcon>
        <span class="model-nav__bucket-label">{{ bucket.label }}</span>
        <span class="model-nav__count">{{ bucket.count }}</span>
      </button>

      <!-- 第三级：按 在线服务 / 本地服务 / 自定义服务 分组，模型名上带开关 -->
      <div v-if="openBucket === bucket.key" class="model-nav__groups">
        <div v-for="group in bucket.groups" :key="group.key">
          <template v-if="group.models.length">
            <span class="model-nav__group-label">{{ group.label }}</span>
            <div v-for="item in group.models" :key="item.config.id" class="model-nav__model" role="option"
              tabindex="0" :class="{ 'is-active': item.config.id === selectedId }"
              :aria-selected="item.config.id === selectedId" @click="emit('select', item.config)"
              @keydown.enter.prevent="emit('select', item.config)">
              <NIcon :size="14" class="model-nav__icon"><component :is="item.icon" /></NIcon>
              <span class="model-nav__name" :class="{ 'is-off': !item.config.enabled }" :title="item.config.name">
                {{ item.config.name }}
              </span>
              <NSwitch class="model-nav__switch" size="small" :value="item.config.enabled"
                :loading="togglingId === item.config.id"
                :aria-label="t('models.toggleAria', { name: item.config.name })" @click.stop
                @update:value="(value: boolean) => item.config.id != null && emit('toggle', item.config, value)" />
            </div>
          </template>
        </div>
        <div v-if="!bucket.count" class="model-nav__empty">
          {{ search.trim() ? t('aiConfig.workspace.noMatchingConfigs') : t('models.emptyTitle') }}
        </div>
      </div>
    </div>

    <button type="button" class="model-nav__add" @click="emit('create')">
      <NIcon :size="13"><Plus /></NIcon>
      {{ t('aiConfig.addConfig') }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NIcon, NInput, NSwitch } from 'naive-ui'
import { ChevronRight, Plus, Search } from '@vicons/tabler'
import type { AIConfig } from '@shared/types/ai'
import { useAIProviderChoices, type ProviderGroupKey } from '@/composables/ai/useAIProviderChoices'
import type { ConfigFilter } from '@/composables/ai/useAIConfigWorkspace'

const props = defineProps<{
  configs: AIConfig[]
  selectedId: number | null
  filter: ConfigFilter
  search: string
  togglingId?: number | null
}>()

const emit = defineEmits<{
  select: [config: AIConfig]
  toggle: [config: AIConfig, enabled: boolean]
  'update:filter': [value: ConfigFilter]
  'update:search': [value: string]
  create: []
}>()

const { t } = useI18n()
const { getConfigGroup, getConfigIcon } = useAIProviderChoices()

const search = computed({
  get: () => props.search,
  set: (value: string) => emit('update:search', value),
})

/** 同一时刻只展开一个筛选桶，导航不会长到失控 */
const openBucket = ref<ConfigFilter>(props.filter === 'all' ? 'all' : props.filter)
watch(() => props.filter, (value) => { openBucket.value = value })

const pickBucket = (key: ConfigFilter) => {
  if (openBucket.value === key && props.filter === key) {
    openBucket.value = '' as ConfigFilter
    return
  }
  openBucket.value = key
  emit('update:filter', key)
}

const GROUP_LABELS = computed<Record<ProviderGroupKey, string>>(() => ({
  online: t('aiConfig.onlineServices'),
  local: t('aiConfig.localServices'),
  custom: t('aiConfig.workspace.customServices'),
}))

const BUCKET_LABELS = computed<Record<ConfigFilter, string>>(() => ({
  all: t('models.filterAll'),
  online: t('models.filterOnline'),
  local: t('models.filterLocal'),
  custom: t('models.filterCustom'),
}))

/** 关键词过滤：名称、服务商、地址、模型列表都能命中 */
const matched = computed(() => {
  const q = props.search.trim().toLocaleLowerCase()
  if (!q) return props.configs
  return props.configs.filter((config) => (
    `${config.name} ${config.baseURL} ${(config.models || []).join(' ')}`.toLocaleLowerCase().includes(q)
  ))
})

const grouped = computed(() => {
  const byGroup: Record<ProviderGroupKey, Array<{ config: AIConfig; icon: ReturnType<typeof getConfigIcon> }>> = {
    online: [], local: [], custom: [],
  }
  for (const config of matched.value) {
    byGroup[getConfigGroup(config)].push({ config, icon: getConfigIcon(config) })
  }
  return byGroup
})

const buckets = computed(() => {
  const all = grouped.value
  const make = (key: ConfigFilter, groupKeys: ProviderGroupKey[]) => {
    const groups = groupKeys.map(groupKey => ({
      key: groupKey,
      label: GROUP_LABELS.value[groupKey],
      models: all[groupKey],
    }))
    return {
      key,
      label: BUCKET_LABELS.value[key],
      count: groups.reduce((sum, group) => sum + group.models.length, 0),
      groups,
    }
  }
  return [
    make('all', ['online', 'local', 'custom']),
    make('online', ['online']),
    make('local', ['local']),
    make('custom', ['custom']),
  ]
})
</script>

<style scoped>
.model-nav {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 6px 6px 10px 18px;
}

.model-nav__search {
  padding: 0 4px 6px 0;
}

.model-nav__bucket-head {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  height: 28px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--content-secondary);
  font: inherit;
  font-size: var(--font-size-sm);
  text-align: left;
  cursor: pointer;
}

.model-nav__bucket-head:hover {
  background: var(--surface-tertiary);
}

.model-nav__bucket-head.is-active {
  color: var(--content-primary);
  font-weight: var(--font-weight-medium);
}

.model-nav__chevron {
  flex: none;
  color: var(--content-tertiary);
  transition: transform 0.15s ease;
}

.model-nav__chevron.is-open {
  transform: rotate(90deg);
}

.model-nav__bucket-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-nav__count {
  flex: none;
  color: var(--content-tertiary);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-normal);
}

.model-nav__groups {
  padding: 2px 0 6px 10px;
}

.model-nav__group-label {
  display: block;
  padding: 6px 6px 2px;
  color: var(--content-tertiary);
  font-size: 11px;
  letter-spacing: 0.02em;
}

.model-nav__model {
  position: relative;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 30px 0 6px;
  border-radius: var(--radius-control);
  color: var(--content-primary);
  font-size: var(--font-size-sm);
  cursor: pointer;
}

.model-nav__model:hover {
  background: var(--surface-tertiary);
}

.model-nav__model:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.model-nav__model.is-active {
  background: var(--accent-soft);
  color: var(--accent-soft-text);
}

.model-nav__icon {
  flex: none;
  color: var(--content-tertiary);
}

.model-nav__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-nav__name.is-off {
  color: var(--content-tertiary);
}

.model-nav__switch {
  position: absolute;
  top: 50%;
  right: 4px;
  transform: translateY(-50%) scale(0.85);
  transform-origin: right center;
}

.model-nav__empty {
  padding: 8px 6px;
  color: var(--content-tertiary);
  font-size: var(--font-size-xs);
}

.model-nav__add {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  margin-top: 4px;
  padding: 0 6px;
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--accent-primary);
  font: inherit;
  font-size: var(--font-size-sm);
  cursor: pointer;
}

.model-nav__add:hover {
  background: var(--surface-tertiary);
}
</style>
