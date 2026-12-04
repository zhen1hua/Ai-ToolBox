import { reactive } from 'vue'

/**
 * 底部状态栏的跨页面共享通道（模块级单例）。
 *
 * 三类内容：
 * - projectStats：项目管理页的「共 N 个项目 · 大小」。页面挂载时写入、卸载时清空，
 *   天然做到「仅切换到项目栏的时候才显示」。
 * - backup：备份进度/结果。running 期间一直显示且不可点掉，done/error 点一下清除。
 * - errors：需要用户看到的错误清单（备份失败等）。常驻直到用户点 × 或问题解决后清除。
 */
export interface StatusBarProjectStats {
  count: number
  size: string
  checked: number
}

export interface StatusBarBackup {
  text: string
  kind: 'running' | 'done' | 'error'
}

export interface StatusBarError {
  id: number
  text: string
}

const state = reactive({
  projectStats: null as StatusBarProjectStats | null,
  backup: null as StatusBarBackup | null,
  errors: [] as StatusBarError[],
})

let errorSeq = 0

/** 单条错误文案上限，状态栏放不下长 SQL/堆栈，完整内容仍在设置页/日志里。 */
const ERROR_TEXT_MAX = 120

function clip(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > ERROR_TEXT_MAX ? `${oneLine.slice(0, ERROR_TEXT_MAX)}…` : oneLine
}

export function useStatusBarFeed() {
  function setProjectStats(stats: StatusBarProjectStats | null): void {
    state.projectStats = stats
  }

  function setBackup(backup: StatusBarBackup | null): void {
    state.backup = backup
  }

  /** 追加一条常驻错误（去重：同文案已存在时不重复加）。返回是否新增。 */
  function pushError(text: string): boolean {
    const clipped = clip(text)
    if (!clipped) return false
    if (state.errors.some((e) => e.text === clipped)) return false
    // 最多留 5 条，再加就顶掉最旧的，避免一次批量失败把状态栏塞满。
    if (state.errors.length >= 5) state.errors.shift()
    state.errors.push({ id: ++errorSeq, text: clipped })
    return true
  }

  function dismissError(id: number): void {
    const index = state.errors.findIndex((e) => e.id === id)
    if (index >= 0) state.errors.splice(index, 1)
  }

  /** 清空全部错误：用于「问题已解决」场景（如同步重连成功）。 */
  function clearErrors(): void {
    state.errors.splice(0, state.errors.length)
  }

  return { state, setProjectStats, setBackup, pushError, dismissError, clearErrors }
}
