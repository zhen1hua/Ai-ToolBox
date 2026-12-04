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
                <span class="ui-mono about__version">{{ currentVersion }}</span>
            </UiSettingRow>
        </UiPanel>

        <UiPanel :title="t('about.projectInfo')" body="rows">
            <UiSettingRow :title="t('about.developer')"><span>{{ t('about.developerName') }}</span></UiSettingRow>
            <UiSettingRow :title="t('about.github')">
                <NButton text type="primary" @click="openGitHub">{{ t('about.githubRepo') }}</NButton>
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
import { onMounted } from 'vue';
import { useI18n } from 'vue-i18n';
import { NButton, NIcon, useMessage } from 'naive-ui';
import { Bug, Bulb } from '@vicons/tabler';
import UiPanel from '@/components/ui/UiPanel.vue';
import UiSettingRow from '@/components/ui/UiSettingRow.vue';
import appIcon from '~/assets/images/logo.png';
import { useUpdate } from '~/composables/useUpdate';
import { openExternalUrl } from '~/lib/platform/shell';

const { t } = useI18n();

// 版本信息（更新检查已移除，见 useUpdate.ts 顶部说明）
const { currentVersion, initVersion } = useUpdate();

// 状态管理
const message = useMessage();

// 打开 GitHub 仓库
const openGitHub = async () => {
    const result = await openExternalUrl('https://github.com/yarin-zhang/xiaoma-guohe');
    if (!result.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 打开问题报告页面
const openIssues = async () => {
    const result = await openExternalUrl('https://github.com/yarin-zhang/xiaoma-guohe/issues');
    if (!result.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 打开功能建议页面
const openFeatureRequest = async () => {
    const result = await openExternalUrl('https://github.com/yarin-zhang/xiaoma-guohe/issues/new?template=feature_request.md');
    if (!result.success) {
        message.error(t('about.openPageFailed'));
    }
};

// 组件挂载时初始化
onMounted(async () => {
    await initVersion();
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
</style>
