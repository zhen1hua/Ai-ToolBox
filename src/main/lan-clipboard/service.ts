/**
 * 局域网剪贴板共享的编排层。
 *
 * 职责：把「本机剪贴板变了」变成「推给所有已配对设备」，
 * 把「收到对端内容」变成「写进本机剪贴板且不回声」，中间还管配对与重连。
 *
 * 传输层通过工厂注入，好处是整段协议逻辑（握手、配对、去重、防回声）
 * 可以用内存里的假链路完整测试，不必真的开端口。
 *
 * 三个容易出错、这里刻意处理过的地方：
 * 1. 双向同时拨号会产生两条连接。按「发起方 deviceId 较小者胜」统一裁决，
 *    两端算出的结果一致，不会各关一条把连接关没。
 * 2. 收到内容后要「回读剪贴板」拿 identity 再登记防回声。
 *    图片的 identity 是像素指纹，跟收到的 PNG 字节 hash 不是一回事，
 *    直接拿 payload.hash 登记，下一轮轮询还是会把它当新内容再推回去。
 * 3. 未配对的链路发来的 clipboard-update 一律拒绝并回 error，
 *    不能让「同网段谁都能往我剪贴板里写」。
 */

import { createHash } from 'node:crypto';

import {
  computeAttestationMac,
  computeAuthProof,
  verifyAttestationMac,
  verifyAuthProof,
  createPairingSecret,
  PairingManager
} from './pairing';
import {
  LAN_CLIPBOARD_ATTESTATION_TTL_MS,
  LAN_CLIPBOARD_HEARTBEAT_INTERVAL_MS,
  LAN_CLIPBOARD_HEARTBEAT_TIMEOUT_MS,
  LAN_CLIPBOARD_HISTORY_LIMIT,
  LAN_CLIPBOARD_MAX_IMAGE_BYTES,
  LAN_CLIPBOARD_MAX_SETTINGS_SYNC_BYTES,
  LAN_CLIPBOARD_MAX_TEXT_BYTES,
  LAN_CLIPBOARD_PROTOCOL_VERSION,
  LAN_CLIPBOARD_RECONNECT_MAX_MS,
  LAN_SETTINGS_SYNC_FORMAT,
  LanClipboardPayloadError,
  parseLanClipboardMessage,
  utf8ByteLength,
  type LanClipboardAttestation,
  type LanSettingsSyncPayload,
  type LanClipboardDevice,
  type LanClipboardDirectoryEntry,
  type LanClipboardErrorCode,
  type LanClipboardKind,
  type LanClipboardMessage,
  type LanClipboardPayload
} from '../../shared/lan-clipboard/protocol';
import {
  createImageSnapshot,
  createTextSnapshot,
  hashClipboardContent,
  readClipboardIdentity,
  writeSnapshot,
  type ClipboardAdapter,
  type ClipboardSnapshot
} from './clipboard-bridge';
import type { LanClipboardConfig, LanClipboardPeerRecord } from './config';
import type { WebClientRecord } from './web-access';
import type {
  LanClipboardDirectoryView,
  LanClipboardHistoryEntry,
  LanClipboardNotice,
  LanClipboardPeerView,
  LanClipboardPendingPairing,
  LanClipboardStatus
} from '../../shared/types/lan-clipboard';
import type { LanClipboardLink, PeerNetworkHandlers } from './peer-network';
import { ClipboardWatcher } from './watcher';
import { isSensitiveClipboardIdentity } from './sensitive-content';

export type {
  LanClipboardHistoryEntry,
  LanClipboardNotice,
  LanClipboardPeerView,
  LanClipboardPendingPairing,
  LanClipboardStatus
} from '../../shared/types/lan-clipboard';

/**
 * 配置来源。只要求能读能写，具体是文件、内存还是别处都无所谓，
 * 这样测试里不用碰真实路径。
 */
export interface LanClipboardConfigSource {
  load(): Promise<LanClipboardConfig>
  save(config: LanClipboardConfig): Promise<LanClipboardConfig>
}

/** 面板上展示的历史条数上限（内存，不落库）。 */
const MAX_HISTORY = LAN_CLIPBOARD_HISTORY_LIMIT;

/** 文本历史里保留的原文上限，超过只留摘要。 */
const HISTORY_TEXT_CONTENT_LIMIT = 4096;

/** 图片历史里保留 base64 的上限，超过只留元信息，避免 50 条大图把内存吃光。 */
const HISTORY_IMAGE_CONTENT_LIMIT = 2 * 1024 * 1024;

/** 心跳与过期检查的节拍。 */
const TICK_INTERVAL_MS = 3_000;

export interface LanClipboardNetwork {
  readonly port: number
  start(): Promise<number>
  stop(): Promise<void>
  dial(address: string, port: number): Promise<LanClipboardLink>
  setPairingAvailable(value: boolean): void
}

export interface LanClipboardNetworkOptions {
  /** UDP 广播发现。关掉后只能手动填 IP 连接（公司网常见）。 */
  discoveryEnabled: boolean
}

/**
 * 手机网页网关需要满足的最小形状。
 * 只声明这三个方法，service 就不必知道对面是 HTTP 还是别的什么。
 */
export interface LanClipboardGatewayHost {
  start(): Promise<number>
  stop(): Promise<void>
  pushSnapshot(snapshot: ClipboardSnapshot): void
  /** 把落盘的手机令牌塞回网关，避免重启后手机端全部 401。 */
  loadClients?(clients: WebClientRecord[]): void
}

export type LanClipboardNetworkFactory = (
  device: LanClipboardDevice,
  port: number,
  handlers: PeerNetworkHandlers,
  options: LanClipboardNetworkOptions
) => LanClipboardNetwork;

export interface LanClipboardServiceOptions {
  adapter: ClipboardAdapter
  configStore: LanClipboardConfigSource
  createNetwork: LanClipboardNetworkFactory
  watcher?: ClipboardWatcher
  now?: () => number
  logger?: (message: string) => void
}

interface PeerRuntime {
  device: LanClipboardDevice
  address: string
  link: LanClipboardLink | null
  paired: boolean
  lastSeenAt: number
  lastFrameAt: number
  dialing: boolean
  reconnectAttempts: number
  reconnectTimer: ReturnType<typeof setTimeout> | null
}

export class LanClipboardService {
  private readonly adapter: ClipboardAdapter;
  private readonly configStore: LanClipboardConfigSource;
  private readonly createNetwork: LanClipboardNetworkFactory;
  private readonly watcher: ClipboardWatcher;
  private readonly now: () => number;
  private readonly logger: (message: string) => void;
  private readonly pairing: PairingManager;

  private readonly peers = new Map<string, PeerRuntime>();
  private readonly linkDevices = new Map<number, string>();
  private readonly listeners = new Set<(status: LanClipboardStatus) => void>();
  /** 「剪贴板内容变了」的订阅口，给手机网页的「来」列表用。 */
  private readonly activityListeners = new Set<(snapshot: ClipboardSnapshot) => void>();
  /** 「收到设置快照」的订阅口：主进程只做校验和转发，解密/裁决在渲染进程。 */
  private readonly settingsSyncListeners = new Set<(payload: LanSettingsSyncPayload, sourceDeviceId: string) => void>();
  private readonly timers = new Set<ReturnType<typeof setInterval>>();

  private config: LanClipboardConfig | null = null;
  /** 手机浏览器接入的 HTTP 网关，由 index 注入；没注入就只跑电脑之间那条链路。 */
  private webGateway: LanClipboardGatewayHost | null = null;
  private unsubscribeGateway: (() => void) | null = null;
  private webGatewayError = '';
  private device: LanClipboardDevice = { deviceId: '', deviceName: '', port: 0 };
  private network: LanClipboardNetwork | null = null;
  private unsubscribeWatcher: (() => void) | null = null;
  private running = false;
  private history: LanClipboardHistoryEntry[] = [];
  private historySeq = 1;
  private notice: LanClipboardNotice | null = null;
  /** 等待推荐方回票据的绑定请求：targetDeviceId → 推荐方 deviceId。 */
  private readonly pendingAttestations = new Map<string, string>();
  /** 最近一次成功写进剪贴板的内容 hash，用来说明「这一条刚刚写过，不必再写」。 */
  private lastAppliedHash = '';
  private lastAppliedAt = 0;

  constructor(options: LanClipboardServiceOptions) {
    this.adapter = options.adapter;
    this.configStore = options.configStore;
    this.createNetwork = options.createNetwork;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? (message => console.warn(`[lan-clipboard] ${message}`));
    this.pairing = new PairingManager({ now: this.now });
    this.watcher = options.watcher ?? new ClipboardWatcher({ adapter: options.adapter, now: this.now });
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** 由 index 注入：手机浏览器接入的 HTTP 网关。 */
  attachWebGateway(gateway: LanClipboardGatewayHost): void {
    this.webGateway = gateway;
  }

  /** 给面板用：网关没起来时返回失败原因。 */
  getWebGatewayError(): string {
    return this.webGatewayError;
  }

  /**
   * 启动。即便配置里 enabled=false 也会执行一次：只读配置、不启网络，
   * 这样设置页第一次打开就能拿到本机 deviceId 与设备名。
   */
  async start(): Promise<void> {
    if (this.running) return;
    const config = await this.configStore.load();
    this.config = config;
    this.device = {
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      port: config.port
    };

    if (!config.enabled) {
      this.notify();
      return;
    }

    const network = this.createNetwork(this.device, config.port, {
      onInboundLink: link => this.handleInboundLink(link),
      onFrame: (link, value) => this.handleFrame(link, value),
      onLinkClosed: (link, reason) => this.handleLinkClosed(link, reason),
      onPeerDiscovered: (device, address) => this.handlePeerDiscovered(device, address),
      onError: message => this.logger(message)
    }, { discoveryEnabled: config.discoveryEnabled });
    this.network = network;

    try {
      const actualPort = await network.start();
      // 端口可能被占用而回退，广播里要带真实端口，别人的 hello 才连得回来
      this.device.port = actualPort;
    } catch (error) {
      this.network = null;
      this.setNotice('error', `局域网通道启动失败：${error instanceof Error ? error.message : String(error)}`);
      this.notify();
      return;
    }

    this.running = true;
    this.unsubscribeWatcher = this.watcher.subscribe(event => {
      if (event.type === 'change') {
        this.pushSnapshot(event.snapshot);
        this.emitActivity(event.snapshot);
        return;
      }
      this.setNotice(
        'info',
        event.kind === 'image'
          ? `这张图 ${formatBytes(event.byteLength)}，超过 ${formatBytes(event.limit)} 上限，没有发送`
          : `这段文本 ${formatBytes(event.byteLength)}，超过 ${formatBytes(event.limit)} 上限，没有发送`
      );
    });
    this.watcher.start();
    this.startTimers();
    await this.startWebGateway();
    this.notify();
  }

  /**
   * 起手机网页入口。失败不影响电脑之间的同步，只在面板上给一条提示。
   * 端口被占用时由网关自己回退随机端口，面板上显示实际地址。
   */
  private async startWebGateway(): Promise<void> {
    const gateway = this.webGateway;
    if (!gateway) return;
    try {
      // 先恢复已授权的手机令牌：放在 start 之前，页面一连上来就带的是有效令牌
      const savedClients = this.config?.webClients ?? [];
      if (savedClients.length > 0) gateway.loadClients?.(savedClients);
      await gateway.start();
      this.unsubscribeGateway = this.subscribeActivity(snapshot => gateway.pushSnapshot(snapshot));
      // 先把当前剪贴板内容塞进「来」列表，页面一打开就不是空的。
      // 密钥库复制出来的内容例外：这一步等于把明文补发给手机。
      const current = this.watcher.current;
      if (current && !isSensitiveClipboardIdentity(current.identity)) gateway.pushSnapshot(current);
      this.webGatewayError = '';
    } catch (error) {
      this.unsubscribeGateway?.();
      this.unsubscribeGateway = null;
      this.webGatewayError = error instanceof Error ? error.message : String(error);
      this.setNotice('error', `手机网页入口启动失败：${this.webGatewayError}`);
      this.logger(`手机网页入口启动失败：${this.webGatewayError}`);
    }
  }

  async stop(): Promise<void> {
    if (!this.running && !this.network) return;
    this.running = false;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();

    this.unsubscribeWatcher?.();
    this.unsubscribeWatcher = null;
    this.watcher.stop();

    // 先关网页入口：避免关到一半还有请求打进来，往一个已经停掉的通道里写剪贴板
    this.unsubscribeGateway?.();
    this.unsubscribeGateway = null;
    const gateway = this.webGateway;
    if (gateway) {
      try {
        await gateway.stop();
      } catch (error) {
        this.logger(`关闭手机网页入口失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    for (const peer of this.peers.values()) {
      if (peer.reconnectTimer) {
        clearTimeout(peer.reconnectTimer);
        peer.reconnectTimer = null;
      }
      peer.link?.close();
      peer.link = null;
      peer.paired = false;
    }
    this.linkDevices.clear();
    this.pairing.clear();

    const network = this.network;
    this.network = null;
    if (network) {
      try {
        await network.stop();
      } catch (error) {
        this.logger(`关闭局域网通道失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    this.notify();
  }

  async updateConfig(patch: {
    enabled?: boolean
    deviceName?: string
    port?: number
    discoveryEnabled?: boolean
  }): Promise<LanClipboardStatus> {
    const previous = this.config ?? (await this.configStore.load());
    const next: LanClipboardConfig = {
      ...previous,
      enabled: patch.enabled === undefined ? previous.enabled : patch.enabled,
      deviceName: patch.deviceName === undefined ? previous.deviceName : patch.deviceName,
      port: patch.port === undefined ? previous.port : patch.port,
      discoveryEnabled: patch.discoveryEnabled === undefined
        ? previous.discoveryEnabled
        : patch.discoveryEnabled
    };
    const saved = await this.configStore.save(next);
    this.config = saved;

    // 端口 / 发现开关改了要重建监听；关掉同步直接停
    const portChanged = patch.port !== undefined && saved.port !== previous.port;
    const discoveryChanged = patch.discoveryEnabled !== undefined
      && saved.discoveryEnabled !== previous.discoveryEnabled;
    if (this.running && (portChanged || discoveryChanged || !saved.enabled)) {
      await this.stop();
    }

    if (saved.enabled && !this.running) {
      await this.start();
    } else if (this.running) {
      // 只改设备名之类不影响链路的字段：同步进广播里
      this.device.deviceName = saved.deviceName;
      this.notify();
    } else {
      this.notify();
    }
    return this.getStatus();
  }

  getStatus(): LanClipboardStatus {
    const peers: LanClipboardPeerView[] = [...this.peers.values()]
      .map(peer => ({
        deviceId: peer.device.deviceId,
        deviceName: peer.device.deviceName,
        address: peer.address,
        connected: !!peer.link?.isOpen(),
        paired: peer.paired,
        lastSeenAt: peer.lastSeenAt,
        pairing: !!this.pairing.get(peer.device.deviceId)
      }))
      .sort((left, right) => {
        if (left.connected !== right.connected) return left.connected ? -1 : 1;
        return left.deviceName.localeCompare(right.deviceName);
      });

    const directory: LanClipboardDirectoryView[] = (this.config?.directory ?? [])
      .filter(entry => entry.deviceId !== this.device.deviceId)
      .map(entry => {
        const peer = this.peers.get(entry.deviceId);
        const record = this.findPeerRecord(entry.deviceId);
        const viaPeer = this.peers.get(entry.via);
        const viaRecord = this.findPeerRecord(entry.via);
        return {
          deviceId: entry.deviceId,
          deviceName: peer?.device.deviceName || entry.deviceName,
          via: entry.via,
          viaName: viaPeer?.device.deviceName || viaRecord?.deviceName || '另一台设备',
          online: !!peer?.link?.isOpen(),
          paired: !!record,
          updatedAt: entry.updatedAt
        };
      })
      .sort((left, right) => {
        if (left.paired !== right.paired) return left.paired ? 1 : -1;
        return left.deviceName.localeCompare(right.deviceName);
      });

    return {
      running: this.running,
      enabled: this.config?.enabled === true,
      device: { ...this.device },
      port: this.network?.port ?? this.device.port,
      discoveryEnabled: this.config?.discoveryEnabled !== false,
      peers,
      directory,
      pendingPairings: this.pairing.list().map(session => ({
        deviceId: session.peerDeviceId,
        deviceName: session.peerDeviceName,
        role: session.role,
        code: session.code,
        expiresAt: session.expiresAt,
        localConfirmed: session.localConfirmed,
        remoteConfirmed: session.remoteConfirmed
      })),
      history: this.history.map(entry => ({ ...entry })),
      notice: this.notice ? { ...this.notice } : null
    };
  }

  subscribe(listener: (status: LanClipboardStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 用户主动点「配对」：发 pair-request，等对方给码。 */
  requestPairing(deviceId: string): boolean {
    const peer = this.peers.get(deviceId);
    if (!peer?.link?.isOpen()) {
      this.setNotice('error', '设备未连接，无法发起配对');
      this.notify();
      return false;
    }
    const session = this.pairing.beginAsRequester(deviceId, peer.device.deviceName);
    peer.link.send({ type: 'pair-request', device: { ...this.device } });
    this.setNotice(
      'info',
      `已向 ${peer.device.deviceName} 发起配对，请在两台设备上确认配对码${session.code ? ` ${session.code}` : ''}`
    );
    this.notify();
    return true;
  }

  /**
   * 确认配对码。两端各自确认，都确认后才由出码方把共享口令发过去。
   * 只有在「两边屏幕上显示的码一致」时用户才该点确认，这一点写在提示里。
   */
  confirmPairing(deviceId: string): boolean {
    const session = this.pairing.confirmLocal(deviceId);
    if (!session) {
      this.notify();
      return false;
    }
    const peer = this.peers.get(deviceId);
    if (!peer?.link?.isOpen()) {
      this.pairing.remove(deviceId);
      this.setNotice('error', '设备已断开，配对取消');
      this.notify();
      return false;
    }

    if (session.role === 'requester') {
      peer.link.send({ type: 'pair-result', ok: true });
      this.setNotice('info', '已确认，等待对方完成配对');
      this.notify();
      return true;
    }

    if (session.remoteConfirmed) {
      void this.finalizeIssuedPairing(peer);
    } else {
      this.setNotice('info', '已确认，等待对方确认配对码');
      this.notify();
    }
    return true;
  }

  cancelPairing(deviceId: string): void {
    const session = this.pairing.get(deviceId);
    const peer = this.peers.get(deviceId);
    this.pairing.remove(deviceId);
    if (session && peer?.link?.isOpen()) {
      peer.link.send({ type: 'pair-result', ok: false, reason: 'user-cancelled' });
    }
    this.notify();
  }

  /** 解除配对：删掉共享口令，之后要重新配对才能互相写剪贴板。 */
  async unpair(deviceId: string): Promise<void> {
    const config = this.config;
    if (!config) return;
    const next: LanClipboardConfig = {
      ...config,
      peers: config.peers.filter(peer => peer.deviceId !== deviceId),
      // 推荐来源被解除配对后，靠它背书的名录条目不再可信
      directory: (config.directory ?? []).filter(item => item.via !== deviceId)
    };
    this.config = await this.configStore.save(next);
    const peer = this.peers.get(deviceId);
    if (peer) {
      peer.paired = false;
      peer.link?.close();
      peer.link = null;
    }
    this.linkDevices.clear();
    this.notify();
  }

  /** 手动把当前剪贴板发一次（用于「自动化关了但想临时发一张图」）。 */
  sendCurrentClipboard(): boolean {
    const snapshot = this.watcher.readOnce();
    if (!snapshot) {
      this.setNotice('info', '剪贴板里没有可发送的内容');
      this.notify();
      return false;
    }
    // 手动发送与自动广播必须走同一道敏感拦截：否则「复制密钥 → 面板点发送」
    // 会绕过 isBroadcastable，把明文推给所有已配对设备。命中时同时丢掉
    // lastSnapshot，防止手机网页入口启动再用 current 补发一次。
    if (!this.watcher.canBroadcast(snapshot.identity)) {
      this.watcher.discardCurrent();
      this.setNotice('info', '这段内容是密钥，已阻止发送到局域网');
      this.notify();
      return false;
    }
    const delivered = this.pushSnapshot(snapshot);
    if (delivered === 0) {
      this.setNotice('info', '没有已连接且已配对的设备');
      this.notify();
    }
    return delivered > 0;
  }

  /**
   * 订阅「剪贴板内容变了」。
   *
   * 手机网页的「来」列表靠它填充。这里刻意不复用 status 订阅：status 里带整份历史，
   * 每变一次就序列化一次，而网页只关心内容本身。
   */
  subscribeActivity(listener: (snapshot: ClipboardSnapshot) => void): () => void {
    this.activityListeners.add(listener);
    return () => {
      this.activityListeners.delete(listener);
    };
  }

  /**
   * 订阅「收到设置快照」。解密与冲突裁决在渲染进程，这里只把校验过的字节转出去。
   * 没有订阅者时消息照收不误（只是丢弃），避免主进程因为界面没开而漏掉来源。
   */
  subscribeSettingsSync(listener: (payload: LanSettingsSyncPayload, sourceDeviceId: string) => void): () => void {
    this.settingsSyncListeners.add(listener);
    return () => {
      this.settingsSyncListeners.delete(listener);
    };
  }

  /**
   * 把已加密的设置快照广播给所有已配对且在线的设备。
   * content 必须是 base64；这里校验格式、大小，并自己算 hash（不信调用方）。
   * 返回实际投递的设备数。
   */
  sendSettingsSnapshot(contentBase64: string): { delivered: number; error?: string } {
    if (typeof contentBase64 !== 'string' || contentBase64.length === 0) {
      return { delivered: 0, error: '快照内容为空' };
    }
    const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
    if (!BASE64.test(contentBase64) || contentBase64.length % 4 !== 0) {
      return { delivered: 0, error: '快照不是合法的 base64' };
    }
    const buffer = Buffer.from(contentBase64, 'base64');
    if (buffer.byteLength === 0) return { delivered: 0, error: '快照内容为空' };
    if (buffer.byteLength > LAN_CLIPBOARD_MAX_SETTINGS_SYNC_BYTES) {
      return { delivered: 0, error: '快照超过大小上限' };
    }

    const payload: LanSettingsSyncPayload = {
      format: LAN_SETTINGS_SYNC_FORMAT,
      content: contentBase64,
      byteLength: buffer.byteLength,
      hash: createHash('sha256').update(buffer).digest('hex')
    };
    const message: LanClipboardMessage = {
      type: 'settings-sync',
      payload,
      sourceDeviceId: this.device.deviceId,
      sentAt: this.now()
    };
    let delivered = 0;
    for (const peer of this.peers.values()) {
      if (!peer.paired || !peer.link?.isOpen()) continue;
      peer.link.send(message);
      delivered += 1;
    }
    return { delivered };
  }

  /** 手机浏览器发来的文本：写进本机剪贴板。 */
  applyExternalText(text: string): { ok: boolean; error?: string } {
    if (text.length === 0) return { ok: false, error: '内容为空' };
    const byteLength = utf8ByteLength(text);
    if (byteLength > LAN_CLIPBOARD_MAX_TEXT_BYTES) {
      return { ok: false, error: `文本超过 ${Math.round(LAN_CLIPBOARD_MAX_TEXT_BYTES / 1024)} KB 上限` };
    }
    try {
      this.adapter.writeText(text);
      // 登记防回声：否则下一轮轮询会把它当成「本机复制」再推给其他电脑，
      // 手机页面的「来」列表里也会多出一条自己刚发出去的内容。
      this.watcher.noteRemoteWrite(createTextSnapshot(text).identity);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 手机浏览器发来的图片：统一转成 PNG 再写进剪贴板。 */
  applyExternalImage(bytes: Buffer): { ok: boolean; error?: string } {
    const png = this.adapter.normalizeImage?.(bytes) ?? bytes;
    if (!png || png.byteLength === 0) return { ok: false, error: '图片解码失败，换一张试试' };
    if (png.byteLength > LAN_CLIPBOARD_MAX_IMAGE_BYTES) {
      const limit = Math.round(LAN_CLIPBOARD_MAX_IMAGE_BYTES / 1024 / 1024);
      return { ok: false, error: `图片超过 ${limit} MB 上限` };
    }
    const buffer = Buffer.from(png);
    try {
      this.adapter.writeImage(buffer);
      const identity = readClipboardIdentity(this.adapter, 'image');
      this.watcher.noteRemoteWrite(identity ?? createImageSnapshot(buffer).hash);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 把某条历史重新写回剪贴板，方便在另一台机器上粘贴。 */
  copyHistoryItem(id: number): boolean {
    const entry = this.history.find(item => item.id === id);
    if (!entry?.content) return false;
    const snapshot: ClipboardSnapshot = {
      kind: entry.kind,
      contentType: entry.kind === 'text' ? 'text/plain' : 'image/png',
      content: entry.content,
      byteLength: entry.byteLength,
      hash: hashClipboardContent(entry.kind, entry.content),
      identity: ''
    };
    try {
      writeSnapshot(this.adapter, snapshot);
      // 同样要回读拿 identity：图片写回后下一轮轮询算的是像素指纹；
      // 只取标识、不编码 PNG，理由同 applyRemoteUpdate。
      this.watcher.noteRemoteWrite(readClipboardIdentity(this.adapter, snapshot.kind) ?? snapshot.hash);
      return true;
    } catch (error) {
      this.setNotice('error', `写回剪贴板失败：${error instanceof Error ? error.message : String(error)}`);
      this.notify();
      return false;
    }
  }

  clearHistory(): void {
    this.history = [];
    this.notify();
  }

  /**
   * 广播被公司网挡住时的手动连接入口。
   * 此时还不知道对方 deviceId，先不带口令发 hello，握手回包里再认。
   */
  connectManual(address: string, port?: number): void {
    const target = address.trim();
    const network = this.network;
    if (!target || !network) return;
    const targetPort = port ?? this.config?.port ?? this.device.port;
    void (async () => {
      try {
        const link = await network.dial(target, targetPort);
        this.sendHello(link);
        this.setNotice('info', `正在连接 ${target}:${targetPort}…`);
        this.notify();
      } catch (error) {
        this.setNotice(
          'error',
          `连接 ${target}:${targetPort} 失败：${error instanceof Error ? error.message : String(error)}`
        );
        this.notify();
      }
    })();
  }

  dispose(): void {
    void this.stop();
    this.listeners.clear();
    this.activityListeners.clear();
    this.settingsSyncListeners.clear();
  }

  // ── 链路与握手 ────────────────────────────────────────────────

  private handleInboundLink(link: LanClipboardLink): void {
    // 谁连进来还不知道是谁，等它的 hello
    this.logger(`收到来自 ${link.remoteAddress} 的连接`);
  }

  private handleFrame(link: LanClipboardLink, value: unknown): void {
    let message: LanClipboardMessage;
    try {
      message = parseLanClipboardMessage(value);
    } catch (error) {
      this.sendError(link, 'payload-invalid', error instanceof Error ? error.message : '消息格式错误');
      // 内容级错误只丢这一条；连协议外壳都不对，说明对面不是这个协议，断开
      if (!(error instanceof LanClipboardPayloadError)) link.close();
      return;
    }

    if (message.type === 'hello') {
      this.handleHello(link, message);
      return;
    }
    if (message.type === 'hello-ack') {
      this.handleHelloAck(link, message);
      return;
    }

    const deviceId = this.linkDevices.get(link.id);
    const peer = deviceId ? this.peers.get(deviceId) : null;
    if (!peer) {
      // 没握手就发业务消息，直接断
      this.sendError(link, 'protocol-mismatch', '未完成握手');
      link.close();
      return;
    }
    peer.lastFrameAt = this.now();
    peer.lastSeenAt = this.now();

    switch (message.type) {
      case 'ping':
        link.send({ type: 'pong', sentAt: message.sentAt });
        break;
      case 'pong':
        break;
      case 'clipboard-update':
        this.applyRemoteUpdate(peer, link, message.payload);
        break;
      case 'clipboard-ack':
        break;
      case 'settings-sync':
        this.applyRemoteSettingsSync(peer, link, message);
        break;
      case 'settings-sync-ack':
        break;
      case 'pair-request':
        this.handlePairRequest(peer, link, message.attestation);
        break;
      case 'directory-sync':
        void this.mergeDirectory(message.entries);
        break;
      case 'attest-request':
        this.handleAttestRequest(peer, message.targetDeviceId);
        break;
      case 'attest-grant':
        this.handleAttestGrant(peer, message);
        break;
      case 'pair-challenge':
        this.handlePairChallenge(peer, message.code, message.expiresAt);
        break;
      case 'pair-result':
        this.handlePairResult(peer, message);
        break;
      case 'error':
        this.handleRemoteError(peer, message.code, message.message);
        break;
      default:
        break;
    }
  }

  private handleHello(link: LanClipboardLink, message: Extract<LanClipboardMessage, { type: 'hello' }>): void {
    if (message.protocolVersion !== LAN_CLIPBOARD_PROTOCOL_VERSION) {
      this.sendError(link, 'protocol-mismatch', `协议版本不一致（本机 ${LAN_CLIPBOARD_PROTOCOL_VERSION}）`);
      link.close();
      return;
    }
    if (message.device.deviceId === this.device.deviceId) {
      // 自己连到自己（比如手动填了本机 IP）
      this.sendError(link, 'protocol-mismatch', '不能连接本机');
      link.close();
      return;
    }
    const peer = this.registerLink(link, message.device, message.paired, message.token);
    if (!peer) return;
    this.sendHelloAck(link, peer.device.deviceId);
    if (peer.paired) this.sendDirectory(link, peer.device.deviceId);
    this.notify();
  }

  private handleHelloAck(link: LanClipboardLink, message: Extract<LanClipboardMessage, { type: 'hello-ack' }>): void {
    if (message.device.deviceId === this.device.deviceId) {
      link.close();
      return;
    }
    const peer = this.registerLink(link, message.device, message.paired, message.token);
    if (!peer) return;
    if (peer.paired) this.sendDirectory(link, peer.device.deviceId);
    this.notify();
  }

  private sendHello(link: LanClipboardLink, peerDeviceId?: string): void {
    const record = peerDeviceId ? this.findPeerRecord(peerDeviceId) : undefined;
    link.send({
      type: 'hello',
      protocolVersion: LAN_CLIPBOARD_PROTOCOL_VERSION,
      device: { ...this.device },
      paired: !!record,
      token: record && peerDeviceId
        ? computeAuthProof(record.secret, this.device.deviceId, peerDeviceId)
        : undefined
    });
  }

  private sendHelloAck(link: LanClipboardLink, peerDeviceId: string): void {
    const record = this.findPeerRecord(peerDeviceId);
    link.send({
      type: 'hello-ack',
      protocolVersion: LAN_CLIPBOARD_PROTOCOL_VERSION,
      device: { ...this.device },
      paired: !!record,
      token: record ? computeAuthProof(record.secret, this.device.deviceId, peerDeviceId) : undefined
    });
  }

  /**
   * 登记一条已握手的链路。返回 null 表示这条链路被丢弃（重复连接或自连）。
   */
  private registerLink(
    link: LanClipboardLink,
    device: LanClipboardDevice,
    peerClaimedPaired: boolean,
    token: string | undefined
  ): PeerRuntime | null {
    const record = this.findPeerRecord(device.deviceId);
    // 对口令的信任只来自本机保存的 secret：对端自称 paired 不算数
    const paired = !!record && peerClaimedPaired
      && verifyAuthProof(record.secret, this.device.deviceId, device.deviceId, token);

    const existing = this.peers.get(device.deviceId);
    const peer: PeerRuntime = existing ?? {
      device,
      address: link.remoteAddress,
      link: null,
      paired: false,
      lastSeenAt: 0,
      lastFrameAt: 0,
      dialing: false,
      reconnectAttempts: 0,
      reconnectTimer: null
    };
    peer.device = device;
    if (!peer.address) peer.address = link.remoteAddress;

    const current = peer.link;
    if (current && current.id !== link.id && current.isOpen()) {
      // 两边同时拨号会产生两条连接，按「发起方 id 较小者胜」统一裁决，
      // 两端算出同一个结果，不会出现各关一条把连接关没
      const currentInitiator = current.initiatedByUs ? this.device.deviceId : device.deviceId;
      const nextInitiator = link.initiatedByUs ? this.device.deviceId : device.deviceId;
      if (nextInitiator > currentInitiator) {
        link.close();
        return null;
      }
    }

    // 先登记新链路再关旧链路：旧的关闭回调会比对 link.id，
    // 如果这时 peer.link 还是旧的，会被当成「掉线」并触发一次没必要的重连
    peer.link = link;
    peer.paired = paired;
    peer.lastSeenAt = this.now();
    peer.lastFrameAt = this.now();
    peer.dialing = false;
    peer.reconnectAttempts = 0;
    if (peer.reconnectTimer) {
      clearTimeout(peer.reconnectTimer);
      peer.reconnectTimer = null;
    }

    this.peers.set(device.deviceId, peer);
    this.linkDevices.set(link.id, device.deviceId);

    if (current && current.id !== link.id && current.isOpen()) {
      current.close();
    }

    if (record && !paired) {
      // 有过配对记录但 proof 不对：可能是对方重装后换了身份，提示重新配对
      this.setNotice('error', `${device.deviceName} 的配对凭据已失效，请重新配对`);
    }
    return peer;
  }

  private handleLinkClosed(link: LanClipboardLink, reason: string): void {
    const deviceId = this.linkDevices.get(link.id);
    this.linkDevices.delete(link.id);
    if (!deviceId) return;
    const peer = this.peers.get(deviceId);
    if (!peer) return;
    if (peer.link && peer.link.id !== link.id) return;
    peer.link = null;
    peer.paired = false;
    this.logger(`${peer.device.deviceName} 断开：${reason}`);
    this.notify();
    this.scheduleReconnect(peer);
  }

  private handlePeerDiscovered(device: LanClipboardDevice, address: string): void {
    const peer = this.ensurePeer(device.deviceId);
    peer.device = device;
    peer.address = address;
    peer.lastSeenAt = this.now();
    if (!this.config?.discoveryEnabled) return;
    if (peer.link?.isOpen() || peer.dialing) return;
    void this.dialPeer(peer);
  }

  private ensurePeer(deviceId: string): PeerRuntime {
    const existing = this.peers.get(deviceId);
    if (existing) return existing;
    const peer: PeerRuntime = {
      device: { deviceId, deviceName: '未知设备', port: 0 },
      address: '',
      link: null,
      paired: false,
      lastSeenAt: this.now(),
      lastFrameAt: this.now(),
      dialing: false,
      reconnectAttempts: 0,
      reconnectTimer: null
    };
    this.peers.set(deviceId, peer);
    return peer;
  }

  private async dialPeer(peer: PeerRuntime): Promise<void> {
    const network = this.network;
    if (!this.running || !network || peer.dialing) return;
    if (peer.link?.isOpen()) return;
    if (!peer.address || !peer.device.port) return;

    peer.dialing = true;
    try {
      const link = await network.dial(peer.address, peer.device.port);
      peer.dialing = false;
      if (!this.running) {
        link.close();
        return;
      }
      this.sendHello(link, peer.device.deviceId);
    } catch (error) {
      peer.dialing = false;
      this.logger(`连接 ${peer.address}:${peer.device.port} 失败：${error instanceof Error ? error.message : String(error)}`);
      this.scheduleReconnect(peer);
    }
  }

  private scheduleReconnect(peer: PeerRuntime): void {
    if (!this.running || peer.reconnectTimer) return;
    if (!peer.address || !peer.device.port) return;
    const attempt = peer.reconnectAttempts;
    peer.reconnectAttempts = Math.min(attempt + 1, 10);
    const base = Math.min(1_000 * 2 ** attempt, LAN_CLIPBOARD_RECONNECT_MAX_MS);
    // 加抖动：两端同时掉线时不至于永远同时重拨、每次都撞在一起
    const delay = base + Math.floor(Math.random() * 400);
    peer.reconnectTimer = setTimeout(() => {
      peer.reconnectTimer = null;
      void this.dialPeer(peer);
    }, delay);
    peer.reconnectTimer.unref?.();
  }

  // ── 剪贴板收发 ────────────────────────────────────────────────

  private pushSnapshot(snapshot: ClipboardSnapshot): number {
    const payload: LanClipboardPayload = {
      kind: snapshot.kind,
      contentType: snapshot.contentType,
      content: snapshot.content,
      byteLength: snapshot.byteLength,
      hash: snapshot.hash
    };
    const message: LanClipboardMessage = {
      type: 'clipboard-update',
      payload,
      sourceDeviceId: this.device.deviceId,
      sentAt: this.now()
    };

    let delivered = 0;
    for (const peer of this.peers.values()) {
      if (!peer.paired || !peer.link?.isOpen()) continue;
      peer.link.send(message);
      delivered += 1;
    }

    this.addHistory({
      direction: 'sent',
      kind: snapshot.kind,
      byteLength: snapshot.byteLength,
      content: snapshot.content,
      preview: buildPreview(snapshot.kind, snapshot.content, snapshot.byteLength),
      delivered
    });
    this.notify();
    return delivered;
  }

  private applyRemoteUpdate(peer: PeerRuntime, link: LanClipboardLink, payload: LanClipboardPayload): void {
    if (!peer.paired) {
      this.sendError(link, 'not-paired', '设备未配对，拒绝写入剪贴板');
      return;
    }

    // 自己算一遍，不信发送方的 hash
    const actual = hashClipboardContent(payload.kind, payload.content);
    if (actual !== payload.hash) {
      this.sendError(link, 'payload-invalid', '内容与校验值不一致');
      return;
    }

    // 内容本来就在剪贴板里：别再写一次。
    // Windows 上每次写剪贴板都会向所有剪贴板监听者广播一轮，把同样的内容重写一遍
    // 除了让系统的鼠标闪成忙光标之外没有任何作用。重复推送在对端去重失败时会真实发生。
    if (this.isRedundantWrite(payload)) {
      link.send({ type: 'clipboard-ack', hash: payload.hash });
      return;
    }

    const snapshot: ClipboardSnapshot = {
      kind: payload.kind,
      contentType: payload.contentType,
      content: payload.content,
      byteLength: payload.byteLength,
      hash: payload.hash,
      identity: payload.hash
    };

    try {
      writeSnapshot(this.adapter, snapshot);
      this.lastAppliedHash = payload.hash;
      this.lastAppliedAt = this.now();
    } catch (error) {
      this.sendError(link, 'payload-invalid', '写入本机剪贴板失败');
      this.logger(`写入剪贴板失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }

    // 回读一次拿「下一轮轮询会算出的 identity」再登记防回声。
    // 图片的 identity 是像素指纹，和 PNG 字节 hash 不同，直接登记 payload.hash 挡不住。
    // 这里只取标识、不做完整快照：写入的瞬间系统正在广播剪贴板变化，
    // 此刻再整份读一遍并编码 PNG，会把卡顿叠加在卡顿上（表现为鼠标变漏斗）。
    const readBack = readClipboardIdentity(this.adapter, snapshot.kind);
    this.watcher.noteRemoteWrite(readBack ?? payload.hash);

    link.send({ type: 'clipboard-ack', hash: payload.hash });
    // 别的电脑推过来的内容也算「电脑上有的内容」，手机页面的「来」列表要能看到
    this.emitActivity(snapshot);
    this.addHistory({
      direction: 'received',
      kind: payload.kind,
      byteLength: payload.byteLength,
      content: payload.content,
      preview: buildPreview(payload.kind, payload.content, payload.byteLength),
      deviceName: peer.device.deviceName,
      delivered: 1
    });
    this.notify();
  }

  /**
   * 收到对端的设置快照。
   * 与剪贴板内容不同：不写系统剪贴板、不进历史，只校验 hash 后转给订阅者。
   * 未配对设备发来的快照直接拒绝——设置同步会覆盖本机配置，比剪贴板更敏感。
   */
  private applyRemoteSettingsSync(
    peer: PeerRuntime,
    link: LanClipboardLink,
    message: Extract<LanClipboardMessage, { type: 'settings-sync' }>
  ): void {
    if (!peer.paired) {
      this.sendError(link, 'not-paired', '设备未配对，拒绝接收设置快照');
      return;
    }
    const { payload } = message;
    const buffer = Buffer.from(payload.content, 'base64');
    const actual = createHash('sha256').update(buffer).digest('hex');
    if (actual !== payload.hash || buffer.byteLength !== payload.byteLength) {
      this.sendError(link, 'payload-invalid', '设置快照内容与校验值不一致');
      return;
    }

    link.send({ type: 'settings-sync-ack', hash: payload.hash });
    for (const listener of this.settingsSyncListeners) {
      try {
        listener(payload, message.sourceDeviceId);
      } catch (error) {
        this.logger(`设置快照订阅者抛错：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // ── 配对 ─────────────────────────────────────────────────────

  /**
   * 把我认识、而对方还不认识的设备列出来发过去。
   *
   * 包括两部分：已经由别人推荐给我的（directory），以及我自己已经配对的（peers）——
   * 后者意味着「我担保它」，对方拿到后可以直接一键绑定，不用再核 6 位码。
   */
  private sendDirectory(link: LanClipboardLink, peerDeviceId: string): void {
    const entries: LanClipboardDirectoryEntry[] = [];
    const push = (entry: LanClipboardDirectoryEntry): void => {
      if (entry.deviceId === peerDeviceId || entry.deviceId === this.device.deviceId) return;
      if (entries.some(item => item.deviceId === entry.deviceId)) return;
      entries.push(entry);
    };

    for (const record of this.config?.peers ?? []) {
      push({
        deviceId: record.deviceId,
        deviceName: record.deviceName,
        via: this.device.deviceId,
        updatedAt: record.pairedAt
      });
    }
    for (const entry of this.config?.directory ?? []) {
      push({ ...entry });
    }

    if (entries.length === 0) return;
    link.send({ type: 'directory-sync', entries: entries.slice(0, 64) });
  }

  /** 配对关系或名录变了：告诉所有在线且已配对的设备。 */
  private broadcastDirectory(): void {
    for (const peer of this.peers.values()) {
      if (!peer.paired) continue;
      if (!peer.link?.isOpen()) continue;
      this.sendDirectory(peer.link, peer.device.deviceId);
    }
  }

  /** 收到别人推来的名录：只记下我没配对过的，按 deviceId 去重。 */
  private async mergeDirectory(entries: LanClipboardDirectoryEntry[]): Promise<void> {
    const config = this.config ?? (await this.configStore.load());
    const known = new Set<string>([this.device.deviceId, ...config.peers.map(item => item.deviceId)]);
    const directory = [...(config.directory ?? [])];
    let changed = false;

    for (const entry of entries) {
      if (known.has(entry.deviceId)) continue;
      const index = directory.findIndex(item => item.deviceId === entry.deviceId);
      if (index >= 0) {
        if (directory[index].updatedAt >= entry.updatedAt) continue;
        directory[index] = entry;
      } else {
        directory.push(entry);
      }
      changed = true;
    }

    if (!changed) return;
    config.directory = directory.slice(-64);
    this.config = await this.configStore.save(config);
    this.notify();
  }

  /**
   * 用户点了「确认绑定」：先向推荐方要一张担保票据，再拿票据去目标设备。
   * 票据由推荐方用「推荐方↔目标」口令签名，我方只是转发，伪造不了。
   */
  requestDirectoryBinding(deviceId: string): boolean {
    const entry = this.config?.directory?.find(item => item.deviceId === deviceId);
    if (!entry) {
      this.setNotice('error', '没有这台设备的推荐记录');
      this.notify();
      return false;
    }
    const target = this.peers.get(deviceId);
    if (!target?.link?.isOpen()) {
      this.setNotice('error', '目标设备不在线，等它上线再试');
      this.notify();
      return false;
    }
    const via = this.peers.get(entry.via);
    if (!via) {
      this.setNotice('error', '推荐设备不在线，暂时无法免码绑定');
      this.notify();
      return false;
    }
    if (!via.link?.isOpen() || !via.paired) {
      this.setNotice('error', '推荐设备未连接，暂时无法免码绑定');
      this.notify();
      return false;
    }

    this.pendingAttestations.set(deviceId, via.device.deviceId);
    via.link.send({ type: 'attest-request', targetDeviceId: deviceId });
    this.setNotice('info', `正在通过 ${via.device.deviceName} 确认 ${target.device.deviceName}`);
    this.notify();
    return true;
  }

  /** 有人求担保：只给「确实配过对」的两台设备撮合，票据里绑死三方身份。 */
  private handleAttestRequest(peer: PeerRuntime, targetDeviceId: string): void {
    const link = peer.link;
    if (!link?.isOpen()) return;
    const applicant = this.findPeerRecord(peer.device.deviceId);
    const target = this.findPeerRecord(targetDeviceId);
    if (!applicant || !target) {
      this.sendError(link, 'not-paired', '无法为此设备担保');
      return;
    }
    const expiresAt = this.now() + LAN_CLIPBOARD_ATTESTATION_TTL_MS;
    const mac = computeAttestationMac(
      target.secret,
      this.device.deviceId,
      peer.device.deviceId,
      targetDeviceId,
      expiresAt
    );
    link.send({ type: 'attest-grant', targetDeviceId, expiresAt, mac });
  }

  /** 拿到票据：带着它向目标设备发起配对，对方验得过就直接给口令。 */
  private handleAttestGrant(
    peer: PeerRuntime,
    message: Extract<LanClipboardMessage, { type: 'attest-grant' }>
  ): void {
    const expectedVia = this.pendingAttestations.get(message.targetDeviceId);
    if (!expectedVia || expectedVia !== peer.device.deviceId) return;
    this.pendingAttestations.delete(message.targetDeviceId);

    const target = this.peers.get(message.targetDeviceId);
    if (!target?.link?.isOpen()) {
      this.setNotice('error', '目标设备已离线');
      this.notify();
      return;
    }
    target.link.send({
      type: 'pair-request',
      device: { ...this.device },
      attestation: {
        issuerDeviceId: peer.device.deviceId,
        expiresAt: message.expiresAt,
        mac: message.mac
      }
    });
  }

  /** 我是不是该接受这张担保票据。 */
  private verifyAttestation(applicantDeviceId: string, attestation: LanClipboardAttestation): boolean {
    if (attestation.expiresAt <= this.now()) return false;
    const issuer = this.findPeerRecord(attestation.issuerDeviceId);
    if (!issuer) return false;
    return verifyAttestationMac(
      issuer.secret,
      attestation.issuerDeviceId,
      applicantDeviceId,
      this.device.deviceId,
      attestation.expiresAt,
      attestation.mac
    );
  }

  /** 担保通过：直接建口令，不再走 6 位码。 */
  private async acceptAttestedPairing(peer: PeerRuntime, attestation: LanClipboardAttestation): Promise<void> {
    const secret = createPairingSecret();
    await this.storePeerSecret(peer, secret);
    peer.link?.send({ type: 'pair-result', ok: true, secret });
    const issuerName = this.findPeerRecord(attestation.issuerDeviceId)?.deviceName ?? '已配对设备';
    this.setNotice('info', `${peer.device.deviceName} 经 ${issuerName} 推荐，已直接绑定`);
    this.notify();
  }

  private handlePairRequest(
    peer: PeerRuntime,
    link: LanClipboardLink,
    attestation?: LanClipboardAttestation
  ): void {
    const existing = this.findPeerRecord(peer.device.deviceId);
    if (existing) {
      // 已经配对过：把口令再给对方一次，省掉一轮确认
      link.send({ type: 'pair-result', ok: true, secret: existing.secret });
      return;
    }
    if (attestation && this.verifyAttestation(peer.device.deviceId, attestation)) {
      void this.acceptAttestedPairing(peer, attestation);
      return;
    }
    const session = this.pairing.beginAsIssuer(peer.device.deviceId, peer.device.deviceName);
    link.send({ type: 'pair-challenge', code: session.code ?? '', expiresAt: session.expiresAt });
    this.setNotice('info', `${peer.device.deviceName} 请求配对，请核对两台设备上的配对码`);
    this.notify();
  }

  private handlePairChallenge(peer: PeerRuntime, code: string, expiresAt: number): void {
    const session = this.pairing.attachChallenge(peer.device.deviceId, code, expiresAt);
    if (!session) return;
    this.setNotice('info', `收到 ${peer.device.deviceName} 的配对码，请确认两台设备显示一致`);
    this.notify();
  }

  private handlePairResult(
    peer: PeerRuntime,
    message: Extract<LanClipboardMessage, { type: 'pair-result' }>
  ): void {
    const deviceId = peer.device.deviceId;
    if (!message.ok) {
      this.pairing.remove(deviceId);
      if (message.reason !== 'user-cancelled') {
        this.setNotice('error', `与 ${peer.device.deviceName} 的配对未完成`);
      }
      this.notify();
      return;
    }

    if (message.secret) {
      void this.storePeerSecret(peer, message.secret).then(() => {
        this.setNotice('info', `已与 ${peer.device.deviceName} 完成配对`);
      }).catch(error => {
        this.logger(`保存配对信息失败：${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }

    // 对方确认了，等我方确认后再发口令
    const session = this.pairing.confirmRemote(deviceId);
    if (session && session.role === 'issuer' && session.localConfirmed) {
      void this.finalizeIssuedPairing(peer);
    } else {
      this.notify();
    }
  }

  private async finalizeIssuedPairing(peer: PeerRuntime): Promise<void> {
    const secret = createPairingSecret();
    await this.storePeerSecret(peer, secret);
    peer.link?.send({ type: 'pair-result', ok: true, secret });
    this.setNotice('info', `已与 ${peer.device.deviceName} 完成配对`);
    this.notify();
  }

  private async storePeerSecret(peer: PeerRuntime, secret: string): Promise<void> {
    const config = this.config ?? (await this.configStore.load());
    const record: LanClipboardPeerRecord = {
      deviceId: peer.device.deviceId,
      deviceName: peer.device.deviceName,
      secret,
      pairedAt: this.now()
    };
    const peers = config.peers.filter(item => item.deviceId !== record.deviceId);
    peers.push(record);
    // 已经绑定成正式设备，名录里的推荐记录就没用了
    const directory = (config.directory ?? []).filter(item => item.deviceId !== record.deviceId);
    this.config = await this.configStore.save({ ...config, peers, directory });
    peer.paired = true;
    this.pairing.remove(record.deviceId);
    this.pendingAttestations.delete(record.deviceId);
    this.notify();
    // 把「我担保这台设备」告诉其它已配对设备，它们就能免码绑它
    this.broadcastDirectory();
  }

  private handleRemoteError(peer: PeerRuntime, code: LanClipboardErrorCode, message: string): void {
    if (code === 'not-paired') {
      peer.paired = false;
      this.setNotice('error', `${peer.device.deviceName} 尚未配对，无法同步剪贴板`);
    } else if (code === 'payload-too-large') {
      this.setNotice('error', `${peer.device.deviceName}：${message || '内容超过上限'}`);
    } else {
      this.logger(`${peer.device.deviceName} 返回错误 ${code}：${message}`);
    }
    this.notify();
  }

  // ── 定时任务 ─────────────────────────────────────────────────

  private startTimers(): void {
    const heartbeat = setInterval(() => this.heartbeat(), LAN_CLIPBOARD_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();
    this.timers.add(heartbeat);

    const tick = setInterval(() => this.tick(), TICK_INTERVAL_MS);
    tick.unref?.();
    this.timers.add(tick);
  }

  private heartbeat(): void {
    const now = this.now();
    for (const peer of this.peers.values()) {
      const link = peer.link;
      if (!link?.isOpen()) continue;
      if (now - peer.lastFrameAt > LAN_CLIPBOARD_HEARTBEAT_TIMEOUT_MS) {
        // 对端休眠或掉线：TCP 不一定立刻知道，靠心跳收尾
        link.close();
        continue;
      }
      link.send({ type: 'ping', sentAt: now });
    }
  }

  private tick(): void {
    const expired = this.pairing.sweep();
    if (expired.length === 0) return;
    for (const deviceId of expired) {
      const peer = this.peers.get(deviceId);
      this.setNotice('error', `与 ${peer?.device.deviceName ?? '设备'} 的配对码已过期`);
    }
    this.notify();
  }

  // ── 辅助 ─────────────────────────────────────────────────────

  private findPeerRecord(deviceId: string): LanClipboardPeerRecord | undefined {
    return this.config?.peers.find(peer => peer.deviceId === deviceId);
  }

  /**
   * 这条内容是否已经在剪贴板里，从而可以跳过这次写入。
   *
   * 文本直接比对原文：最准，代价几乎为零。图片不比对位图（要读整张图，反而更贵），
   * 改用「同一条内容刚刚写过」兜底：两秒内重复收到同一份 payload 就不再写。
   */
  private isRedundantWrite(payload: LanClipboardPayload): boolean {
    try {
      if (payload.kind === 'text' && this.adapter.readText() === payload.content) {
        return true;
      }
    } catch {
      // 读不到就按「不是重复」处理：宁可多写一次，也不能把该写的内容丢掉
    }
    return this.lastAppliedHash === payload.hash && this.now() - this.lastAppliedAt < 2_000;
  }

  private addHistory(entry: Omit<LanClipboardHistoryEntry, 'id' | 'at'>): void {
    const keptContent = entry.content !== undefined
      ? truncateContent(entry.kind, entry.content)
      : undefined;
    this.history.unshift({
      ...entry,
      content: keptContent,
      id: this.historySeq++,
      at: this.now()
    });
    if (this.history.length > MAX_HISTORY) {
      this.history.length = MAX_HISTORY;
    }
  }

  private setNotice(level: LanClipboardNotice['level'], message: string): void {
    this.notice = { level, message, at: this.now() };
  }

  private sendError(link: LanClipboardLink, code: LanClipboardErrorCode, message: string): void {
    link.send({ type: 'error', code, message: message.slice(0, 300) });
  }

  private emitActivity(snapshot: ClipboardSnapshot): void {
    if (this.activityListeners.size === 0) return;
    for (const listener of this.activityListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        this.logger(`内容订阅者抛错：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const status = this.getStatus();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch (error) {
        this.logger(`状态订阅者抛错：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

function truncateContent(kind: LanClipboardKind, content: string): string | undefined {
  if (kind === 'text') {
    return content.length > HISTORY_TEXT_CONTENT_LIMIT
      ? content.slice(0, HISTORY_TEXT_CONTENT_LIMIT)
      : content;
  }
  return content.length > HISTORY_IMAGE_CONTENT_LIMIT ? undefined : content;
}

function buildPreview(kind: LanClipboardKind, content: string, byteLength: number): string {
  if (kind === 'image') return `图片 · ${formatBytes(byteLength)}`;
  const singleLine = content.replace(/\s+/gu, ' ').trim();
  if (singleLine.length === 0) return '（空文本）';
  return singleLine.length > 120 ? `${singleLine.slice(0, 120)}…` : singleLine;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
