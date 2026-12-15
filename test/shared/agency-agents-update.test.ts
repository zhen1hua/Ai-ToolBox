import { describe, expect, it } from 'vitest';
import {
  AGENCY_CONTENT_TAG,
  AGENCY_UPSTREAM_TAG,
  SHA_SHORT_LENGTH,
  buildProvenanceTags,
  contentSha,
  evaluateAgencyUpdate,
  isUpstreamNewer,
  readProvenance,
  shortSha,
  withProvenanceTags,
} from '../../src/shared/agency-agents-update';

/** 40 位十六进制，模拟上游 blob SHA */
const BLOB = 'a'.repeat(40);
/** 另一版上游：只改第一位，用来模拟「上游变了」 */
const BLOB_NEW = 'b' + 'a'.repeat(39);
const CONTENT = 'c'.repeat(40);
const CONTENT_NEW = 'd'.repeat(40);

describe('角色库版本锚点', () => {
  it('把完整 SHA 归一成 12 位小写前缀', () => {
    expect(shortSha(BLOB)).toBe('a'.repeat(SHA_SHORT_LENGTH));
    expect(shortSha('ABCDEF1234567890')).toBe('abcdef123456');
    // 已经只有 12 位时原样保留
    expect(shortSha('a1b2c3d4e5f6')).toBe('a1b2c3d4e5f6');
  });

  it('非法 SHA 一律返回空串，不拿脏字符串去比对', () => {
    expect(shortSha('')).toBe('');
    expect(shortSha(undefined)).toBe('');
    expect(shortSha('zzzzzzzzzzzz')).toBe('');
    // 太短（<7）不足以定位一个版本
    expect(shortSha('abc123')).toBe('');
    expect(shortSha('  a1b2c3d4  ')).toBe('a1b2c3d4');
  });

  it('从标签读回锚点，缺哪条就是空串', () => {
    const full = readProvenance([
      'agency-agents',
      'division:engineering',
      'role:engineering-frontend',
      `${AGENCY_UPSTREAM_TAG}${'a'.repeat(12)}`,
      `${AGENCY_CONTENT_TAG}${'c'.repeat(12)}`,
    ]);
    expect(full).toEqual({
      division: 'engineering',
      role: 'engineering-frontend',
      upstreamSha: 'a'.repeat(12),
      contentSha: 'c'.repeat(12),
    });

    // 早期导入只有幂等键，没有版本锚点
    const legacy = readProvenance(['agency-agents', 'division:design', 'role:design-ui']);
    expect(legacy.upstreamSha).toBe('');
    expect(legacy.contentSha).toBe('');
    // 逗号分隔的旧格式也要能读，否则老数据永远判不出状态
    expect(readProvenance('agency-agents, division:design, role:design-ui').division).toBe('design');
  });

  it('构造锚点标签：哈希算不出来时少写一条，不写假值', () => {
    expect(buildProvenanceTags({ division: 'design', role: 'design-ui', upstreamSha: BLOB, contentSha: CONTENT }))
      .toEqual([
        'division:design',
        'role:design-ui',
        `${AGENCY_UPSTREAM_TAG}${'a'.repeat(12)}`,
        `${AGENCY_CONTENT_TAG}${'c'.repeat(12)}`,
      ]);

    expect(buildProvenanceTags({ division: 'design', role: 'design-ui', upstreamSha: BLOB }))
      .toEqual(['division:design', 'role:design-ui', `${AGENCY_UPSTREAM_TAG}${'a'.repeat(12)}`]);
  });

  it('覆盖锚点时保留用户自建的标签', () => {
    const merged = withProvenanceTags(
      ['agency-agents', 'division:design', 'role:design-ui', 'mine', `${AGENCY_UPSTREAM_TAG}old`],
      { upstreamSha: BLOB_NEW, contentSha: CONTENT_NEW }
    );
    // 用常量切片而不是手写前缀：锚点只保留前 12 位，手数字节数容易写成假期望
    expect(merged).toEqual([
      'agency-agents',
      'division:design',
      'role:design-ui',
      'mine',
      `${AGENCY_UPSTREAM_TAG}${BLOB_NEW.slice(0, SHA_SHORT_LENGTH)}`,
      `${AGENCY_CONTENT_TAG}${CONTENT_NEW.slice(0, SHA_SHORT_LENGTH)}`,
    ]);
  });
});

describe('角色库更新判定', () => {
  const base = {
    importedUpstreamSha: 'a'.repeat(12),
    importedContentSha: 'c'.repeat(12),
    currentContentSha: 'c'.repeat(12),
    upstreamSha: BLOB,
  };

  it('上游与本机都没变 → current', () => {
    expect(evaluateAgencyUpdate(base)).toBe('current');
  });

  it('上游 blob 变了 → upstream-changed', () => {
    expect(evaluateAgencyUpdate({ ...base, upstreamSha: BLOB_NEW })).toBe('upstream-changed');
  });

  it('只有本机正文指纹变了 → local-edited', () => {
    expect(evaluateAgencyUpdate({ ...base, currentContentSha: CONTENT_NEW })).toBe('local-edited');
  });

  it('两边都变了 → both-changed（覆盖前必须二次确认）', () => {
    expect(evaluateAgencyUpdate({ ...base, upstreamSha: BLOB_NEW, currentContentSha: CONTENT_NEW }))
      .toBe('both-changed');
  });

  it('没有上游锚点（早期导入）→ unknown，不猜成「已更新」', () => {
    expect(evaluateAgencyUpdate({ ...base, importedUpstreamSha: '' })).toBe('unknown');
  });

  it('算不出当前指纹时按「没改过」处理，不冤枉用户', () => {
    expect(evaluateAgencyUpdate({ ...base, currentContentSha: '' })).toBe('current');
    expect(evaluateAgencyUpdate({ ...base, importedContentSha: '', currentContentSha: '' })).toBe('current');
  });

  it('只有上游变了才算「上游更新」，本机改动不算', () => {
    expect(isUpstreamNewer('upstream-changed')).toBe(true);
    expect(isUpstreamNewer('both-changed')).toBe(true);
    expect(isUpstreamNewer('local-edited')).toBe(false);
    expect(isUpstreamNewer('current')).toBe(false);
    expect(isUpstreamNewer('unknown')).toBe(false);
  });
});

describe('正文指纹', () => {
  // 对照值来自 Python hashlib，锁死实现与标准 SHA-1 一致：
  // 自写哈希一旦算错，界面上所有记录都会被判成「本机改过」，比没有指纹更糟
  it('与标准 SHA-1 的参考向量逐位一致', () => {
    expect(contentSha('abc')).toBe('a9993e364706');
    expect(contentSha('')).toBe('da39a3ee5e6b');
    expect(contentSha('The quick brown fox jumps over the lazy dog')).toBe('2fd4e1c67a2d');
    expect(contentSha('# Role\n\n你是前端工程师。\n')).toBe('bc1405e992d3');
    // 406 字节，跨多个 64 字节块，覆盖补位与多块累积
    expect(contentSha('你是资深前端工程师，负责 Vue3 组件设计。\n'.repeat(7))).toBe('fc0cd05dfc89');
  });

  it('长度固定为 12 位十六进制，且同一内容稳定复现', () => {
    const text = '# Role\n\n你是前端工程师。\n';
    const first = contentSha(text);
    expect(first).toHaveLength(SHA_SHORT_LENGTH);
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    expect(contentSha(text)).toBe(first);
  });

  it('内容变一位就换指纹', () => {
    const text = '# Role\n\n你是前端工程师。\n';
    const first = contentSha(text);
    expect(contentSha(`${text} `)).not.toBe(first);
    expect(contentSha('# Role\n\n你是后端工程师。\n')).not.toBe(first);
  });

  it('空正文也能算出指纹，不会抛异常', () => {
    expect(contentSha('')).toMatch(/^[0-9a-f]{12}$/);
  });
});
