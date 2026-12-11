<template>
  <NModal
    v-model:show="visible"
    preset="card"
    :title="isEdit ? '编辑密钥' : '新增密钥'"
    style="width: 560px; max-width: 92vw"
    :mask-closable="false"
  >
    <NAlert v-if="isEdit" type="info" :bordered="false" style="margin-bottom: 14px">
      名称可以随时修改；密钥值留空表示保持原值不变。
    </NAlert>

    <div class="vault-form-row">
      <label class="vault-form-label">分类 <span>*</span></label>
      <NSelect v-model:value="form.categoryId" :options="categoryOptions" placeholder="选择分类" />
    </div>
    <div class="vault-form-row">
      <label class="vault-form-label">来源平台 <span>*</span></label>
      <NSelect v-model:value="form.sourceId" :options="sourceOptions" placeholder="选择来源平台" filterable />
      <div class="vault-form-hint">
        没找到平台？
        <NButton size="tiny" quaternary type="primary" @click="openPrompt('source')">＋ 新建来源</NButton>
        <NButton size="tiny" quaternary type="primary" @click="openPrompt('category')">＋ 新建分类</NButton>
      </div>
    </div>
    <div class="vault-form-row">
      <label class="vault-form-label">密钥名称 <span>*</span></label>
      <NInput v-model:value="form.name" placeholder="例如 OPENAI_API_KEY" :maxlength="64" />
    </div>
    <div class="vault-form-row">
      <label class="vault-form-label">密钥值 <span v-if="!isEdit">*</span></label>
      <NInput
        v-model:value="form.value"
        type="password"
        show-password-on="click"
        :placeholder="isEdit ? '留空则不修改密钥值' : '粘贴平台只展示一次的密钥'"
      />
    </div>
    <div class="vault-form-row">
      <label class="vault-form-label">备注</label>
      <NInput v-model:value="form.note" type="textarea" :rows="2" placeholder="用途、账号、获取地址等（请勿粘贴密钥本身）" />
    </div>

    <template #footer>
      <NSpace justify="end">
        <NButton @click="visible = false">取消</NButton>
        <NButton type="primary" :loading="saving" @click="save">保存</NButton>
      </NSpace>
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
import { computed, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NModal, NSelect, NSpace, useMessage } from 'naive-ui'
import type { VaultCategory, VaultSecret, VaultSource } from '@shared/types/vault'
import { isValidSecretName, sanitizeSecretName } from '@shared/types/vault'
import VaultTextInputModal from './VaultTextInputModal.vue'

const props = defineProps<{
  show: boolean
  categories: VaultCategory[]
  sources: VaultSource[]
  secret?: VaultSecret | null
  defaultCategoryId?: string
}>()
const emit = defineEmits<{
  'update:show': [value: boolean]
  saved: []
  catalogChanged: []
}>()
const message = useMessage()

const visible = computed({
  get: () => props.show,
  set: value => emit('update:show', value)
})
const isEdit = computed(() => Boolean(props.secret))
const saving = ref(false)
const form = ref({ name: '', categoryId: '', sourceId: '', value: '', note: '' })

const categoryOptions = computed(() => props.categories.map(item => ({ label: item.name, value: item.id })))
const sourceOptions = computed(() => props.sources.map(item => ({ label: item.name, value: item.id })))

watch(() => props.show, show => {
  if (!show) return
  form.value = {
    name: props.secret?.name ?? '',
    categoryId: props.secret?.categoryId ?? props.defaultCategoryId ?? props.categories[0]?.id ?? '',
    sourceId: props.secret?.sourceId ?? props.sources[0]?.id ?? '',
    value: '',
    note: props.secret?.note ?? ''
  }
})

interface PromptField { key: string; label: string; placeholder?: string; initialValue?: string; required?: boolean }
const promptShow = ref(false)
const promptTitle = ref('')
const promptFields = ref<PromptField[]>([])
const promptKind = ref<'source' | 'category'>('source')

function openPrompt(kind: 'source' | 'category') {
  promptKind.value = kind
  promptTitle.value = kind === 'source' ? '新建来源平台' : '新建分类'
  promptFields.value = kind === 'source'
    ? [
      { key: 'name', label: '来源名称', placeholder: '例如 OpenAI' },
      { key: 'url', label: '密钥申请地址（选填）', placeholder: 'https://...', required: false }
    ]
    : [{ key: 'name', label: '分类名称', placeholder: '例如 语音合成' }]
  promptShow.value = true
}

async function handlePrompt(values: Record<string, string>) {
  try {
    if (promptKind.value === 'source') {
      const created = await window.electronAPI.vault.addSource({
        name: values.name.trim(),
        url: values.url?.trim()
      })
      form.value.sourceId = created.id
      message.success(`已添加来源「${created.name}」`)
    } else {
      const created = await window.electronAPI.vault.addCategory(values.name.trim())
      form.value.categoryId = created.id
      message.success(`已添加分类「${created.name}」`)
    }
    emit('catalogChanged')
  } catch (error) {
    message.error((error as Error).message)
  }
}

async function save() {
  const { categoryId, sourceId, value, note } = form.value
  // 名称允许中文：只整理非法字符（空格、标点折成短横线），规则与主进程同一份
  const name = sanitizeSecretName(form.value.name)
  if (!isValidSecretName(name)) {
    message.warning('名称不能为空，只能包含中文、字母、数字、点、下划线和短横线（1-64 字符）')
    return
  }
  form.value.name = name
  if (!categoryId || !sourceId) {
    message.warning('请选择分类和来源平台')
    return
  }
  if (!isEdit.value && !value) {
    message.warning('请填写密钥值')
    return
  }
  saving.value = true
  try {
    const api = window.electronAPI.vault
    if (props.secret) {
      await api.updateSecret(props.secret.id, {
        name, categoryId, sourceId, note,
        ...(value ? { value } : {})
      })
    } else {
      await api.addSecret({ name, categoryId, sourceId, note, value })
    }
    emit('saved')
    visible.value = false
    message.success(props.secret ? '密钥已更新' : '密钥已保存')
  } catch (error) {
    message.error((error as Error).message)
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.vault-form-row { margin-bottom: 14px; }
.vault-form-label { display: block; margin-bottom: 5px; font-size: 13px; color: var(--content-secondary); }
.vault-form-label span { color: var(--error-color); }
.vault-form-hint { margin-top: 5px; font-size: 12px; color: var(--content-tertiary); }
</style>
