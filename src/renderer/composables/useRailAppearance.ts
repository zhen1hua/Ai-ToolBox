import { readonly, ref } from 'vue'
import type { RailIconStyle } from '@shared/types/preferences'
import { preferencesClient } from '~/lib/platform/preferences'

/**
 * 左侧栏图标外观。三套方案共用同一套尺寸与色相，只有「图标怎么上色」不同：
 * - outline：描边换彩，悬停/激活用该色淡底
 * - chip：彩色底片，图标下面垫一块同色浅片
 * - appicon：圆角应用图标，浅色底板 + 同色相彩色符号
 *
 * 侧栏在设置页旁边常驻，所以状态放在模块级：设置页改一下，侧栏立刻跟着换，
 * 不用等下次启动，也不用组件之间传 props。
 */
const DEFAULT_RAIL_ICON_STYLE: RailIconStyle = 'outline'

export function normalizeRailIconStyle(value: unknown): RailIconStyle {
    return value === 'chip' || value === 'appicon' ? value : DEFAULT_RAIL_ICON_STYLE
}

const railIconStyle = ref<RailIconStyle>(DEFAULT_RAIL_ICON_STYLE)
let loadPromise: Promise<void> | null = null

/** 只改内存里的值，供设置页保存时同步侧栏；持久化仍由设置页统一提交 */
export function applyRailIconStyle(value: unknown): void {
    railIconStyle.value = normalizeRailIconStyle(value)
}

/** 从偏好设置里读一次（进程内只读一次，失败静默回落到默认值） */
export function loadRailIconStyle(): Promise<void> {
    if (loadPromise) return loadPromise

    loadPromise = preferencesClient.get()
        .then((prefs) => {
            applyRailIconStyle(prefs.railIconStyle)
        })
        .catch(() => {
            // 读不到就按默认值显示，不打断界面；下次进入设置页保存时会重新写入
            loadPromise = null
        })

    return loadPromise
}

export function useRailAppearance() {
    return {
        railIconStyle: readonly(railIconStyle),
        applyRailIconStyle,
        loadRailIconStyle,
    }
}
