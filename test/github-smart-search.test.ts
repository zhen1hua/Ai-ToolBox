import { describe, it, expect } from 'vitest'
import {
  extractJson, mergeResults, applyRanking, buildPlanPrompt, buildRankPrompt,
  type RankResult,
} from '../src/renderer/lib/utils/github-smart-search'
import type { GithubDraft } from '../src/shared/types/database'

const draft = (repo: string, stars = 100): GithubDraft => ({
  ownerRepo: repo, name: repo.split('/')[1] || repo, titleZh: '', url: '',
  description: '', summary: '', summarySource: 'github', tags: [], stars, forks: 0,
  license: null, language: null, topics: [], archived: false, homepage: null,
  readmeExcerpt: '', hasSkill: false, existing: false,
})

describe('github-smart-search', () => {
  it('extractJson: 纯 JSON', () => {
    expect(extractJson('{"intent":"语音合成","queries":["tts"]}')).toMatchObject({ intent: '语音合成' })
  })

  it('extractJson: ```json 代码块', () => {
    expect(extractJson('```json\n[{"index":0,"score":90}]\n```')).toEqual([{ index: 0, score: 90 }])
  })

  it('extractJson: 前后带文字', () => {
    expect(extractJson('结果如下：{"a":1} 希望有帮助')).toEqual({ a: 1 })
  })

  it('extractJson: 非法输入返回 null', () => {
    expect(extractJson('not json at all')).toBeNull()
  })

  it('mergeResults: 按 ownerRepo 去重', () => {
    const merged = mergeResults([[draft('a/x'), draft('b/y')], [draft('A/X'), draft('c/z')]])
    expect(merged.map(d => d.ownerRepo)).toEqual(['a/x', 'b/y', 'c/z'])
  })

  it('applyRanking: 过滤 keep=false 并按 score 降序，附理由', () => {
    const items = [draft('a/x'), draft('b/y'), draft('c/z')]
    const ranks: RankResult[] = [
      { index: 0, score: 60, keep: true, reason: '一般' },
      { index: 1, score: 95, keep: true, reason: '非常匹配' },
      { index: 2, score: 10, keep: false, reason: '无关' },
    ]
    const out = applyRanking(items, ranks)
    expect(out.map(d => d.ownerRepo)).toEqual(['b/y', 'a/x'])
    expect(out[0]._score).toBe(95)
    expect(out[0]._reason).toBe('非常匹配')
  })

  it('prompt 不含原句当关键词的指令', () => {
    expect(buildPlanPrompt('语音合成项目 1k星星以上', '2026-01-01')).toContain('Do NOT include the original natural-language sentence')
    expect(buildRankPrompt('语音合成', [])).toContain('"keep"')
  })
})
