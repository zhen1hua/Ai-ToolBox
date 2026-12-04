// @vitest-environment node

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * 回归：HTTP 头里不能出现中文。
 *
 * 曾经的线上表现：技能商店整页报
 * `Cannot convert argument to a ByteString because the character at index 0 has a value of 23567`。
 * 23567 就是「小」——`User-Agent: 小马过河Ai-ToolBox/1.0` 直接让请求发不出去。
 * 这类错误在 6 个地方各写一遍，改一处漏五处，所以这里连源码一起扫。
 */

vi.mock('electron', () => ({ app: { getVersion: () => '3.2.1' } }));

const { appUserAgent, browserUserAgent, isHeaderSafe, APP_UA_PRODUCT, APP_NAME_ASCII } =
  await import('../../src/main/electron/app-user-agent');

/** 每个字符都必须 ≤ 0xFF，否则 Node/Chromium 会拒绝整个请求 */
const asciiOnly = (value: string) => [...value].every((ch) => ch.charCodeAt(0) <= 0xff);

describe('对外 User-Agent', () => {
  it('默认 UA 只有 ASCII', () => {
    const ua = appUserAgent();
    expect(ua).toBe(`${APP_UA_PRODUCT}/3.2.1`);
    expect(asciiOnly(ua)).toBe(true);
  });

  it('带说明的 UA 同样只有 ASCII', () => {
    const ua = appUserAgent('Electron');
    expect(ua).toBe(`${APP_UA_PRODUCT}/3.2.1 (Electron)`);
    expect(asciiOnly(ua)).toBe(true);
  });

  it('抓网页用的 UA 保持浏览器兼容前缀且只有 ASCII', () => {
    const ua = browserUserAgent();
    expect(ua.startsWith('Mozilla/5.0 (compatible; ')).toBe(true);
    expect(asciiOnly(ua)).toBe(true);
  });

  it('产品显示名只有 ASCII', () => {
    expect(asciiOnly(APP_NAME_ASCII)).toBe(true);
  });

  it('isHeaderSafe 能识别中文', () => {
    expect(isHeaderSafe('xiaoma-guohe/1.0')).toBe(true);
    expect(isHeaderSafe('小马过河Ai-ToolBox/1.0')).toBe(false);
    expect(isHeaderSafe(`abc${String.fromCharCode(0x5c0f)}`)).toBe(false);
  });
});

describe('源码里的头字面量', () => {
  const root = path.resolve(process.cwd(), 'src');

  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|js|vue)$/.test(entry.name)) out.push(full);
    }
    return out;
  };

  /** `'User-Agent': '字面量'` / `setHeader('User-Agent', '字面量')` */
  const patterns = [
    /['"](?:User-Agent|X-Title|X-OpenRouter-Title|X-Api-Key-Name)['"]\s*:\s*(['"])([^'"\n]*)\1/g,
    /setHeader\(\s*['"]User-Agent['"]\s*,\s*(['"])([^'"\n]*)\1\s*\)/g,
  ];

  it('没有含中文的请求头字面量', () => {
    const offenders: string[] = [];
    for (const file of walk(root)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) {
          const value = match[2];
          if (!isHeaderSafe(value)) {
            offenders.push(`${path.relative(process.cwd(), file)}: ${value}`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
