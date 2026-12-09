import { describe, expect, it } from 'vitest';
import { KEEP_LOCALES, removableLocalePacks, shouldKeepLocalePack } from '../src/shared/locale-pack';

describe('locale 语言包裁剪', () => {
  it('保留应用支持的 5 种语言和 en-US 兜底', () => {
    expect(KEEP_LOCALES).toEqual(['en-US', 'zh-CN', 'zh-TW', 'ja', 'it']);
    for (const name of ['en-US.pak', 'zh-CN.pak', 'zh-TW.pak', 'ja.pak', 'it.pak']) {
      expect(shouldKeepLocalePack(name)).toBe(true);
    }
  });

  it('带不带 .pak 后缀都能判断', () => {
    expect(shouldKeepLocalePack('zh-CN')).toBe(true);
    expect(shouldKeepLocalePack('zh-CN.pak')).toBe(true);
    expect(shouldKeepLocalePack('  ja.pak  ')).toBe(true);
  });

  it('列出要删的语言包，不误删保留项', () => {
    const removed = removableLocalePacks([
      'en-US.pak', 'zh-CN.pak', 'zh-TW.pak', 'ja.pak', 'it.pak',
      'af.pak', 'am.pak', 'ar.pak', 'fr.pak', 'de.pak'
    ]);
    expect(removed).toEqual(['af.pak', 'am.pak', 'ar.pak', 'fr.pak', 'de.pak']);
  });

  it('空输入与非数组输入返回空列表', () => {
    expect(removableLocalePacks([])).toEqual([]);
    expect(removableLocalePacks(null as unknown as string[])).toEqual([]);
  });
});
