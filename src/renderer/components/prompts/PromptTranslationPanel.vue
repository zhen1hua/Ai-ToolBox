<template>
    <div class="prompt-translation">
        <div v-if="loading" class="prompt-translation__status">
            <NSpin :size="14" />
        </div>
        <template v-else-if="record">
            <p v-if="localEdited" class="ui-help prompt-translation__note">
                {{ t('promptPage.translationLocalEdited') }}
            </p>
            <p v-if="record.titleZh" class="prompt-translation__title">{{ record.titleZh }}</p>
            <pre class="prompt-translation__text">{{ record.contentZh }}</pre>
        </template>
        <p v-else class="ui-help prompt-translation__empty">{{ t('promptPage.translationMissing') }}</p>
    </div>
</template>

<script setup lang="ts">
/**
 * 只读译文页签：角色库导入的提示词在这里看中文。
 *
 * 译文不进提示词库，按导入时记下的 `blob:` 锚点前缀读角色库的译文缓存，
 * 与角色库预览弹窗共用同一份数据：正文没变就命中，上游覆盖后锚点更新，
 * 旧缓存自动失效。本机改过正文时，缓存里的译文对应的是导入时的上游原文，要说明这一点。
 */
import { ref, watch } from 'vue'
import { NSpin } from 'naive-ui'
import { useI18n } from 'vue-i18n'
import type { PromptWithRelations } from '@shared/types/database'
import type { AgencyTranslationRecord } from '@shared/agency-agents-translation'
import { contentSha, readProvenance } from '@shared/agency-agents-update'
import { SOURCE_ID_RE } from '@shared/prompt-sources'

const props = defineProps<{
    /** 已保存的提示词；新建时为 null（新建没有 `blob:` 锚点，页签根本不出现） */
    prompt: PromptWithRelations | null
}>()

const { t } = useI18n()

const loading = ref(false)
const record = ref<AgencyTranslationRecord | null>(null)
const localEdited = ref(false)

watch(
    () => [props.prompt?.id, props.prompt?.content] as const,
    async () => {
        record.value = null
        localEdited.value = false
        const prov = readProvenance(props.prompt?.tags)
        if (!prov.upstreamSha) return
        loading.value = true
        try {
            const agency = window.electronAPI?.agency
            // 入库草稿的 tags 首位是来源 id：显式绑定来源目录读译文，切源后也能读对
            const sourceTag = Array.isArray(props.prompt?.tags) ? props.prompt.tags[0] : ''
            const sourceId = typeof sourceTag === 'string' && SOURCE_ID_RE.test(sourceTag) ? sourceTag : undefined
            const cached = agency?.getTranslationByPrefix
                ? await agency.getTranslationByPrefix(
                    sourceId ? { shaPrefix: prov.upstreamSha, sourceId } : { shaPrefix: prov.upstreamSha }
                )
                : null
            // 只有真正翻过正文才算有译文：只翻过标题/简介的记录不足以展示
            record.value = cached && cached.contentZh ? cached : null
            if (prov.contentSha) {
                localEdited.value = contentSha(props.prompt?.content ?? '') !== prov.contentSha
            }
        } catch {
            record.value = null
        } finally {
            loading.value = false
        }
    },
    { immediate: true }
)
</script>

<style scoped>
.prompt-translation {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-height: 0;
}

.prompt-translation__status {
    display: flex;
    justify-content: center;
    padding: 24px 0;
}

.prompt-translation__note {
    margin: 0;
}

.prompt-translation__title {
    margin: 0;
    font-weight: 600;
}

/* 与正文编辑区同款阅读体验：等宽、保留换行、可滚动 */
.prompt-translation__text {
    flex: 1;
    min-height: 0;
    margin: 0;
    padding: 12px;
    overflow: auto;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-card, 8px);
    background: var(--surface-secondary, transparent);
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 13px;
    line-height: 1.6;
    white-space: pre-wrap;
    word-break: break-word;
}

.prompt-translation__empty {
    margin: 0;
    padding: 16px 0;
}
</style>
