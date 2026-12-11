<template>
    <div class="about">
        <header class="about__head">
            <img :src="appIcon" :alt="t('about.appName')" class="about__logo" />
            <div class="about__titles">
                <h1 class="ui-title-page">{{ t('about.appName') }}</h1>
                <p class="about__description">{{ t('about.appDescription') }}</p>
            </div>
        </header>

        <UiPanel :title="t('about.versionInfo')" body="rows">
            <UiSettingRow :title="t('about.currentVersion')">
                <div class="about__inline">
                    <span class="ui-mono about__version">{{ currentVersion }}</span>
                    <NButton size="small" :loading="checking" :disabled="checking" @click="handleCheckForUpdates">
                        {{ t('about.checkForUpdates') }}
                    </NButton>
                </div>
            </UiSettingRow>

            <UiSettingRow v-if="hasUpdate" :title="t('about.latestVersion')">
                <div class="about__inline">
                    <span class="ui-mono about__version">v{{ lastResult?.latestVersion }}</span>
                    <span v-if="publishedText" class="about__secondary">{{ publishedText }}</span>
                </div>
            </UiSettingRow>

            <UiSettingRow v-if="hasUpdate" :title="t('about.newVersionAvailable')">
                <div class="about__update">
                    <!-- 下载中：进度条 + 取消 -->
                    <template v-if="downloading">
                        <div class="about__progress">
                            <NProgress type="line" :percentage="progressPercent ?? 0" :show-indicator="false"
                                :height="6" :processing="true" />
                            <span class="about__secondary">
                                {{ progressPercent === undefined
                                    ? t('about.downloadingUpdate')
                                    : t('about.downloadingPercent', { percent: progressPercent }) }}
                            </span>
                        </div>
                        <NButton text size="small" @click="handleCancelDownload">{{ t('about.cancelDownload') }}</NButton>
                    </template>

                    <!-- 已就绪：静默安装并重启 -->
                    <template v-else-if="readyToInstall && canAutoInstall">
                        <span class="about__ready">{{ t('about.updateReady') }}</span>
                        <NButton type="primary" size="small" :loading="installing" @click="handleInstall">
                            {{ t('about.restartToInstall', { version: `v${latestVersion}` }) }}
                        </NButton>
                        <!-- 应用一退出就看不到界面提示了，授权说明必须在点按钮之前就摆在这里 -->
                        <span v-if="needsElevation" class="about__secondary">{{ t('about.updateNeedsElevation') }}</span>
                    </template>

                    <!-- 便携版等内容：只能给下载入口 -->
                    <template v-else-if="readyToInstall">
                        <span class="about__secondary">{{ t('about.portableNoAutoInstall') }}</span>
                        <NButton size="small" @click="openDownload">{{ t('about.downloadNewVersion') }}</NButton>
                    </template>

                    <!-- 失败：原因 + 重试 -->
                    <template v-else-if="downloadFailed">
                        <span class="about__error">{{ progress.error || t('about.updateDownloadFailedDesc') }}</span>
                        <NButton type="primary" size="small" @click="handleDownload">{{ t('about.retryDownload') }}</NButton>
                    </template>

                    <!-- 还没开始：便携版/开发态也能下载，只是下完不能自己装 -->
                    <template v-else>
                        <NButton type="primary" size="small" @click="handleDownload">
                            {{ canAutoInstall ? t('about.downloadAndInstall') : t('about.downloadNewVersion') }}
                        </NButton>
                    </template>

                    <NButton v-if="lastResult?.releaseUrl" text size="small" @click="openReleaseNotes">
                        {{ t('about.viewReleaseNotes') }}
                    </NButton>
                </div>
            </UiSettingRow>

            <!-- 上次安装没跑完：给出可执行的补救动作，别只说失败了 -->
            <UiSettingRow v-if="pendingInstall" :title="t('about.pendingInstallFailed')">
                <div class="about__update">
                    <span class="about__error">{{ t('about.pendingInstallFailedDesc') }}</span>
                    <!-- 便携版/开发态重跑安装器也会失败，只留「打开所在文件夹」让人手动处理 -->
                    <NButton v-if="canAutoInstall" size="small" @click="handleInstall">{{ t('about.runInstaller') }}</NButton>
                    <NButton text size="small" @click="handleOpenInstallerFolder">{{ t('about.openInstallerFolder') }}</NButton>
                </div>
            </UiSettingRow>
        </UiPanel>

        <UiPanel :title="t('about.projectInfo')" body="rows">
            <UiSettingRow :title="t('about.developer')"><span>{{ t('about.developerName') }}</span></UiSettingRow>
            <UiSettingRow :title="t('about.wechat')"><span class="ui-mono">xmghrpa</span></UiSettingRow>
            <UiSettingRow :title="t('about.github')">
                <NButton text type="primary" @click="openGitHub">{{ t('about.githubRepo') }}</NButton>
            </UiSettingRow>
            <UiSettingRow :title="t('about.gitee')">
                <NButton text type="primary" @click="openGitee">{{ t('about.giteeRepo') }}</NButton>
            </UiSettingRow>
            <UiSettingRow :title="t('about.license')"><span>{{ t('about.licenseType') }}</span></UiSettingRow>
        </UiPanel>

        <UiPanel :title="t('about.feedbackSupport')">
            <div class="about__feedback">
                <NButton @click="openIssues">
                    <template #icon><NIcon><Bug /></NIcon></template>{{ t('about.reportIssue') }}
                </NButton>
                <NButton @click="openFeatureRequest">
                    <template #icon><NIcon><Bulb /></NIcon></template>{{ t('about.featureRequest') }}
                </NButton>
            </div>
        </UiPanel>
    </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { NButton, NIcon, NProgress, useMessage } from 'naive-ui';
import { Bug, Bulb } from '@vicons/tabler';
import UiPanel from '@/components/ui/UiPanel.vue';
import UiSettingRow from '@/components/ui/UiSettingRow.vue';
import appIcon from '~/assets/images/logo.png';
import { useUpdate } from '~/composables/useUpdate';
import { openExternalUrl } from '~/lib/platform/shell';

const REPO_URL = 'https://github.com/zhen1hua/Ai-ToolBox';
// 国内访问 GitHub 常不通，Gitee 镜像提供同一份发布包
const GITEE_URL = 'https://gitee.com/zhen1hua/Ai-ToolBox';

const { t } = useI18n();

// 版本信息、更新检查、下载与安装
const {
    currentVersion,
    checking,
    lastResult,
    hasUpdate,
    progress,
    pendingInstall,
    downloading,
    readyToInstall,
    downloadFailed,
    progressPercent,
    canAutoInstall,
    needsElevation,
    initVersion,
    checkForUpdate,
    startDownload,
    cancelDownload,
    installNow,
    refreshUpdateState,
} = useUpdate();

// 状态管理
const message = useMessage();

// 安装中：按钮转圈，等应用自己退出重启
const installing = ref(false);

const latestVersion = computed(() => lastResult.value?.latestVersion || progress.value.version || '');

// 发布日期按本地习惯显示，取不到就不显示这一行
const publishedText = computed(() => {
    const raw = lastResult.value?.publishedAt;
    if (!raw) return '';
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleDateString();
});

// 手动检查：结果只有三种，失败和已是最新都用轻提示反馈，有新版本直接开始下载
const handleCheckForUpdates = async () => {
    const result = await checkForUpdate();
    if (result.status === 'up-to-date') {
        message.success(t('about.alreadyLatest'));
        return;
    }
    if (result.status === 'error') {
        message.error(t('about.checkFailed'));
        return;
    }
    if (result.status === 'update-available') {
        void startDownload();
    }
};

const handleDownload = async () => {
    const result = await startDownload();
    if (!result.success && result.error) {
        message.error(result.error);
    }
};

const handleCancelDownload = async () => {
    await cancelDownload();
};

// 静默安装：成功后应用会退出重启；失败由统一兜底弹窗处理，这里不再重复弹轻提示
const handleInstall = async () => {
    installing.value = true;
    try {
        await installNow();
    } finally {
        installing.value = false;
    }
};

/** 打开安装包所在目录，安装没成功时用来手动双击 */
const handleOpenInstallerFolder = async () => {
    const filePath = pendingInstall.value?.filePath;
    if (!filePath) return;
    const dir = filePath.replace(/[\\/][^\\/]+$/, '');
    const result = await window.electronAPI?.shell.openPath(dir);
    if (!result?.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 兜底入口：装不了或不想等的时候，仍可以去发布页手动下载
const openDownload = async () => {
    const url = lastResult.value?.downloadUrl || lastResult.value?.releaseUrl || REPO_URL + '/releases';
    const result = await openExternalUrl(url);
    if (!result.success) {
        message.error(t('about.openDownloadFailed'));
    }
};

const openReleaseNotes = async () => {
    const url = lastResult.value?.releaseUrl;
    if (!url) return;
    const result = await openExternalUrl(url);
    if (!result.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 打开 GitHub 仓库
const openGitHub = async () => {
    const result = await openExternalUrl(REPO_URL);
    if (!result.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 打开 Gitee 镜像仓库（国内下载备用入口）
const openGitee = async () => {
    const result = await openExternalUrl(GITEE_URL);
    if (!result.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 打开问题报告页面
const openIssues = async () => {
    const result = await openExternalUrl(`${REPO_URL}/issues`);
    if (!result.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 打开功能建议页面
const openFeatureRequest = async () => {
    const result = await openExternalUrl(`${REPO_URL}/issues/new?template=feature_request.md`);
    if (!result.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 组件挂载时初始化：先补一次进度（刷新页面后主进程状态还在），再拉版本号
onMounted(async () => {
    await Promise.all([initVersion(), refreshUpdateState()]);
});
</script>

<style scoped>
.about {
    display: flex;
    flex-direction: column;
    gap: 16px;
}

.about__head {
    display: flex;
    align-items: center;
    gap: 16px;
}

.about__logo {
    display: block;
    flex: none;
    width: 56px;
    height: 56px;
    border-radius: 13px;
}

.about__titles {
    display: flex;
    flex-direction: column;
    gap: 2px;
}

.about__description {
    margin: 0;
    color: var(--content-secondary);
    font-size: var(--font-size-sm);
}

.about__version {
    font-size: var(--font-size-base);
}

.about__inline {
    display: inline-flex;
    align-items: center;
    gap: 8px;
}

.about__secondary {
    color: var(--content-secondary);
    font-size: var(--font-size-sm);
}

.about__feedback {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
}

/* 更新动作区：进度条独占一行，按钮在下面一行左对齐 */
.about__update {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    max-width: 520px;
}

.about__progress {
    display: flex;
    flex: 1 1 220px;
    align-items: center;
    gap: 10px;
    min-width: 200px;
}

.about__progress :deep(.n-progress) {
    flex: 1;
    margin: 0;
}

.about__ready {
    color: var(--accent-primary);
    font-weight: 500;
}

.about__error {
    flex: 1 1 240px;
    color: var(--accent-error);
    font-size: var(--font-size-sm);
    line-height: 1.5;
}
</style>
