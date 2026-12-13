/**
 * 备份文件里的敏感字段加密（口令 + PBKDF2 + AES-256-GCM）。
 *
 * 设计目标：
 * - 备份 JSON 里不再出现明文 API Key / Secret / 云同步口令；口令本身绝不写入文件。
 * - 只加密「敏感字段的值」，其余数据结构、顺序、数组长度都保持不变，这样
 *   scope 推断、条目预览、语义签名、导入范围选择全部照常工作。
 * - 纯 Web Crypto API，Electron 渲染进程 / 浏览器 / 移动端 / Node(测试) 都能用，
 *   不依赖 any Node 专有模块。
 *
 * 文件格式（schemaVersion 仍是 1，加密信息是新增的可选字段，旧备份无此字段即明文）：
 *   {
 *     schemaVersion: 1, ...,
 *     encryption: { version: 1, algorithm: 'AES-256-GCM', kdf: 'PBKDF2',
 *                   hash: 'SHA-256', iterations: 210000,
 *                   salt: base64, iv: base64, fieldCount: number },
 *     data: { aiConfigs: [{ apiKey: '<base64(iv|ct|tag)>', ... }], ... }
 *   }
 *
 * 每个敏感值单独用随机 IV + 从同一 salt/口令派生的密钥加密，密文字符串带固定前缀
 * ENCRYPTED_VALUE_PREFIX。AES-GCM 自带认证，口令错误会解密失败，因此 payload 的
 * checksum 仍校验「密文数据」的完整性，无需额外 MAC。
 */

export const BACKUP_ENCRYPTION_VERSION = 1;
export const ENCRYPTED_VALUE_PREFIX = 'enc:v1:';
export const DEFAULT_PBKDF2_ITERATIONS = 210_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
export type BackupEncryptionAlgorithm = 'AES-256-GCM';
export type BackupEncryptionKdf = 'PBKDF2';
export type BackupEncryptionHash = 'SHA-256';

export interface BackupEncryptionMeta {
  version: number;
  algorithm: BackupEncryptionAlgorithm;
  kdf: BackupEncryptionKdf;
  hash: BackupEncryptionHash;
  iterations: number;
  /** base64，16 字节，PBKDF2 salt */
  salt: string;
  /** 兼容旧实现用的整包 IV；新实现每个字段独立 IV，此字段保留为空字符串 */
  iv: string;
  /** 被加密的字段数量，用于界面提示和完整性自查 */
  fieldCount: number;
}

/** 加密失败原因，界面据此显示「口令错误」而不是「文件损坏」 */
export type BackupDecryptErrorCode =
  | 'password-required'
  | 'wrong-password'
  | 'unsupported-encryption'
  | 'corrupted';

export class BackupDecryptError extends Error {
  readonly code: BackupDecryptErrorCode;

  constructor(code: BackupDecryptErrorCode, message: string) {
    super(message);
    this.name = 'BackupDecryptError';
    this.code = code;
  }
}

/**
 * 需要加密的字段名（全部小写、无下划线，和 normalizeFieldName 的归一化结果一致）。
 * 只匹配字段名，不匹配内容，避免误伤普通文本。
 */
export const SENSITIVE_FIELD_NAMES = new Set<string>([
  'apikey', 'secretkey', 'accesskeyid', 'accesskeysecret',
  'accesstoken', 'refreshtoken', 'authorization',
  'token', 'password', 'passphrase'
]);

/** 已经是密文占位符的值不再重复加密（解密后二次备份时会出现） */
export function isEncryptedValue(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_VALUE_PREFIX);
}

export function isBackupEncrypted(input: { encryption?: unknown } | null | undefined): boolean {
  if (!input || typeof input !== 'object') return false;
  const meta = input.encryption;
  return !!meta && typeof meta === 'object' && !Array.isArray(meta)
    && (meta as { version?: unknown }).version === BACKUP_ENCRYPTION_VERSION;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeFieldName(name: string): string {
  // 字段名大小写、下划线风格都归一化，覆盖 apiKey / api_key / APIKEY
  return name.toLowerCase().replace(/[-_]/g, '');
}

/**
 * 嵌套加密包：自带 encryption 元数据、并且已经含有 enc:v1: 密文的子对象
 * （典型是设置同步里的密钥库记录 `{ encryption, sealedValue: 'enc:v1:...' }`）。
 *
 * 它用的是自己那份 salt 派生出来的 key，外层 key 根本解不开。外层加密/解密必须
 * 把它当成不透明整体：一旦遍历进去拿自己的 key 去解内层密文，AES-GCM 认证必然失败，
 * 整份 payload 会被误判成「口令错误」——3.2.49 及以前「云端配置永远 invalid、
 * 密钥库怎么都同步不过去」就是这个原因。
 */
function isNestedEncryptedPackage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const meta = value.encryption;
  if (!isRecord(meta)) return false;
  return meta.version === BACKUP_ENCRYPTION_VERSION
    && typeof meta.salt === 'string' && meta.salt.length > 0;
}

/**
 * 设置表里的「JSON 容器」行：`{ key, type: 'object' | 'array', value: '{"a":1}' }`。
 *
 * `AppSettingsService.setJsonValue` 写进去的就是 JSON.stringify 后的字符串，
 * 这种行只看字段名的话，`value` 不是敏感名字、`value` 里又有 `password`。
 * 于是修复前整串明文原样留在备份里（既没加密也没被摘除）。
 *
 * 判定刻意收得很紧，避免把「内容像 JSON 的普通文本」（提示词正文等）误改：
 * - 字段名必须是 `value`，且同一层还有 `type` 且是 object / array；
 * - 字符串首字符是 `{` / `[`，能 JSON.parse，且解析结果的形状与 `type` 一致。
 * 任何一条不满足就当作普通字符串，原样保留。
 */
const JSON_CONTAINER_FIELD = 'value';
const JSON_CONTAINER_TYPES = new Set(['object', 'array']);

export function parseJsonContainerValue(
  holder: Record<string, any>,
  field: string,
  child: unknown
): unknown | undefined {
  if (field !== JSON_CONTAINER_FIELD) return undefined;
  if (typeof child !== 'string') return undefined;
  const rawType = holder.type;
  if (typeof rawType !== 'string') return undefined;
  const type = rawType.toLowerCase();
  if (!JSON_CONTAINER_TYPES.has(type)) return undefined;
  const head = child.trimStart().charAt(0);
  if (head !== '{' && head !== '[') return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(child);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  // 形状要跟 type 对上：type=object 必须是对象，type=array 必须是数组，
  // 否则宁可当成普通文本，也不去改用户的数据
  if (type === 'object' && Array.isArray(parsed)) return undefined;
  if (type === 'array' && !Array.isArray(parsed)) return undefined;
  return parsed;
}

/** 判断字段名是否属于「需要加密的备份字段」，可被显式谓词覆盖 */
export function isSensitiveBackupField(
  field: string,
  shouldEncrypt?: (field: string) => boolean
): boolean {
  return shouldEncrypt ? shouldEncrypt(field) : SENSITIVE_FIELD_NAMES.has(normalizeFieldName(field));
}

/**
 * 干跑统计：data 里一共有多少个敏感值（含 JSON 容器里的），不修改数据。
 * 用来决定「要不要口令」——没有敏感字段的备份（提示词/分类）不该被口令卡住。
 */
export function countSensitiveValues(
  data: unknown,
  shouldEncrypt?: (field: string) => boolean
): number {
  const visited = new WeakSet<object>();
  let count = 0;

  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      if (visited.has(value)) return;
      visited.add(value);
      for (const item of value) walk(item);
      return;
    }
    if (!isRecord(value) || visited.has(value)) return;
    visited.add(value);
    for (const [key, child] of Object.entries(value)) {
      if (isSensitiveBackupField(key, shouldEncrypt)
        && typeof child === 'string' && child && !isEncryptedValue(child)) {
        count += 1;
        continue;
      }
      if (isNestedEncryptedPackage(child)) continue;
      const container = parseJsonContainerValue(value, key, child);
      if (container !== undefined) {
        walk(container);
        continue;
      }
      walk(child);
    }
  };

  walk(data);
  return count;
}

type ValueTransformer = (value: string) => Promise<string>;

interface WalkTransformOptions {
  /** 命中即交给 transform 处理（加密：敏感字段的明文；解密：enc:v1: 密文） */
  match: (field: string, child: unknown) => boolean;
  transform: ValueTransformer;
}

/**
 * 递归就地把命中的字符串值换成 transform 的结果，返回实际处理的个数。
 *
 * JSON 容器会被解析后递归处理、再重新序列化回去（仅在实际改动时才回写，
 * 没命中的容器不重排格式）。加密/解密共用同一个遍历器，避免两套逻辑跑偏。
 */
async function walkAndTransform(
  node: unknown,
  options: WalkTransformOptions,
  visited: WeakSet<object>
): Promise<number> {
  if (Array.isArray(node)) {
    if (visited.has(node)) return 0;
    visited.add(node);
    let count = 0;
    for (const item of node) {
      count += await walkAndTransform(item, options, visited);
    }
    return count;
  }
  if (!isRecord(node) || visited.has(node)) return 0;
  visited.add(node);

  let count = 0;
  for (const [key, child] of Object.entries(node)) {
    if (options.match(key, child)) {
      node[key] = await options.transform(child as string);
      count += 1;
      continue;
    }
    // 敏感字段名但值不是字符串（如对象/空值）时继续向下遍历，避免漏掉嵌套结构里的密钥
    // 嵌套加密包整块跳过：里面的密文属于它自己的 encryption 元数据，外层无权处理
    if (isNestedEncryptedPackage(child)) continue;
    const container = parseJsonContainerValue(node, key, child);
    if (container !== undefined) {
      const inner = await walkAndTransform(container, options, visited);
      if (inner > 0) {
        node[key] = JSON.stringify(container);
        count += inner;
      }
      continue;
    }
    count += await walkAndTransform(child, options, visited);
  }
  return count;
}

function getCrypto(): Crypto {
  const candidate = (typeof globalThis !== 'undefined' ? (globalThis as any).crypto : undefined)
    ?? (typeof window !== 'undefined' ? (window as any).crypto : undefined);
  if (!candidate?.subtle || typeof candidate.getRandomValues !== 'function') {
    throw new Error('当前环境不支持 Web Crypto，无法加密备份');
  }
  return candidate as Crypto;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function deriveKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  if (!password) throw new Error('备份口令不能为空');
  const crypto = getCrypto();
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export interface EncryptedBackupResult<T> {
  data: T;
  encryption: BackupEncryptionMeta | undefined;
  /** 实际加密的字段数；0 表示这份数据里没有敏感字段，文件仍是明文 */
  fieldCount: number;
}

/**
 * 复制 data 并把其中的敏感字段替换为密文占位符。
 * 不修改传入的 data，避免影响调用方的语义签名等计算。
 */
export async function encryptBackupData<T>(
  data: T,
  password: string,
  options: { iterations?: number; shouldEncrypt?: (field: string) => boolean } = {}
): Promise<EncryptedBackupResult<T>> {
  const total = countSensitiveValues(data, options.shouldEncrypt);
  if (total === 0) {
    // 没有敏感字段时无需口令，明文数据直接返回（提示词/分类备份照常工作）
    return { data, encryption: undefined, fieldCount: 0 };
  }
  if (!password) throw new BackupDecryptError('password-required', '请先设置备份口令');

  const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
  const crypto = getCrypto();
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const key = await deriveKey(password, salt, iterations);
  // 深拷贝：数组/对象都复制，密文替换只发生在新对象上
  const cloned = cloneForEncryption(data);

  const fieldCount = await walkAndTransform(cloned, {
    match: (field, child) => isSensitiveBackupField(field, options.shouldEncrypt)
      && typeof child === 'string' && child.length > 0 && !isEncryptedValue(child),
    transform: async (plain) => {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const encrypted = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: iv as BufferSource },
        key,
        encoder.encode(plain)
      );
      const encryptedBytes = new Uint8Array(encrypted);
      const combined = new Uint8Array(iv.length + encryptedBytes.length);
      combined.set(iv, 0);
      combined.set(encryptedBytes, iv.length);
      return ENCRYPTED_VALUE_PREFIX + toBase64(combined);
    }
  }, new WeakSet());

  return {
    data: cloned,
    fieldCount,
    encryption: {
      version: BACKUP_ENCRYPTION_VERSION,
      algorithm: 'AES-256-GCM',
      kdf: 'PBKDF2',
      hash: 'SHA-256',
      iterations,
      salt: toBase64(salt),
      iv: '',
      fieldCount
    }
  };
}

function cloneForEncryption<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Vue 的响应式代理（ref/reactive 包过的对象）无法被 structuredClone 克隆，
      // 会抛 DataCloneError。备份数据本身来自 JSON，退回 JSON 深拷贝即可，
      // 同时也顺带把代理剥成普通对象。
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * 把备份 data 里的密文占位符还原成明文。
 * encryption 缺失表示旧版明文备份，原样返回；口令错误会抛 BackupDecryptError。
 */
export async function decryptBackupData<T>(
  data: T,
  password: string,
  encryption: BackupEncryptionMeta | undefined
): Promise<T> {
  if (!encryption) return data;
  if (encryption.version !== BACKUP_ENCRYPTION_VERSION) {
    throw new BackupDecryptError('unsupported-encryption', `不支持的备份加密版本: ${encryption.version}`);
  }
  if (!password) throw new BackupDecryptError('password-required', '这份备份已加密，请输入备份口令');
  if (encryption.algorithm !== 'AES-256-GCM' || encryption.kdf !== 'PBKDF2' || encryption.hash !== 'SHA-256') {
    throw new BackupDecryptError('unsupported-encryption', '备份使用了不支持的加密算法');
  }
  if (typeof encryption.salt !== 'string' || !encryption.salt
    || !Number.isFinite(encryption.iterations) || encryption.iterations <= 0) {
    throw new BackupDecryptError('corrupted', '备份的加密参数无效');
  }

  // 克隆失败与口令无关（例如传进来的是无法克隆的代理对象），必须报成数据问题，
  // 否则界面会把「拷贝失败」显示成「备份口令不正确」，让人一直换口令重试。
  let cloned: T;
  try {
    cloned = cloneForEncryption(data);
  } catch (error) {
    throw new BackupDecryptError('corrupted', error instanceof Error ? error.message : String(error));
  }

  let key: CryptoKey;
  try {
    key = await deriveKey(password, fromBase64(encryption.salt), encryption.iterations);
  } catch (error) {
    throw new BackupDecryptError('wrong-password', error instanceof Error ? error.message : String(error));
  }

  const crypto = getCrypto();
  const decryptedCount = await walkAndTransform(cloned, {
    match: (_field, child) => isEncryptedValue(child),
    transform: async (value) => {
      const raw = value.slice(ENCRYPTED_VALUE_PREFIX.length);
      try {
        const combined = fromBase64(raw);
        if (combined.length <= IV_BYTES) throw new Error('密文长度无效');
        const iv = combined.slice(0, IV_BYTES);
        const ciphertext = combined.slice(IV_BYTES);
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: iv as BufferSource },
          key,
          ciphertext as BufferSource
        );
        return decoder.decode(plain);
      } catch (error) {
        throw new BackupDecryptError('wrong-password', error instanceof Error ? error.message : String(error));
      }
    }
  }, new WeakSet());

  if (typeof encryption.fieldCount === 'number' && encryption.fieldCount !== decryptedCount) {
    throw new BackupDecryptError('corrupted', '备份里的加密字段数量与记录不一致');
  }
  return cloned;
}

/** 从任意 payload-shaped 对象上读取加密元数据，结构非法时当作无加密（旧备份兼容） */
export function readBackupEncryption(value: unknown): BackupEncryptionMeta | undefined {
  if (!isRecord(value) || !isRecord(value.encryption)) return undefined;
  const meta = value.encryption;
  if ((meta as any).version !== BACKUP_ENCRYPTION_VERSION) return undefined;
  if (typeof (meta as any).salt !== 'string') return undefined;
  if (!Number.isFinite((meta as any).iterations)) return undefined;
  return meta as unknown as BackupEncryptionMeta;
}
