<template>
  <div class="recovery-code">
    <div class="recovery-code__head">
      <h2 class="recovery-code__title">{{ t('appLock.recoveryCode.title') }}</h2>
      <p class="recovery-code__desc">{{ t('appLock.recoveryCode.description') }}</p>
    </div>

    <div class="recovery-code__value" role="textbox" aria-readonly="true">
      {{ formatted }}
    </div>

    <div class="recovery-code__actions">
      <NButton size="small" secondary @click="copy">
        <template #icon><NIcon :size="15"><Copy /></NIcon></template>
        {{ copied ? t('appLock.recoveryCode.copied') : t('appLock.recoveryCode.copy') }}
      </NButton>
      <NButton size="small" secondary @click="download">
        <template #icon><NIcon :size="15"><Download /></NIcon></template>
        {{ t('appLock.recoveryCode.saveFile') }}
      </NButton>
    </div>

    <p class="recovery-code__warning">
      <NIcon :size="15" class="recovery-code__warning-icon"><AlertTriangle /></NIcon>
      {{ t('appLock.recoveryCode.warning') }}
    </p>

    <NButton type="primary" size="large" block :disabled="!saved" @click="emit('done')">
      {{ t('appLock.recoveryCode.saved') }}
    </NButton>
    <NCheckbox v-model:checked="saved" class="recovery-code__check">
      {{ t('appLock.recoveryCode.confirmSaved') }}
    </NCheckbox>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NCheckbox, NIcon, useMessage } from 'naive-ui'
import { AlertTriangle, Copy, Download } from '@vicons/tabler'
import { formatRecoveryCode } from '@shared/app-lock-password'

const props = defineProps<{ code: string }>()
const emit = defineEmits<{ done: [] }>()

const { t } = useI18n()
const message = useMessage()
const saved = ref(false)
const copied = ref(false)
const formatted = computed(() => formatRecoveryCode(props.code))

async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(formatted.value)
    copied.value = true
    message.success(t('appLock.recoveryCode.copied'))
    window.setTimeout(() => { copied.value = false }, 2000)
  } catch {
    message.error(t('appLock.recoveryCode.copyFailed'))
  }
}

function download(): void {
  const content = [
    t('appLock.recoveryCode.fileTitle'),
    '',
    formatted.value,
    '',
    t('appLock.recoveryCode.fileHint')
  ].join('\n')
  const blob = new Blob([`\ufeff${content}`], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'xiaoma-guohe-recovery-code.txt'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
</script>

<style scoped>
.recovery-code {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.recovery-code__title {
  margin: 0 0 6px;
  font-size: 17px;
  font-weight: 600;
  color: var(--text-primary);
}

.recovery-code__desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.recovery-code__value {
  padding: 16px;
  border: 1px dashed var(--border-strong, var(--border-default));
  border-radius: var(--radius-md, 8px);
  background: var(--surface-secondary, var(--surface-primary));
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 18px;
  letter-spacing: 1px;
  line-height: 1.7;
  text-align: center;
  word-break: break-all;
  user-select: all;
  color: var(--text-primary);
}

.recovery-code__actions {
  display: flex;
  gap: 8px;
  justify-content: center;
}

.recovery-code__warning {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--warning-text, var(--text-secondary));
}

.recovery-code__warning-icon {
  flex-shrink: 0;
  margin-top: 1px;
}

.recovery-code__check {
  font-size: 13px;
}
</style>
