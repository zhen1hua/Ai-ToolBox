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

    <!-- 更新：下载中显示百分比，下完变成「重启并安装」，失败点一下重试 -->
    <button
      v-if="updateLabel"
      type="button"
      class="app-status-bar__item app-status-bar__update"
      :class="{ 'app-status-bar__update--error': downloadFailed }"
      :title="updateTitle"
      @click="handleUpdateClick"
    >
      {{ updateLabel }}
    </button>

    <span v-if="currentVersion" class="app-status-bar__version">v{{ currentVersion }}</span>

    <!-- 安装/提权等失败统一走这个兜底弹窗，主按钮打开发布页手动下载 -->
    <UpdateFailureDialog
      :show="showFailureDialog"
      :reason="failureInfo?.reason ?? 'install'"
      :error="failureInfo?.error"
      :download-url="failureDownloadUrl"
      @close="closeFailureDialog"
    />
  </footer>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { NTooltip } from 'naive-ui'
import CloudSyncStatusIndicator from '~/components/common/CloudSyncStatusIndicator.vue'
import UpdateFailureDialog from '~/components/common/UpdateFailureDialog.vue'
import { useLauncherShortcut } from '~/composables/useLauncherShortcut'
import { useStatusBarFeed } from '~/composables/useStatusBarFeed'
import { useUpdate } from '~/composables/useUpdate'

const emit = defineEmits<{
  'open-settings': [section: string]
  'navigate': [view: string]
}>()

const REPO_URL = 'https://github.com/zhen1hua/Ai-ToolBox'

const { t } = useI18n()
const launcher = useLauncherShortcut()
const {
  currentVersion,
  lastResult,
  hasUpdate,
  progress,
  downloading,
  readyToInstall,
  downloadFailed,
  progressPercent,
  updateFailure,
  initVersion,
  checkOnStartup,
  startDownload,
  installNow,
  refreshUpdateState,
} = useUpdate()
const cliRunning = ref(false)
const feed = useStatusBarFeed()

/** 关掉的失败不再反复弹：用 reason + 版本 + 时间区分同一次失败 */
const dismissedFailureKey = ref('')
const failureKey = (failure: { reason: string; version?: string; at: string }): string =>
  `${failure.reason}|${failure.version ?? ''}|${failure.at}`
const failureInfo = computed(() => {
  const failure = updateFailure.value
  if (!failure || dismissedFailureKey.value === failureKey(failure)) return null
  return failure
})
const showFailureDialog = computed(() => !!failureInfo.value)
const failureDownloadUrl = computed(
  () => lastResult.value?.downloadUrl || lastResult.value?.releaseUrl || `${REPO_URL}/releases/latest`
)
const closeFailureDialog = (): void => {
  if (updateFailure.value) dismissedFailureKey.value = failureKey(updateFailure.value)
}

/** 启动后延迟检查更新：等首屏渲染完再发请求，别和启动时的其他网络请求抢带宽 */
const STARTUP_CHECK_DELAY_MS = 6000
let startupCheckTimer: ReturnType<typeof setTimeout> | null = null

const latestVersion = computed(() => lastResult.value?.latestVersion || progress.value.version || '')

/**
 * 状态栏那一条更新文案。四种状态共用一个按钮：
 * 下载中给百分比（点了去看详情）、下完提示重启安装、失败提示重试、仅发现新版本时点了开始下载。
 */
const updateLabel = computed(() => {
  if (downloading.value) {
    const percent = progressPercent.value
    return percent === undefined ? t('about.downloadingUpdate') : t('about.downloadingPercent', { percent })
  }
  if (readyToInstall.value) return t('about.updateReady')
  if (downloadFailed.value) return t('about.updateDownloadFailed')
  if (hasUpdate.value) return t('about.updateFound', { version: latestVersion.value })
  return ''
})

const updateTitle = computed(() => {
  if (readyToInstall.value) return t('about.restartToInstall', { version: `v${latestVersion.value}` })
  if (downloadFailed.value) return progress.value.error || t('about.updateDownloadFailedDesc')
  return t('about.newVersionDesc', { version: latestVersion.value })
})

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
 * 点状态栏的更新提示：按当前阶段决定动作。
 * 已下好就装（应用会退出重启），失败就重试，只发现新版本就开始下载，下载中点了打开关于页看进度。
 */
async function handleUpdateClick(): Promise<void> {
  if (readyToInstall.value) {
    await installNow()
    return
  }
  if (downloading.value) {
    emit('open-settings', 'about')
    return
  }
  await startDownload()
}

onMounted(async () => {
  window.addEventListener('focus', handleFocus)
  void refreshCliStatus()
  await initVersion()
  // 刷新页面后主进程的下载进度还在，先补一次，避免状态栏一片空白
  void refreshUpdateState()

  startupCheckTimer = setTimeout(() => {
    startupCheckTimer = null
    void (async () => {
      const available = await checkOnStartup()
      // 发现新版本就自动开始下载，不需要用户再点一次
      if (available) void startDownload()
    })()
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

/* 下载失败：转成红色，提示需要用户处理 */
.app-status-bar__update--error {
  color: var(--accent-error);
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
