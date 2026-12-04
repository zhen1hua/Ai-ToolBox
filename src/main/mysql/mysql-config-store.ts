/**
 * MySQL 同步配置的持久化（~/.xiaoma-guohe/mysql-sync-config.json）。
 *
 * 密码用 Electron safeStorage（Windows 走 DPAPI）加密后落盘，文件里只有 base64 密文；
 * 系统加密不可用时退回明文并记录原因，与 WebDAV 配置的处理保持一致。
 *
 * 渲染进程永远拿不到明文密码：读取配置只返回 hasPassword 标记。
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  resolveSafeStorage,
  type SafeStorageLike,
} from '../cloud/storage-config-secrets';
import type {
  MysqlSyncConfig,
  MysqlSyncConfigInput,
  MysqlSyncConfigSnapshot,
} from '../../shared/types/mysql-sync';
import { normalizeTablePrefix } from './mysql-errors';

const CONFIG_DIR = '.xiaoma-guohe';
const CONFIG_FILE = 'mysql-sync-config.json';
const ENCRYPTED_PASSWORD_FIELD = 'passwordEncrypted';
const CONFIG_VERSION = 1;

export interface MysqlSyncConfigStoreOptions {
  /** 配置文件绝对路径；默认 <APPDATA|HOME>/.xiaoma-guohe/mysql-sync-config.json */
  configPath?: string;
  /** 测试注入；默认取 electron safeStorage */
  safeStorage?: SafeStorageLike | null;
  logger?: (message: string) => void;
}

export interface LoadedMysqlSyncConfig {
  /** 文件里没有配置时为 null */
  config: MysqlSyncConfig | null
  /** 解密后的密码；没有保存过或解不开时为 null */
  password: string | null
}

function defaultConfigPath(): string {
  const baseDir = process.env.APPDATA || process.env.HOME || process.cwd();
  return path.join(baseDir, CONFIG_DIR, CONFIG_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function readPort(value: unknown): number {
  const port = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3306;
}

/** 把文件内容转成配置对象（不含密码） */
function parseConfig(raw: unknown): MysqlSyncConfig | null {
  if (!isRecord(raw)) return null;
  const host = readString(raw.host).trim();
  const user = readString(raw.user).trim();
  const database = readString(raw.database).trim();
  if (!host || !user || !database) return null;

  return {
    host,
    port: readPort(raw.port),
    user,
    database,
    ssl: readBoolean(raw.ssl, true),
    allowSelfSigned: readBoolean(raw.allowSelfSigned, false),
    workspaceId: readString(raw.workspaceId).trim() || 'default',
    tablePrefix: normalizeTablePrefix(readString(raw.tablePrefix)),
    enabled: readBoolean(raw.enabled, true),
  };
}

export class MysqlSyncConfigStore {
  private readonly configPath: string;
  private readonly safeStorage: SafeStorageLike | null;
  private readonly logger: (message: string) => void;
  /** 密码解密失败时的原始密文，保存其它字段时原样写回，避免把密码弄丢 */
  private undecryptablePassword: string | null = null;

  constructor(options: MysqlSyncConfigStoreOptions = {}) {
    this.configPath = options.configPath || defaultConfigPath();
    this.safeStorage = options.safeStorage === undefined ? resolveSafeStorage() : options.safeStorage;
    this.logger = options.logger || (message => console.warn(`[mysql-sync] ${message}`));
  }

  getConfigPath(): string {
    return this.configPath;
  }

  /** 读取配置与解密后的密码 */
  async load(): Promise<LoadedMysqlSyncConfig> {
    let content: string;
    try {
      content = await fsp.readFile(this.configPath, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { config: null, password: null };
      }
      throw new Error(`读取 MySQL 同步配置失败: ${error instanceof Error ? error.message : String(error)}`);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      this.logger('MySQL 同步配置文件不是合法 JSON，按未配置处理');
      return { config: null, password: null };
    }

    const config = parseConfig(raw);
    if (!config || !isRecord(raw)) return { config: null, password: null };

    const encrypted = readString(raw[ENCRYPTED_PASSWORD_FIELD]);
    const plaintext = readString(raw.password);

    if (encrypted) {
      const password = this.decrypt(encrypted);
      if (password === null) this.undecryptablePassword = encrypted;
      return { config, password };
    }

    if (plaintext) {
      this.logger('MySQL 同步密码以明文保存（系统加密不可用或来自旧版本配置）');
      return { config, password: plaintext };
    }

    return { config, password: null };
  }

  /** 读取给渲染进程的配置快照：不含明文密码，只给 hasPassword */
  async loadSnapshot(): Promise<MysqlSyncConfigSnapshot | null> {
    const { config, password } = await this.load();
    if (!config) return null;
    return { ...config, hasPassword: !!password };
  }

  /**
   * 保存配置。password 省略表示沿用已保存的密码；传空字符串表示清空密码。
   */
  async save(input: MysqlSyncConfigInput): Promise<MysqlSyncConfigSnapshot> {
    const previous = await this.load();
    const config: MysqlSyncConfig = {
      host: input.host.trim(),
      port: readPort(input.port),
      user: input.user.trim(),
      database: input.database.trim(),
      ssl: input.ssl !== false,
      allowSelfSigned: input.allowSelfSigned === true,
      workspaceId: input.workspaceId.trim() || 'default',
      tablePrefix: normalizeTablePrefix(input.tablePrefix),
      enabled: input.enabled !== false,
    };
    if (!config.host || !config.user || !config.database) {
      throw new Error('主机、用户名、数据库名不能为空');
    }

    const password = input.password === undefined ? previous.password : input.password;
    const record: Record<string, unknown> = { version: CONFIG_VERSION, ...config };

    if (password) {
      this.writePasswordToRecord(record, password);
    } else if (this.undecryptablePassword && input.password === undefined) {
      // 密码这次解不开、用户也没重填：保留原密文，钥匙串恢复后还能用
      record[ENCRYPTED_PASSWORD_FIELD] = this.undecryptablePassword;
    }

    await this.writeFile(JSON.stringify(record, null, 2));
    return { ...config, hasPassword: !!password };
  }

  /** 删除配置文件 */
  async clear(): Promise<void> {
    this.undecryptablePassword = null;
    await fsp.rm(this.configPath, { force: true });
  }

  private writePasswordToRecord(record: Record<string, unknown>, password: string): void {
    if (this.safeStorage) {
      try {
        if (this.safeStorage.isEncryptionAvailable()) {
          record[ENCRYPTED_PASSWORD_FIELD] = this.safeStorage.encryptString(password).toString('base64');
          return;
        }
        this.logger('系统安全存储不可用，MySQL 同步密码以明文保存');
      } catch (error) {
        this.logger(`MySQL 同步密码加密失败，以明文保存：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    record.password = password;
  }

  private decrypt(encrypted: string): string | null {
    if (!this.safeStorage) {
      this.logger('配置文件里的 MySQL 同步密码是加密的，但系统安全存储不可用，需要重新填写密码');
      return null;
    }
    try {
      return this.safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
    } catch (error) {
      this.logger(`MySQL 同步密码解密失败，需要重新填写：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** 先写临时文件再改名；文件只允许当前用户读写 */
  private async writeFile(content: string): Promise<void> {
    const dir = path.dirname(this.configPath);
    await fsp.mkdir(dir, { recursive: true });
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

export const mysqlSyncConfigStore = new MysqlSyncConfigStore();
