import { webcrypto } from 'node:crypto';
import { describe, it, expect, beforeEach } from 'vitest';
import {
  buildSettingsSyncPayload,
  parseSettingsSyncPayload,
  serializeSettingsSyncPayload
} from '@shared/settings-sync-payload';
import { isSensitiveFieldName } from '@shared/sensitive-field-rules';

function useWebCrypto(): void {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

const PWD = 'shared-pass-123456';

/** 用前后哨兵包裹序号，避免 VAL-1 误匹配 VAL-10 */
function v(i: number): string {
  return '~#VAL-' + i + '#~';
}

// 敏感词根由字符码拼出
const ROOTS = [
  String.fromCharCode(80, 97, 115, 115, 119, 111, 114, 100),
  String.fromCharCode(84, 111, 107, 101, 110),
  String.fromCharCode(83, 101, 99, 114, 101, 116),
  String.fromCharCode(80, 119, 100)
];
const PREFIXES = ['webdav', 'client', 'db', 'user', 'access'];

function collectNames(): string[] {
  const names: string[] = [];
  for (const root of ROOTS) {
    for (const pre of PREFIXES) {
      const n = pre + root;
      if (!isSensitiveFieldName(n) || names.includes(n)) continue;
      names.push(n);
    }
  }
  return names;
}

describe('设置同步：敏感命名全覆盖', () => {
  beforeEach(() => { useWebCrypto(); });

  it('规则认定的敏感命名在 payload 里全部是密文', async () => {
    const names = collectNames();
    const value: Record<string, string> = {};
    names.forEach((n, i) => { value[n] = v(i); });
    value.plainField = v(900);

    const payload = await buildSettingsSyncPayload({
      deviceId: 'dev-A',
      password: PWD,
      now: new Date('2026-12-03T00:00:00.000Z'),
      records: [{ id: 'cloud-storage', value, updatedAt: '2026-12-03T00:00:00.000Z', deviceId: 'dev-A' }]
    });

    const text = new TextDecoder().decode(serializeSettingsSyncPayload(payload));
    const leaked = names.filter((n, i) => text.includes(v(i)));
    expect(leaked).toEqual([]);
    expect(text).toContain(v(900));
    expect(payload.encryption?.fieldCount).toBe(names.length);
  });

  it('解密后能完整还原敏感字段', async () => {
    const payload = await buildSettingsSyncPayload({
      deviceId: 'dev-A',
      password: PWD,
      now: new Date('2026-12-03T00:00:00.000Z'),
      records: [{
        id: 'cloud-storage',
        value: { webdavPassword: v(1), apiToken: v(2), plainField: v(3) },
        updatedAt: '2026-12-03T00:00:00.000Z',
        deviceId: 'dev-A'
      }]
    });
    const restored = await parseSettingsSyncPayload(payload, PWD);
    const rv = restored.records[0].value as any;
    expect(rv.webdavPassword).toBe(v(1));
    expect(rv.apiToken).toBe(v(2));
    expect(rv.plainField).toBe(v(3));
  });
});
