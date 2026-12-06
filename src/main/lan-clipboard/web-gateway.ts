/**
 * 手机浏览器接入的 HTTP 网关。
 *
 * 手机端没有 Node，也装不了原生插件，所以对面只有一个网页：浏览器打开
 * http://电脑IP:43120，扫码或输 6 位码，然后看「来」「往」两个列表。
 *
 * 三条硬约束决定了这里的写法：
 * 1. 浏览器在 http（非安全上下文）下不能读写剪贴板，所以「复制/发送」必须由
 *    用户点一下触发，服务端只负责把内容递过去、接回来。
 * 2. 图片走单独的二进制路由，不塞进 JSON：base64 会让 10MB 的图膨胀成 13MB 字符串，
 *    SSE/JSON 都扛不住，而且手机端还要多解一次。
 * 3. 没令牌一律 401。未连接时页面上只有「重新扫码」的提示，同网段的人打不开内容。
 *
 * 「来」列表只保留最近 10 条，纯内存，不落盘也不进数据库 —— 和桌面面板的历史同一个口径。
 */

import http from 'node:http';
import os from 'node:os';

import {
  LAN_CLIPBOARD_MAX_IMAGE_BYTES,
  LAN_CLIPBOARD_MAX_TEXT_BYTES,
  utf8ByteLength,
  type LanClipboardKind
} from '../../shared/lan-clipboard/protocol';
import type { ClipboardSnapshot } from './clipboard-bridge';
import { renderQrDataUrl } from './qr';
import { WebAccessControl, type WebClientRecord } from './web-access';

export const WEB_GATEWAY_PORT = 43120;
/** 「来」列表保留条数。 */
export const WEB_INBOX_LIMIT = 10;
/** 图片在内存里最多留这么多，超了就从最旧的开始丢。 */
const INBOX_IMAGE_BUDGET_BYTES = 40 * 1024 * 1024;
/** 请求体上限：图片放宽到协议上限，其余按 1MB。 */
const MAX_BODY_BYTES = Math.max(LAN_CLIPBOARD_MAX_IMAGE_BYTES, LAN_CLIPBOARD_MAX_TEXT_BYTES);

export interface WebInboxItem {
  id: number
  kind: LanClipboardKind
  /** 文本原文；图片为 undefined，走 /api/item/:id/image 取二进制。 */
  text?: string
  png?: Buffer
  byteLength: number
  preview: string
  at: number
}

export interface WebGatewayOptions {
  port?: number
  host?: string
  access?: WebAccessControl
  deviceName: () => string
  /** 写进本机剪贴板。返回失败原因会原样回给手机。 */
  writeText: (text: string) => { ok: boolean; error?: string }
  writeImage: (bytes: Buffer) => { ok: boolean; error?: string }
  now?: () => number
  logger?: (message: string) => void
  interfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>
}

export interface WebGatewayInfo {
  running: boolean
  port: number
  /** 给面板显示的访问地址，第一个是推荐地址。 */
  urls: string[]
  qrDataUrl: string
  expiresAt: number
  clients: number
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildPreview(snapshot: ClipboardSnapshot): string {
  if (snapshot.kind === 'image') return `图片 · ${formatBytes(snapshot.byteLength)}`;
  const singleLine = snapshot.content.replace(/\s+/gu, ' ').trim();
  if (singleLine.length === 0) return '（空文本）';
  return singleLine.length > 80 ? `${singleLine.slice(0, 80)}…` : singleLine;
}

/** 「来」列表：最近 10 条电脑上的内容。 */
export class WebInbox {
  private readonly items: WebInboxItem[] = [];
  private seq = 1;

  push(snapshot: ClipboardSnapshot): WebInboxItem {
    const png = snapshot.kind === 'image' ? Buffer.from(snapshot.content, 'base64') : undefined;
    const item: WebInboxItem = {
      id: this.seq++,
      kind: snapshot.kind,
      text: snapshot.kind === 'text' ? snapshot.content : undefined,
      png,
      byteLength: snapshot.byteLength,
      preview: buildPreview(snapshot),
      at: Date.now()
    };
    this.items.unshift(item);
    this.trim();
    // 返回副本：调用方拿到后可能改字段，不能让它改到缓冲里的那条
    return { ...item };
  }

  list(): WebInboxItem[] {
    return this.items.map(item => ({ ...item }));
  }

  get(id: number): WebInboxItem | undefined {
    const item = this.items.find(entry => entry.id === id);
    return item ? { ...item } : undefined;
  }

  clear(): void {
    this.items.length = 0;
  }

  get size(): number {
    return this.items.length;
  }

  private trim(): void {
    while (this.items.length > WEB_INBOX_LIMIT) {
      this.items.pop();
    }
    let imageBytes = this.items.reduce((sum, item) => sum + (item.png?.byteLength ?? 0), 0);
    while (imageBytes > INBOX_IMAGE_BUDGET_BYTES && this.items.length > 0) {
      const removed = this.items.pop();
      imageBytes -= removed?.png?.byteLength ?? 0;
    }
  }
}

/**
 * 网卡分类。虚拟网卡上的地址（典型是 172.18.16.1 这类）在局域网里根本连不上，
 * 但他们同样属于「私有网段」，只按 IP 段排序就会被排到第一位，于是二维码里
 * 编了一个手机打不开的地址。所以先按网卡名分类：
 *   物理有线 > 无线 > 虚拟
 */
const VIRTUAL_ADAPTER_PATTERN =
  /(vEthernet|Hyper-V|WSL|Docker|VMware|VirtualBox|Loopback|TAP-|TAP |Tailscale|ZeroTier|Radmin|Npcap|Bluetooth|蓝牙)/iu;

const WIRELESS_ADAPTER_PATTERN = /(WLAN|Wi-?Fi|Wireless|无线|802\.11)/iu;

export type AdapterClass = 'wired' | 'wireless' | 'virtual';

export function classifyAdapter(name: string): AdapterClass {
  if (VIRTUAL_ADAPTER_PATTERN.test(name)) return 'virtual';
  if (WIRELESS_ADAPTER_PATTERN.test(name)) return 'wireless';
  return 'wired';
}

const ADAPTER_ORDER: Record<AdapterClass, number> = { wired: 0, wireless: 1, virtual: 2 };

/** 同一类网卡内部，再按「更像家用局域网」的顺序排。 */
function addressRank(address: string): number {
  if (/^192\.168\./u.test(address)) return 0;
  if (/^10\./u.test(address)) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./u.test(address)) return 2;
  return 3;
}

/**
 * 列出本机可被局域网访问的 IPv4：物理有线优先，无线第二，虚拟网卡排最后。
 *
 * 排序而不是过滤：虚拟网卡上偶尔也会有能用的地址（比如桥接模式），
 * 面板会把全部地址列出来，只是二维码默认用排第一的那个。
 */
export function listLanAddresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()
): string[] {
  const entries: { address: string; adapter: AdapterClass }[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    const adapter = classifyAdapter(name);
    for (const entry of list ?? []) {
      if (entry.internal) continue;
      if (entry.family !== 'IPv4') continue;
      // 169.254.x.x 是拿不到 DHCP 时的自动地址，连不通
      if (/^169\.254\./u.test(entry.address)) continue;
      entries.push({ address: entry.address, adapter });
    }
  }

  const seen = new Set<string>();
  return entries
    .filter(item => {
      if (seen.has(item.address)) return false;
      seen.add(item.address);
      return true;
    })
    .sort((left, right) => {
      const byAdapter = ADAPTER_ORDER[left.adapter] - ADAPTER_ORDER[right.adapter];
      if (byAdapter !== 0) return byAdapter;
      const byAddress = addressRank(left.address) - addressRank(right.address);
      return byAddress !== 0 ? byAddress : left.address.localeCompare(right.address);
    })
    .map(item => item.address);
}

export class WebGateway {
  private readonly options: WebGatewayOptions;
  private readonly access: WebAccessControl;
  private readonly inbox = new WebInbox();
  private readonly now: () => number;
  private readonly logger: (message: string) => void;
  private server: http.Server | null = null;
  private actualPort = 0;

  constructor(options: WebGatewayOptions) {
    this.options = options;
    this.access = options.access ?? new WebAccessControl();
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? (message => console.warn(`[lan-clipboard-web] ${message}`));
  }

  get isRunning(): boolean {
    return this.server !== null;
  }

  get port(): number {
    return this.actualPort;
  }

  /** 供 service 把「剪贴板变了」喂进「来」列表。 */
  pushSnapshot(snapshot: ClipboardSnapshot): void {
    this.inbox.push(snapshot);
  }

  getInfo(): WebGatewayInfo {
    const ticket = this.access.currentTicket();
    const primary = this.listUrls()[0] ?? '';
    return {
      running: this.isRunning,
      port: this.actualPort,
      urls: this.listUrls(),
      // 没在监听时不给二维码：扫了也连不上，只会让人以为服务坏了
      qrDataUrl: this.isRunning && primary ? renderQrDataUrl(this.buildPairUrl(primary, ticket.token)) : '',
      expiresAt: ticket.expiresAt,
      clients: this.access.list().length
    };
  }

  listClients(): WebClientRecord[] {
    return this.access.list();
  }

  /**
   * 注入落盘的手机令牌（应用启动时调用）。
   * 不注入的话，每次重启手机端都会 401，用户必须回电脑前重扫二维码。
   */
  loadClients(clients: WebClientRecord[]): void {
    this.access.restoreClients(clients);
  }

  revokeClient(token: string): boolean {
    return this.access.remove(token);
  }

  async start(): Promise<number> {
    if (this.server) return this.actualPort;
    const port = this.options.port ?? WEB_GATEWAY_PORT;
    const host = this.options.host ?? '0.0.0.0';
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        this.logger(`处理请求失败：${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('服务端错误');
      });
    });
    const listen = (targetPort: number) => new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => reject(error);
      server.once('error', onError);
      server.listen(targetPort, host, () => {
        server.removeListener('error', onError);
        resolve();
      });
    });

    try {
      await listen(port);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // 端口被别的程序占了就换一个随机端口：面板上会显示实际端口，
      // 手机端只需要重新扫一次码，总比整个入口起不来好。
      if (code !== 'EADDRINUSE' || port === 0) throw error;
      this.logger(`${port} 已被占用，改用随机端口`);
      await listen(0);
    }
    const address = server.address();
    this.actualPort = address && typeof address !== 'string' ? address.port : port;
    this.server = server;
    this.logger(`手机访问已启动：${this.actualPort}`);
    return this.actualPort;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.actualPort = 0;
  }

  // ── 路由 ─────────────────────────────────────────────────────

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      this.sendHtml(res);
      return;
    }

    if (req.method === 'POST' && path === '/api/pair') {
      await this.handlePair(req, res);
      return;
    }

    // 其余接口都要令牌
    if (!this.access.verify(url.searchParams.get('token'))) {
      this.sendJson(res, 401, { ok: false, error: '连接已失效，请在电脑上重新扫码' });
      return;
    }

    if (req.method === 'GET' && path === '/api/inbox') {
      this.sendJson(res, 200, {
        ok: true,
        deviceName: this.options.deviceName(),
        items: this.inbox.list().map(item => ({
          id: item.id,
          kind: item.kind,
          preview: item.preview,
          byteLength: item.byteLength,
          at: item.at
        }))
      });
      return;
    }

    const itemMatch = /^\/api\/item\/(\d+)(\/image)?$/u.exec(path);
    if (req.method === 'GET' && itemMatch) {
      this.handleItem(res, Number(itemMatch[1]), !!itemMatch[2]);
      return;
    }

    if (req.method === 'POST' && path === '/api/send') {
      await this.handleSend(req, res);
      return;
    }

    this.sendJson(res, 404, { ok: false, error: '没有这个接口' });
  }

  private async handlePair(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await this.readJson(req, res);
    if (!body) return;
    const secret = typeof body.secret === 'string' ? body.secret : '';
    const label = typeof body.label === 'string' ? body.label : '手机浏览器';
    if (!secret) {
      this.sendJson(res, 400, { ok: false, error: '缺少连接票据' });
      return;
    }
    const ip = req.socket.remoteAddress ?? 'unknown';
    const result = this.access.redeem(secret, label, ip);
    if (!result.ok) {
      if (result.reason === 'locked') {
        const seconds = Math.ceil((result.retryAfterMs ?? 0) / 1000);
        this.sendJson(res, 429, { ok: false, error: `错误次数过多，请 ${seconds} 秒后再试` });
        return;
      }
      this.sendJson(res, 401, { ok: false, error: '连接已过期，请在电脑上刷新二维码' });
      return;
    }
    this.sendJson(res, 200, { ok: true, token: result.token, deviceName: this.options.deviceName() });
  }

  private handleItem(res: http.ServerResponse, id: number, wantsImage: boolean): void {
    const item = this.inbox.get(id);
    if (!item) {
      this.sendJson(res, 404, { ok: false, error: '这条记录已经滚出列表了' });
      return;
    }
    if (item.kind === 'text') {
      this.sendJson(res, 200, { ok: true, kind: 'text', text: item.text ?? '', at: item.at });
      return;
    }
    if (!wantsImage || !item.png) {
      this.sendJson(res, 200, { ok: true, kind: 'image', byteLength: item.byteLength, at: item.at });
      return;
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(item.png.byteLength),
      'cache-control': 'no-store'
    });
    res.end(item.png);
  }

  private async handleSend(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const contentType = (req.headers['content-type'] ?? '').toLowerCase();
    const chunks: Buffer[] = [];
    let total = 0;

    const tooLarge = await new Promise<boolean>((resolve) => {
      req.on('data', (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > MAX_BODY_BYTES) {
          resolve(true);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(false));
      req.on('error', () => resolve(false));
    });

    if (tooLarge) {
      this.sendJson(res, 413, { ok: false, error: `内容超过 ${formatBytes(MAX_BODY_BYTES)} 上限` });
      return;
    }

    const payload = Buffer.concat(chunks);
    if (payload.byteLength === 0) {
      this.sendJson(res, 400, { ok: false, error: '内容为空' });
      return;
    }

    const result = contentType.startsWith('image/')
      ? this.options.writeImage(payload)
      : this.options.writeText(payload.toString('utf8'));

    if (!result.ok) {
      this.sendJson(res, 400, { ok: false, error: result.error ?? '写入电脑剪贴板失败' });
      return;
    }
    this.sendJson(res, 200, { ok: true, byteLength: payload.byteLength });
  }

  // ── 辅助 ─────────────────────────────────────────────────────

  private listUrls(): string[] {
    const interfaces = this.options.interfaces?.() ?? os.networkInterfaces();
    const port = this.actualPort || (this.options.port ?? WEB_GATEWAY_PORT);
    return listLanAddresses(interfaces).map(address => `http://${address}:${port}`);
  }

  private buildPairUrl(baseUrl: string, ticket: string): string {
    return `${baseUrl}/#t=${ticket}`;
  }

  private async readJson(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = [];
    let total = 0;
    const tooLarge = await new Promise<boolean>((resolve) => {
      req.on('data', (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > MAX_BODY_BYTES) {
          resolve(true);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(false));
      req.on('error', () => resolve(false));
    });
    if (tooLarge) {
      this.sendJson(res, 413, { ok: false, error: '请求体过大' });
      return null;
    }
    try {
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return parsed as Record<string, unknown>;
    } catch {
      this.sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      return null;
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(utf8ByteLength(payload)),
      'cache-control': 'no-store'
    });
    res.end(payload);
  }

  private sendHtml(res: http.ServerResponse): void {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store'
    });
    // 页面模板由外部注入，避免这个文件既管路由又管前端
    res.end(this.renderPage(this.options.deviceName()));
  }

  private pageRenderer: ((deviceName: string) => string) | null = null;

  setPageRenderer(renderer: (deviceName: string) => string): void {
    this.pageRenderer = renderer;
  }

  private renderPage(deviceName: string): string {
    if (!this.pageRenderer) {
      return '<!doctype html><meta charset="utf-8"><p>页面尚未安装</p>';
    }
    return this.pageRenderer(deviceName);
  }
}
