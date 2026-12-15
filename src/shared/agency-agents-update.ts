/**
 * agency-agents 已导入角色的「上游是否变了 / 本机是否改过」判定（纯逻辑，无副作用）
 *
 * 为什么需要这套标签：Prompt 表没有来源字段，唯一可检索的溯源线索是 tags。
 * 导入时除了 `division:` / `role:`（幂等键），再写两条版本锚点：
 * - `blob:<12>`：上游文件（含 frontmatter）的 git blob SHA 前缀 —— 用来判断「上游变了没」；
 * - `csha:<12>`：入库正文（frontmatter 之后的那段）的 SHA-1 前缀 —— 用来判断「本机改过没」。
 *
 * 两个锚点必须是两条标签，不能合并：上游 blobSha 算的是整个 .md 文件（含 frontmatter），
 * 入库的是 frontmatter 之后的正文，两者的哈希永远不相等，拿同一个字段两头比对必然误判。
 *
 * 哈希只作内容指纹，不作安全用途：SHA-1 的碰撞风险在这里无关紧要，
 * 最坏后果是「某次改动没被标记」，不会让内容被错误覆盖。
 */
import { normalizePromptTags } from './agency-agents-import';

/** 上游 blob 前缀标签名 */
export const AGENCY_UPSTREAM_TAG = 'blob:';

/** 入库正文指纹标签名 */
export const AGENCY_CONTENT_TAG = 'csha:';

/** 标签里只保留 SHA 前 12 位：几百条比对的碰撞概率可忽略，标签更短更好读 */
export const SHA_SHORT_LENGTH = 12;

/**
 * 更新状态：
 * - `unknown`：早期导入，没记上游版本，无法判断（不猜、不提示已更新）；
 * - `current`：上游与本机都和导入时一致；
 * - `upstream-changed`：上游正文变了；
 * - `local-edited`：上游没变，本机改过；
 * - `both-changed`：两边都变了，覆盖前必须二次确认。
 */
export type AgencyUpdateStatus =
  | 'unknown'
  | 'current'
  | 'upstream-changed'
  | 'local-edited'
  | 'both-changed';

/** 从标签还原出的版本锚点；缺哪条就是空串，不编造 */
export interface AgencyProvenance {
  division: string;
  role: string;
  /** 上游 blob SHA 前缀，'' = 未记录 */
  upstreamSha: string;
  /** 入库正文指纹前缀，'' = 未记录 */
  contentSha: string;
}

/**
 * 把完整 SHA 归一成 12 位小写十六进制前缀。
 * 非法输入（空、非十六进制、过短）一律返回空串：宁可判成「无法判断」，
 * 也不要拿半截脏字符串去比对，那会产出假阳性。
 */
export function shortSha(raw: string | null | undefined): string {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(value)) return '';
  return value.slice(0, SHA_SHORT_LENGTH);
}

function tagValue(tags: string[], prefix: string): string {
  const hit = tags.find((tag) => tag.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : '';
}

/** 从提示词标签还原版本锚点；不是角色库导入的提示词返回空锚点 */
export function readProvenance(tags: string[] | string | null | undefined): AgencyProvenance {
  const list = normalizePromptTags(tags);
  return {
    division: tagValue(list, 'division:'),
    role: tagValue(list, 'role:'),
    upstreamSha: shortSha(tagValue(list, AGENCY_UPSTREAM_TAG)),
    contentSha: shortSha(tagValue(list, AGENCY_CONTENT_TAG)),
  };
}

/**
 * 构造导入时要写入的版本标签。
 * 任一锚点算不出来（哈希不可用、上游没给 SHA）就少写一条，
 * 对应的判定自然落到 `unknown`，而不是写一个假值。
 */
export function buildProvenanceTags(input: {
  division: string;
  role: string;
  upstreamSha?: string;
  contentSha?: string;
}): string[] {
  const upstream = shortSha(input.upstreamSha);
  const content = shortSha(input.contentSha);
  return [
    `division:${input.division}`,
    `role:${input.role}`,
    ...(upstream ? [`${AGENCY_UPSTREAM_TAG}${upstream}`] : []),
    ...(content ? [`${AGENCY_CONTENT_TAG}${content}`] : []),
  ];
}

/**
 * 用新锚点替换旧锚点，其余标签原样保留。
 * 用户在库里给同一条提示词加过自己的标签，覆盖上游正文时不能顺手删掉。
 */
export function withProvenanceTags(
  existing: string[] | string | null | undefined,
  next: { upstreamSha?: string; contentSha?: string }
): string[] {
  const kept = normalizePromptTags(existing).filter(
    (tag) => !tag.startsWith(AGENCY_UPSTREAM_TAG) && !tag.startsWith(AGENCY_CONTENT_TAG)
  );
  const upstream = shortSha(next.upstreamSha);
  const content = shortSha(next.contentSha);
  return [
    ...kept,
    ...(upstream ? [`${AGENCY_UPSTREAM_TAG}${upstream}`] : []),
    ...(content ? [`${AGENCY_CONTENT_TAG}${content}`] : []),
  ];
}

/**
 * 判定单条已导入角色的更新状态。
 *
 * 三条输入都必须来自「本机实际存储」，缺任何一条就降级成 `unknown`/`current`，
 * 不做推测：界面上错报「上游已更新」会让用户白覆盖一遍自己的正文。
 */
export function evaluateAgencyUpdate(input: {
  /** 标签里记录的上游前缀 */
  importedUpstreamSha: string;
  /** 标签里记录的入库正文指纹 */
  importedContentSha: string;
  /** 当前库里正文的指纹（'' = 环境不支持哈希） */
  currentContentSha: string;
  /** 清单里最新的上游 blob SHA（完整） */
  upstreamSha: string;
}): AgencyUpdateStatus {
  if (!input.importedUpstreamSha) return 'unknown';
  const latest = shortSha(input.upstreamSha);
  const upstreamChanged = latest !== '' && input.importedUpstreamSha !== latest;
  // 指纹缺失时无法判断本机是否改过，宁可当没改过，也不能凭空报「本地已修改」
  const localEdited =
    input.importedContentSha !== ''
    && input.currentContentSha !== ''
    && input.importedContentSha !== input.currentContentSha;
  if (upstreamChanged && localEdited) return 'both-changed';
  if (upstreamChanged) return 'upstream-changed';
  if (localEdited) return 'local-edited';
  return 'current';
}

/** 该状态是否需要在卡片上提示「上游已更新」 */
export function isUpstreamNewer(status: AgencyUpdateStatus): boolean {
  return status === 'upstream-changed' || status === 'both-changed';
}

/**
 * 正文指纹：SHA-1(UTF-8 正文) 的前 12 位。
 *
 * 为什么自己算而不用 WebCrypto：`crypto.subtle` 在 jsdom 测试环境里不存在，
 * 在部分 WebView 里也要求安全上下文。一旦某处算不出来就退化成「无法判断」，
 * 同一条记录在 dev 里算一种指纹、在正式包里算不出来，比没有指纹更糟。
 * 这里用纯 JS 实现，所有环境（渲染进程 / 主进程 / 单测 / 手机 WebView）算同一个值。
 */
export function contentSha(text: string): string {
  return shortSha(sha1Hex(text));
}

/** SHA-1（FIPS 180-1）十六进制摘要；只作内容指纹，不作任何安全用途 */
function sha1Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLength = bytes.length * 8;
  // 补位：0x80 + 若干 0 + 8 字节长度，凑成 64 字节的整数倍
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 80; i += 1) {
      const mixed = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (mixed << 1) | (mixed >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return [h0, h1, h2, h3, h4].map((word) => word.toString(16).padStart(8, '0')).join('');
}
