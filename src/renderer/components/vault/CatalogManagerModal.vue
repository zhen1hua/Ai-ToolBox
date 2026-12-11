<template>
  <NModal
    v-model:show="visible"
    preset="card"
    title="分类与来源管理"
    style="width: 700px; max-width: 94vw"
  >
    <NTabs v-model:value="activeTab" type="line" animated>
      <NTabPane name="category" tab="分类">
        <div class="catalog-section-title">预置分类</div>
        <div v-for="item in builtinCategories" :key="item.id" class="catalog-row">
          <span class="catalog-row__name">{{ item.name }}</span>
          <NTag size="tiny" :bordered="false" type="info">内置</NTag>
          <NButton size="tiny" quaternary @click="toggleCategory(item)">{{ item.hidden ? '显示' : '隐藏' }}</NButton>
        </div>
        <div class="catalog-section-title catalog-section-title--spaced">自定义分类</div>
        <div v-for="item in customCategories" :key="item.id" class="catalog-row">
          <span class="catalog-row__name">{{ item.name }}</span>
          <NButton size="tiny" quaternary @click="openPrompt('renameCategory', item)">改名</NButton>
          <NButton size="tiny" quaternary @click="toggleCategory(item)">{{ item.hidden ? '显示' : '隐藏' }}</NButton>
          <NPopconfirm @positive-click="removeCategory(item)">
            <template #trigger><NButton size="tiny" quaternary type="error">删除</NButton></template>
            确定删除分类「{{ item.name }}」？该分类下必须没有密钥。
          </NPopconfirm>
        </div>
        <NButton size="small" class="catalog-add" @click="openPrompt('addCategory')">＋ 新建分类</NButton>
      </NTabPane>

      <NTabPane name="source" tab="来源平台">
        <div class="catalog-section-title">预置来源</div>
        <div v-for="item in builtinSources" :key="item.id" class="catalog-row">
          <span class="catalog-row__name">{{ item.name }}</span>
          <NButton v-if="item.url" size="tiny" quaternary class="catalog-row__url" :title="item.url" @click="openLink(item.url)">{{ item.url }}</NButton>
          <NTag size="tiny" :bordered="false" type="info">内置</NTag>
          <NButton size="tiny" quaternary @click="openPrompt('editSource', item)">编辑</NButton>
          <NButton size="tiny" quaternary @click="toggleSource(item)">{{ item.hidden ? '显示' : '隐藏' }}</NButton>
        </div>
        <div class="catalog-section-title catalog-section-title--spaced">自定义来源</div>
        <div v-for="item in customSources" :key="item.id" class="catalog-row">
          <span class="catalog-row__name">{{ item.name }}</span>
          <NButton v-if="item.url" size="tiny" quaternary class="catalog-row__url" :title="item.url" @click="openLink(item.url)">{{ item.url }}</NButton>
          <NButton size="tiny" quaternary @click="openPrompt('editSource', item)">编辑</NButton>
          <NButton size="tiny" quaternary @click="toggleSource(item)">{{ item.hidden ? '显示' : '隐藏' }}</NButton>
          <NPopconfirm @positive-click="removeSource(item)">
            <template #trigger><NButton size="tiny" quaternary type="error">删除</NButton></template>
            确定删除来源「{{ item.name }}」？该来源下必须没有密钥。
          </NPopconfirm>
        </div>
        <NButton size="small" class="catalog-add" @click="openPrompt('addSource')">＋ 新建来源</NButton>
      </NTabPane>
    </NTabs>

    <template #footer>
      <NSpace justify="end"><NButton type="primary" @click="visible = false">完成</NButton></NSpace>
    </template>
  </NModal>
  <VaultTextInputModal
    v-model:show="promptShow"
    :title="promptTitle"
    :fields="promptFields"
    @confirm="handlePrompt"
  />
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { NButton, NModal, NPopconfirm, NTabPane, NTabs, NTag, NSpace, useMessage } from 'naive-ui'
import type { VaultCategory, VaultProbeAuth, VaultSource } from '@shared/types/vault'
import { openExternalUrl } from '~/lib/platform/shell'
import VaultTextInputModal from './VaultTextInputModal.vue'

const AUTH_OPTIONS: { label: string; value: string }[] = [
  { label: '默认（按平台内置规则，通常是 Bearer）', value: '' },
  { label: 'Bearer（Authorization: Bearer 密钥）', value: 'bearer' },
  { label: 'x-api-key 请求头', value: 'x-api-key' },
  { label: '自定义请求头', value: 'header' },
  { label: 'Basic 认证（密钥作用户名）', value: 'basic' },
  { label: '不加认证头（密钥已写在地址里）', value: 'none' }
]

const props = defineProps<{
  show: boolean
  categories: VaultCategory[]
  sources: VaultSource[]
}>()
const emit = defineEmits<{
  'update:show': [value: boolean]
  changed: []
}>()
const message = useMessage()

const visible = computed({
  get: () => props.show,
  set: value => emit('update:show', value)
})
const activeTab = ref<'category' | 'source'>('category')

const builtinCategories = computed(() => props.categories.filter(item => item.builtin))
const customCategories = computed(() => props.categories.filter(item => !item.builtin))
const builtinSources = computed(() => props.sources.filter(item => item.builtin))
const customSources = computed(() => props.sources.filter(item => !item.builtin))

function report(error: unknown) {
  message.error((error as Error).message)
}
function openLink(url: string) {
  void openExternalUrl(url)
}
function changed() {
  emit('changed')
}

interface PromptField {
  key: string
  label: string
  placeholder?: string
  initialValue?: string
  required?: boolean
  type?: 'text' | 'select'
  options?: { label: string; value: string }[]
}
type PromptAction = 'addCategory' | 'renameCategory' | 'addSource' | 'editSource'
const promptShow = ref(false)
const promptTitle = ref('')
const promptFields = ref<PromptField[]>([])
const promptAction = ref<PromptAction>('addCategory')
const promptTargetId = ref('')

function openPrompt(action: PromptAction, item?: VaultCategory | VaultSource) {
  promptAction.value = action
  promptTargetId.value = item?.id ?? ''
  if (action === 'addCategory') {
    promptTitle.value = '新建分类'
    promptFields.value = [{ key: 'name', label: '分类名称', placeholder: '例如 语音合成' }]
  } else if (action === 'renameCategory') {
    promptTitle.value = '修改分类名称'
    promptFields.value = [{ key: 'name', label: '分类名称', initialValue: item?.name }]
  } else if (action === 'addSource') {
    promptTitle.value = '新建来源平台'
    promptFields.value = [
      { key: 'name', label: '来源名称', placeholder: '例如 OpenAI' },
      { key: 'url', label: '密钥申请地址（选填）', placeholder: 'https://...', required: false },
      { key: 'probeUrl', label: '校验接口（选填，{key} 会替换成密钥）', placeholder: 'https://api.example.com/v1/models', required: false },
      { key: 'probeAuth', label: '认证方式', type: 'select', options: AUTH_OPTIONS, initialValue: '', required: false },
      { key: 'probeHeader', label: '自定义请求头名称（仅“自定义请求头”时生效）', placeholder: 'api-key', required: false }
    ]
  } else {
    promptTitle.value = item?.builtin ? '编辑内置来源' : '编辑来源'
    const source = item as VaultSource | undefined
    promptFields.value = [
      { key: 'name', label: '来源名称', initialValue: item?.name },
      { key: 'url', label: '密钥申请地址 / 官网（选填）', placeholder: 'https://...', initialValue: source?.url, required: false },
      {
        key: 'probeUrl',
        label: '校验接口（选填，{key} 会替换成密钥）',
        placeholder: 'https://api.example.com/v1/models',
        initialValue: source?.probeUrl,
        required: false
      },
      {
        key: 'probeAuth',
        label: '认证方式',
        type: 'select',
        options: AUTH_OPTIONS,
        initialValue: source?.probeAuth ?? '',
        required: false
      },
      {
        key: 'probeHeader',
        label: '自定义请求头名称（仅“自定义请求头”时生效）',
        placeholder: 'api-key',
        initialValue: source?.probeHeader,
        required: false
      }
    ]
  }
  promptShow.value = true
}

async function handlePrompt(values: Record<string, string>) {
  const name = values.name?.trim()
  if (!name) return
  const api = window.electronAPI.vault
  try {
    switch (promptAction.value) {
      case 'addCategory':
        await api.addCategory(name)
        message.success('分类已添加')
        break
      case 'renameCategory':
        if (name !== props.categories.find(item => item.id === promptTargetId.value)?.name) {
          await api.updateCategory(promptTargetId.value, { name })
        }
        break
      case 'addSource':
        await api.addSource({
          name,
          url: values.url?.trim(),
          probeUrl: values.probeUrl?.trim(),
          ...(values.probeAuth ? { probeAuth: values.probeAuth as VaultProbeAuth } : {}),
          ...(values.probeHeader?.trim() ? { probeHeader: values.probeHeader.trim() } : {})
        })
        message.success('来源已添加')
        break
      case 'editSource': {
        const source = props.sources.find(item => item.id === promptTargetId.value)
        const nextUrl = values.url?.trim() || undefined
        const nextProbeUrl = values.probeUrl?.trim() || undefined
        // 空字符串表示「清空」，与「不修改（undefined）」区分开
        const nextProbeAuth = (values.probeAuth ?? '') as VaultProbeAuth | ''
        const nextProbeHeader = values.probeHeader?.trim() || undefined
        if (
          name !== source?.name ||
          nextUrl !== source?.url ||
          nextProbeUrl !== source?.probeUrl ||
          nextProbeAuth !== (source?.probeAuth ?? '') ||
          nextProbeHeader !== source?.probeHeader
        ) {
          await api.updateSource(promptTargetId.value, {
            name,
            url: nextUrl,
            probeUrl: nextProbeUrl,
            probeAuth: nextProbeAuth as VaultProbeAuth,
            probeHeader: nextProbeHeader
          })
        }
        break
      }
    }
    changed()
  } catch (error) { report(error) }
}

async function toggleCategory(item: VaultCategory) {
  try {
    await window.electronAPI.vault.updateCategory(item.id, { hidden: !item.hidden })
    changed()
  } catch (error) { report(error) }
}

async function removeCategory(item: VaultCategory) {
  try {
    await window.electronAPI.vault.deleteCategory(item.id)
    message.success('分类已删除')
    changed()
  } catch (error) { report(error) }
}

async function toggleSource(item: VaultSource) {
  try {
    await window.electronAPI.vault.updateSource(item.id, { hidden: !item.hidden })
    changed()
  } catch (error) { report(error) }
}

async function removeSource(item: VaultSource) {
  try {
    await window.electronAPI.vault.deleteSource(item.id)
    message.success('来源已删除')
    changed()
  } catch (error) { report(error) }
}
</script>

<style scoped>
.catalog-section-title { padding: 4px 0 8px; font-size: 12px; font-weight: 600; color: var(--content-tertiary); }
.catalog-section-title--spaced { margin-top: 14px; }
.catalog-row { display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 4px 8px; border-bottom: 1px solid var(--border-subtle); font-size: 13px; }
.catalog-row__name { flex: none; min-width: 120px; color: var(--content-primary); }
.catalog-row__url { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: var(--content-tertiary); }
.catalog-add { margin-top: 12px; }
</style>
