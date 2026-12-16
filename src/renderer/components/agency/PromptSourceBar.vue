<script setup lang="ts">
/**
 * 角色库顶部的来源切换/管理条
 *
 * 只展示已启用的来源供切换；完整管理（启停、刷新、清缓存、自定义源）
 * 收在「管理来源」弹窗里。所有操作按 sourceId 隔离。
 */
import { computed, onMounted, ref } from 'vue'
import { NAlert, NButton, NInput, NModal, NSpin, NSwitch, NTag } from 'naive-ui'
import { Refresh, Settings, Trash, Plus } from '@vicons/tabler'
import { usePromptSources } from '~/composables/usePromptSources'

const emit = defineEmits<{
  /** 当前活动来源切换/刷新/清空后通知父组件重新加载清单；带来源 id 便于直接用会话缓存 */
  changed: [sourceId?: string]
}>()

const sourcesApi = usePromptSources()
const manageOpen = ref(false)
const feedback = ref('')
const newSource = ref({ id: '', name: '', repo: '', pathPrefix: 'prompts' })
const adding = ref(false)

const enabledSources = computed(() => sourcesApi.sources.value.filter((s) => s.enabled))
const activeName = computed(
  () => sourcesApi.sources.value.find((s) => s.id === sourcesApi.activeId.value)?.name ?? 'Agency Agents'
)

onMounted(() => { void sourcesApi.load() })

function countOf(id: string): number {
  return sourcesApi.statusOf(id)?.count ?? 0
}

function errorOf(id: string): string {
  return sourcesApi.statusOf(id)?.error ?? ''
}

async function switchSource(id: string) {
  if (id === sourcesApi.activeId.value) return
  const result = await sourcesApi.switchTo(id)
  feedback.value = result.ok ? '' : (result.error ?? '切换失败')
  if (result.ok) emit('changed', id)
}

async function toggle(id: string, enabled: boolean) {
  const result = await sourcesApi.setEnabled(id, enabled)
  if (!result.ok) feedback.value = result.error ?? '操作失败'
}

async function refreshSource(id: string) {
  const result = await sourcesApi.refresh(id)
  feedback.value = result.ok
    ? `已刷新，${result.count ?? 0} 条`
    : (result.error ?? '刷新失败')
  if (result.ok && id === sourcesApi.activeId.value) emit('changed', id)
}

async function clearCache(id: string) {
  const result = await sourcesApi.clearCache(id)
  feedback.value = result.ok ? '缓存已清空' : (result.error ?? '清空失败')
  if (result.ok && id === sourcesApi.activeId.value) emit('changed', id)
}

async function removeSource(id: string) {
  const result = await sourcesApi.remove(id)
  feedback.value = result.ok ? '来源已删除' : (result.error ?? '删除失败')
}

async function addSource() {
  const payload = {
    id: newSource.value.id.trim().toLowerCase(),
    name: newSource.value.name.trim(),
    repo: newSource.value.repo.trim(),
    pathPrefix: newSource.value.pathPrefix.trim(),
    kind: 'custom-tree',
  }
  adding.value = true
  const result = await sourcesApi.add(payload)
  adding.value = false
  if (result.ok) {
    newSource.value = { id: '', name: '', repo: '', pathPrefix: 'prompts' }
    feedback.value = ''
  } else {
    feedback.value = result.error ?? '添加失败'
  }
}
</script>

<template>
  <div class="source-bar">
    <div class="source-bar__switch">
      <span class="source-bar__label">来源</span>
      <NButton
        v-for="source in enabledSources"
        :key="source.id"
        size="tiny"
        :secondary="source.id !== sourcesApi.activeId.value"
        :type="source.id === sourcesApi.activeId.value ? 'primary' : 'default'"
        @click="switchSource(source.id)"
      >
        {{ source.name }}
        <template #icon>
          <NSpin v-if="sourcesApi.busyId.value === source.id" :size="12" />
        </template>
      </NButton>
      <NButton size="tiny" quaternary title="管理来源" @click="manageOpen = true">
        <template #icon><Settings /></template>
      </NButton>
    </div>

    <span class="source-bar__current">{{ activeName }} · {{ countOf(sourcesApi.activeId.value) }} 条</span>

    <NAlert v-if="feedback" type="warning" :bordered="false" closable class="source-bar__feedback" @close="feedback = ''">
      {{ feedback }}
    </NAlert>

    <NModal v-model:show="manageOpen" preset="card" title="提示词来源管理" style="width: 720px; max-width: 92vw">
      <NAlert v-if="sourcesApi.error.value" type="error" :bordered="false">
        {{ sourcesApi.error.value }}
      </NAlert>

      <div v-for="source in sourcesApi.sources.value" :key="source.id" class="source-row">
        <div class="source-row__main">
          <div class="source-row__title">
            {{ source.name }}
            <NTag v-if="source.builtin" size="tiny" round>内置</NTag>
            <NTag v-if="source.id === sourcesApi.activeId.value" size="tiny" round type="success">当前</NTag>
          </div>
          <div class="source-row__desc">{{ source.description }}</div>
          <div class="source-row__repo">{{ source.repo }}</div>
          <div v-if="errorOf(source.id)" class="source-row__error">最近错误：{{ errorOf(source.id) }}</div>
        </div>
        <div class="source-row__actions">
          <NSwitch
            :value="source.enabled"
            size="small"
            @update:value="(v: boolean) => toggle(source.id, v)"
          />
          <NButton size="tiny" secondary :disabled="!source.enabled" @click="refreshSource(source.id)">
            <template #icon><Refresh /></template>
            刷新
          </NButton>
          <NButton size="tiny" quaternary @click="clearCache(source.id)">清缓存</NButton>
          <NButton v-if="!source.builtin" size="tiny" quaternary type="error" @click="removeSource(source.id)">
            <template #icon><Trash /></template>
          </NButton>
        </div>
      </div>

      <div class="source-add">
        <div class="source-add__title">添加自定义来源（GitHub 仓库，两级目录结构）</div>
        <div class="source-add__fields">
          <NInput v-model:value="newSource.id" size="small" placeholder="id，如 my-prompts" />
          <NInput v-model:value="newSource.name" size="small" placeholder="显示名" />
          <NInput v-model:value="newSource.repo" size="small" placeholder="owner/repo" />
          <NInput v-model:value="newSource.pathPrefix" size="small" placeholder="目录前缀，如 prompts" />
          <NButton size="small" type="primary" :loading="adding" @click="addSource">
            <template #icon><Plus /></template>
            添加
          </NButton>
        </div>
      </div>
    </NModal>
  </div>
</template>

<style scoped>
.source-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  padding: 8px 0;
}
.source-bar__switch { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.source-bar__label { font-size: 12px; opacity: 0.7; }
.source-bar__current { font-size: 12px; opacity: 0.7; }
.source-bar__feedback { flex-basis: 100%; }
.source-row {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
  border-bottom: 1px solid var(--n-border-color, rgba(128, 128, 128, 0.2));
}
.source-row__title { display: flex; align-items: center; gap: 8px; font-weight: 600; }
.source-row__desc { font-size: 12px; opacity: 0.8; margin-top: 2px; }
.source-row__repo { font-size: 11px; opacity: 0.6; margin-top: 2px; }
.source-row__error { font-size: 11px; color: #e88080; margin-top: 2px; }
.source-row__actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.source-add { margin-top: 16px; }
.source-add__title { font-weight: 600; margin-bottom: 8px; }
.source-add__fields { display: flex; gap: 8px; flex-wrap: wrap; }
.source-add__fields > :deep(*) { flex: 1 1 140px; }
.source-add__fields > :deep(:last-child) { flex: 0 0 auto; }
</style>
