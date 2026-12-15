<!--
  角色正文的本地修改记录

  只读展示 + 一个「恢复此版本」的动作。恢复的语义与提示词历史一致：
  把那一版的内容存成一个新版本，而不是把历史删回去 —— 所以这里不需要删除按钮，
  也没有「回滚」这种会让人担心记录丢失的说法。
-->
<template>
  <NModal
    :show="show"
    preset="card"
    class="override-history"
    style="width: 840px; max-width: 94vw"
    @update:show="(value: boolean) => emit('update:show', value)"
  >
    <template #header>
      <div class="override-history__head">
        <span class="override-history__title">{{ t('agency.override.historyTitle') }}</span>
        <span v-if="agentTitle" class="override-history__agent" :title="agentTitle">{{ agentTitle }}</span>
      </div>
    </template>

    <NAlert v-if="error" class="override-history__alert" type="error" :bordered="false">
      {{ error }}
    </NAlert>

    <div v-if="versions.length" class="override-history__body">
      <NScrollbar class="override-history__list">
        <div class="override-history__items">
          <button
            v-for="item in versions"
            :key="item.version"
            type="button"
            class="override-version"
            :class="{ 'is-active': item.version === selectedVersion }"
            @click="selectedVersion = item.version"
          >
            <span class="override-version__title">
              v{{ item.version }}<template v-if="item.version === latestVersion"> · {{ t('agency.override.current') }}</template>
            </span>
            <span class="override-version__meta">{{ itemMeta(item) }}</span>
          </button>
        </div>
      </NScrollbar>
      <div class="override-history__preview">
        <div class="override-history__preview-head">
          <span class="ui-help">{{ t('agency.override.previewHint') }}</span>
          <span class="ui-help">{{ selected ? formatTime(selected.createdAt) : '' }}</span>
        </div>
        <pre class="override-history__content ui-mono">{{ selected?.content || '' }}</pre>
      </div>
    </div>
    <div v-else class="override-history__empty">{{ t('agency.override.historyEmpty') }}</div>

    <template #footer>
      <div class="override-history__foot">
        <span class="ui-help">{{ t('agency.override.historyHint') }}</span>
        <div class="override-history__actions">
          <NPopconfirm @positive-click="restore">
            <template #trigger>
              <NButton size="small" :disabled="!canRestore" :loading="restoring">
                {{ t('agency.override.restore') }}
              </NButton>
            </template>
            {{ t('agency.override.restoreConfirm', { version: selectedVersion }) }}
          </NPopconfirm>
          <NButton size="small" type="primary" quaternary @click="emit('update:show', false)">
            {{ t('common.close') }}
          </NButton>
        </div>
      </div>
    </template>
  </NModal>
</template>

<script setup lang="ts">
/**
 * 修改记录弹窗（本地副本的版本历史）
 *
 * 数据由页面从 `agency:readOverride` 拿到的整条记录传进来，这里不发请求：
 * 恢复动作只 emit 一个版本号，写盘与刷新索引都由上层做，避免两处各写一份状态。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NAlert, NButton, NModal, NPopconfirm, NScrollbar } from 'naive-ui'
import type { AgencyOverrideRecord, AgencyOverrideVersion } from '@shared/agency-agents-override'
import { formatFriendlyDate } from '~/lib/utils/date'
import { localizeHistoryDescription } from '~/lib/utils/prompt-history-display'

const props = withDefaults(defineProps<{
  show: boolean
  /** 整条副本记录；没有副本时为 null */
  record?: AgencyOverrideRecord | null
  /** 角色标题，只用于弹窗头部对照 */
  agentTitle?: string
  restoring?: boolean
  error?: string
}>(), {
  record: null,
  agentTitle: '',
  restoring: false,
  error: '',
})

const emit = defineEmits<{
  'update:show': [value: boolean]
  restore: [version: number]
}>()

const { t, locale } = useI18n()

const versions = computed<AgencyOverrideVersion[]>(() => props.record?.history ?? [])
const latestVersion = computed(() => versions.value[0]?.version ?? 0)

const selectedVersion = ref(0)
const selected = computed(() => versions.value.find((item) => item.version === selectedVersion.value) ?? null)

// 打开或记录变化时回到最新一版：刚保存完点进来，看的应该是自己刚写的那版
watch(
  () => [props.show, latestVersion.value] as const,
  ([show]) => { if (show) selectedVersion.value = latestVersion.value },
  { immediate: true }
)

// 自动写入的说明（「编辑更新」「恢复自 vN」）按当前语言显示，用户自己写的原样返回
const describe = (item: AgencyOverrideVersion) => localizeHistoryDescription(item.changeDescription, t)

const formatTime = (value: string) => (value ? formatFriendlyDate(value, locale.value, { withTime: true }) : '')

const itemMeta = (item: AgencyOverrideVersion) => [describe(item), formatTime(item.createdAt)]
  .filter(Boolean)
  .join(' · ')

/** 最新一版就是当前内容，恢复它等于什么都没做 */
const canRestore = computed(() => (
  !props.restoring && selectedVersion.value > 0 && selectedVersion.value !== latestVersion.value
))

const restore = () => {
  if (!canRestore.value) return
  emit('restore', selectedVersion.value)
}
</script>

<style scoped lang="scss">
.override-history__head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
}

.override-history__title {
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
  color: var(--content-primary);
}

.override-history__agent {
  overflow: hidden;
  font-size: var(--font-size-xs);
  color: var(--content-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.override-history__alert {
  margin-bottom: 10px;
}

/* 左列表右正文：版本列表固定宽度，正文吃满剩余空间 */
.override-history__body {
  display: flex;
  gap: var(--spacing-md);
  height: 420px;
}

.override-history__list {
  flex: none;
  width: 240px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-control);
  background: var(--surface-secondary);
}

.override-history__items {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 6px;
}

.override-version {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  min-width: 0;
  padding: 8px 10px;
  border: 0;
  border-radius: var(--radius-small);
  background: transparent;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.override-version:hover {
  background: var(--surface-tertiary);
}

.override-version.is-active {
  background: var(--accent-soft);
  color: var(--accent-soft-text);
}

.override-version:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.override-version__title {
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
}

.override-version__meta {
  overflow: hidden;
  font-size: var(--font-size-xs);
  color: var(--content-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.override-history__preview {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.override-history__preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

/* 与预览弹窗一致：逐字展示，保留换行与缩进 */
.override-history__content {
  flex: 1;
  min-height: 0;
  margin: 0;
  padding: 12px 14px;
  overflow: auto;
  border-radius: var(--radius-control);
  background: var(--surface-secondary);
  font-size: var(--font-size-sm);
  line-height: var(--line-height-normal);
  color: var(--content-secondary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.override-history__empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 240px;
  font-size: var(--font-size-sm);
  color: var(--content-tertiary);
}

.override-history__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.override-history__actions {
  display: flex;
  flex: none;
  gap: 8px;
}
</style>
