/**
 * 备份数据里「凭据字段」的剥离。
 *
 * 为什么需要它：云备份在没有加密口令（未设应用锁 / 已锁定 / 重启未解锁）时，
 * 没有别的安全出口 —— 要么拒绝备份，要么把密钥明文写进网盘。这里提供第三条路：
 * 把凭据字段摘掉、其余数据照常备份，并让调用方告诉用户「这份备份不含密钥」。
 *
 * 与 backup-crypto 的加密名单共用同一份字段定义，避免两处漂移：
 * 加密名单里的字段（apiKey / password / token …）一个不漏地在这里也被摘掉。
 */

import { SENSITIVE_FIELD_NAMES, normalizeFieldName, parseJsonContainerValue } from './backup-crypto';

/**
 * 除了加密名单里的秘密值，`vaultSecretId` 也必须摘掉。
 *
 * 它本身不是秘密，但只是个本机密钥库的主键：换台机器上这个 id 什么也不指向，
 * 恢复后配置会报「引用的密钥已不存在」。留着比删掉更糟 —— 用户会以为是密钥库坏了。
 */
const REFERENCE_FIELD_NAMES = new Set<string>(['vaultsecretid']);

export interface StrippedBackupCredentials<T> {
  /** 剥离后的深拷贝；入参不会被修改 */
  data: T;
  /** 被摘掉的字段个数，> 0 时调用方必须提示用户这份备份不含密钥 */
  omitted: number;
}

function isRecord(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function shouldStrip(field: string): boolean {
  const normalized = normalizeFieldName(field);
  return SENSITIVE_FIELD_NAMES.has(normalized) || REFERENCE_FIELD_NAMES.has(normalized);
}

/**
 * 深拷贝 data 并删除其中的凭据字段（只删非空字符串值，空串本来就不含密钥）。
 * 与 backup-crypto 的 cloneForEncryption 一样兼容 Vue 响应式代理。
 */
export function stripBackupCredentials<T>(data: T): StrippedBackupCredentials<T> {
  let cloned: T;
  try {
    cloned = typeof structuredClone === 'function'
      ? structuredClone(data)
      : (JSON.parse(JSON.stringify(data)) as T);
  } catch {
    // Vue 的 ref/reactive 包过的对象无法被 structuredClone 克隆（DataCloneError），
    // 退回 JSON 深拷贝，顺带把代理剥成普通对象。
    cloned = JSON.parse(JSON.stringify(data)) as T;
  }

  let omitted = 0;
  let changed = 0;
  const visited = new WeakSet<object>();

  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      if (visited.has(value)) return;
      visited.add(value);
      for (const item of value) walk(item);
      return;
    }
    if (!isRecord(value)) return;
    if (visited.has(value)) return;
    visited.add(value);

    for (const field of Object.keys(value)) {
      const child = value[field];
      if (shouldStrip(field)) {
        // 只有真有秘密才计数：空串、null 和已经是密文占位符的值不算「摘掉了密钥」
        if (typeof child === 'string' && child.length > 0) {
          omitted += 1;
        }
        delete value[field];
        changed += 1;
        continue;
      }
      // 设置表里 type=object/array 的 JSON 字符串：里面的 password 同样是明文，
      // 只按字段名删会整串漏掉，所以解析 → 递归摘除 → 有改动才序列化回写。
      const container = parseJsonContainerValue(value, field, child);
      if (container !== undefined) {
        const changedBefore = changed;
        walk(container);
        if (changed > changedBefore) value[field] = JSON.stringify(container);
        continue;
      }
      walk(child);
    }
  };

  walk(cloned);
  return { data: cloned, omitted };
}
