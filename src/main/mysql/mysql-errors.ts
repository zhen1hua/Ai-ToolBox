/**
 * MySQL 连接错误分类。
 *
 * mysql2 把网络错误、TLS 错误和服务端错误都抛成普通 Error，只靠 message 没法给用户
 * 可操作的提示。这里按 error.code / errno 归成几类，界面据此说清「是密码错了、
 * 网络不通，还是证书不认」。
 *
 * 纯函数，不依赖 electron，便于单测。
 */

import type { MysqlSyncErrorCode } from '../../shared/types/mysql-sync';

/** TLS / 证书相关（握手失败、证书过期、自签证书不被信任等） */
const TLS_ERROR_CODES = new Set([
  'HANDSHAKE_SSL_ERROR',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
  'ERR_SSL_WRONG_VERSION_NUMBER',
]);

/** 连不上服务器（端口不通、DNS 解析不到、超时、链路中断） */
const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
]);

/** 认证失败（用户名或密码错、账号被锁） */
const AUTH_ERROR_NUMBERS = new Set([
  1045, // ER_ACCESS_DENIED_ERROR
  1698, // ER_ACCESS_DENIED_NO_PASSWORD_ERROR
  3118, // ER_ACCOUNT_HAS_BEEN_LOCKED
]);

/** 权限不足（连上了但没有库或表的权限） */
const PERMISSION_ERROR_NUMBERS = new Set([
  1044, // ER_DBACCESS_DENIED_ERROR
  1142, // ER_TABLEACCESS_DENIED_ERROR
  1143, // ER_COLUMNACCESS_DENIED_ERROR
  1227, // ER_SPECIFIC_ACCESS_DENIED_ERROR
]);

/** 库不存在 / 库名错 */
const DATABASE_ERROR_NUMBERS = new Set([
  1049, // ER_BAD_DB_ERROR
]);

export interface ClassifiedMysqlError {
  errorCode: MysqlSyncErrorCode;
  message: string;
}

interface ErrorLike {
  code?: unknown;
  errno?: unknown;
  message?: unknown;
  sqlMessage?: unknown;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 从任意抛出的值里取出 code / errno / message */
export function toErrorLike(error: unknown): ErrorLike {
  if (error && typeof error === 'object') return error as ErrorLike;
  return { message: String(error) };
}

/**
 * 归类一个 MySQL 连接错误。
 * 无法辨认时返回 unknown，并把原始 message 原样带出去（便于用户贴出来排查）。
 */
export function classifyMysqlError(error: unknown): ClassifiedMysqlError {
  const like = toErrorLike(error);
  const code = readString(like.code);
  const errno = readNumber(like.errno);
  const message =
    readString(like.sqlMessage) ||
    readString(like.message) ||
    (typeof error === 'string' ? error : '连接 MySQL 失败');

  if (code && TLS_ERROR_CODES.has(code)) {
    return { errorCode: 'tls', message };
  }
  // mysql2 在服务端不支持 TLS 时抛出的是普通 Error，没有 code
  if (/does not support (secure|ssl)|ssl is required|tls/i.test(message)) {
    return { errorCode: 'tls', message };
  }
  if (code && NETWORK_ERROR_CODES.has(code)) {
    return { errorCode: 'network', message };
  }
  if (errno !== undefined && AUTH_ERROR_NUMBERS.has(errno)) {
    return { errorCode: 'auth', message };
  }
  if (errno !== undefined && PERMISSION_ERROR_NUMBERS.has(errno)) {
    return { errorCode: 'permission', message };
  }
  if (errno !== undefined && DATABASE_ERROR_NUMBERS.has(errno)) {
    return { errorCode: 'database', message };
  }
  // code 存在但不在已知集合里时，按 mysql2 的命名前缀兜底
  if (code?.startsWith('ER_')) {
    return { errorCode: 'unknown', message };
  }
  return { errorCode: 'unknown', message };
}

/**
 * 证书不被信任（自签名 / 私有 CA / 过期）。
 *
 * 免费或自建 MySQL 常用自签名证书，默认校验会直接掐断握手、密码根本发不出去。
 * 界面据此提示「接受自签名证书」，而不是让用户对着 "self-signed certificate" 猜。
 */
const CERTIFICATE_ERROR_CODES = new Set([
  'HANDSHAKE_SSL_ERROR',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const CERTIFICATE_MESSAGE_PATTERN = /self[- ]signed|certificate|unable to verify|issuer cert/i;

export function isUntrustedCertificateError(error: unknown): boolean {
  const like = toErrorLike(error);
  const code = readString(like.code);
  const message = readString(like.sqlMessage) || readString(like.message) || '';
  if (code && CERTIFICATE_ERROR_CODES.has(code) && CERTIFICATE_MESSAGE_PATTERN.test(message)) {
    return true;
  }
  return CERTIFICATE_MESSAGE_PATTERN.test(message)
    && !/does not support (secure|ssl)/i.test(message);
}

/** 把表名前缀规范化：只留字母数字下划线，避免拼接出非法标识符 */
export function normalizeTablePrefix(prefix: string | undefined | null): string {
  const cleaned = (prefix || '').replace(/[^A-Za-z0-9_]/g, '');
  return cleaned || 'xiaoma_';
}
