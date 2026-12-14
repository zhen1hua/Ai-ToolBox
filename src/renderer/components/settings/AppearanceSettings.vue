<template>
    <UiPanel :title="t('appearance.title')">
        <div class="appearance">
            <span class="appearance__label">{{ t('appearance.theme') }}</span>
            <div class="theme-cards" role="radiogroup" :aria-label="t('appearance.theme')">
                <label v-for="option in themeOptions" :key="option.value" class="theme-card"
                    :class="{ 'is-selected': modelValue.themeSource === option.value }">
                    <span class="theme-preview" :class="`theme-preview--${option.value}`" :style="previewStyle" aria-hidden="true">
                        <template v-if="option.value === 'system'">
                            <span class="theme-preview__half theme-preview__half--light" />
                            <span class="theme-preview__half theme-preview__half--dark" />
                        </template>
                        <template v-else>
                            <span class="theme-preview__line" />
                            <span class="theme-preview__line theme-preview__line--short" />
                            <span class="theme-preview__button" />
                        </template>
                    </span>
                    <span class="theme-card__choice">
                        <input type="radio" name="theme-source" :value="option.value" :checked="modelValue.themeSource === option.value"
                            @change="handleUpdate(option.value)" />
                        {{ option.label }}
                    </span>
                </label>
            </div>

            <span class="appearance__label">{{ t('appearance.railIcon') }}</span>
            <div class="rail-styles" role="radiogroup" :aria-label="t('appearance.railIcon')">
                <label v-for="option in railStyleOptions" :key="option.value" class="rail-style"
                    :class="{ 'is-selected': modelValue.railIconStyle === option.value }">
                    <input type="radio" name="rail-icon-style" :value="option.value"
                        :checked="modelValue.railIconStyle === option.value"
                        @change="handleRailStyleUpdate(option.value)" />
                    <span class="rail-style__sample" :class="`rail-style__sample--${option.value}`" aria-hidden="true">
                        <span class="rail-style__dot"><b /></span>
                        <span class="rail-style__dot"><b /></span>
                        <span class="rail-style__dot"><b /></span>
                    </span>
                    <span class="rail-style__text">{{ option.label }}</span>
                </label>
            </div>
            <span class="appearance__hint">{{ t('appearance.railIconHint') }}</span>
        </div>
    </UiPanel>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { RailIconStyle } from '@shared/types/preferences'
import UiPanel from '@/components/ui/UiPanel.vue'
import { getCssVars } from '@/theme'

type ThemeSource = 'system' | 'light' | 'dark'

const props = defineProps<{
    modelValue: { themeSource: ThemeSource; railIconStyle: RailIconStyle }
}>()

const emit = defineEmits<{
    'update:modelValue': [value: { themeSource: ThemeSource; railIconStyle: RailIconStyle }]
}>()

const { t } = useI18n()

const themeOptions = computed(() => [
    { value: 'system' as const, label: t('appearance.auto') },
    { value: 'light' as const, label: t('appearance.light') },
    { value: 'dark' as const, label: t('appearance.dark') },
])

const railStyleOptions = computed(() => [
    { value: 'outline' as const, label: t('appearance.railIconOutline') },
    { value: 'chip' as const, label: t('appearance.railIconChip') },
    { value: 'appicon' as const, label: t('appearance.railIconAppicon') },
])

// 预览图固定画出浅色 / 深色界面的样子：颜色取自两套主题令牌，不随当前主题变化（和移动端同一套）
const lightVars = getCssVars('light')
const darkVars = getCssVars('dark')
const previewStyle = {
    '--preview-light-bg': lightVars['surface-primary'],
    '--preview-light-line': lightVars['border-default'],
    '--preview-light-accent': lightVars['accent-brand'],
    '--preview-dark-bg': darkVars['surface-body'],
    '--preview-dark-line': darkVars['border-default'],
    '--preview-dark-accent': darkVars['accent-brand'],
}

const handleUpdate = (value: ThemeSource) => {
    emit('update:modelValue', { themeSource: value, railIconStyle: props.modelValue.railIconStyle })
}

const handleRailStyleUpdate = (value: RailIconStyle) => {
    emit('update:modelValue', { themeSource: props.modelValue.themeSource, railIconStyle: value })
}
</script>

<style scoped>
.appearance {
    display: flex;
    flex-direction: column;
    gap: 12px;
}

.appearance__label {
    color: var(--content-secondary);
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-medium);
}

.appearance__hint {
    color: var(--content-tertiary);
    font-size: var(--font-size-xs);
}

.theme-cards {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
}

.theme-card {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-panel);
    background: var(--surface-primary);
    cursor: pointer;
}

.theme-card:hover {
    border-color: var(--border-strong);
}

.theme-card.is-selected {
    border-color: var(--accent-soft-border);
    background: var(--accent-soft);
}

.theme-card:focus-within {
    outline: 2px solid var(--accent-primary);
    outline-offset: 1px;
}

/*
 * 三张预览一样高：高度含内边距和描边（border-box），「跟随系统」没有内边距也不会变矮。
 * 描边用 outline 画在最上层，「跟随系统」左右两半铺满后仍能看到外框
 */
.theme-preview {
    display: flex;
    flex-direction: column;
    gap: 6px;
    box-sizing: border-box;
    height: 72px;
    padding: 10px;
    overflow: hidden;
    border-radius: var(--radius-control);
    outline: 1px solid var(--border-default);
    outline-offset: -1px;
}

.theme-preview--system {
    flex-direction: row;
    gap: 0;
    padding: 0;
}

.theme-preview__half {
    flex: 1;
}

.theme-preview__half--light,
.theme-preview--light {
    background: var(--preview-light-bg);
}

.theme-preview__half--dark,
.theme-preview--dark {
    background: var(--preview-dark-bg);
}

.theme-preview__line {
    width: 60%;
    height: 6px;
    border-radius: 3px;
    background: var(--preview-light-line);
}

.theme-preview__line--short {
    width: 40%;
}

.theme-preview--dark .theme-preview__line {
    background: var(--preview-dark-line);
}

.theme-preview__button {
    width: 36px;
    height: 14px;
    margin-top: auto;
    border-radius: 4px;
    background: var(--preview-light-accent);
}

.theme-preview--dark .theme-preview__button {
    background: var(--preview-dark-accent);
}

.theme-card__choice {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--content-primary);
    font-size: var(--font-size-base);
}

.theme-card__choice input {
    margin: 0;
    accent-color: var(--accent-primary);
}

.theme-card__choice input:focus-visible {
    outline: none;
}

/* 侧栏图标外观：三段并排，每段带一个三色小样，选中的描边用强调色 */
.rail-styles {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
}

.rail-style {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 12px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-panel);
    background: var(--surface-primary);
    cursor: pointer;
}

.rail-style:hover {
    border-color: var(--border-strong);
}

.rail-style.is-selected {
    border-color: var(--accent-soft-border);
    background: var(--accent-soft);
}

.rail-style:focus-within {
    outline: 2px solid var(--accent-primary);
    outline-offset: 1px;
}

.rail-style input {
    margin: 0;
    accent-color: var(--accent-primary);
}

.rail-style input:focus-visible {
    outline: none;
}

.rail-style__text {
    color: var(--content-primary);
    font-size: var(--font-size-base);
    white-space: nowrap;
}

.rail-style__sample {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 6px;
    border-radius: var(--radius-control);
    background: var(--surface-secondary);
}

/* 小样直接用侧栏的三个色相，配色和真实侧栏一致 */
.rail-style__dot {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 14px;
    height: 14px;
    border-radius: 4px;
}

.rail-style__dot:nth-child(1) { --dot-tone: var(--rail-icon-prompts, var(--accent-primary)); }
.rail-style__dot:nth-child(2) { --dot-tone: var(--rail-icon-skillstore, var(--accent-primary)); }
.rail-style__dot:nth-child(3) { --dot-tone: var(--rail-icon-vault, var(--accent-primary)); }

.rail-style__dot b {
    display: block;
    width: 6px;
    height: 6px;
    border-radius: 2px;
    background: var(--dot-tone);
}

.rail-style__sample--outline .rail-style__dot b {
    width: 9px;
    height: 9px;
    border-radius: 3px;
}

.rail-style__sample--chip .rail-style__dot {
    background: color-mix(in srgb, var(--dot-tone) 14%, transparent);
}

/* 小样用「浅色方片 + 彩色内块」示意圆角应用图标，不引入硬编码的数字阴影 */
.rail-style__sample--appicon .rail-style__dot {
    background: color-mix(in srgb, var(--dot-tone) 10%, transparent);
    outline: 1px solid color-mix(in srgb, var(--dot-tone) 16%, transparent);
    outline-offset: -1px;
}

.rail-style__sample--appicon .rail-style__dot b {
    width: 8px;
    height: 8px;
    border-radius: 2px;
}

@media (max-width: 640px) {
    .theme-cards {
        grid-template-columns: minmax(0, 1fr);
    }
}
</style>
