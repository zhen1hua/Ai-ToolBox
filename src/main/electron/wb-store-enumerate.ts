/**
 * WorkBuddy 商城技能清单枚举核心（纯算法，无 electron 依赖）。
 *
 * 服务端硬限制（实测 2026-12-05）：
 * - /skill/list 单页最多 20 条，页码最多 500 页，单次查询 total_count 封顶 10000；
 * - categories 为并集过滤，无 tags/author/时间等其它过滤参数；
 * - keyword 是唯一的可用切分维度：模糊全文匹配（名字 + 描述），支持空格 AND；
 * - sort_by 支持 4 种互不相同的顺序：默认序 / updated_at / use_count / score。
 *
 * 枚举策略：
 * 1. 单桶（一个分类或全局）先按 4 种排序各取前 1 万条，按 skill_id 去重合并；
 * 2. 若合并结果仍顶到单次上限（说明该桶真实数量 > 1 万），用 keyword 单字符切片补漏：
 *    字符集从已枚举语料动态收集（CJK + a-z0-9），先每字符探一页（1 请求）测
 *    「新条目产出率」，再按产出率从高到低续页，把请求预算花在刀刃上；
 * 3. 预算耗尽或切片本身饱和的字符记入 gaps，由调用方向用户如实报告缺口。
 *
 * 注意：keyword 是模糊匹配，数学上无法保证 100% 全量；本模块的目标是
 * 「在有限请求预算内最大化覆盖」，并用 gaps 如实标注未能穷尽的部分。
 */

export interface WbSkillItem {
  skill_id: string;
  name: string;
  display_name_zh?: string;
  display_name_en?: string;
  description?: string;
  description_zh?: string;
  version?: string;
  icon?: string;
  lifecycle_status?: string;
  category?: string;
  categories?: string[];
  tags?: string[];
  /** 使用统计（接口原样返回）：use_count=使用人数，install_count=安装量 */
  use_stat?: { use_count?: number; install_count?: number };
}

/** 商城目录查询函数（由调用方注入：生产 = listSkills，测试 = 假接口） */
export type WbListFn = (opts: {
  page: number;
  pageSize: number;
  categories?: string[];
  sortBy?: string;
  keyword?: string;
}) => Promise<{ total: number; skills: WbSkillItem[] }>;

export interface WbEnumerateConfig {
  /** 单页条数（服务端硬上限 20） */
  pageSize: number;
  /** 页码上限（服务端硬上限 500） */
  pageCap: number;
  /** 单桶单次查询的条数上限（服务端 total_count 封顶值） */
  bucketCap: number;
  /** 换序取数用的排序字段；undefined = 服务端默认序 */
  sortOrders: (string | undefined)[];
  /** 切片字符集上限（按语料文档频率截断） */
  sliceCharsetCap: number;
  /** 单桶切片阶段的请求页数预算（探测 + 续页合计） */
  slicePageBudget: number;
  /** 切片探测并发数 */
  sliceProbeConcurrency: number;
}

export const WB_ENUMERATE_DEFAULTS: WbEnumerateConfig = {
  pageSize: 20,
  pageCap: 500,
  bucketCap: 10000,
  sortOrders: [undefined, 'updated_at', 'use_count', 'score'],
  sliceCharsetCap: 1500,
  slicePageBudget: 6000,
  sliceProbeConcurrency: 4,
};

export interface WbBucketResult {
  skills: WbSkillItem[];
  /** 服务端报告的总数（可能被 10000 封顶）与已枚举数中的较大者 */
  total: number;
  /** 是否仍有缺口（gaps 非空） */
  saturated: boolean;
  /** 未能覆盖的切片字符（预算耗尽 / 切片本身饱和），空数组 = 已尽力穷尽 */
  gaps: string[];
  /** 本桶实际发出的请求数（诊断用） */
  requests: number;
}

/** 单次顺序翻页（可选 keyword）：翻到末页 / 无增量 / 页码上限为止 */
async function enumeratePass(
  listFn: WbListFn,
  opts: { categories?: string[]; sortBy?: string; keyword?: string },
  cfg: WbEnumerateConfig,
  maxPages = cfg.pageCap
): Promise<{ skills: WbSkillItem[]; total: number; pages: number }> {
  const skills: WbSkillItem[] = [];
  const seen = new Set<string>();
  let page = 1;
  let reportedTotal = Number.POSITIVE_INFINITY;

  while (page <= maxPages && skills.length < reportedTotal) {
    let r: { total: number; skills: WbSkillItem[] };
    try {
      r = await listFn({
        page,
        pageSize: cfg.pageSize,
        categories: opts.categories,
        sortBy: opts.sortBy,
        keyword: opts.keyword,
      });
    } catch (e) {
      // 首页失败向上抛（该桶整体失败）；中途失败保留已取到的部分
      if (page === 1) throw e;
      break;
    }
    reportedTotal = r.total;
    let added = 0;
    for (const s of r.skills) {
      if (!s?.skill_id || seen.has(s.skill_id)) continue;
      seen.add(s.skill_id);
      skills.push(s);
      added++;
    }
    if (added === 0) break; // 无增量，防死循环
    if (r.skills.length < cfg.pageSize) break; // 已到末页
    page++;
  }

  return {
    skills,
    total: reportedTotal === Number.POSITIVE_INFINITY ? 0 : reportedTotal,
    pages: Math.min(page, maxPages),
  };
}

/** 单字符在文本中出现的判定集合：CJK 扩展区 + ASCII 字母数字 */
const CHAR_RE = /^[\u3400-\u4dbf\u4e00-\u9fffa-z0-9]$/;

/**
 * 从已枚举语料收集切片字符：每个字符按「出现它的条目数」（文档频率）排序，
 * 取频率最高的前 cap 个（超稀有字符产出太低，不值得花请求）。
 * ASCII 字母数字强制纳入（技能名多为英文 slug，是关键覆盖维度）。
 */
export function collectSliceChars(skills: WbSkillItem[], cfg: WbEnumerateConfig): string[] {
  const freq = new Map<string, number>();
  const bump = (text: string | undefined) => {
    if (!text) return;
    const seen = new Set<string>();
    for (const ch of text.toLowerCase()) {
      if (!CHAR_RE.test(ch) || seen.has(ch)) continue;
      seen.add(ch);
      freq.set(ch, (freq.get(ch) ?? 0) + 1);
    }
  };
  for (const s of skills) {
    bump(s.name);
    bump(s.display_name_zh);
    bump(s.display_name_en);
    bump(s.description);
    bump(s.description_zh);
    if (s.tags?.length) bump(s.tags.join(' '));
  }
  // ASCII 字母数字强制在前（语料里没出现的也要探测）
  const base = 'abcdefghijklmnopqrstuvwxyz0123456789'.split('');
  for (const ch of base) if (!freq.has(ch)) freq.set(ch, 0);
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, cfg.sliceCharsetCap)
    .map(([ch]) => ch);
}

interface SliceProbe {
  ch: string;
  /** 该切片服务端报告的总数 */
  total: number;
  /** 探测页（第 1 页）里的新条目数 */
  newYield: number;
}

/**
 * 枚举单个「桶」（一个分类，或全局）。
 * 先按 4 种排序换序取数；仍顶到上限时进入 keyword 字符切片补漏。
 */
export async function enumerateBucket(
  listFn: WbListFn,
  categories: string[] | undefined,
  cfg: WbEnumerateConfig = WB_ENUMERATE_DEFAULTS,
  onSlice?: (label: string) => void
): Promise<WbBucketResult> {
  const merged = new Map<string, WbSkillItem>();
  let reportedTotal = 0;
  let hitCap = false;
  let requests = 0;

  for (const sortBy of cfg.sortOrders) {
    const pass = await enumeratePass(listFn, { categories, sortBy }, cfg);
    requests += pass.pages;
    reportedTotal = Math.max(reportedTotal, pass.total);
    for (const s of pass.skills) if (!merged.has(s.skill_id)) merged.set(s.skill_id, s);
    // 这一轮没取满单次上限，说明该桶已被完整枚举，换序没有增量
    if (pass.skills.length < cfg.bucketCap) break;
    hitCap = true;
  }

  // 只要任一排序取满单次上限（total_count 封顶 10000），就无法从该排序
  // 判断桶是否真的只有 1 万条——必须切片补漏。注意不能用 merged.size > cap
  // 做门槛：单排序场景 merged 恰好 = 10000 但仍可能有更多条目。
  if (!hitCap) {
    return {
      skills: [...merged.values()],
      total: Math.max(reportedTotal, merged.size),
      saturated: false,
      gaps: [],
      requests,
    };
  }

  // ── keyword 字符切片补漏 ──
  const chars = collectSliceChars([...merged.values()], cfg);
  const budget = { pages: cfg.slicePageBudget };
  const gaps: string[] = [];

  // 阶段 1：每字符探一页（1 请求），合并首页条目并测新条目产出率
  const probes: SliceProbe[] = [];
  let cursor = 0;
  const probeWorker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= chars.length || budget.pages <= 0) return;
      const ch = chars[i];
      let r: { total: number; skills: WbSkillItem[] };
      try {
        r = await listFn({ page: 1, pageSize: cfg.pageSize, categories, keyword: ch });
      } catch {
        gaps.push(ch);
        continue;
      }
      budget.pages -= 1;
      requests += 1;
      let newYield = 0;
      for (const s of r.skills) {
        if (s?.skill_id && !merged.has(s.skill_id)) {
          merged.set(s.skill_id, s);
          newYield++;
        }
      }
      probes.push({ ch, total: r.total, newYield });
    }
  };
  await Promise.all(Array.from({ length: Math.min(cfg.sliceProbeConcurrency, chars.length) }, probeWorker));

  // 阶段 2：按产出率从高到低续页（首页已全部合并，从第 1 页起完整重翻）。
  // 注意：产出率只决定优先级，不作为门槛——首页恰好全是旧条目的切片
  // （服务端顺序稳定时系统性出现）也必须排队，否则会漏掉整段数据。
  const worth = probes
    .filter((p) => p.total > cfg.pageSize)
    .sort((a, b) => b.newYield - a.newYield);
  let sliceDone = 0;
  for (const p of worth) {
    sliceDone++;
    onSlice?.(`切片「${p.ch}」 ${sliceDone}/${worth.length}`);
    if (budget.pages <= 0) {
      gaps.push(p.ch);
      continue;
    }
    const pass = await enumeratePass(listFn, { categories, keyword: p.ch }, cfg, Math.min(cfg.pageCap, budget.pages));
    budget.pages -= pass.pages;
    requests += pass.pages;
    for (const s of pass.skills) if (!merged.has(s.skill_id)) merged.set(s.skill_id, s);
    // 切片本身也顶到上限 → 模糊搜索无法穷尽，如实记账
    if (pass.total >= cfg.bucketCap) gaps.push(p.ch);
  }
  // 预算耗尽没探测到的字符
  for (let i = cursor; i < chars.length; i++) gaps.push(chars[i]);

  return {
    skills: [...merged.values()],
    total: Math.max(reportedTotal, merged.size),
    saturated: gaps.length > 0,
    gaps,
    requests,
  };
}
