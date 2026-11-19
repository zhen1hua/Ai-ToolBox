/**
 * GitHub 智能检索：意图规划 / AI 筛选的纯逻辑
 * 无副作用，便于单测。LLM 调用由调用方注入。
 */
import type { GithubDraft } from '@shared/types/database'

export interface SearchPlan {
  intent: string
  queries: string[]
}

/** 构造「意图分析」prompt，要求 LLM 返回 JSON */
export function buildPlanPrompt(userInput: string, today: string): string {
  return `You are a GitHub search expert. Analyze the user's request and output STRICT JSON only (no markdown).

User request: ${JSON.stringify(userInput)}
Today: ${today}

Rules:
- Extract the real intent: topic, language, min stars, recency.
- Produce 2-4 complementing GitHub repository search queries (GitHub search syntax).
- Use English keywords for better recall; include Chinese variant if the topic is Chinese.
- Translate constraints into GitHub qualifiers: stars:>=N, language:X, pushed:>YYYY-MM-DD.
- Do NOT include the original natural-language sentence as a keyword.
- Keep each query under 200 chars.

Return JSON:
{"intent":"<one Chinese sentence>","queries":["<query1>","<query2>"]}`
}

/** 构造「AI 筛选」prompt */
export function buildRankPrompt(userInput: string, candidates: Array<{ ownerRepo: string; description: string; stars: number; language: string | null; topics: string[] }>): string {
  const list = candidates.map((c, i) =>
    `${i}. ${c.ownerRepo} | stars=${c.stars} | lang=${c.language || '-'} | topics=${c.topics.slice(0,5).join(',')} | ${c.description.slice(0, 180)}`
  ).join('\n')
  return `You are evaluating GitHub repos for a user request. Output STRICT JSON only (no markdown).

User request: ${JSON.stringify(userInput)}

Candidates:
${list}

For each candidate index, judge relevance to the user's REAL intent. Output a JSON array, same length, each item:
{"index":<number>,"score":<0-100>,"keep":<true|false>,"reason":"<one short Chinese sentence>"}
Reject unrelated repos (keep=false). Score 70+ for strong matches.`
}

/** 从 LLM 输出中提取 JSON（容错 ```json 代码块与前后文字） */
export function extractJson<T>(text: string): T | null {
  const raw = String(text || '').trim()
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = [fenced ? fenced[1].trim() : '', raw]
  for (const c of candidates) {
    if (!c) continue
    try { return JSON.parse(c) as T } catch { /* try next */ }
    // 花括号/方括号深度匹配
    for (const [open, close] of [['{', '}'], ['[', ']']]) {
      const start = c.indexOf(open)
      if (start < 0) continue
      let depth = 0, inStr = false, esc = false
      for (let i = start; i < c.length; i++) {
        const ch = c[i]
        if (inStr) {
          if (esc) esc = false
          else if (ch === '\\') esc = true
          else if (ch === '"') inStr = false
          continue
        }
        if (ch === '"') { inStr = true; continue }
        if (ch === open) depth++
        else if (ch === close) {
          depth--
          if (depth === 0) {
            try { return JSON.parse(c.slice(start, i + 1)) as T } catch { break }
          }
        }
      }
    }
  }
  return null
}

/** 合并多轮搜索结果，按 ownerRepo 去重 */
export function mergeResults(groups: GithubDraft[][]): GithubDraft[] {
  const seen = new Set<string>()
  const out: GithubDraft[] = []
  for (const group of groups) {
    for (const item of group) {
      const key = String(item.ownerRepo || '').toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
  }
  return out
}

export interface RankResult { index: number; score: number; keep: boolean; reason: string }

/** 按 AI 评分过滤 + 排序，把评分/理由挂到结果项上 */
export function applyRanking(
  items: GithubDraft[],
  ranks: RankResult[]
): Array<GithubDraft & { _score?: number; _reason?: string }> {
  const byIndex = new Map(ranks.filter(r => Number.isFinite(r.index)).map(r => [r.index, r]))
  return items
    .map((item, i) => ({ item, rank: byIndex.get(i) }))
    .filter(({ rank }) => !rank || rank.keep !== false)
    .sort((a, b) => (b.rank?.score ?? 0) - (a.rank?.score ?? 0))
    .map(({ item, rank }) => ({ ...item, _score: rank?.score, _reason: rank?.reason }))
}
