<template>
  <footer class="app-status-bar">
    <CloudSyncStatusIndicator @activate="handleOpenSyncSettings" />

    <!-- 项目管理页挂载时才有值：共 N 个项目 · 大小（点开可跳回项目栏） -->
    <button
      v-if="feed.state.projectStats"
      type="button"
      class="app-status-bar__item app-status-bar__stats"
      title="查看项目管理"
      @click="emit('navigate', 'agentprojects')"
    >
      共 {{ feed.state.projectStats.count }} 个项目 · {{ feed.state.projectStats.size }}<template v-if="feed.state.projectStats.checked"> · 已选 {{ feed.state.projectStats.checked }}</template>
    </button>

    <!-- 备份进度：进行中常驻不可点；完成/失败点一下清除 -->
    <span
      v-if="feed.state.backup"
      class="app-status-bar__backup"
      :class="`app-status-bar__backup--${feed.state.backup.kind}`"
      :title="feed.state.backup.kind === 'running' ? feed.state.backup.text : '点击清除'"
      @click="feed.state.backup?.kind !== 'running' && feed.setBackup(null)"
    >
      <span v-if="feed.state.backup.kind === 'running'" class="app-status-bar__backup-dot" aria-hidden="true" />
      {{ feed.state.backup.text }}
    </span>

    <!-- 常驻错误：一直挂着直到用户点 × -->
    <span v-for="error in feed.state.errors" :key="error.id" class="app-status-bar__error" :title="error.text">
      <span class="app-status-bar__error-text">{{ error.text }}</span>
      <button type="button" class="app-status-bar__error-close" aria-label="关闭这条错误" @click="feed.dismissError(error.id)">×</button>
    </span>

    <span class="app-status-bar__spacer" />

    <NTooltip v-if="launcher.available && launcher.label.value" placement="top-end" :show-arrow="false">
      <template #trigger>
        <button type="button" class="app-status-bar__item" @click="handleLauncher">
          {{ t('mainPage.statusBar.launcher', { shortcut: launcher.label.value }) }}
        </button>
      </template>
      {{ launcherTooltip }}
    </NTooltip>

    <button
      v-if="cliRunning"
      type="button"
      class="app-status-bar__item"
      @click="emit('open-settings', 'cli-bridge')"
    >
      {{ t('mainPage.statusBar.cliEnabled') }}
    </button>

    <button
      v-if="hasUpdate"
      type="button"
      class="app-status-bar__item app-status-bar__update"
      :title="t('about.newVersionDesc', { version: lastResult?.latestVersion || '' })"
      @click="handleOpenUpdate"
    >
      {{ t('about.updateFound', { version: lastResult?.latestVersion || '' }) }}
    </button>

    <span v-if="currentVersion" class="app-status-bar__version">v{{ currentVersion }}</span>
  </footer>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NTooltip } from 'naive-ui'
import CloudSyncStatusIndicator from '~/components/common/CloudSyncStatusIndicator.vue'
import { useLauncherShortcut } from '~/composables/useLauncherShortcut'
import { useStatusBarFeed } from '~/composables/useStatusBarFeed'
import { useUpdate } from '~/composables/useUpdate'

const emit = defineEmits<{
  'open-settings': [section: string]
  'navigate': [view: string]
}>()

const { t } = useI18n()
const launcher = useLauncherShortcut()
const { currentVersion, lastResult, hasUpdate, initVersion, checkOnStartup, dismissUpdate } = useUpdate()
const cliRunning = ref(false)
const feed = useStatusBarFeed()

/** 启动后延迟检查更新：等首屏渲染完再发请求，别和启动时的其他网络请求抢带宽 */
const STARTUP_CHECK_DELAY_MS = 6000
let startupCheckTimer: ReturnType<typeof setTimeout> | null = null

const launcherTooltip = computed(() => {
  const shortcut = launcher.label.value
  switch (launcher.status.value) {
    case 'disabled': return t('shortcuts.launcherStatusDisabled', { shortcut })
    case 'unavailable': return t('shortcuts.launcherStatusUnavailable', { shortcut })
    case 'unset': return t('shortcuts.launcherStatusNotSet')
    default: return t('shortcuts.launcherStatusHint', { shortcut })
  }
})

// 状态栏可能显示云端或 MySQL 任一路，点进去要落到对应的设置段
function handleOpenSyncSettings(section: 'cloud-backup' | 'mysql-sync'): void {
  emit('open-settings', section)
}

// 快捷键可用时直接打开启动器；没设置或注册失败时带用户去快捷键设置
async function handleLauncher(): Promise<void> {
  if (launcher.status.value === 'ready') {
    await launcher.openLauncher()
    return
  }
  emit('open-settings', 'shortcuts')
}

async function refreshCliStatus(): Promise<void> {
  const cliBridge = window.electronAPI?.cliBridge
  if (!cliBridge) return
  try {
    const status = await cliBridge.getStatus()
    cliRunning.value = status.enabled && status.running
  } catch {
    cliRunning.value = false
  }
}

// CLI 和快捷键没有变更事件，窗口重新获得焦点时刷新一次
function handleFocus(): void {
  void refreshCliStatus()
  void launcher.refresh()
}

/**
 * 点状态栏的新版本提示：打开下载页，并记下这个版本，
 * 下次启动不再为同一个版本打扰用户。
 */
async function handleOpenUpdate(): Promise<void> {
  const info = lastResult.value
  const url = info?.downloadUrl || info?.releaseUrl
  if (!url) return

  try {
    await window.electronAPI?.app.openDownloadPage(url)
  } catch {
    // 打开浏览器失败不额外提示：用户还能从「关于」页重试
  }
  if (info?.latestVersion) {
    await dismissUpdate(info.latestVersion)
  }
}

onMounted(async () => {
  window.addEventListener('focus', handleFocus)
  void refreshCliStatus()
  await initVersion()

  startupCheckTimer = setTimeout(() => {
    startupCheckTimer = null
    void checkOnStartup()
  }, STARTUP_CHECK_DELAY_MS)
})

onBeforeUnmount(() => {
  window.removeEventListener('focus', handleFocus)
  if (startupCheckTimer !== null) {
    clearTimeout(startupCheckTimer)
    startupCheckTimer = null
  }
})
</script>

<style scoped>
.app-status-bar {
  position: relative;
  z-index: 10;
  display: flex;
  flex: none;
  align-items: center;
  gap: 16px;
  height: var(--statusbar-height);
  padding: 0 12px;
  border-top: 1px solid var(--border-default);
  background: var(--surface-secondary);
  color: var(--content-secondary);
  font-size: var(--font-size-xs);
}

.app-status-bar__spacer {
  flex: 1;
}

.app-status-bar__item {
  height: 20px;
  padding: 0 6px;
  margin: 0 -6px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}

.app-status-bar__item:hover,
.app-status-bar__item:focus-visible {
  outline: none;
  background: var(--surface-tertiary);
  color: var(--content-primary);
}

.app-status-bar__version {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* 有新版本：跟备份进行中同色，让它在状态栏里能被一眼看到 */
.app-status-bar__update {
  color: var(--accent-primary);
  font-weight: 500;
}

/* 项目统计：普通文字样式，hover 才像按钮（点了跳项目管理） */
.app-status-bar__stats {
  color: var(--content-secondary);
  cursor: pointer;
  white-space: nowrap;
}

/* 备份进度：进行中带呼吸圆点；完成/失败可点击清除 */
.app-status-bar__backup {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--content-secondary);
  cursor: pointer;
}

.app-status-bar__backup--running {
  color: var(--accent-primary);
  cursor: default;
}

.app-status-bar__backup--error {
  color: var(--accent-error);
}

.app-status-bar__backup-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: status-bar-pulse 1.2s ease-in-out infinite;
}

@keyframes status-bar-pulse {
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
}

/* 常驻错误：红字 + × 关闭，超长省略，hover 出完整 title */
.app-status-bar__error {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  max-width: 380px;
  color: var(--accent-error);
  white-space: nowrap;
}

.app-status-bar__error-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

.app-status-bar__error-close {
  flex: none;
  width: 16px;
  height: 16px;
  padding: 0;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}

.app-status-bar__error-close:hover {
  background: var(--surface-tertiary);
}
</style>
