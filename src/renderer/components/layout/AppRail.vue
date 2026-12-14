<template>
  <nav class="app-rail" :class="`is-style-${railIconStyle}`" :aria-label="t('mainPage.rail.navigation')">
    <img :src="appIcon" class="app-rail__logo" alt="小马过河Ai-ToolBox" />

    <NTooltip v-for="item in primaryItems" :key="item.key" placement="right" :show-arrow="false">
      <template #trigger>
        <button
          type="button"
          class="app-rail__item"
          :class="[`is-tone-${item.tone}`, { 'is-active': active === item.key }]"
          :aria-label="item.label"
          :aria-current="active === item.key ? 'page' : undefined"
          @click="emit('navigate', item.key)"
        >
          <span class="app-rail__chip"><NIcon :component="item.activeIcon" /></span>
        </button>
      </template>
      {{ item.label }}
    </NTooltip>

    <span class="app-rail__spacer" />

    <NTooltip v-if="showLauncher" placement="right" :show-arrow="false">
      <template #trigger>
        <button
          type="button"
          class="app-rail__item"
          :aria-label="launcherLabel"
          @click="emit('open-launcher')"
        >
          <span class="app-rail__chip"><NIcon><Search /></NIcon></span>
        </button>
      </template>
      {{ launcherLabel }}
    </NTooltip>

    <NTooltip placement="right" :show-arrow="false">
      <template #trigger>
        <button
          type="button"
          class="app-rail__item"
          :class="{ 'is-active': active === 'settings' }"
          :aria-label="t('mainPage.rail.settings')"
          :aria-current="active === 'settings' ? 'page' : undefined"
          @click="emit('navigate', 'settings')"
        >
          <span class="app-rail__chip"><NIcon><Settings /></NIcon></span>
        </button>
      </template>
      {{ t('mainPage.rail.settings') }}
    </NTooltip>
  </nav>
</template>

<script setup lang="ts">
import { computed, h, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { NIcon, NTooltip } from 'naive-ui'
import { FileText, Search, Settings, BrandGithub, Package, Users, Folder, FileDiff, Key } from '@vicons/tabler'
import type { AppView } from './types'
import { useRailAppearance } from '~/composables/useRailAppearance'
import { RAIL_APP_GLYPHS, type RailAppIconName } from '~/lib/utils/rail-app-icons'
import appIcon from '~/assets/images/logo.png'

const props = withDefaults(defineProps<{
  active: AppView
  showLauncher?: boolean
  launcherShortcut?: string
}>(), {
  showLauncher: false,
  launcherShortcut: ''
})

const emit = defineEmits<{
  navigate: [view: AppView]
  'open-launcher': []
}>()

const { t } = useI18n()
const { railIconStyle, loadRailIconStyle } = useRailAppearance()

onMounted(() => {
  void loadRailIconStyle()
})

// 圆角应用图标方案的符号：转成函数式组件喂给 NIcon 的 component 属性。
// 始终只有一个 NIcon 节点，切换方案只换 component 值，不增删 DOM 节点。
const appGlyphs = Object.fromEntries(
  Object.entries(RAIL_APP_GLYPHS).map(([name, nodes]) => [
    name,
    () => h('svg', { viewBox: '0 0 512 512', 'aria-hidden': 'true' },
      nodes.map(node => h(node.tag, node.attrs))),
  ]),
) as Record<RailAppIconName, () => ReturnType<typeof h>>

const primaryItems = computed(() => {
  const useAppIcon = railIconStyle.value === 'appicon'
  return [
    { key: 'prompts' as const, label: t('mainPage.rail.prompts'), tone: 'prompts' as const,
      activeIcon: useAppIcon ? appGlyphs.prompts : FileText },
    { key: 'github' as const, label: t('mainPage.rail.github'), tone: 'github' as const,
      activeIcon: useAppIcon ? appGlyphs.github : BrandGithub },
    { key: 'skillstore' as const, label: t('mainPage.rail.skillstore'), tone: 'skillstore' as const,
      activeIcon: useAppIcon ? appGlyphs.skillstore : Package },
    { key: 'agency' as const, label: t('mainPage.rail.agency'), tone: 'agency' as const,
      activeIcon: useAppIcon ? appGlyphs.agency : Users },
    { key: 'agentprojects' as const, label: t('mainPage.rail.agentprojects'), tone: 'agentprojects' as const,
      activeIcon: useAppIcon ? appGlyphs.agentprojects : Folder },
    { key: 'specsync' as const, label: t('mainPage.rail.specsync'), tone: 'specsync' as const,
      activeIcon: useAppIcon ? appGlyphs.specsync : FileDiff },
    { key: 'vault' as const, label: t('mainPage.rail.vault'), tone: 'vault' as const,
      activeIcon: useAppIcon ? appGlyphs.vault : Key },
  ]
})

const launcherLabel = computed(() => (
  props.launcherShortcut
    ? t('mainPage.rail.launcherWithShortcut', { shortcut: props.launcherShortcut })
    : t('mainPage.rail.launcher')
))
</script>

<style scoped>
.app-rail {
  display: flex;
  flex: none;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  width: var(--rail-width);
  min-height: 0;
  padding: 12px 0;
  border-right: 1px solid var(--border-default);
  background: var(--surface-secondary);
}

.app-rail__logo {
  display: block;
  flex: none;
  width: 32px;
  height: 32px;
  margin-bottom: 10px;
  border-radius: 6px;
}

.app-rail__spacer {
  flex: 1;
}

.app-rail__item {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--rail-item-size);
  height: var(--rail-item-size);
  padding: 0;
  border: 0;
  border-radius: var(--radius-panel);
  background: transparent;
  color: var(--rail-tone, var(--content-tertiary));
  font-size: var(--rail-icon-size);
  cursor: pointer;
}

.app-rail__item:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

/* 三套方案共用：chip 只负责尺寸与定位，背景由各方案自己给 */
.app-rail__chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--rail-chip-size);
  height: var(--rail-chip-size);
  border-radius: 12px;
  transition: background 120ms ease, outline-color 120ms ease;
}

/* A 描边换彩：图标本身就是彩色，悬停与激活只给极淡的底，不加底片 */
.app-rail.is-style-outline .app-rail__item:hover {
  background: color-mix(in srgb, var(--rail-tone, var(--content-tertiary)) 8%, transparent);
}

.app-rail.is-style-outline .app-rail__item.is-active {
  background: color-mix(in srgb, var(--rail-tone, var(--accent-primary)) 14%, transparent);
}

/* B 彩色底片：图标下面一块同色浅底 */
.app-rail.is-style-chip .app-rail__chip {
  background: color-mix(in srgb, var(--rail-tone, var(--content-tertiary)) 10%, transparent);
}

.app-rail.is-style-chip .app-rail__item:hover .app-rail__chip {
  background: color-mix(in srgb, var(--rail-tone, var(--content-tertiary)) 18%, transparent);
}

.app-rail.is-style-chip .app-rail__item.is-active .app-rail__chip {
  background: color-mix(in srgb, var(--rail-tone, var(--accent-primary)) 24%, transparent);
  outline: 1px solid color-mix(in srgb, var(--rail-tone, var(--accent-primary)) 30%, transparent);
  outline-offset: -1px;
}

/* C 圆角应用图标：浅色底板 + 同色淡环，彩色只留在符号上，不给整块底板上满色 */
.app-rail.is-style-appicon .app-rail__chip {
  background: color-mix(in srgb, var(--rail-tone, var(--content-tertiary)) 10%, transparent);
  outline: 1px solid color-mix(in srgb, var(--rail-tone, var(--content-tertiary)) 16%, transparent);
  outline-offset: -1px;
}

.app-rail.is-style-appicon .app-rail__chip :deep(svg) {
  width: var(--rail-glyph-size);
  height: var(--rail-glyph-size);
  color: var(--rail-tone, var(--content-tertiary));
}

.app-rail.is-style-appicon .app-rail__item:hover .app-rail__chip {
  background: color-mix(in srgb, var(--rail-tone, var(--content-tertiary)) 14%, transparent);
}

.app-rail.is-style-appicon .app-rail__item.is-active .app-rail__chip {
  background: color-mix(in srgb, var(--rail-tone, var(--accent-primary)) 18%, transparent);
  outline-color: color-mix(in srgb, var(--rail-tone, var(--accent-primary)) 28%, transparent);
}

/* 激活项外套一圈淡色选中环（40px 按钮 + 3px 偏移，约 46px），图标本身不缩放 */
.app-rail.is-style-appicon .app-rail__item.is-active {
  outline: 1px solid color-mix(in srgb, var(--rail-tone, var(--accent-primary)) 12%, transparent);
  outline-offset: 3px;
}

/* 每个入口一个固定色相；启动器与设置不设 tone，走中性灰 */
.is-tone-prompts { --rail-tone: var(--rail-icon-prompts); }
.is-tone-github { --rail-tone: var(--rail-icon-github); }
.is-tone-skillstore { --rail-tone: var(--rail-icon-skillstore); }
.is-tone-agency { --rail-tone: var(--rail-icon-agency); }
.is-tone-agentprojects { --rail-tone: var(--rail-icon-agentprojects); }
.is-tone-specsync { --rail-tone: var(--rail-icon-specsync); }
.is-tone-vault { --rail-tone: var(--rail-icon-vault); }
</style>
