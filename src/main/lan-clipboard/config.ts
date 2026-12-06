/**
 * 局域网剪贴板共享的配置（~/.xiaoma-guohe/lan-clipboard-config.json）。
 *
 * 这里保存三样东西：本机身份（deviceId / deviceName）、监听端口、以及配对过的
 * 设备密钥。deviceId 必须跨重启稳定 —— 一旦重新生成，所有已配对设备都会认不出
 * 本机，得重新配对一遍。所以文件不存在时生成一次就立刻落盘，而不是每次启动都新造。
 *
 * 配对密钥按明文保存（文件权限 0600）。它只是「允不允许往你剪贴板里写」的
 * 局域网口令，不涉及账号；再套一层 safeStorage 只会让配置迁移变复杂。
 */

import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  LAN_CLIPBOARD_DEFAULT_PORT,
  type LanClipboardDirectoryEntry
} from '../../shared/lan-clipboard/protocol';
import type { WebClientRecord } from './web-access';

const CONFIG_DIR = '.xiaoma-guohe';
const CONFIG_FILE = 'lan-clipboard-config.json';
const CONFIG_VERSION = 1;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,64}$/;
const SECRET_PATTERN = /^[a-f0-9]{64}$/;

export interface LanClipboardPeerRecord {
  deviceId: string
  deviceName: string
  /** 配对时生成、两侧一致的口令，用于校验 hello 的 proof。 */
  secret: string
  pairedAt: number
}

export interface LanClipboardConfig {
  enabled: boolean
  deviceId: string
  deviceName: string
  /** 期望监听端口；实际端口被占用时会回退，见 peer-network。 */
  port: number
  discoveryEnabled: boolean
  peers: LanClipboardPeerRecord[]
  /** 别的已配对设备告诉我的「局域网里还有谁」，不含密钥。 */
  directory: LanClipboardDirectoryEntry[]
  /**
   * 已授权的手机浏览器令牌。
   *
   * 以前只放在内存里，应用一重启手机上的令牌就作废，用户必须回电脑前重扫二维码，
   * 而页面上只会闪一句「连接已失效，请重新扫码」，很容易被当成「功能坏了」。
   * 落盘之后，重启、升级、崩溃恢复都不再需要重扫。
   */
  webClients: WebClientRecord[]
}

/** 给渲染进程看的配置：不含任何密钥。 */
export interface LanClipboardConfigSnapshot {
  enabled: boolean
  deviceId: string
  deviceName: string
  port: number
  discoveryEnabled: boolean
  peers: { deviceId: string; deviceName: string; pairedAt: number }[]
  directory: LanClipboardDirectoryEntry[]
}

export interface LanClipboardConfigStoreOptions {
  configPath?: string
  hostname?: string
  generateId?: () => string
  logger?: (message: string) => void
}

function defaultConfigPath(): string {
  const baseDir = process.env.APPDATA || process.env.HOME || process.cwd();
  return path.join(baseDir, CONFIG_DIR, CONFIG_FILE);
}

export function sanitizeDeviceName(name: string, fallback = '小马过河Ai-ToolBox'): string {
  const collapsed = name.replace(/\s+/gu, ' ').trim().slice(0, 64);
  return collapsed.length > 0 ? collapsed : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readPort(value: unknown): number {
  const port = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : LAN_CLIPBOARD_DEFAULT_PORT;
}

function parsePeers(value: unknown): LanClipboardPeerRecord[] {
  if (!Array.isArray(value)) return [];
  const peers: LanClipboardPeerRecord[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const deviceId = typeof item.deviceId === 'string' ? item.deviceId : '';
    const secret = typeof item.secret === 'string' ? item.secret : '';
    if (!DEVICE_ID_PATTERN.test(deviceId) || !SECRET_PATTERN.test(secret)) continue;
    if (seen.has(deviceId)) continue;
    seen.add(deviceId);
    peers.push({
      deviceId,
      deviceName: sanitizeDeviceName(
        typeof item.deviceName === 'string' ? item.deviceName : '',
        '另一台设备'
      ),
      secret,
      pairedAt: Number.isFinite(Number(item.pairedAt)) ? Number(item.pairedAt) : 0
    });
  }
  return peers;
}

function parseDirectory(value: unknown): LanClipboardDirectoryEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: LanClipboardDirectoryEntry[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const deviceId = typeof item.deviceId === 'string' ? item.deviceId : '';
    const via = typeof item.via === 'string' ? item.via : '';
    if (!DEVICE_ID_PATTERN.test(deviceId) || !DEVICE_ID_PATTERN.test(via)) continue;
    if (seen.has(deviceId)) continue;
    seen.add(deviceId);
    entries.push({
      deviceId,
      deviceName: sanitizeDeviceName(
        typeof item.deviceName === 'string' ? item.deviceName : '',
        '另一台设备'
      ),
      via,
      updatedAt: Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : 0
    });
  }
  return entries;
}

function parseWebClients(value: unknown): WebClientRecord[] {
  if (!Array.isArray(value)) return [];
  const clients: WebClientRecord[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const token = typeof item.token === 'string' ? item.token : '';
    if (!SECRET_PATTERN.test(token) || seen.has(token)) continue;
    seen.add(token);
    clients.push({
      token,
      label: (typeof item.label === 'string' ? item.label : '').trim().slice(0, 40) || '手机浏览器',
      createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : 0
    });
  }
  return clients.slice(-8);
}

function toSnapshot(config: LanClipboardConfig): LanClipboardConfigSnapshot {
  return {
    enabled: config.enabled,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    port: config.port,
    discoveryEnabled: config.discoveryEnabled,
    peers: config.peers.map(peer => ({
      deviceId: peer.deviceId,
      deviceName: peer.deviceName,
      pairedAt: peer.pairedAt
    })),
    directory: config.directory.map(entry => ({ ...entry }))
  };
}

export class LanClipboardConfigStore {
  private readonly configPath: string;
  private readonly hostname: string;
  private readonly generateId: () => string;
  private readonly logger: (message: string) => void;

  constructor(options: LanClipboardConfigStoreOptions = {}) {
    this.configPath = options.configPath || defaultConfigPath();
    this.hostname = options.hostname || os.hostname();
    this.generateId = options.generateId || (() => randomUUID());
    this.logger = options.logger || (message => console.warn(`[lan-clipboard] ${message}`));
  }

  getConfigPath(): string {
    return this.configPath;
  }

  /**
   * 读配置。文件不存在或损坏时给一份默认配置，并且**立刻落盘**：
   * 里面包含新生成的 deviceId，不写下去下次启动就会换一个身份。
   */
  async load(): Promise<LanClipboardConfig> {
    const fallback = this.createDefault();

    let content: string;
    try {
      content = await fsp.readFile(this.configPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        await this.write(fallback);
        return fallback;
      }
      this.logger(`读取配置失败，使用默认值：${error instanceof Error ? error.message : String(error)}`);
      return fallback;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      this.logger('配置文件不是合法 JSON，按默认值处理');
      return fallback;
    }
    if (!isRecord(raw)) return fallback;

    const deviceId = typeof raw.deviceId === 'string' && DEVICE_ID_PATTERN.test(raw.deviceId)
      ? raw.deviceId
      : '';
    const config: LanClipboardConfig = {
      enabled: raw.enabled === true,
      // 身份丢了就补一个新的，并写回文件，避免每次启动都换
      deviceId: deviceId || this.generateId(),
      deviceName: sanitizeDeviceName(
        typeof raw.deviceName === 'string' ? raw.deviceName : this.hostname,
        sanitizeDeviceName(this.hostname)
      ),
      port: readPort(raw.port),
      discoveryEnabled: raw.discoveryEnabled !== false,
      peers: parsePeers(raw.peers),
      directory: parseDirectory(raw.directory),
      webClients: parseWebClients(raw.webClients)
    };

    if (!deviceId) {
      await this.write(config);
    }
    return config;
  }

  async loadSnapshot(): Promise<LanClipboardConfigSnapshot> {
    return toSnapshot(await this.load());
  }

  async save(config: LanClipboardConfig): Promise<LanClipboardConfig> {
    const normalized: LanClipboardConfig = {
      enabled: config.enabled === true,
      deviceId: DEVICE_ID_PATTERN.test(config.deviceId) ? config.deviceId : this.generateId(),
      deviceName: sanitizeDeviceName(config.deviceName, sanitizeDeviceName(this.hostname)),
      port: readPort(config.port),
      discoveryEnabled: config.discoveryEnabled !== false,
      peers: config.peers.filter(
        peer => DEVICE_ID_PATTERN.test(peer.deviceId) && SECRET_PATTERN.test(peer.secret)
      ),
      directory: Array.isArray(config.directory) ? config.directory.slice(0, 64) : [],
      webClients: parseWebClients(config.webClients)
    };
    await this.write(normalized);
    return normalized;
  }

  async clear(): Promise<void> {
    await fsp.rm(this.configPath, { force: true });
  }

  private createDefault(): LanClipboardConfig {
    return {
      enabled: false,
      deviceId: this.generateId(),
      deviceName: sanitizeDeviceName(this.hostname),
      port: LAN_CLIPBOARD_DEFAULT_PORT,
      discoveryEnabled: true,
      peers: [],
      directory: [],
      webClients: []
    };
  }

  private async write(config: LanClipboardConfig): Promise<void> {
    const dir = path.dirname(this.configPath);
    await fsp.mkdir(dir, { recursive: true });
    const record = { version: CONFIG_VERSION, ...config };
    const content = JSON.stringify(record, null, 2);
    const tempPath = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fsp.writeFile(tempPath, content, { encoding: 'utf-8', mode: 0o600 });
      await fsp.rename(tempPath, this.configPath);
    } catch (error) {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      // 个别文件系统不支持覆盖式改名，退回直接写
      await fsp.writeFile(this.configPath, content, { encoding: 'utf-8', mode: 0o600 });
    }
    await fsp.chmod(this.configPath, 0o600).catch(() => undefined);
  }
}

export function toLanClipboardConfigSnapshot(config: LanClipboardConfig): LanClipboardConfigSnapshot {
  return toSnapshot(config);
}

export const lanClipboardConfigStore = new LanClipboardConfigStore();
