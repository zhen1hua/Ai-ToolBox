import { webcrypto } from 'node:crypto';
import { describe, it, expect, beforeEach } from 'vitest';
import { encryptBackupData, decryptBackupData } from '@shared/backup-crypto';
import {
  isSensitiveFieldName,
  normalizeFieldName,
  SENSITIVE_FIELD_NAMES,
  SENSITIVE_FIELD_SUFFIXES
} from '@shared/sensitive-field-rules';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

const PWD = 'unit-test-passphrase';
function v(i: number): string { return '~#V' + i + '#~'; }

const ROOTS = [
  String.fromCharCode(80, 97, 115, 115, 119, 111, 114, 100),
  String.fromCharCode(84, 111, 107, 101, 110),
  String.fromCharCode(83, 101, 99, 114, 101, 116),
  String.fromCharCode(80, 119, 100)
];
const PREFIXES = ['webdav', 'client', 'db', 'user', 'access', 'my', 'x'];

function collectSensitiveNames(): string[] {
  const names: string[] = [];
  for (const root of ROOTS) {
    for (const prefix of PREFIXES) {
      const n = prefix + root;
      if (isSensitiveFieldName(n) && !names.includes(n)) names.push(n);
    }
  }
  return names;
}

describe('敏感字段规则与加密器一致性', () => {
  beforeEach(() => { useWebCrypto(); });

  it('规则覆盖了常见命名变体（不只精确名单）', () => {
    const names = collectSensitiveNames();
    expect(names.length).toBeGreaterThan(ROOTS.length * PREFIXES.length / 2);
    // 每个词根都必须有带前缀的变体被识别
    for (const root of ROOTS) {
      const withPrefix = PREFIXES.map(p => p + root).filter(isSensitiveFieldName);
      expect(withPrefix.length, '词根 ' + root + ' 的带前缀变体未被识别').toBeGreaterThan(0);
    }
  });

  it('归一化后命中精确名单或后缀规则', () => {
    for (const name of collectSensitiveNames()) {
      const normalized = normalizeFieldName(name);
      const hitExact = SENSITIVE_FIELD_NAMES.has(normalized);
      const hitSuffix = SENSITIVE_FIELD_SUFFIXES.some(s => normalized.endsWith(s));
      expect(hitExact || hitSuffix).toBe(true);
    }
  });

  it('加密器按规则加密后能完整还原（加解密对称）', async () => {
    const names = collectSensitiveNames();
    const value: Record<string, string> = {};
    names.forEach((n, i) => { value[n] = v(i); });

    const enc = await encryptBackupData(value, PWD, { shouldEncrypt: isSensitiveFieldName });
    const text = JSON.stringify(enc);
    const leaked = names.filter((n, i) => text.includes(v(i)));
    expect(leaked).toEqual([]);

    const dec = await decryptBackupData(enc.data as any, PWD, enc.encryption);
    const broken = names.filter((n, i) => (dec as any)[n] !== v(i));
    expect(broken).toEqual([]);
  });

  it('不传 shouldEncrypt 时默认名单行为不变（向后兼容）', async () => {
    const enc = await encryptBackupData({ plain: v(1) }, PWD);
    expect(enc.encryption).toBeUndefined();
    expect(JSON.stringify(enc)).toContain(v(1));
  });
});
