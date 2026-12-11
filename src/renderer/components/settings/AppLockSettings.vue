<template>
  <UiPanel :title="t('appLock.settings.title')" :description="t('appLock.settings.description')" body="rows">
    <UiSettingRow :title="t('appLock.settings.enable')" :description="t('appLock.settings.enableDesc')">
      <NSwitch :value="hasPassword" :loading="busy" @update:value="toggleEnable" />
    </UiSettingRow>

    <UiSettingRow :title="t('appLock.settings.duration')" :description="t('appLock.settings.durationDesc')">
      <NSelect
        class="app-lock-settings__select"
        :value="status.unlockDurationMinutes"
        :options="durationOptions"
        :disabled="!hasPassword || busy"
        @update:value="changeDuration"
      />
    </UiSettingRow>

    <UiSettingRow :title="t('appLock.settings.changePassword')" :description="t('appLock.settings.changePasswordDesc')">
      <NButton secondary :disabled="!hasPassword" @click="openModal('change')">
        {{ t('appLock.settings.changePasswordAction') }}
      </NButton>
    </UiSettingRow>

    <UiSettingRow :title="t('appLock.settings.recoveryCode')" :description="t('appLock.settings.recoveryCodeDesc')">
      <NButton secondary :disabled="!hasPassword" @click="openModal('regenerate')">
        {{ t('appLock.settings.recoveryCodeAction') }}
      </NButton>
    </UiSettingRow>

    <UiSettingRow :title="t('appLock.settings.lockNow')" :description="t('appLock.settings.lockNowDesc')">
      <NButton secondary :disabled="!hasPassword" @click="lockNow">
        {{ t('appLock.settings.lockNowAction') }}
      </NButton>
    </UiSettingRow>

    <div class="app-lock-settings__note">
      <p>{{ t('appLock.settings.scopeNote') }}</p>
      <p>{{ t('appLock.settings.recoveryNote') }}</p>
    </div>

    <NModal
      :show="modal !== null"
      preset="card"
      class="app-lock-settings__modal"
      :closable="!busy"
      :mask-closable="false"
      @update:show="value => { if (!value) closeModal() }"
    >
      <template #header>
        {{ modal === 'enable' ? t('appLock.setup.title')
          : modal === 'disable' ? t('appLock.settings.disableTitle')
            : modal === 'change' ? t('appLock.settings.changeTitle')
              : t('appLock.settings.regenerateTitle') }}
      </template>

      <!-- 设置密码 / 修改密码 / 关闭锁 / 重生成恢复码，都只需要密码输入 -->
      <div v-if="recoveryCode" class="app-lock-settings__body">
        <AppLockRecoveryCode :code="recoveryCode" @done="finishRecovery" />
      </div>
      <div v-else class="app-lock-settings__body">
        <p class="app-lock-settings__hint">{{ modalHint }}</p>

        <NInput
          v-if="modal !== 'enable'"
          v-model:value="currentPassword"
          type="password"
          show-password-on="click"
          :placeholder="modal === 'disable' ? t('appLock.settings.disablePlaceholder') : t('appLock.settings.currentPasswordPlaceholder')"
          :input-props="{ autocomplete: 'current-password' }"
        />

        <template v-if="modal === 'enable' || modal === 'change'">
          <NInput
            v-model:value="newPassword"
            type="password"
            show-password-on="click"
            :placeholder="modal === 'enable' ? t('appLock.setup.passwordPlaceholder') : t('appLock.settings.newPasswordPlaceholder')"
            :input-props="{ autocomplete: 'new-password' }"
          />
          <NInput
            v-model:value="confirmPassword"
            type="password"
            show-password-on="click"
            :placeholder="t('appLock.setup.confirmPlaceholder')"
            :input-props="{ autocomplete: 'new-password' }"
            @keyup.enter="submitModal"
          />
          <ul class="app-lock-settings__rules">
            <li :class="{ 'is-ok': lengthOk }">{{ t('appLock.rules.length') }}</li>
            <li :class="{ 'is-ok': kindsOk }">{{ t('appLock.rules.kinds') }}</li>
            <li :class="{ 'is-ok': confirmOk }">{{ t('appLock.rules.match') }}</li>
          </ul>
        </template>

        <p v-if="modalError" class="app-lock-settings__error">{{ modalError }}</p>

        <div class="app-lock-settings__modal-actions">
          <NButton :disabled="busy" @click="closeModal">{{ t('common.cancel') }}</NButton>
          <NButton type="primary" :loading="busy" :disabled="submitDisabled" @click="submitModal">
            {{ t('common.confirm') }}
          </NButton>
        </div>
      </div>
    </NModal>
  </UiPanel>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NInput, NModal, NSelect, NSwitch, useMessage } from 'naive-ui'
import UiPanel from '~/components/ui/UiPanel.vue'
import UiSettingRow from '~/components/ui/UiSettingRow.vue'
import AppLockRecoveryCode from '~/components/security/AppLockRecoveryCode.vue'
import { useAppLock } from '~/composables/useAppLock'
import { getPasswordKinds, validateAppLockPassword } from '@shared/app-lock-password'

const { t } = useI18n()
const message = useMessage()
const {
  status,
  hasPassword,
  setupPassword,
  disableLock,
  changePassword,
  regenerateRecovery,
  setUnlockDuration,
  lockNow: lockNowAction
} = useAppLock()

type ModalKind = 'enable' | 'disable' | 'change' | 'regenerate'
const modal = ref<ModalKind | null>(null)
const busy = ref(false)
const modalError = ref('')
const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const recoveryCode = ref('')

const durationOptions = computed(() => [
  { label: t('appLock.duration.restart'), value: 0 },
  { label: t('appLock.duration.hour'), value: 60 },
  { label: t('appLock.duration.eightHours'), value: 480 },
  { label: t('appLock.duration.day'), value: 1440 },
  { label: t('appLock.duration.week'), value: 10080 },
  { label: t('appLock.duration.month'), value: 43200 }
])

const lengthOk = computed(() => newPassword.value.length >= 6)
const kindsOk = computed(() => getPasswordKinds(newPassword.value).length >= 2)
const confirmOk = computed(() => newPassword.value.length > 0 && newPassword.value === confirmPassword.value)
const submitDisabled = computed(() => {
  if (busy.value) return true
  if (modal.value === 'enable' || modal.value === 'change') {
    return !validateAppLockPassword(newPassword.value).ok || !confirmOk.value
  }
  // 关闭锁 / 重生成恢复码：必须填当前密码
  return !currentPassword.value
})

const modalHint = computed(() => {
  switch (modal.value) {
    case 'enable':
      return t('appLock.settings.enableHint')
    case 'disable':
      return t('appLock.settings.disableHint')
    case 'change':
      return t('appLock.settings.changeHint')
    default:
      return t('appLock.settings.regenerateHint')
  }
})

function resetModalFields(): void {
  modalError.value = ''
  currentPassword.value = ''
  newPassword.value = ''
  confirmPassword.value = ''
  recoveryCode.value = ''
}

function openModal(kind: ModalKind): void {
  resetModalFields()
  modal.value = kind
}

function closeModal(): void {
  if (busy.value) return
  modal.value = null
  resetModalFields()
}

async function toggleEnable(next: boolean): Promise<void> {
  if (busy.value) return
  // 打开开关 = 设置密码；关掉开关 = 先验证当前密码
  openModal(next ? 'enable' : 'disable')
}

async function changeDuration(minutes: number): Promise<void> {
  busy.value = true
  try {
    const result = await setUnlockDuration(minutes)
    if (!result.ok) message.error(result.message)
  } finally {
    busy.value = false
  }
}

async function lockNow(): Promise<void> {
  await lockNowAction()
}

function describeFailure(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'weak-password':
      return t('appLock.errors.weakPassword')
    case 'wrong-password':
      return fallback || t('appLock.errors.wrongPassword')
    case 'cooldown':
      return fallback || t('appLock.errors.cooldown')
    default:
      return fallback || t('appLock.errors.unknown')
  }
}

async function submitModal(): Promise<void> {
  if (busy.value || !modal.value || submitDisabled.value) return
  busy.value = true
  modalError.value = ''
  try {
    if (modal.value === 'enable') {
      const result = await setupPassword(newPassword.value)
      if (!result.ok) {
        modalError.value = describeFailure(result.code, result.message)
        return
      }
      recoveryCode.value = result.recoveryCode || ''
      if (!recoveryCode.value) finishRecovery()
      return
    }
    if (modal.value === 'disable') {
      const result = await disableLock(currentPassword.value)
      if (!result.ok) {
        modalError.value = describeFailure(result.code, result.message)
        return
      }
      message.success(t('appLock.settings.disabled'))
      closeModal()
      return
    }
    if (modal.value === 'change') {
      const result = await changePassword(currentPassword.value, newPassword.value)
      if (!result.ok) {
        modalError.value = describeFailure(result.code, result.message)
        return
      }
      message.success(t('appLock.settings.passwordChanged'))
      // 主口令即端到端加密口令：改密码后其他设备须改成同一新密码才能解密同步数据。
      // 本机数据不受影响（用密钥库主密钥加密，与口令无关）。
      message.info(t('appLock.settings.passwordChangedSyncHint'), { duration: 8000, closable: true })
      closeModal()
      return
    }
    const result = await regenerateRecovery(currentPassword.value)
    if (!result.ok) {
      modalError.value = describeFailure(result.code, result.message)
      return
    }
    recoveryCode.value = result.recoveryCode || ''
    if (!recoveryCode.value) finishRecovery()
  } catch (caught) {
    modalError.value = caught instanceof Error ? caught.message : t('appLock.errors.unknown')
  } finally {
    busy.value = false
  }
}

function finishRecovery(): void {
  recoveryCode.value = ''
  modal.value = null
  resetModalFields()
}
</script>

<style scoped>
.app-lock-settings__select {
  width: 180px;
}

.app-lock-settings__note {
  padding: 12px 16px 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.app-lock-settings__note p {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-tertiary, var(--text-secondary));
}

.app-lock-settings__modal {
  width: 420px;
  max-width: calc(100vw - 32px);
}

.app-lock-settings__body {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.app-lock-settings__hint {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.app-lock-settings__rules {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.app-lock-settings__rules li {
  position: relative;
  padding-left: 16px;
  font-size: 12px;
  color: var(--text-tertiary, var(--text-secondary));
}

.app-lock-settings__rules li::before {
  content: '○';
  position: absolute;
  left: 0;
  font-size: 10px;
}

.app-lock-settings__rules li.is-ok {
  color: var(--success-text, var(--accent-primary));
}

.app-lock-settings__rules li.is-ok::before {
  content: '●';
}

.app-lock-settings__error {
  margin: 0;
  font-size: 12px;
  color: var(--error-text, #d03050);
}

.app-lock-settings__modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
</style>
