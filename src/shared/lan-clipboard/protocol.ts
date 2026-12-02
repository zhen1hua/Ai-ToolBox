/**
 * 局域网剪贴板共享的线协议（阶段 P1）。
 *
 * 这一层只有类型、常量与校验，不碰 Electron、不碰 socket、不用 node:crypto，
 * 因为渲染进程也要 import 这里的类型来渲染设备列表和历史记录。
 *
 * 设计取舍：
 * - 图片只走 PNG。Electron 的 clipboard.readImage() 吐出来就是位图，toPNG()
 *   是唯一无损且跨平台的编码；JPEG/WebP 在 Windows 上并不总是走同一条路径。
 * - 内容用 base64 而不是二进制帧。文本和图片共用一条通道、一套校验，
 *   代价是体积涨 1/3，但省掉了分片重组和乱序处理。
 * - hash 由发送方算、接收方重算比对。接收方不信发送方的 hash，防止
 *   「内容被改但 hash 没变」导致本机跳过写入。
 */

export const LAN_CLIPBOARD_PROTOCOL_VERSION = 1

/**
 * 主通道（TCP）。所有设备都既是服务端也是客户端，因此这个端口尽量固定；
 * 被占用时实际监听的端口会回退成随机端口，由 UDP 广播把真实端口告诉对端。
 */
export const LAN_CLIPBOARD_DEFAULT_PORT = 43118

/** 发现通道（UDP 广播）。只用来交换「我是谁、在哪个端口」，不传内容。 */
export const LAN_CLIPBOARD_DISCOVERY_PORT = 43119

/** 文本轮询间隔。读文本很便宜，可以勤一点。 */
export const LAN_CLIPBOARD_POLL_INTERVAL_MS = 300

/** 图片轮询间隔。toPNG() 要整块编码位图，300ms 一次会明显吃 CPU，单独放慢。 */
export const LAN_CLIPBOARD_IMAGE_POLL_INTERVAL_MS = 1500

/** 单张图片上限。4K 截图约 3~5MB，10MB 足够，同时挡住误传的大图。 */
export const LAN_CLIPBOARD_MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** 单条文本上限。剪贴板里的文本极少超过这个量级，超过基本是误操作。 */
export const LAN_CLIPBOARD_MAX_TEXT_BYTES = 1024 * 1024

/**
 * 设置同步快照上限。设置项总数有限（登记表 20 余条），加密后仍远小于文本上限；
 * 给 2MB 是留足余量的同时挡住误传的大块数据。
 */
export const LAN_CLIPBOARD_MAX_SETTINGS_SYNC_BYTES = 2 * 1024 * 1024

/** 内存里保留的收发历史条数。不落库，避免剪贴板内容混进 prompt 数据。 */
export const LAN_CLIPBOARD_HISTORY_LIMIT = 50

/** 配对码位数。 */
export const LAN_CLIPBOARD_PAIRING_CODE_LENGTH = 6

/** 配对码有效期：够用户在两台机器之间看一眼，又不会长期有效。 */
export const LAN_CLIPBOARD_PAIRING_TTL_MS = 2 * 60 * 1000

/** 担保票据的有效期：短一点，避免一张票据被存下来反复用。 */
export const LAN_CLIPBOARD_ATTESTATION_TTL_MS = 10 * 60 * 1000

/**
 * 单帧上限。
 * 10MB 的图片转成 base64 是 13.3MB，再加 JSON 外壳与转义，留到 24MB。
 * 这是「读多少」的硬边界：超过就直接断开，不能让对端用一个不换行的
 * 长连接把本机内存撑爆。
 */
export const LAN_CLIPBOARD_MAX_FRAME_BYTES = 24 * 1024 * 1024

/** UDP 广播间隔。3 秒一次，对端关掉后 12 秒内在列表里消失。 */
export const LAN_CLIPBOARD_ANNOUNCE_INTERVAL_MS = 3_000

/** 发现记录过期时间。 */
export const LAN_CLIPBOARD_PEER_TTL_MS = 12_000

/** 心跳间隔。TCP 断线不一定立刻可知（比如对端休眠），靠心跳兜住。 */
export const LAN_CLIPBOARD_HEARTBEAT_INTERVAL_MS = 15_000

/** 多久没收到任何消息判定断线。留三个心跳周期。 */
export const LAN_CLIPBOARD_HEARTBEAT_TIMEOUT_MS = 45_000

/** 重连退避上限。 */
export const LAN_CLIPBOARD_RECONNECT_MAX_MS = 30_000

export type LanClipboardKind = 'text' | 'image'

export type LanClipboardContentType = 'text/plain' | 'image/png'

/**
 * 一条剪贴板内容。
 *
 * byteLength 是解码后的真实字节数：文本按 UTF-8 算，图片按 PNG 原始字节算。
 * 两份数据都带这个字段，接收方不必为了判断大小先把 base64 解出来。
 */
export interface LanClipboardPayload {
  kind: LanClipboardKind
  contentType: LanClipboardContentType
  /** 文本是原文；图片是 PNG 的 base64。 */
  content: string
  byteLength: number
  /** 解码后内容的 sha256，小写十六进制。 */
  hash: string
}

export interface LanClipboardDevice {
  deviceId: string
  deviceName: string
  /** 本机 ws 监听端口。对方发现我之后，靠这个端口回连。 */
  port: number
}

/** 名录条目：谁告诉我「局域网里还有这台设备」。不含任何密钥。 */
export interface LanClipboardDirectoryEntry {
  deviceId: string
  deviceName: string
  /** 这份信息由谁提供（推荐方）。 */
  via: string
  updatedAt: number
}

/**
 * 担保：一台已配对设备替另一台设备说话。
 *
 * mac = HMAC-SHA256(secret[issuer↔target], "attest|issuer|applicant|target|expiresAt")
 * 申请人转发这张票据给目标设备，目标设备用自己的 secret 复算，验得过就免掉 6 位码。
 */
export interface LanClipboardAttestation {
  issuerDeviceId: string
  expiresAt: number
  mac: string
}

/**
 * 设置同步快照（已用备份口令加密的 payload 字节）。
 *
 * 与剪贴板内容共用一条 TCP 通道，但不是「写进剪贴板」的内容：接收方拿到后
 * 交给设置同步服务做冲突裁决，不碰系统剪贴板。content 是 base64，
 * hash 是解码后字节的 sha256，接收方重算比对，防止中途被改。
 */
export interface LanSettingsSyncPayload {
  /** 加密后的设置快照字节，base64。 */
  content: string
  /** 解码后的真实字节数。 */
  byteLength: number
  /** 解码后字节的 sha256，小写十六进制。 */
  hash: string
  /** 消息格式标记，恒为 'xiaoma-settings-sync'；接收方据此拒绝未来不兼容的格式。 */
  format: string
}

export const LAN_SETTINGS_SYNC_FORMAT = 'xiaoma-settings-sync'

export type LanClipboardMessage =
  | { type: 'hello'; protocolVersion: number; device: LanClipboardDevice; paired: boolean; token?: string }
  | { type: 'hello-ack'; protocolVersion: number; device: LanClipboardDevice; paired: boolean; token?: string }
  | { type: 'pair-request'; device: LanClipboardDevice; attestation?: LanClipboardAttestation }
  | { type: 'pair-challenge'; code: string; expiresAt: number }
  | { type: 'pair-result'; ok: boolean; secret?: string; reason?: string }
  | { type: 'clipboard-update'; payload: LanClipboardPayload; sourceDeviceId: string; sentAt: number }
  | { type: 'clipboard-ack'; hash: string }
  | { type: 'settings-sync'; payload: LanSettingsSyncPayload; sourceDeviceId: string; sentAt: number }
  | { type: 'settings-sync-ack'; hash: string }
  | { type: 'ping'; sentAt: number }
  | { type: 'pong'; sentAt: number }
  | { type: 'directory-sync'; entries: LanClipboardDirectoryEntry[] }
  | { type: 'attest-request'; targetDeviceId: string }
  | { type: 'attest-grant'; targetDeviceId: string; expiresAt: number; mac: string }
  | { type: 'error'; code: LanClipboardErrorCode; message: string }

export type LanClipboardErrorCode =
  | 'protocol-mismatch'
  | 'not-paired'
  | 'payload-too-large'
  | 'payload-invalid'
  | 'busy'

export class LanClipboardPayloadError extends Error {
  readonly code: LanClipboardErrorCode

  constructor(message: string, code: LanClipboardErrorCode = 'payload-invalid') {
    super(message)
    this.name = 'LanClipboardPayloadError'
    this.code = code
  }
}

const textEncoder = new TextEncoder()
const SHA256_HEX = /^[a-f0-9]{64}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
const DEVICE_ID = /^[A-Za-z0-9_.:-]{8,64}$/

/** 文本的 UTF-8 字节数。不能直接取 length：中文一个字是 3 字节。 */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength
}

export function isSha256Hex(value: string): boolean {
  return SHA256_HEX.test(value)
}

/**
 * base64 解码后的字节数。
 * 不真的解码，按长度反推，避免为了校验大小先分配一块 buffer。
 */
export function base64ByteLength(value: string): number {
  if (value.length === 0) return 0
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return Math.floor((value.length * 3) / 4) - padding
}

function fail(message: string, code: LanClipboardErrorCode = 'payload-invalid'): never {
  throw new LanClipboardPayloadError(message, code)
}

function normalizeDeviceId(value: unknown): string {
  if (typeof value !== 'string' || !DEVICE_ID.test(value)) {
    fail('deviceId 格式不合法')
  }
  return value
}

/**
 * 校验并归一化设备信息。
 * port 允许 0：还没监听成功时，调用方可以先报 0，由对端跳过。
 */
export function normalizeDeviceInfo(input: unknown): LanClipboardDevice {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('设备信息必须是对象')
  }
  const record = input as Record<string, unknown>
  const deviceName = typeof record.deviceName === 'string' ? record.deviceName.trim() : ''
  if (deviceName.length === 0 || deviceName.length > 64) {
    fail('设备名长度必须在 1~64 之间')
  }
  const port = record.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    fail('端口不合法')
  }
  return {
    deviceId: normalizeDeviceId(record.deviceId),
    deviceName,
    port
  }
}

/**
 * 校验一条收到的剪贴板内容。
 *
 * 这里刻意做得很严：尺寸、类型、编码、hash 格式逐项检查，任何一项不对就整条丢弃。
 * 剪贴板通道是本机经常监听、外部可连的入口，宽松校验等于把解析器暴露给同网段。
 */
export function normalizeClipboardPayload(input: unknown): LanClipboardPayload {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('内容必须是对象')
  }
  const record = input as Record<string, unknown>

  const kind = record.kind
  const contentType = record.contentType
  const content = record.content
  const byteLength = record.byteLength
  const hash = record.hash

  if (kind !== 'text' && kind !== 'image') {
    fail('kind 只能是 text 或 image')
  }
  if (typeof content !== 'string') {
    fail('content 必须是字符串')
  }
  if (typeof hash !== 'string' || !isSha256Hex(hash)) {
    fail('hash 必须是 64 位小写十六进制')
  }
  if (typeof byteLength !== 'number' || !Number.isInteger(byteLength) || byteLength < 0) {
    fail('byteLength 不合法')
  }

  if (kind === 'text') {
    if (contentType !== 'text/plain') {
      fail('文本的 contentType 只能是 text/plain')
    }
    if (byteLength > LAN_CLIPBOARD_MAX_TEXT_BYTES) {
      fail(`文本超过 ${LAN_CLIPBOARD_MAX_TEXT_BYTES} 字节上限`, 'payload-too-large')
    }
    if (utf8ByteLength(content) !== byteLength) {
      fail('文本 byteLength 与实际长度不一致')
    }
    return { kind, contentType, content, byteLength, hash }
  }

  if (contentType !== 'image/png') {
    fail('图片的 contentType 只能是 image/png')
  }
  if (content.length === 0 || !BASE64.test(content)) {
    fail('图片内容不是合法的 base64')
  }
  if (content.length % 4 !== 0) {
    fail('图片 base64 长度必须是 4 的倍数')
  }
  if (byteLength > LAN_CLIPBOARD_MAX_IMAGE_BYTES) {
    fail(`图片超过 ${LAN_CLIPBOARD_MAX_IMAGE_BYTES} 字节上限`, 'payload-too-large')
  }
  if (base64ByteLength(content) !== byteLength) {
    fail('图片 byteLength 与 base64 长度不一致')
  }
  return { kind, contentType, content, byteLength, hash }
}

/**
 * 校验一条设置同步快照。
 * 这里同样做严格校验：格式标记、base64、尺寸、hash 全部逐项检查。
 * 设置同步一旦被塞进伪造 payload，后果是覆盖本机配置，比剪贴板更严重。
 */
export function normalizeSettingsSyncPayload(input: unknown): LanSettingsSyncPayload {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('设置快照必须是对象')
  }
  const record = input as Record<string, unknown>
  if (record.format !== LAN_SETTINGS_SYNC_FORMAT) {
    fail('设置快照格式标记不合法')
  }
  const content = record.content
  const hash = record.hash
  const byteLength = record.byteLength
  if (typeof content !== 'string' || content.length === 0 || !BASE64.test(content)) {
    fail('设置快照内容不是合法的 base64')
  }
  if (content.length % 4 !== 0) {
    fail('设置快照 base64 长度必须是 4 的倍数')
  }
  if (typeof hash !== 'string' || !isSha256Hex(hash)) {
    fail('设置快照 hash 必须是 64 位小写十六进制')
  }
  if (typeof byteLength !== 'number' || !Number.isInteger(byteLength) || byteLength <= 0) {
    fail('设置快照 byteLength 不合法')
  }
  if (byteLength > LAN_CLIPBOARD_MAX_SETTINGS_SYNC_BYTES) {
    fail(`设置快照超过 ${LAN_CLIPBOARD_MAX_SETTINGS_SYNC_BYTES} 字节上限`, 'payload-too-large')
  }
  if (base64ByteLength(content) !== byteLength) {
    fail('设置快照 byteLength 与 base64 长度不一致')
  }
  return { format: LAN_SETTINGS_SYNC_FORMAT, content, byteLength, hash }
}

/**
 * 解析一条网络消息。只做「外壳」校验，内容校验交给 normalizeClipboardPayload。
 * 未知 type 直接抛错：宁可断开，也不要静默忽略将来协议不一致造成的错位。
 */
function normalizeAttestation(input: unknown): LanClipboardAttestation | undefined {
  if (input === undefined || input === null) return undefined
  if (typeof input !== 'object' || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const issuerDeviceId = record.issuerDeviceId
  const mac = record.mac
  const expiresAt = Number(record.expiresAt)
  if (typeof issuerDeviceId !== 'string' || !DEVICE_ID.test(issuerDeviceId)) return undefined
  if (typeof mac !== 'string' || !isSha256Hex(mac)) return undefined
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return undefined
  return { issuerDeviceId, expiresAt, mac }
}

const DIRECTORY_LIMIT = 64

function normalizeDirectoryEntries(input: unknown): LanClipboardDirectoryEntry[] {
  if (!Array.isArray(input)) fail('名录必须是数组')
  if (input.length > DIRECTORY_LIMIT) fail(`名录最多 ${DIRECTORY_LIMIT} 条`)
  const entries: LanClipboardDirectoryEntry[] = []
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    if (typeof record.deviceId !== 'string' || !DEVICE_ID.test(record.deviceId)) continue
    if (typeof record.via !== 'string' || !DEVICE_ID.test(record.via)) continue
    const deviceName = typeof record.deviceName === 'string' ? record.deviceName.trim().slice(0, 64) : ''
    if (deviceName.length === 0) continue
    const updatedAt = Number(record.updatedAt)
    entries.push({ deviceId: record.deviceId, deviceName, via: record.via, updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0 })
  }
  return entries
}

export function parseLanClipboardMessage(raw: unknown): LanClipboardMessage {
  let value = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      fail('消息不是合法 JSON')
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('消息必须是对象')
  }
  const message = value as Record<string, unknown>
  switch (message.type) {
    case 'hello':
    case 'hello-ack':
      return {
        type: message.type,
        protocolVersion: Number(message.protocolVersion),
        device: normalizeDeviceInfo(message.device),
        paired: message.paired === true,
        token: typeof message.token === 'string' && isSha256Hex(message.token) ? message.token : undefined
      }
    case 'pair-request': {
      const attestation = normalizeAttestation(message.attestation)
      return { type: 'pair-request', device: normalizeDeviceInfo(message.device), attestation }
    }
    case 'directory-sync':
      return { type: 'directory-sync', entries: normalizeDirectoryEntries(message.entries) }
    case 'attest-request':
      return { type: 'attest-request', targetDeviceId: normalizeDeviceId(message.targetDeviceId) }
    case 'attest-grant': {
      const targetDeviceId = normalizeDeviceId(message.targetDeviceId)
      const mac = message.mac
      if (typeof mac !== 'string' || !isSha256Hex(mac)) fail('担保签名不合法')
      const expiresAt = Number(message.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= 0) fail('担保有效期不合法')
      return { type: 'attest-grant', targetDeviceId, expiresAt, mac }
    }
    case 'pair-challenge': {
      const code = message.code
      if (typeof code !== 'string' || !new RegExp(`^[0-9]{${LAN_CLIPBOARD_PAIRING_CODE_LENGTH}}$`).test(code)) {
        fail('配对码必须是纯数字')
      }
      return { type: 'pair-challenge', code, expiresAt: Number(message.expiresAt) || 0 }
    }
    case 'pair-result':
      return {
        type: 'pair-result',
        ok: message.ok === true,
        secret: typeof message.secret === 'string' ? message.secret : undefined,
        reason: typeof message.reason === 'string' ? message.reason : undefined
      }
    case 'clipboard-update': {
      const sourceDeviceId = normalizeDeviceId(message.sourceDeviceId)
      const sentAt = Number(message.sentAt)
      return {
        type: 'clipboard-update',
        payload: normalizeClipboardPayload(message.payload),
        sourceDeviceId,
        sentAt: Number.isFinite(sentAt) ? sentAt : 0
      }
    }
    case 'clipboard-ack':
      if (typeof message.hash !== 'string' || !isSha256Hex(message.hash)) {
        fail('ack 的 hash 不合法')
      }
      return { type: 'clipboard-ack', hash: message.hash }
    case 'settings-sync': {
      const sourceDeviceId = normalizeDeviceId(message.sourceDeviceId)
      const sentAt = Number(message.sentAt)
      return {
        type: 'settings-sync',
        payload: normalizeSettingsSyncPayload(message.payload),
        sourceDeviceId,
        sentAt: Number.isFinite(sentAt) ? sentAt : 0
      }
    }
    case 'settings-sync-ack':
      if (typeof message.hash !== 'string' || !isSha256Hex(message.hash)) {
        fail('设置同步 ack 的 hash 不合法')
      }
      return { type: 'settings-sync-ack', hash: message.hash }
    case 'ping':
    case 'pong':
      return { type: message.type, sentAt: Number(message.sentAt) || 0 }
    case 'error': {
      const code = message.code
      if (typeof code !== 'string' || !isLanClipboardErrorCode(code)) {
        fail('error 的 code 不合法')
      }
      return {
        type: 'error',
        code,
        message: typeof message.message === 'string' ? message.message.slice(0, 300) : ''
      }
    }
    default:
      return fail(`未知的消息类型：${String(message.type)}`)
  }
}

function isLanClipboardErrorCode(value: string): value is LanClipboardErrorCode {
  switch (value) {
    case 'protocol-mismatch':
    case 'not-paired':
    case 'payload-too-large':
    case 'payload-invalid':
    case 'busy':
      return true
    default:
      return false
  }
}

/**
 * UDP 广播包。只用来回答「我是谁、在哪个端口、要不要配对」，
 * 不含任何剪贴板内容 —— 广播是明文且同网段任何人都能收到的。
 */
export interface LanClipboardAnnounce {
  type: 'announce'
  protocolVersion: number
  device: LanClipboardDevice
  /** 本机是否还接受新的配对（已关闭同步时为 false，对端就不用白连）。 */
  pairingAvailable: boolean
}

export function buildAnnouncePacket(device: LanClipboardDevice, pairingAvailable: boolean): string {
  const announce: LanClipboardAnnounce = {
    type: 'announce',
    protocolVersion: LAN_CLIPBOARD_PROTOCOL_VERSION,
    device,
    pairingAvailable
  }
  return JSON.stringify(announce)
}

/**
 * 解析广播包。
 *
 * 与 parseLanClipboardMessage 不同，这里**不抛错**：UDP 端口上什么都能收到
 * ——别的软件的广播、发错的包、刻意构造的垃圾。解析失败就返回 null 静默丢弃，
 * 否则一条垃圾包就能让整个发现循环挂掉。
 */
export function parseAnnouncePacket(raw: unknown): LanClipboardAnnounce | null {
  let value = raw;
  // ArrayBuffer.isView 而不是 instanceof Uint8Array：渲染进程与 Node 端
  // 可能来自不同的 realm，instanceof 在跨 realm 时会误判成「不是字节数组」，
  // 于是一条本来合法的广播包被当成未知对象丢掉。
  if (typeof raw === 'string' || ArrayBuffer.isView(raw)) {
    try {
      const text = typeof raw === 'string'
        ? raw
        : new TextDecoder().decode(raw as ArrayBufferView);
      value = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.type !== 'announce') return null
  try {
    return {
      type: 'announce',
      protocolVersion: Number(record.protocolVersion),
      device: normalizeDeviceInfo(record.device),
      pairingAvailable: record.pairingAvailable === true
    }
  } catch {
    return null
  }
}
