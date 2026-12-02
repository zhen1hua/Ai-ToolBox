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

export interface LanClipboardStatus {
  running: boolean
  enabled: boolean
  device: LanClipboardDevice
  port: number
  discoveryEnabled: boolean
  peers: LanClipboardPeerView[]
  pendingPairings: LanClipboardPendingPairing[]
  history: LanClipboardHistoryEntry[]
  notice: LanClipboardNotice | null
}

export interface LanClipboardConfigView {
  enabled: boolean
  deviceId: string
  deviceName: string
  port: number
  discoveryEnabled: boolean
  peers: { deviceId: string; deviceName: string; pairedAt: number }[]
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
}
