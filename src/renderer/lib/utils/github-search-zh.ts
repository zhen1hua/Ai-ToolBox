/**
 * 搜索结果的中文化：标题 / 正文（润色后的简介）/ 标签。
 * 纯逻辑（无副作用），LLM 调用由调用方注入。
 */
import { normalizeZhTags } from './github-tag-zh'

/** 一次请求处理多少条结果，兼顾速度与输出长度 */
export const SEARCH_ZH_BATCH_SIZE = 5

export interface SearchZhInput {
  ownerRepo: string
  description: string
  tags: string[]
}

export interface SearchZhOutput {
  ownerRepo: string
  zhTitle: string
  zhSummary: string
  tags: string[]
}

/** 构造批量中文化 prompt */
export function buildSearchZhPrompt(items: SearchZhInput[]): string {
  const list = items
    .map((it, i) => {
      const desc = (it.description || '').slice(0, 400)
      const tags = it.tags.length ? it.tags.join(', ') : '（无）'
      return `${i}. ${it.ownerRepo}\n   标签: ${tags}\n   简介: ${desc || '（无）'}`
    })
    .join('\n')

  return `你是 GitHub 项目编辑。为下面每个项目生成简体中文信息，只输出 STRICT JSON 数组（不要 markdown，不要解释）。

项目列表：
${list}

对每个项目输出一个对象：
{"index":<序号>,"zhTitle":"...","zhSummary":"...","zhTags":["..."]}

要求：
- zhTitle：项目的中文名称或一句话定位，不超过 20 字，根据简介概括，不要音译仓库名。
- zhSummary：用中文说明这个项目是做什么的、有什么特点，1~2 句，不超过 60 字。
  只写项目本身；绝对不要出现搜索关键词、stars/star 数量、query 检索式、语言标签、"高度契合"之类筛选或评价性内容。
- zhTags：把标签逐个中文化，数量与顺序必须和输入完全一致（${items.length > 0 ? '每条按自己的数量' : ''}）。
  Windows、Python、React、Vue、CLI、API、LLM、GPU 等通用技术词直接保留原文，不要翻译。
- 数组长度必须等于输入条数 ${items.length}，index 从 0 开始。`
}

/** 从模型输出里稳妥地取出 JSON 数组（容忍 ```json 围栏与前后解释文字） */
export function extractJsonArray(text: string): unknown[] | null {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = [fenced ? fenced[1].trim() : '', raw]

  for (const c of candidates) {
    if (!c) continue
    try {
      const v = JSON.parse(c)
      if (Array.isArray(v)) return v
      if (v && typeof v === 'object') {
        const arr = Object.values(v as Record<string, unknown>).find((x) => Array.isArray(x))
        if (Array.isArray(arr)) return arr
      }
    } catch { /* 尝试括号匹配 */ }

    const start = c.indexOf('[')
    if (start < 0) continue
    let depth = 0
    let inStr = false
    let esc = false
    for (let i = start; i < c.length; i++) {
      const ch = c[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') { inStr = true; continue }
      if (ch === '[') depth++
      else if (ch === ']') {
        depth--
        if (depth === 0) {
          try {
            const v = JSON.parse(c.slice(start, i + 1))
            if (Array.isArray(v)) return v
          } catch { /* 放弃这一候选 */ }
          break
        }
      }
    }
  }
  return null
}

/** 解析模型返回的数组，按 index 对齐输入；无法解析的条目跳过 */
export function parseSearchZh(text: string, items: SearchZhInput[]): SearchZhOutput[] {
  const parsed = extractJsonArray(text)
  if (!parsed) return []

  const out: SearchZhOutput[] = []
  parsed.forEach((raw, fallbackIndex) => {
    if (!raw || typeof raw !== 'object') return
    const obj = raw as Record<string, unknown>
    const idx = Number(obj.index)
    const item = items[Number.isInteger(idx) ? idx : fallbackIndex]
    if (!item) return

    const zhTitle = String(obj.zhTitle ?? '').trim()
    const zhSummary = String(obj.zhSummary ?? '').trim()
    if (!zhTitle && !zhSummary) return

    out.push({
      ownerRepo: item.ownerRepo,
      zhTitle: zhTitle || item.ownerRepo,
      zhSummary,
      tags: normalizeZhTags(item.tags, obj.zhTags) ?? item.tags,
    })
  })
  return out
}
