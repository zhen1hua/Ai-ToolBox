import { describe, it, expect } from 'vitest';
import { parseGithubDate } from '../src/shared/github-date';

describe('parseGithubDate', () => {
  it('解析 GitHub ISO 时间字符串', () => {
    const d = parseGithubDate('2026-11-20T10:30:00Z');
    expect(d).toBeInstanceOf(Date);
    expect(d!.toISOString()).toBe('2026-11-20T10:30:00.000Z');
  });

  it('接受 Date 对象原样转换', () => {
    const src = new Date('2025-01-02T03:04:05Z');
    expect(parseGithubDate(src)?.getTime()).toBe(src.getTime());
  });

  it.each([undefined, null, '', 123, {}, true, 'not-a-date'])(
    '非法或缺失值 %p 归一为 null',
    (value) => {
      expect(parseGithubDate(value)).toBeNull();
    }
  );

  it('Invalid Date 归一为 null', () => {
    expect(parseGithubDate('2026-13-99T99:99:99Z')).toBeNull();
  });
});
