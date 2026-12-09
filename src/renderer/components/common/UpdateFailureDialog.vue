<template>
    <UiModal :show="show" :title="t('about.updateFailedTitle')" @close="emit('close')">
        <p class="update-failure__desc">{{ description }}</p>

        <template #footer>
            <NButton @click="emit('close')">{{ t('common.close') }}</NButton>
            <NButton type="primary" :loading="opening" @click="handleOpenDownload">
                {{ t('about.openDownloadPage') }}
            </NButton>
        </template>
    </UiModal>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { NButton, useMessage } from 'naive-ui';
import UiModal from '@/components/ui/UiModal.vue';
import { openExternalUrl } from '~/lib/platform/shell';

const REPO_URL = 'https://github.com/zhen1hua/Ai-ToolBox';

const props = withDefaults(defineProps<{
    show: boolean;
    reason: 'pending' | 'install';
    error?: string;
    downloadUrl?: string;
}>(), {
    error: '',
    downloadUrl: ''
});

const emit = defineEmits<{ close: [] }>();
const { t } = useI18n();
const message = useMessage();
const opening = ref(false);

const description = computed(() => {
    if (props.reason === 'install') {
        return t('about.updateFailedInstallDesc', { error: props.error || t('about.updateDownloadFailedDesc') });
    }
    return t('about.updateFailedPendingDesc');
});

/** 所有更新失败兜底共用一个动作：去发布页手动下载安装包 */
const handleOpenDownload = async () => {
    opening.value = true;
    try {
        const url = props.downloadUrl || `${REPO_URL}/releases/latest`;
        const result = await openExternalUrl(url);
        if (!result.success) {
            message.error(t('about.openDownloadFailed'));
            return;
        }
        emit('close');
    } finally {
        opening.value = false;
    }
};
</script>

<style scoped>
.update-failure__desc {
    margin: 0;
    color: var(--content-secondary);
    font-size: var(--font-size-sm);
    line-height: 1.7;
}
</style>
