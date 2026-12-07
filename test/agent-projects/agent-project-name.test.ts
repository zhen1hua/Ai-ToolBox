import { describe, expect, it } from 'vitest';

import { displayName, isGenericName } from '../../src/shared/agent-project-name';

describe('displayName', () => {
  it('起过名就用自定义名', () => {
    expect(displayName({ name: '2026-11-14-12-12-28', custom_name: '小红书笔记采集' })).toBe(
      '小红书笔记采集'
    );
  });

  it('没起过名（或只有空白）退回目录名', () => {
    expect(displayName({ name: 'yolov5-7.0' })).toBe('yolov5-7.0');
    expect(displayName({ name: 'yolov5-7.0', custom_name: '   ' })).toBe('yolov5-7.0');
  });
});

describe('isGenericName', () => {
  it('识别 WorkBuddy 会话目录那种日期时间名', () => {
    for (const n of [
      '2026-11-14-12-12-28',
      '2026-11-30-20-24-02',
      '2026-12-06',
      '2026_11_14',
      '2026.11.14',
      '2026-11-14 12:12:28',
    ]) {
      expect(isGenericName(n), n).toBe(true);
    }
  });

  it('识别纯数字 / 时间戳 / uuid / 空名', () => {
    for (const n of ['20261114', '1731576000', '1731576000000', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', '   ']) {
      expect(isGenericName(n), n).toBe(true);
    }
  });

  it('有意义的名字不动（批量改名只对无信息量名字生效）', () => {
    for (const n of [
      'yolov5-7.0',
      '剃刀应用授权',
      'ai-gist',
      'python',
      '2026-11-14-项目总结',
      'my-project-v2',
    ]) {
      expect(isGenericName(n), n).toBe(false);
    }
  });
});
