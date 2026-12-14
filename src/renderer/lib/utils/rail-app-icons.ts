/**
 * 侧栏「圆角应用图标」方案的符号数据。
 *
 * 引用项目：ionicons (https://github.com/ionic-team/ionicons)，License: MIT。
 * `ionicons/icons` 导出的是 `data:image/svg+xml;utf8,...` 字符串，这里只提取内部图形元素，
 * 由 AppRail 用 Vue 的 h() 渲染成内联 <svg>，颜色交给 --rail-tone 控制。
 * 不注册 ion-icon 自定义元素、不引入 Web Component 运行时、不使用 v-html。
 */
import {
    documentTextOutline,
    logoGithub,
    cubeOutline,
    peopleOutline,
    folderOutline,
    gitCompareOutline,
    keyOutline,
} from 'ionicons/icons'

export type RailAppIconName = 'prompts' | 'github' | 'skillstore' | 'agency' | 'agentprojects' | 'specsync' | 'vault'

export interface RailGlyphNode {
    tag: string
    attrs: Record<string, string>
}

const SOURCES: Record<RailAppIconName, string> = {
    prompts: documentTextOutline,
    github: logoGithub,
    skillstore: cubeOutline,
    agency: peopleOutline,
    agentprojects: folderOutline,
    specsync: gitCompareOutline,
    vault: keyOutline,
}

/**
 * ionicons 的 outline 变体靠 `ionicon-fill-none` / `ionicon-stroke-width` 两个 CSS 类
 * （定义在 ion-icon 的 shadow DOM 里）决定描边；内联渲染拿不到这些样式，所以在这里
 * 显式还原成 fill: none + stroke: currentColor + stroke-width: 32（512 视图下约 6.25%）。
 */
function parseGlyph(dataUri: string): RailGlyphNode[] {
    const svg = decodeURIComponent(dataUri.replace(/^data:image\/svg\+xml;utf8,/, ''))
    const nodes: RailGlyphNode[] = []
    const elementPattern = /<(path|circle|rect|polyline|polygon|ellipse|line)\b([^>]*)\/?>/g

    for (const [, tag, rawAttrs] of svg.matchAll(elementPattern)) {
        const attrs: Record<string, string> = {}
        for (const [, key, value] of rawAttrs.matchAll(/([A-Za-z-]+)='([^']*)'/g)) {
            if (key === 'class') continue
            attrs[key] = value
        }
        const isOutline = /ionicon-fill-none/.test(rawAttrs)
        attrs.fill = isOutline ? 'none' : 'currentColor'
        if (isOutline) {
            attrs.stroke = 'currentColor'
            attrs['stroke-width'] = '32'
        }
        nodes.push({ tag, attrs })
    }

    return nodes
}

export const RAIL_APP_GLYPHS: Record<RailAppIconName, RailGlyphNode[]> = Object.fromEntries(
    Object.entries(SOURCES).map(([name, uri]) => [name, parseGlyph(uri)]),
) as Record<RailAppIconName, RailGlyphNode[]>
