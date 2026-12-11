<template>
  <NModal v-model:show="visible" preset="card" :title="title" style="width: 460px; max-width: 92vw" :mask-closable="false">
    <div v-for="field in fields" :key="field.key" class="vault-prompt-row">
      <label class="vault-prompt-label">{{ field.label }}<span v-if="field.required !== false"> *</span></label>
      <NSelect
        v-if="field.type === 'select'"
        v-model:value="values[field.key]"
        :options="field.options ?? []"
        :placeholder="field.placeholder"
      />
      <NInput v-else v-model:value="values[field.key]" :placeholder="field.placeholder" :maxlength="128" />
    </div>
    <template #footer>
      <NSpace justify="end">
        <NButton @click="visible = false">取消</NButton>
        <NButton type="primary" @click="submit">确定</NButton>
      </NSpace>
    </template>
  </NModal>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { NButton, NInput, NModal, NSelect, NSpace, useMessage } from 'naive-ui'

interface Field {
  key: string
  label: string
  placeholder?: string
  initialValue?: string
  required?: boolean
  /** select 时配合 options 使用 */
  type?: 'text' | 'select'
  options?: { label: string; value: string }[]
}

const props = defineProps<{
  show: boolean
  title: string
  fields: Field[]
}>()
const emit = defineEmits<{
  'update:show': [value: boolean]
  confirm: [values: Record<string, string>]
}>()
const message = useMessage()

const visible = computed({
  get: () => props.show,
  set: value => emit('update:show', value)
})
const values = ref<Record<string, string>>({})

watch(() => props.show, show => {
  if (!show) return
  const next: Record<string, string> = {}
  for (const field of props.fields) next[field.key] = field.initialValue ?? ''
  values.value = next
})

function submit() {
  for (const field of props.fields) {
    if (field.required !== false && !values.value[field.key]?.trim()) {
      message.warning(`请填写${field.label}`)
      return
    }
  }
  emit('confirm', { ...values.value })
  visible.value = false
}
</script>

<style scoped>
.vault-prompt-row { margin-bottom: 14px; }
.vault-prompt-label { display: block; margin-bottom: 5px; font-size: 13px; color: var(--content-secondary); }
.vault-prompt-label span { color: var(--error-color); }
</style>
