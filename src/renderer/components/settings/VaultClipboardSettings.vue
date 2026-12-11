<template>
  <div class="vault-clipboard-settings">
    <UiPanel body="rows">
      <UiSettingRow :title="t('vaultClipboard.enable')" :description="t('vaultClipboard.enableTip')">
        <NSwitch v-model:value="enabled" :loading="loading" :aria-label="t('vaultClipboard.enable')" @update:value="handleToggle" />
      </UiSettingRow>
      <UiSettingRow :title="t('vaultClipboard.alwaysOnTop')" :description="t('vaultClipboard.alwaysOnTopTip')">
        <NSwitch
          v-model:value="alwaysOnTop"
          :loading="alwaysOnTopLoading"
          :disabled="!enabled"
          :aria-label="t('vaultClipboard.alwaysOnTop')"
          @update:value="handleAlwaysOnTopToggle"
        />
      </UiSettingRow>
      <UiSettingRow :title="t('vaultClipboard.alwaysOnTopMs')" :description="t('vaultClipboard.alwaysOnTopMsTip')">
        <NInputNumber
          v-model:value="alwaysOnTopSeconds"
          :min="0.2"
          :max="10"
          :step="0.5"
          :precision="1"
          :disabled="!enabled || !alwaysOnTop"
          size="small"
          style="width: 132px"
          :aria-label="t('vaultClipboard.alwaysOnTopMs')"
          @update:value="handleOnTopMsChange"
        >
          <template #suffix>{{ t('vaultClipboard.secondsUnit') }}</template>
        </NInputNumber>
      </UiSettingRow>
    </UiPanel>

    <UiPanel :title="t('vaultClipboard.calibrateTitle')">
      <div class="vault-clipboard-settings__calibrate">
        <p class="vault-clipboard-settings__intro">{{ t('vaultClipboard.calibrateTip') }}</p>
        <NButton :disabled="!enabled" @click="openCalibration">{{ t('vaultClipboard.calibrateButton') }}</NButton>
        <p v-if="!enabled" class="vault-clipboard-settings__disabled">{{ t('vaultClipboard.calibrateDisabled') }}</p>
      </div>
    </UiPanel>

    <PatternCalibrationModal v-model:show="showCalibration" :sources="sources" />
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { NButton, NInputNumber, NSwitch, useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import UiPanel from '@/components/ui/UiPanel.vue'
import UiSettingRow from '@/components/ui/UiSettingRow.vue'
import PatternCalibrationModal from '@/components/vault/PatternCalibrationModal.vue'
import type { VaultSource } from '@shared/types/vault'

const { t } = useI18n()
const message = useMessage()
const enabled = ref(false)
const loading = ref(false)
const alwaysOnTop = ref(false)
const alwaysOnTopLoading = ref(false)
const alwaysOnTopSeconds = ref(1)
const showCalibration = ref(false)
const sources = ref<VaultSource[]>([])

async function handleToggle(value: boolean) {
  loading.value = true
  try {
    enabled.value = await window.electronAPI.vault.setClipboardWatchEnabled(value)
    // 关闭检测时置顶也随之失效（弹窗不会再出现），但保留用户的选择
  } catch (error) {
    message.error((error as Error).message)
  } finally {
    loading.value = false
  }
}

async function handleAlwaysOnTopToggle(value: boolean) {
  alwaysOnTopLoading.value = true
  try {
    alwaysOnTop.value = await window.electronAPI.vault.setClipboardModalAlwaysOnTop(value)
  } catch (error) {
    message.error((error as Error).message)
  } finally {
    alwaysOnTopLoading.value = false
  }
}

async function handleOnTopMsChange(value: number | null) {
  try {
    // 设置项以秒展示，落盘统一用毫秒
    const ms = await window.electronAPI.vault.setClipboardModalOnTopMs(Math.round((value ?? 1) * 1000))
    alwaysOnTopSeconds.value = ms / 1000
  } catch (error) {
    message.error((error as Error).message)
  }
}

async function openCalibration() {
  try {
    sources.value = (await window.electronAPI.vault.catalog()).sources
    showCalibration.value = true
  } catch (error) {
    message.error((error as Error).message)
  }
}

onMounted(async () => {
  try {
    enabled.value = await window.electronAPI.vault.getClipboardWatchEnabled()
    alwaysOnTop.value = await window.electronAPI.vault.getClipboardModalAlwaysOnTop()
    alwaysOnTopSeconds.value = (await window.electronAPI.vault.getClipboardModalOnTopMs()) / 1000
  } catch {
    enabled.value = false
    alwaysOnTop.value = false
    alwaysOnTopSeconds.value = 1
  }
})
</script>

<style scoped>
.vault-clipboard-settings { display: flex; flex-direction: column; gap: 16px; }
.vault-clipboard-settings__calibrate { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; }
.vault-clipboard-settings__intro { margin: 0; font-size: 13px; color: var(--content-secondary); line-height: 1.6; }
.vault-clipboard-settings__disabled { margin: 0; font-size: 12px; color: var(--content-tertiary); }
</style>
