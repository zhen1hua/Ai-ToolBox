import type { Component } from 'vue'

export interface SettingsNavItem {
  key: string
  label: string
  icon: Component
  /** 有子级时填插槽名，导航会在该项下面渲染这个插槽（目前只有「模型管理」用） */
  branchSlot?: string
}

export interface SettingsNavGroup {
  key: string
  label: string
  items: SettingsNavItem[]
}
