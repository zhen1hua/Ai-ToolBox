// 设置同步登记表防漏测试。
//
// 这是「后续新功能也要纳入同步」的技术保障：扫描源码里所有真实的设置存储点，
// 任何一个没进登记表（也没显式豁免）就红灯。登记表反过来也要能在源码里找到，
// 防止登记了已经删掉的键造成虚假安全感。

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  SETTINGS_SYNC_REGISTRY,
  SETTINGS_SYNC_SCAN_EXCLUSIONS,
  findSettingByLocator,
  getSecretFieldEntries,
  getSyncableSettings,
  resolveSettingConflict,
  validateSettingsSyncRegistry
} from '@shared/settings-sync-registry';

const repoRoot = (): string => resolve(process.cwd());
const read = (path: string): string => readFileSync(resolve(repoRoot(), path), 'utf8');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|vue|js)$/.test(name)) out.push(full);
  }
  return out;
}

/** 解析 `const X = 'y'` 形式的常量值 */
function resolveConst(source: string, name: string): string | null {
  const m = new RegExp(`\\b(?:const|let)\\s+${name}\\s*=\\s*['"]([^'"]+)['"]`).exec(source);
  return m ? m[1] : null;
}

/** 从 DATABASE_SCHEMA 定义块里提取顶层 store 名 */
function extractSchemaStores(source: string): string[] {
  const marker = 'const DATABASE_SCHEMA';
  const start = source.indexOf(marker);
  if (start < 0) return [];
  const open = source.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return [];
  const block = source.slice(open, end);
  const stores: string[] = [];
  const re = /^  (?:\[(\w+)\]|(\w+)):\s*\{/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    const name = m[1] ? resolveConst(source, m[1]) : m[2];
    if (name) stores.push(name);
  }
  return stores;
}

/** 从单个源码文本里提取所有存储点 locator，抽成纯函数便于自测 */
export function scanLocatorsFromText(source: string): Set<string> {
  const found = new Set<string>();

  // 配置文件名（json / enc）
  for (const m of source.matchAll(/['"]([\w.-]+\.(?:json|enc))['"]/g)) {
    found.add(`file:${m[1]}`);
  }

  // localStorage 直接读写
  for (const m of source.matchAll(/localStorage\.(?:getItem|setItem|removeItem)\(\s*['"]([^'"]+)['"]/g)) {
    found.add(`localStorage:${m[1]}`);
  }

  // `const XXX_KEY = '...'` 键常量。落点判定优先级：
  //   1. i18n 翻译键（名字白名单）-> 跳过，不是存储点
  //   2. UI 内部占位符（__ 前缀 / 控制字符 / 转义控制序列）-> 跳过
  //   3. 名字含 SETTING，或属 syncMetadata 表键白名单 -> setting:
  //   4. 其余 -> localStorage 键
  const I18N_KEY_NAMES = new Set(['DEFAULT_SYSTEM_PROMPT_KEY']);
  const SYNC_METADATA_KEY_NAMES = new Set([
    'MYSQL_SYNC_STATE_KEY', 'MYSQL_SYNC_BASELINE_KEY', 'TAG_ZH_LAST_RUN_KEY',
    'CLOUD_SYNC_MANIFEST_REPAIR_METADATA_KEY', 'CHECKSUM_META_KEY'
  ]);
  for (const m of source.matchAll(/(?:const|let)\s+(\w*KEY\w*)\s*=\s*['"]([^'"]+)['"]/g)) {
    const [, constName, key] = m;
    if (I18N_KEY_NAMES.has(constName)) continue;
    if (SYNC_METADATA_KEY_NAMES.has(constName)) { found.add(`setting:${key}`); continue; }
    if (/^__/.test(key) || /[\x00-\x1f]/.test(key) || /^\\u00/.test(key)) continue; // UI 占位符 / 控制字符
    if (/SETTING/.test(constName)) found.add(`setting:${key}`);
    else found.add(`localStorage:${key}`);
  }

  // IndexedDB store 名常量
  for (const m of source.matchAll(/\w+_STORE_NAME\s*=\s*['"]([^'"]+)['"]/g)) {
    found.add(`indexeddb:${m[1]}`);
  }
  for (const m of source.matchAll(/createObjectStore\(\s*['"]([^'"]+)['"]/g)) {
    found.add(`indexeddb:${m[1]}`);
  }
  for (const store of extractSchemaStores(source)) found.add(`indexeddb:${store}`);

  return found;
}

function scanAllSourceLocators(): Set<string> {
  const all = new Set<string>();
  for (const file of walk(join(repoRoot(), 'src'))) {
    for (const locator of scanLocatorsFromText(readFileSync(file, 'utf8'))) all.add(locator);
  }
  return all;
}

const registeredLocators = new Set(SETTINGS_SYNC_REGISTRY.map(item => item.locator));
const excludedLocators = new Set(SETTINGS_SYNC_SCAN_EXCLUSIONS.map(item => item.locator));

describe('设置同步登记表', () => {
  it('登记表自身字段自洽', () => {
    expect(validateSettingsSyncRegistry()).toEqual([]);
  });

  it('登记表非空且覆盖三类载体', () => {
    expect(SETTINGS_SYNC_REGISTRY.length).toBeGreaterThan(30);
    const kinds = new Set(SETTINGS_SYNC_REGISTRY.map(item => item.storage));
    expect(kinds.has('userData-json')).toBe(true);
    expect(kinds.has('home-json')).toBe(true);
    expect(kinds.has('localStorage')).toBe(true);
    expect(kinds.has('indexeddb-store')).toBe(true);
  });

  it('存在走同步通道的条目，且每个 secret 字段都有说明', () => {
    expect(getSyncableSettings().length).toBeGreaterThan(5);
    for (const item of getSecretFieldEntries()) {
      expect(item.fields.length, `${item.id} 的 secretFields 为空`).toBeGreaterThan(0);
      const registered = findSettingByLocator(item.locator);
      expect(registered, `${item.locator} 未在登记表`).toBeDefined();
    }
  });

  describe('防漏：源码里的设置存储点必须登记', () => {
    const scanned = scanAllSourceLocators();
    const known = new Set([...registeredLocators, ...excludedLocators]);

    it('扫描器确实抓到了各类存储点（防止空跑）', () => {
      expect([...scanned].some(locator => locator.startsWith('file:'))).toBe(true);
      expect([...scanned].some(locator => locator.startsWith('localStorage:'))).toBe(true);
      expect([...scanned].some(locator => locator.startsWith('indexeddb:'))).toBe(true);
    });

    it('没有未登记的设置存储点', () => {
      const unknowns = [...scanned].filter(locator => !known.has(locator)).sort();
      expect(unknowns, `以下存储点未登记，也没进豁免清单：\n${unknowns.join('\n')}`).toEqual([]);
    });

    it('登记表条目都能在源码里找到（无僵尸登记）', () => {
      const zombies = [...registeredLocators].filter(locator => !scanned.has(locator)).sort();
      expect(zombies, `登记表里的条目在源码中不存在：\n${zombies.join('\n')}`).toEqual([]);
    });

    it('豁免条目都还真实存在（无过期豁免）', () => {
      const stale = [...excludedLocators].filter(locator => !scanned.has(locator)).sort();
      expect(stale, `豁免清单里的条目在源码中不存在：\n${stale.join('\n')}`).toEqual([]);
    });

    it('扫描器能从样例文本识别新增设置（自证防漏有效）', () => {
      const sample = [
        "const CONFIG_FILE = 'brand-new-setting.json'",
        "localStorage.setItem('xiaoma-guohe:brand-new-key', '1')",
        "db.createObjectStore('brandNewStore', { keyPath: 'id' })"
      ].join('\n');
      const found = scanLocatorsFromText(sample);
      expect(found.has('file:brand-new-setting.json')).toBe(true);
      expect(found.has('localStorage:xiaoma-guohe:brand-new-key')).toBe(true);
      expect(found.has('indexeddb:brandNewStore')).toBe(true);
    });
  });

  describe('冲突裁决：时间戳优先，设备 ID 平局裁决', () => {
    const base = { id: 'preferences', deviceId: 'dev-a' };

    it('取时间戳较新的一方', () => {
      const local = { ...base, updatedAt: '2026-12-01T10:00:00.000Z', deviceId: 'dev-a' };
      const remote = { ...base, updatedAt: '2026-12-02T10:00:00.000Z', deviceId: 'dev-b' };
      expect(resolveSettingConflict(local, remote)).toBe(remote);
      expect(resolveSettingConflict(remote, local)).toBe(remote);
    });

    it('时间戳相同按 deviceId 字典序取大者', () => {
      const t = '2026-12-01T10:00:00.000Z';
      const local = { id: 'preferences', updatedAt: t, deviceId: 'dev-a' };
      const remote = { id: 'preferences', updatedAt: t, deviceId: 'dev-z' };
      expect(resolveSettingConflict(local, remote)).toBe(remote);
      expect(resolveSettingConflict(remote, local)).toBe(remote);
    });

    it('非法时间戳按最早处理', () => {
      const bad = { id: 'preferences', updatedAt: 'not-a-date', deviceId: 'dev-a' };
      const good = { id: 'preferences', updatedAt: '2026-12-01T10:00:00.000Z', deviceId: 'dev-b' };
      expect(resolveSettingConflict(bad, good)).toBe(good);
    });

    it('不同设置项之间拒绝裁决', () => {
      const a = { id: 'a', updatedAt: '2026-12-01T10:00:00.000Z', deviceId: 'dev-a' };
      const b = { id: 'b', updatedAt: '2026-12-01T10:00:00.000Z', deviceId: 'dev-b' };
      expect(() => resolveSettingConflict(a, b)).toThrow();
    });
  });
});
