/**
 * GitHub 标签中文化：纯逻辑，便于单测。
 * - isEnglishTag：判断标签是否需要中文化
 * - collectEnglishTags：汇总全库需要翻译的标签（去重）
 * - buildTagZhPrompt：构造批量翻译 prompt
 * - localizeTags：按映射表替换标签
 * - TAG_ZH_INTERVAL_MS：节流间隔（24 小时）
 */
import { extractJson } from './github-smart-search'

/** 标签中文化的最小间隔：24 小时 */
export const TAG_ZH_INTERVAL_MS = 24 * 60 * 60 * 1000

/** 每条 LLM 请求携带的标签上限，避免输出被截断 */
export const TAG_BATCH_SIZE = 120

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/
const LATIN_RE = /[A-Za-z]/

/**
 * 通用技术词白名单：这类标签大家一眼就懂，不做中文替换，
 * 也不计入「需要翻译」的检测结果，避免白白发起翻译请求。
 */
export const TAG_ZH_WHITELIST: ReadonlySet<string> = new Set([
  // 操作系统 / 平台
  'windows', 'linux', 'macos', 'mac', 'ios', 'android', 'ubuntu', 'unix', 'wsl',
  // 语言
  'python', 'javascript', 'typescript', 'java', 'golang', 'go', 'rust', 'c', 'c++', 'cpp',
  'csharp', 'c#', 'php', 'ruby', 'swift', 'kotlin', 'scala', 'lua', 'perl', 'r', 'dart',
  'shell', 'bash', 'powershell', 'html', 'css', 'scss', 'sql', 'wasm',
  // 框架 / 工具链
  'react', 'vue', 'angular', 'svelte', 'nextjs', 'next.js', 'nuxt', 'nodejs', 'node.js',
  'deno', 'bun', 'vite', 'webpack', 'rollup', 'babel', 'eslint', 'prettier',
  'tailwindcss', 'tailwind', 'bootstrap', 'jquery', 'electron', 'tauri', 'flutter',
  'django', 'flask', 'fastapi', 'spring', 'springboot', 'express', 'nestjs',
  'docker', 'kubernetes', 'k8s', 'nginx', 'git', 'github', 'gitlab', 'npm', 'yarn',
  'pnpm', 'maven', 'gradle', 'cmake', 'vscode', 'idea',
  // AI / 数据
  'ai', 'llm', 'gpt', 'chatgpt', 'openai', 'claude', 'gemini', 'llama', 'rag', 'mcp',
  'gpu', 'cpu', 'cuda', 'ml', 'dl', 'nlp', 'cv', 'pytorch', 'tensorflow', 'onnx',
  'huggingface', 'transformer', 'diffusion', 'embedding',
  // 存储 / 协议 / 格式
  'api', 'sdk', 'cli', 'json', 'yaml', 'xml', 'toml', 'csv', 'markdown', 'pdf',
  'mysql', 'postgresql', 'postgres', 'sqlite', 'redis', 'mongodb', 'elasticsearch',
  'kafka', 'rabbitmq', 'graphql', 'grpc', 'rest', 'http', 'https', 'websocket',
  'oauth', 'jwt', 'aws', 'azure', 'gcp', 'cloudflare', 'vercel', 'netlify',
  'open-source', 'opensource', 'self-hosted', 'cross-platform', 'web', 'app',
  'ui', 'ux', 'ide', 'os', 'vm', 'vpn', 'ssh', 'ftp', 'dns', 'cdn', 'iot',
  'ocr', 'tts', 'asr', 'react-native', 'expo',
])

/** 是否属于「不用翻译」的通用技术词 */
export function isWhitelistedTag(tag: unknown): boolean {
  return TAG_ZH_WHITELIST.has(String(tag ?? '').trim().toLowerCase())
}

/** 是否是需要中文化的标签：含拉丁字母、不含中文、且不在白名单 */
export function isEnglishTag(tag: unknown): boolean {
  const t = String(tag ?? '').trim()
  if (!t) return false
  if (CJK_RE.test(t)) return false
  if (!LATIN_RE.test(t)) return false
  return !isWhitelistedTag(t)
}

/** 汇总全库中需要中文化的标签，保留首次出现顺序 */
export function collectEnglishTags(projects: readonly { tags?: readonly string[] | null }[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const p of projects) {
    for (const raw of p.tags ?? []) {
      const t = String(raw ?? '').trim()
      if (!t || !isEnglishTag(t)) continue
      const key = t.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(t)
    }
  }
  return out
}

/** 构造批量翻译 prompt，要求返回 {原标签: 中文} 的 JSON 对象 */
export function buildTagZhPrompt(tags: string[]): string {
  return [
    '你是技术术语翻译。把下面的 GitHub 项目标签翻译成简体中文，只输出 STRICT JSON 对象（不要 markdown，不要解释）。',
    '规则：',
    '- 键必须是输入标签原样，值是对应的中文译名（2~6 个字）。',
    '- 通用技术专有名词保留通行写法，不要硬译：React、Vue、CLI、API、SDK、LLM、GPU、RAG、MCP、Docker、Kubernetes、SQL、JSON 等可直接保留原文。',
    '- 意译优先，不要音译。',
    '- 每个输入标签都必须出现在结果里，不得遗漏，也不要新增键。',
    '',
    '标签列表：' + JSON.stringify(tags),
    '',
    '输出示例：{"ai-agents":"AI 智能体","web-scraping":"网页抓取"}',
  ].join('\n')
}

/** 解析 LLM 返回的映射表，丢弃空值与未变化的项 */
export function parseTagMapping(text: string, tags: string[]): Record<string, string> | null {
  const obj = extractJson<Record<string, unknown>>(text)
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null

  const allowed = new Map(tags.map((t) => [t.toLowerCase(), t]))
  const mapping: Record<string, string> = {}
  for (const [k, v] of Object.entries(obj)) {
    const zh = String(v ?? '').trim()
    if (!zh) continue
    // 模型可能改写大小写，按小写匹配回原始标签
    const origin = allowed.get(String(k).trim().toLowerCase())
    if (!origin) continue
    if (zh.toLowerCase() === origin.toLowerCase()) continue
    mapping[origin] = zh
  }
  return Object.keys(mapping).length ? mapping : null
}

/** 按映射表替换项目标签；未命中的保持原样 */
export function localizeTags(tags: readonly string[] | null | undefined, mapping: Record<string, string>): string[] {
  const list = Array.isArray(tags) ? tags : []
  return list.map((raw) => {
    const t = String(raw ?? '').trim()
    if (!t) return t
    const zh = mapping[t]
    return zh ? zh : t
  })
}

/** 标签数组是否发生变化 */
export function tagsChanged(before: readonly string[] | null | undefined, after: readonly string[]): boolean {
  const a = Array.isArray(before) ? before : []
  if (a.length !== after.length) return true
  return a.some((v, i) => v !== after[i])
}

/**
 * 用模型返回的中文标签校正原始标签：
 * - 数量不一致时整体丢弃，避免错位；
 * - 白名单词保留原文；
 * - 空值回退原文。
 */
export function normalizeZhTags(
  originals: readonly string[] | null | undefined,
  zhTags: unknown,
): string[] | null {
  const list = Array.isArray(originals) ? originals.map((t) => String(t ?? '').trim()) : []
  if (!Array.isArray(zhTags) || zhTags.length !== list.length) return null
  const mapped = zhTags.map((t) => String(t ?? '').trim())
  if (mapped.some((t) => !t)) return null
  return list.map((src, i) => (isWhitelistedTag(src) ? src : mapped[i]))
}
