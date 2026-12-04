/**
 * 局域网剪贴板共享：主进程与渲染进程之间的数据形状。
 *
 * 放在 shared 里而不是从主进程模块 import，是为了让渲染进程只拿到类型，
 * 不会顺带把 node:net / node:crypto 那条依赖链拖进打包产物。
 */

import type { LanClipboardDevice, LanClipboardKind } from '../lan-clipboard/protocol';

export interface LanClipboardPeerView {
  deviceId: string
  deviceName: string
  address: string
  connected: boolean
  paired: boolean
  lastSeenAt: number
  /** 正在等双方确认配对码。 */
  pairing: boolean
}

export interface LanClipboardPendingPairing {
  deviceId: string
  deviceName: string
  /** issuer 出码、requester 输码确认。 */
  role: 'issuer' | 'requester'
  /** requester 在收到 challenge 之前还没有码。 */
  code: string | null
  expiresAt: number
  localConfirmed: boolean
  remoteConfirmed: boolean
}

export interface LanClipboardHistoryEntry {
  id: number
  direction: 'sent' | 'received'
  kind: LanClipboardKind
  byteLength: number
  preview: string
  deviceName?: string
  at: number
  /** 这一条实际发给了几台设备；只在本机复制时为 0。 */
  delivered: number
  /** 文本原文（截断）或小图 base64，供面板预览与再次复制。 */
  content?: string
}

export interface LanClipboardNotice {
  level: 'info' | 'error'
  message: string
  at: number
}

/** 手机浏览器接入的情况，给面板显示二维码和访问地址用。 */
export interface LanClipboardWebInfo {
  running: boolean
  port: number
  /** 可访问地址，第一个是推荐地址（私有网段优先）。 */
  urls: string[]
  /** 二维码图片（data URL）；没起来时为空字符串。 */
  qrDataUrl: string
  expiresAt: number
  /** 已经配对过的手机数量。 */
  clients: number
}

export interface LanClipboardWebAccessView {
  info: LanClipboardWebInfo | null
  /** 网关启动失败时的原因，面板上直接显示。 */
  error: string
}

export interface LanClipboardStatus {
  running: boolean
  enabled: boolean
  device: LanClipboardDevice
  port: number
  discoveryEnabled: boolean
  peers: LanClipboardPeerView[]
  /** 别人推荐、还没绑定过的设备：点一次确认即可，不用核 6 位码。 */
  directory: LanClipboardDirectoryView[]
  pendingPairings: LanClipboardPendingPairing[]
  history: LanClipboardHistoryEntry[]
  notice: LanClipboardNotice | null
}

export interface LanClipboardDirectoryView {
  deviceId: string
  deviceName: string
  /** 推荐方 deviceId 与名字，界面上显示「来自 XXX」。 */
  via: string
  viaName: string
  online: boolean
  /** true 表示已经绑定过，不需要再确认。 */
  paired: boolean
  updatedAt: number
}

export interface LanClipboardConfigView {
  enabled: boolean
  deviceId: string
  deviceName: string
  port: number
  discoveryEnabled: boolean
  peers: { deviceId: string; deviceName: string; pairedAt: number }[]
  directory: { deviceId: string; deviceName: string; via: string; updatedAt: number }[]
}

export interface LanClipboardConfigPatch {
  enabled?: boolean
  deviceName?: string
  port?: number
  discoveryEnabled?: boolean
}

export interface LanClipboardActionResult {
  success: boolean
  error?: string
  /** 实际投递到的设备数（仅设置快照广播会填） */
  delivered?: number
}
