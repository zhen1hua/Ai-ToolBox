<template>
  <NModal v-model:show="visible" preset="card" title="检测到新密钥" style="width: 480px; max-width: 92vw" :mask-closable="false">
    <NAlert type="info" :bordered="false" style="margin-bottom: 14px">
      剪贴板中似乎复制了一把新密钥，是否保存到密钥库？来源已自动识别，可修改。
    </NAlert>

    <NAlert v-if="alternatives.length" type="warning" :bordered="false" style="margin-bottom: 14px">
      这种形态的密钥多家平台通用（{{ alternativesText }}），无法自动区分，请在下方确认来源。
    </NAlert>

    <div class="candidate-preview">
      <div class="candidate-preview__label">检测到内容</div>
      <div class="candidate-preview__value ui-mono">{{ maskedValue }}</div>
      <div class="candidate-preview__meta">长度 {{ candidate?.value.length ?? 0 }} 位 · 来自{{ candidate?.scope === 'secret' ? '已存密钥规则' : '平台规则' }}识别</div>
    </div>

    <div class="candidate-field">
      <label class="candidate-field__label">名称 <span>*</span></label>
      <NInput v-model:value="name" placeholder="给这把密钥起个名字，支持中文" :maxlength="64" />
    </div>
    <div class="candidate-field">
      <label class="candidate-field__label">分类 <span>*</span></label>
      <NSelect v-model:value="categoryId" :options="categoryOptions" placeholder="选择分类" />
    </div>
    <div class="candidate-field">
      <label class="candidate-field__label">来源平台 <span>*</span></label>
      <NSelect v-model:value="sourceId" :options="sourceOptions" placeholder="选择来源" filterable />
    </div>

    <template #footer>
      <NSpace justify="end">
        <NButton @click="dismiss">暂不保存</NButton>
        <NButton type="primary" :disabled="!canSave" :loading="saving" @click="save">保存到密钥库</NButton>
      </NSpace>
    </template>
  </NModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NAlert, NButton, NInput, NModal, NSelect, NSpace, useMessage } from 'naive-ui'
import type { VaultCategory, VaultClipboardCandidate, VaultSource } from '@shared/types/vault'
import { isValidSecretName, sanitizeSecretName } from '@shared/types/vault'

const props = defineProps<{
  show: boolean
  candidate: VaultClipboardCandidate | null
  categories: VaultCategory[]
  sources: VaultSource[]
}>()
const emit = defineEmits<{
  'update:show': [value: boolean]
  saved: []
  dismissed: [value: string]
}>()
const message = useMessage()

const visible = computed({
  get: () => props.show,
  set: value => emit('update:show', value)
})
const name = ref('')
/** 上一次自动生成的名称：用户没手动改过名字时，换来源就跟着换名字 */
const autoName = ref('')
const categoryId = ref<string | null>(null)
const sourceId = ref<string | null>(null)
const saving = ref(false)

const alternatives = computed(() => props.candidate?.alternatives ?? [])
const alternativesText = computed(() =>
  [props.candidate?.sourceName, ...alternatives.value.map(item => item.sourceName)]
    .filter(Boolean)
    .join(' / ')
)

const categoryOptions = computed(() =>
  props.categories.map(item => ({ label: item.name, value: item.id }))
)
const sourceOptions = computed(() =>
  props.sources.map(item => ({ label: item.name, value: item.id }))
)
const canSave = computed(() => !!name.value.trim() && !!categoryId.value && !!sourceId.value)
const maskedValue = computed(() => {
  const value = props.candidate?.value ?? ''
  if (value.length <= 12) return value.slice(0, 4) + '••••'
  return `${value.slice(0, 8)}••••${value.slice(-4)}`
})

watch(() => props.show, show => {
  if (!show || !props.candidate) return
  const source = props.sources.find(item => item.id === props.candidate?.sourceId)
  // 来源名可能带空格（如 Google Gemini），预填时先整理成合法名称，避免一保存就被校验拒绝
  autoName.value = source ? sanitizeSecretName(`${source.name} 密钥`) : '新密钥'
  name.value = autoName.value
  categoryId.value = props.candidate.categoryId || props.categories[0]?.id || null
  sourceId.value = props.candidate.sourceId || props.sources[0]?.id || null
})

// 用户在弹窗里改选来源时，未手动改过的名称跟着一起变（避免出现「通义千问」下面写着「DeepSeek 密钥」）
watch(sourceId, value => {
  if (!visible.value || !value) return
  if (name.value !== autoName.value) return
  const source = props.sources.find(item => item.id === value)
  if (!source) return
  autoName.value = sanitizeSecretName(`${source.name} 密钥`)
  name.value = autoName.value
})

async function save() {
  if (!props.candidate || !canSave.value) return
  // 用户可能手动输入空格等非法字符：先整理再入库，实在不合法就明确提示
  const finalName = sanitizeSecretName(name.value)
  if (!isValidSecretName(finalName)) {
    message.error('名称不能为空，且只能包含中文、字母、数字、点、下划线和短横线')
    return
  }
  saving.value = true
  try {
    await window.electronAPI.vault.addSecret({
      name: finalName,
      categoryId: categoryId.value!,
      sourceId: sourceId.value!,
      value: props.candidate.value
    })
    message.success('密钥已保存')
    emit('saved')
    visible.value = false
  } catch (error) {
    message.error(`保存失败：${(error as Error).message}`)
  } finally {
    saving.value = false
  }
}

function dismiss() {
  if (props.candidate) emit('dismissed', props.candidate.value)
  visible.value = false
}
</script>

<style scoped>
.candidate-preview { padding: 10px 12px; margin-bottom: 14px; border-radius: var(--radius-small); background: var(--surface-tertiary); }
.candidate-preview__label { font-size: 12px; color: var(--content-tertiary); }
.candidate-preview__value { margin: 4px 0; font-size: 13px; color: var(--content-primary); word-break: break-all; }
.candidate-preview__meta { font-size: 11px; color: var(--content-tertiary); }
.candidate-field { margin-bottom: 14px; }
.candidate-field__label { display: block; margin-bottom: 5px; font-size: 13px; color: var(--content-secondary); }
.candidate-field__label span { color: var(--error-color); }
</style>
