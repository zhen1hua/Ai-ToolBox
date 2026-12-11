<template>
  <div class="vault-clipboard-settings">
    <UiPanel body="rows">
      <UiSettingRow :title="t('vaultClipboard.enable')" :description="t('vaultClipboard.enableTip')">
        <NSwitch v-model:value="enabled" :loading="loading" :aria-label="t('vaultClipboard.enable')" @update:value="handleToggle" />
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
import { NButton, NSwitch, useMessage } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import UiPanel from '@/components/ui/UiPanel.vue'
import UiSettingRow from '@/components/ui/UiSettingRow.vue'
import PatternCalibrationModal from '@/components/vault/PatternCalibrationModal.vue'
import type { VaultSource } from '@shared/types/vault'

const { t } = useI18n()
const message = useMessage()
const enabled = ref(false)
const loading = ref(false)
const showCalibration = ref(false)
const sources = ref<VaultSource[]>([])

async function handleToggle(value: boolean) {
  loading.value = true
  try {
    enabled.value = await window.electronAPI.vault.setClipboardWatchEnabled(value)
  } catch (error) {
    message.error((error as Error).message)
  } finally {
    loading.value = false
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
  } catch {
    enabled.value = false
  }
})
</script>

<style scoped>
.vault-clipboard-settings { display: flex; flex-direction: column; gap: 16px; }
.vault-clipboard-settings__calibrate { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; }
.vault-clipboard-settings__intro { margin: 0; font-size: 13px; color: var(--content-secondary); line-height: 1.6; }
.vault-clipboard-settings__disabled { margin: 0; font-size: 12px; color: var(--content-tertiary); }
</style>
