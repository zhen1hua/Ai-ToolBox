import { createApp, defineComponent, h, nextTick } from 'vue';
import { NConfigProvider } from 'naive-ui';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import i18n from '../../src/renderer/i18n';
import AppRail from '../../src/renderer/components/layout/AppRail.vue';
import { getCssVars, getThemeOverrides } from '../../src/renderer/theme';
import { displayAccelerator } from '../../src/renderer/lib/utils/accelerator';
import { applyRailIconStyle, normalizeRailIconStyle } from '../../src/renderer/composables/useRailAppearance';
import { RAIL_APP_GLYPHS } from '../../src/renderer/lib/utils/rail-app-icons';

describe('desktop app shell', () => {
  let app: ReturnType<typeof createApp> | undefined;
  let container: HTMLDivElement | undefined;

  const mountRail = async (props: Record<string, unknown>) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    app = createApp(defineComponent({
      setup: () => () => h(NConfigProvider, { themeOverrides: getThemeOverrides('light') }, {
        default: () => h(AppRail, props),
      }),
    }));
    app.use(i18n);
    i18n.global.locale.value = 'zh-CN';
    app.mount(container);
    await nextTick();
    return container;
  };

  afterEach(() => {
    app?.unmount();
    container?.remove();
    app = undefined;
    container = undefined;
  });

  it('marks the current view and navigates from the rail', async () => {
    const views: string[] = [];
    const root = await mountRail({ active: 'prompts', onNavigate: (view: string) => views.push(view) });
    const current = root.querySelector('[aria-current="page"]');

    expect(current?.getAttribute('aria-label')).toBe('提示词');
    expect(current?.classList.contains('is-active')).toBe(true);
    root.querySelector<HTMLButtonElement>('[aria-label="提示词"]')!.click();
    root.querySelector<HTMLButtonElement>('[aria-label="设置"]')!.click();
    expect(views).toEqual(['prompts', 'settings']);
  });

  it('only shows the launcher entry when global shortcuts are available', async () => {
    let root = await mountRail({ active: 'prompts' });
    expect(root.querySelector('[aria-label^="启动器"]')).toBeNull();
    app?.unmount();
    container?.remove();

    root = await mountRail({ active: 'prompts', showLauncher: true, launcherShortcut: '⌥Space' });
    expect(root.querySelector('[aria-label="启动器（⌥Space）"]')).not.toBeNull();
  });

  it('formats accelerators for macOS and other platforms', () => {
    expect(displayAccelerator('Alt+Space', true)).toBe('⌥Space');
    expect(displayAccelerator('CommandOrControl+Shift+G', true)).toBe('⌘⇧G');
    expect(displayAccelerator('CommandOrControl+Shift+G', false)).toBe('Ctrl+Shift+G');
  });

  it('gives every rail entry its own tone color and takes sizes from tokens', async () => {
    const root = await mountRail({ active: 'prompts' });
    const tones = ['prompts', 'github', 'skillstore', 'agency', 'agentprojects', 'specsync', 'vault'];
    for (const tone of tones) {
      expect(root.querySelector(`.is-tone-${tone}`), tone).not.toBeNull();
    }
    // 七个色相互不相同：否则「彩色」退化成两三个颜色重复用
    const light = getCssVars('light');
    const colors = tones.map(tone => light[`rail-icon-${tone}`]);
    expect(colors.every(Boolean)).toBe(true);
    expect(new Set(colors).size).toBe(tones.length);
    // 深色主题单独一套，不能直接复用浅色值（深底上会发灰）
    const dark = getCssVars('dark');
    expect(tones.map(tone => dark[`rail-icon-${tone}`])).not.toEqual(colors);
    // 尺寸走令牌，不在组件里写死
    expect(light['rail-item-size']).toBe('40px');
    expect(light['rail-chip-size']).toBe('36px');
    expect(light['rail-icon-size']).toBe('24px');
    expect(light['rail-glyph-size']).toBe('20px');
    expect(light['rail-width']).toBe('56px');
    const source = readFileSync('src/renderer/components/layout/AppRail.vue', 'utf8');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toContain('NIcon :size');
  });

  it('defaults to the colored-outline style and keeps a single icon layer across the three looks', async () => {
    applyRailIconStyle('outline');
    const root = await mountRail({ active: 'prompts' });
    const rail = () => root.querySelector('.app-rail')!;

    expect(rail().classList.contains('is-style-outline')).toBe(true);
    expect(root.querySelectorAll('.app-rail__chip svg')).toHaveLength(8);
    expect(root.querySelector('.app-rail__chip svg')?.getAttribute('viewBox')).toBe('0 0 24 24');

    // 每个位置只有一个 <NIcon>，切换只换 component 值：不增删节点，就不会叠出重影
    const railSource = readFileSync('src/renderer/components/layout/AppRail.vue', 'utf8');
    expect(railSource).not.toContain('app-rail__ghost');
    expect(railSource).not.toContain('is-style-duotone');
    expect(railSource.match(/<NIcon/g)).toHaveLength(3);
    // 底板只能是低饱和混色，不能给整块 chip 上满色
    const chipRule = railSource.match(/\.is-style-appicon\s+\.app-rail__chip\s*\{[^}]*\}/)?.[0] ?? '';
    expect(chipRule).toMatch(/color-mix\([^;]*10%/);
    expect(chipRule).not.toMatch(/background:\s*var\(--rail-tone/);
    expect(railSource).toContain('var(--rail-glyph-size)');

    applyRailIconStyle('chip');
    await nextTick();
    expect(rail().classList.contains('is-style-chip')).toBe(true);
    expect(root.querySelectorAll('.app-rail__chip svg')).toHaveLength(8);

    applyRailIconStyle('appicon');
    await nextTick();
    expect(rail().classList.contains('is-style-appicon')).toBe(true);
    expect(root.querySelectorAll('.app-rail__chip svg')).toHaveLength(8);
    // 符号来源真的换了：ionicons 是 512 视图，tabler 是 24 视图
    expect(root.querySelector('.app-rail__chip svg')?.getAttribute('viewBox')).toBe('0 0 512 512');

    applyRailIconStyle('outline');
    await nextTick();
    expect(root.querySelectorAll('.app-rail__chip svg')).toHaveLength(8);
    expect(root.querySelector('.app-rail__chip svg')?.getAttribute('viewBox')).toBe('0 0 24 24');
  });

  it('parses the seven rounded-app-icon symbols, including outline strokes and circles', () => {
    const glyphs = RAIL_APP_GLYPHS;
    expect(Object.keys(glyphs)).toEqual(['prompts', 'github', 'skillstore', 'agency', 'agentprojects', 'specsync', 'vault']);
    for (const [name, nodes] of Object.entries(glyphs)) {
      expect(nodes.length, name).toBeGreaterThan(0);
      expect(nodes.every(node => node.attrs.fill), name).toBe(true);
    }
    // ionicons 的 outline 类定义在 shadow DOM 里，解析时必须还原成显式描边属性
    expect(glyphs.prompts.some(node => node.attrs.stroke === 'currentColor')).toBe(true);
    expect(glyphs.specsync.some(node => node.tag === 'circle')).toBe(true);
    expect(glyphs.github.every(node => node.attrs.fill === 'currentColor')).toBe(true);
    const source = readFileSync('src/renderer/lib/utils/rail-app-icons.ts', 'utf8');
    expect(source).toContain('github.com/ionic-team/ionicons');
    expect(source).toContain('MIT');
  });

  it('falls back to the outline style for unknown or retired stored values', () => {
    expect(normalizeRailIconStyle('chip')).toBe('chip');
    expect(normalizeRailIconStyle('appicon')).toBe('appicon');
    expect(normalizeRailIconStyle('outline')).toBe('outline');
    expect(normalizeRailIconStyle('duotone')).toBe('outline');
    expect(normalizeRailIconStyle('rainbow')).toBe('outline');
    expect(normalizeRailIconStyle(undefined)).toBe('outline');
  });
});
