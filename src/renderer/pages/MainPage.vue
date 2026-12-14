<script setup lang="ts">
import { ref, nextTick, watch, onMounted, onBeforeUnmount } from 'vue'
import { PlatformDetector } from '@shared/platform'

import SettingsPage from './SettingsPage.vue'
import PromptsPage from './PromptsPage.vue'
import GithubProjectsPage from './GithubProjectsPage.vue'
import SkillStorePage from './SkillStorePage.vue'
import AgentProjectsPage from './AgentProjectsPage.vue'
import AgencyAgentsPage from './AgencyAgentsPage.vue'
import SpecSyncPage from './SpecSyncPage.vue'
import VaultPage from './VaultPage.vue'
import AppRail from '~/components/layout/AppRail.vue'
import AppStatusBar from '~/components/layout/AppStatusBar.vue'
import SyncConflictModal from '~/components/sync/SyncConflictModal.vue'
import ClipboardCandidateHost from '~/components/vault/ClipboardCandidateHost.vue'
import type { AppView } from '~/components/layout/types'
import { useLauncherShortcut } from '~/composables/useLauncherShortcut'
import { useAppLock } from '~/composables/useAppLock'

const currentView = ref<AppView>('prompts')
const settingsTargetSection = ref<string>()
/** 设置里的模型页是否要在挂载后立刻打开添加向导（从引导页「连接模型」过来时为 true） */
const autoCreateModel = ref(false)
const capabilities = PlatformDetector.getCapabilities()
const launcher = useLauncherShortcut()
const appLock = useAppLock()

/** 未解锁时提示词与密钥库不可用；进入这两页前先弹解锁 */
const guardNavigation = (view: AppView): boolean => {
    if (appLock.canNavigate(view)) return true
    appLock.requestUnlock(view)
    return false
}

// 解锁后自动跳到刚才被拦下的视图
watch(appLock.pendingView, view => {
    if (!view) return
    const target = appLock.consumePendingView()
    if (!target) return
    settingsTargetSection.value = undefined
    currentView.value = target as AppView
})

// 进入「仅使用其它功能」的受限模式时，当前若停在提示词/密钥库页，退出到设置页
watch(appLock.restricted, restricted => {
    if (!restricted) return
    if (!appLock.isProtectedView(currentView.value)) return
    void canLeave('settings').then(allowed => {
        if (allowed && appLock.restricted.value) currentView.value = 'settings'
    })
})

// 组件引用
const promptManagementPageRef = ref()

// 提示词页切走时会被卸载，未保存的草稿和修改会跟着丢掉，所以离开前先让它确认
const canLeave = async (target: AppView) => {
    if (currentView.value !== 'prompts' || target === 'prompts') return true
    return (await promptManagementPageRef.value?.confirmLeave?.()) ?? true
}

// 从提示词引导页去连接模型时为 true：保存好配置后回到提示词页，引导页里写的描述还在，可以直接生成
const returnToPromptsAfterModelSaved = ref(false)

const handleNavigate = async (view: AppView) => {
    if (!guardNavigation(view)) return
    if (!(await canLeave(view))) return
    currentView.value = view
    returnToPromptsAfterModelSaved.value = false
    // 如果不是通过特定方式打开设置页面，重置目标区域
    if (view !== 'settings') {
        settingsTargetSection.value = undefined
    }
}

const handleNavigateToAIConfig = async (options?: { returnToPrompts?: boolean }) => {
    if (!guardNavigation('settings')) return
    if (!(await canLeave('settings'))) return
    // 模型已并入设置：跳设置内的「模型」，并带上 autoCreateModel 直接打开添加向导
    returnToPromptsAfterModelSaved.value = Boolean(options?.returnToPrompts)
    settingsTargetSection.value = undefined
    currentView.value = 'settings'
    await nextTick()
    settingsTargetSection.value = 'models'
    autoCreateModel.value = true
}

const handleModelConfigSaved = () => {
    // 向导关掉之后不再重复自动打开
    autoCreateModel.value = false
    if (!returnToPromptsAfterModelSaved.value) return
    returnToPromptsAfterModelSaved.value = false
    currentView.value = 'prompts'
}

const handleOpenSettings = async (targetSection?: string) => {
    if (!guardNavigation('settings')) return
    if (!(await canLeave('settings'))) return
    returnToPromptsAfterModelSaved.value = false
    // 从普通入口进设置时不要自动弹添加模型向导
    autoCreateModel.value = false
    // 先清空旧目标，确保在设置页内切换后重复点击同一入口仍会触发定位。
    settingsTargetSection.value = undefined;
    currentView.value = 'settings'
    if (targetSection) {
        await nextTick();
        settingsTargetSection.value = targetSection;
    }
};

// 启动器快捷键没设置或不可用时，主导航的启动器按钮把用户带到快捷键设置
const handleOpenLauncher = async () => {
    if (launcher.status.value === 'ready') {
        await launcher.openLauncher()
        return
    }
    await handleOpenSettings('shortcuts')
}

let removeShortcutNavigation: (() => void) | undefined
onMounted(() => {
    if (!window.electronAPI?.shortcuts?.onNavigateMain) return
    removeShortcutNavigation = window.electronAPI.shortcuts.onNavigateMain(async ({ target, promptUUID }) => {
        if (target === 'shortcuts') {
            handleOpenSettings('shortcuts')
            return
        }
        if (!guardNavigation('prompts')) return
        currentView.value = 'prompts'
        await nextTick()
        if (target === 'new-prompt') promptManagementPageRef.value?.createPrompt?.()
        else if (promptUUID) await promptManagementPageRef.value?.openPromptByUUID?.(promptUUID)
    })
})
onBeforeUnmount(() => removeShortcutNavigation?.())
</script>

<template>
    <div class="app-shell">
        <div class="app-shell__body">
            <AppRail
                :active="currentView"
                :show-launcher="capabilities.globalShortcuts && launcher.available"
                :launcher-shortcut="launcher.label.value"
                @navigate="handleNavigate"
                @open-launcher="handleOpenLauncher"
            />
            <main class="app-shell__content">
                <PromptsPage v-if="currentView === 'prompts'" ref="promptManagementPageRef"
                    @navigate-to-ai-config="handleNavigateToAIConfig" @open-settings="handleOpenSettings" />
                <SettingsPage v-else-if="currentView === 'settings'" :target-section="settingsTargetSection"
                    :auto-create-model="autoCreateModel" @model-config-saved="handleModelConfigSaved" />
                <GithubProjectsPage v-else-if="currentView === 'github'" />
                <SkillStorePage v-else-if="currentView === 'skillstore'" @open-settings="handleOpenSettings('data-management#skill-download')" />
                <AgentProjectsPage v-else-if="currentView === 'agentprojects'" />
                <AgencyAgentsPage v-else-if="currentView === 'agency'" />
                <SpecSyncPage v-else-if="currentView === 'specsync'" />
                <VaultPage v-else-if="currentView === 'vault'" />
            </main>
        </div>
        <AppStatusBar @open-settings="handleOpenSettings" @navigate="(view: string) => handleNavigate(view as AppView)" />
        <SyncConflictModal />
        <!-- 剪贴板密钥候选弹窗：挂在根部，任何页面都能弹 -->
        <ClipboardCandidateHost />
    </div>
</template>

<style scoped>
.app-shell {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100vh;
    min-height: 0;
    overflow: hidden;
    background: var(--surface-primary);
}

.app-shell__body {
    display: flex;
    flex: 1;
    min-height: 0;
}

.app-shell__content {
    flex: 1;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    background: var(--surface-primary);
}
</style>
