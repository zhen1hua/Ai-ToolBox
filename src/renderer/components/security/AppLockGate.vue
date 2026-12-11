<template>
  <div v-if="supported && gateVisible" class="app-lock-gate" role="dialog" aria-modal="true">
    <div class="app-lock-gate__card">
      <header class="app-lock-gate__brand">
        <img :src="appIcon" alt="" class="app-lock-gate__logo" />
        <span class="app-lock-gate__app-name">{{ t('appLock.appName') }}</span>
      </header>

      <!-- 设置密码（配过大模型且还没有密码；不可跳过） -->
      <template v-if="mode === 'setup'">
        <AppLockRecoveryCode v-if="recoveryCode" :code="recoveryCode" @done="finishRecoveryDisplay" />
        <template v-else>
          <div class="app-lock-gate__head">
            <h1 class="app-lock-gate__title">{{ t('appLock.setup.title') }}</h1>
            <p class="app-lock-gate__desc">{{ t('appLock.setup.description') }}</p>
          </div>

          <NInput
            v-model:value="password"
            type="password"
            show-password-on="click"
            size="large"
            :placeholder="t('appLock.setup.passwordPlaceholder')"
            :input-props="{ autocomplete: 'new-password' }"
            @keyup.enter="submitSetup"
          />
          <NInput
            v-model:value="confirmPassword"
            type="password"
            show-password-on="click"
            size="large"
            :placeholder="t('appLock.setup.confirmPlaceholder')"
            :input-props="{ autocomplete: 'new-password' }"
            @keyup.enter="submitSetup"
          />

          <ul class="app-lock-gate__rules">
            <li :class="{ 'is-ok': lengthOk }">{{ t('appLock.rules.length') }}</li>
            <li :class="{ 'is-ok': kindsOk }">{{ t('appLock.rules.kinds') }}</li>
            <li :class="{ 'is-ok': confirmOk }">{{ t('appLock.rules.match') }}</li>
          </ul>

          <p v-if="error" class="app-lock-gate__error">{{ error }}</p>

          <NButton type="primary" size="large" block :loading="busy" :disabled="!formValid" @click="submitSetup">
            {{ t('appLock.setup.submit') }}
          </NButton>
          <p class="app-lock-gate__hint">{{ t('appLock.setup.forcedHint') }}</p>
        </template>
      </template>

      <!-- 解锁 -->
      <template v-else-if="mode === 'locked'">
        <AppLockRecoveryCode v-if="recoveryCode" :code="recoveryCode" @done="finishRecoveryDisplay" />
        <template v-else>
          <div class="app-lock-gate__head">
            <h1 class="app-lock-gate__title">{{ t('appLock.unlock.title') }}</h1>
            <p class="app-lock-gate__desc">{{ t('appLock.unlock.description') }}</p>
          </div>

          <NInput
            v-model:value="password"
            type="password"
            show-password-on="click"
            size="large"
            :placeholder="t('appLock.unlock.placeholder')"
            :disabled="cooldownLeft > 0"
            :input-props="{ autocomplete: 'current-password' }"
            autofocus
            @keyup.enter="submitUnlock"
          />

          <p v-if="cooldownLeft > 0" class="app-lock-gate__hint">
            {{ t('appLock.unlock.cooldown', { seconds: cooldownLeft }) }}
          </p>
          <p v-if="error" class="app-lock-gate__error">{{ error }}</p>

          <NButton
            type="primary"
            size="large"
            block
            :loading="busy"
            :disabled="!password || cooldownLeft > 0"
            @click="submitUnlock"
          >
            {{ t('appLock.unlock.submit') }}
          </NButton>

          <div class="app-lock-gate__links">
            <NButton text size="small" @click="switchToRecovery">{{ t('appLock.unlock.forgot') }}</NButton>
            <NButton text size="small" @click="enterRestrictedMode">
              {{ t('appLock.unlock.restricted') }}
            </NButton>
          </div>
        </template>
      </template>

      <!-- 恢复码找回 -->
      <template v-else>
        <AppLockRecoveryCode v-if="recoveryCode" :code="recoveryCode" @done="finishRecoveryDisplay" />
        <template v-else>
          <div class="app-lock-gate__head">
            <h1 class="app-lock-gate__title">{{ t('appLock.recover.title') }}</h1>
            <p class="app-lock-gate__desc">{{ t('appLock.recover.description') }}</p>
          </div>

          <NInput
            v-model:value="recoveryInput"
            size="large"
            :placeholder="t('appLock.recover.codePlaceholder')"
            :input-props="{ autocomplete: 'off', spellcheck: 'false' }"
          />
          <NInput
            v-model:value="password"
            type="password"
            show-password-on="click"
            size="large"
            :placeholder="t('appLock.recover.newPasswordPlaceholder')"
            :input-props="{ autocomplete: 'new-password' }"
          />
          <NInput
            v-model:value="confirmPassword"
            type="password"
            show-password-on="click"
            size="large"
            :placeholder="t('appLock.setup.confirmPlaceholder')"
            :input-props="{ autocomplete: 'new-password' }"
            @keyup.enter="submitRecover"
          />

          <ul class="app-lock-gate__rules">
            <li :class="{ 'is-ok': codeFormatOk }">{{ t('appLock.recover.codeRule') }}</li>
            <li :class="{ 'is-ok': lengthOk }">{{ t('appLock.rules.length') }}</li>
            <li :class="{ 'is-ok': kindsOk }">{{ t('appLock.rules.kinds') }}</li>
            <li :class="{ 'is-ok': confirmOk }">{{ t('appLock.rules.match') }}</li>
          </ul>

          <p v-if="error" class="app-lock-gate__error">{{ error }}</p>

          <NButton
            type="primary"
            size="large"
            block
            :loading="busy"
            :disabled="!codeFormatOk || !formValid || cooldownLeft > 0"
            @click="submitRecover"
          >
            {{ t('appLock.recover.submit') }}
          </NButton>

          <div class="app-lock-gate__links">
            <NButton text size="small" @click="switchToLocked">{{ t('appLock.recover.back') }}</NButton>
            <NButton text size="small" @click="resetOpen = !resetOpen">{{ t('appLock.reset.entry') }}</NButton>
          </div>

          <!-- 恢复码也丢了：重置（会清空密钥） -->
          <div v-if="resetOpen" class="app-lock-gate__reset">
            <p class="app-lock-gate__reset-warning">{{ t('appLock.reset.warning') }}</p>
            <NInput
              v-model:value="resetConfirmInput"
              size="small"
              :placeholder="t('appLock.reset.confirmPlaceholder')"
            />
            <NButton
              type="error"
              size="small"
              block
              :loading="busy"
              :disabled="resetConfirmInput.trim().toUpperCase() !== resetWord"
              @click="submitReset"
            >
              {{ t('appLock.reset.submit') }}
            </NButton>
          </div>
        </template>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { NButton, NInput } from 'naive-ui'
import appIcon from '~/assets/images/logo.png'
import AppLockRecoveryCode from '~/components/security/AppLockRecoveryCode.vue'
import { useAppLock } from '~/composables/useAppLock'
import { APP_LOCK_RESET_CONFIRM_TEXT } from '@shared/types/app-lock'
import {
  getPasswordKinds,
  isValidRecoveryCode,
  normalizeRecoveryCode,
  validateAppLockPassword
} from '@shared/app-lock-password'

const { t } = useI18n()
const {
  supported,
  gateVisible,
  gateMode,
  status,
  init,
  enterRestrictedMode,
  handleUnlocked,
  setupPassword,
  unlock,
  recover,
  resetWithSecretWipe
} = useAppLock()

// 挂在 AppInitializer 的 slot 里：数据库就绪后才渲染，这时读模型配置才准
onMounted(() => {
  void init()
})

const mode = computed(() => gateMode.value)
const resetWord = APP_LOCK_RESET_CONFIRM_TEXT

const password = ref('')
const confirmPassword = ref('')
const error = ref('')
const busy = ref(false)
const recoveryCode = ref('')
const recoveryInput = ref('')
const resetOpen = ref(false)
const resetConfirmInput = ref('')

const kinds = computed(() => getPasswordKinds(password.value))
const lengthOk = computed(() => password.value.length >= 6)
const kindsOk = computed(() => kinds.value.length >= 2)
const confirmOk = computed(() => password.value.length > 0 && confirmPassword.value === password.value)
const formValid = computed(() => validateAppLockPassword(password.value).ok && confirmOk.value)
const codeFormatOk = computed(() => isValidRecoveryCode(recoveryInput.value))

// 冷却倒计时：主进程返回的 cooldownMs 是快照，这里按本地时间走秒
const cooldownDeadline = ref(0)
const nowTick = ref(Date.now())
let tickTimer: number | undefined
const cooldownLeft = computed(() => Math.max(0, Math.ceil((cooldownDeadline.value - nowTick.value) / 1000)))

onMounted(() => {
  tickTimer = window.setInterval(() => { nowTick.value = Date.now() }, 1000)
})
onBeforeUnmount(() => {
  if (tickTimer) window.clearInterval(tickTimer)
})

watch(gateVisible, visible => {
  if (!visible) return
  error.value = ''
  password.value = ''
  confirmPassword.value = ''
  recoveryInput.value = ''
  resetOpen.value = false
  resetConfirmInput.value = ''
  syncCooldown()
})

watch(gateMode, () => {
  error.value = ''
  password.value = ''
  confirmPassword.value = ''
  recoveryInput.value = ''
  syncCooldown()
})

function syncCooldown(): void {
  cooldownDeadline.value = Date.now() + (status.value.cooldownMs || 0)
  nowTick.value = Date.now()
}

function describeFailure(code: string | undefined, message: string): string {
  switch (code) {
    case 'weak-password':
      return t('appLock.errors.weakPassword')
    case 'wrong-password':
      return message || t('appLock.errors.wrongPassword')
    case 'invalid-recovery':
      return message || t('appLock.errors.invalidRecovery')
    case 'confirm-mismatch':
      return t('appLock.reset.confirmMismatch')
    case 'cooldown':
      return message || t('appLock.errors.cooldown')
    default:
      return message || t('appLock.errors.unknown')
  }
}

async function submitSetup(): Promise<void> {
  if (busy.value || !formValid.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await setupPassword(password.value)
    if (!result.ok) {
      error.value = describeFailure(result.code, result.message)
      syncCooldown()
      return
    }
    recoveryCode.value = result.recoveryCode || ''
    if (!recoveryCode.value) {
      finishRecoveryDisplay()
    }
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : t('appLock.errors.unknown')
  } finally {
    busy.value = false
  }
}

async function submitUnlock(): Promise<void> {
  if (busy.value || !password.value || cooldownLeft.value > 0) return
  busy.value = true
  error.value = ''
  try {
    const result = await unlock(password.value)
    if (!result.ok) {
      error.value = describeFailure(result.code, result.message)
      syncCooldown()
      password.value = ''
      return
    }
    password.value = ''
    confirmPassword.value = ''
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : t('appLock.errors.unknown')
  } finally {
    busy.value = false
  }
}

async function submitRecover(): Promise<void> {
  if (busy.value || !codeFormatOk.value || !formValid.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await recover(normalizeRecoveryCode(recoveryInput.value), password.value)
    if (!result.ok) {
      error.value = describeFailure(result.code, result.message)
      syncCooldown()
      return
    }
    recoveryInput.value = ''
    // 旧恢复码在服务端已经作废，这里展示的是新码，用户必须重新保存
    recoveryCode.value = result.recoveryCode || ''
    if (!recoveryCode.value) {
      finishRecoveryDisplay()
    }
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : t('appLock.errors.unknown')
  } finally {
    busy.value = false
  }
}

async function submitReset(): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const result = await resetWithSecretWipe(resetConfirmInput.value.trim().toUpperCase())
    if (!result.ok) {
      error.value = describeFailure(result.code, result.message)
      return
    }
    recoveryCode.value = ''
    resetOpen.value = false
    resetConfirmInput.value = ''
  } catch (caught) {
    error.value = caught instanceof Error ? caught.message : t('appLock.errors.unknown')
  } finally {
    busy.value = false
  }
}

/** 恢复码面板点「我已保存」：真正结束当前流程 */
function finishRecoveryDisplay(): void {
  recoveryCode.value = ''
  password.value = ''
  confirmPassword.value = ''
  error.value = ''
  handleUnlocked(status.value)
}

function switchToRecovery(): void {
  error.value = ''
  password.value = ''
  confirmPassword.value = ''
  gateMode.value = 'recovery'
}

function switchToLocked(): void {
  error.value = ''
  password.value = ''
  confirmPassword.value = ''
  recoveryInput.value = ''
  resetOpen.value = false
  gateMode.value = 'locked'
}
</script>

<style scoped>
.app-lock-gate {
  position: fixed;
  inset: 0;
  z-index: 4000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--surface-overlay, rgba(15, 18, 24, 0.72));
  backdrop-filter: blur(6px);
}

.app-lock-gate__card {
  width: 100%;
  max-width: 420px;
  max-height: calc(100vh - 48px);
  overflow-y: auto;
  padding: 24px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg, 14px);
  background: var(--surface-primary);
  box-shadow: var(--shadow-xl, 0 24px 60px rgba(0, 0, 0, 0.28));
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.app-lock-gate__brand {
  display: flex;
  align-items: center;
  gap: 8px;
}

.app-lock-gate__logo {
  width: 26px;
  height: 26px;
  border-radius: 7px;
}

.app-lock-gate__app-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
}

.app-lock-gate__head {
  margin: 4px 0 2px;
}

.app-lock-gate__title {
  margin: 0 0 6px;
  font-size: 19px;
  font-weight: 600;
  color: var(--text-primary);
}

.app-lock-gate__desc {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.app-lock-gate__rules {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.app-lock-gate__rules li {
  position: relative;
  padding-left: 16px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-tertiary, var(--text-secondary));
}

.app-lock-gate__rules li::before {
  content: '○';
  position: absolute;
  left: 0;
  font-size: 10px;
}

.app-lock-gate__rules li.is-ok {
  color: var(--success-text, var(--accent-primary));
}

.app-lock-gate__rules li.is-ok::before {
  content: '●';
}

.app-lock-gate__error {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--error-text, #d03050);
}

.app-lock-gate__hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-tertiary, var(--text-secondary));
}

.app-lock-gate__links {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  margin-top: 2px;
}

.app-lock-gate__reset {
  margin-top: 4px;
  padding: 12px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md, 8px);
  background: var(--surface-secondary, var(--surface-primary));
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.app-lock-gate__reset-warning {
  margin: 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--error-text, #d03050);
}
</style>
