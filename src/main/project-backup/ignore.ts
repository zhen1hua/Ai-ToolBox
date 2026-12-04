/**
 * 项目 git 备份的排除规则。
 *
 * 三层来源，按顺序叠加（后命中的覆盖先命中的）：
 *   1. 内置默认集 —— node_modules / dist 这类几乎永远不该进备份的东西；
 *   2. 源项目自己的 .gitignore —— 只做简化匹配（注释、目录后缀、* 通配、! 反选），
 *      不支持复杂语法（嵌套 ** 组合、字符组等），不够时用自定义规则补；
 *   3. 用户自定义规则 —— 语法同 .gitignore 简化集。
 *
 * 匹配的单位是「相对源项目根的路径」（正斜杠分隔），如 `src/app/main.py`。
 */

/** 默认排除的目录名（任意层级整段匹配）。 */
export const DEFAULT_EXCLUDE_DIR_NAMES = [
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  '.git',
  '.gradle',
  '.idea',
  '.vscode',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.cache',
  'coverage',
  '.next',
  '.nuxt',
  '.expo',
  '.dart_tool',
  'Pods',
  'obj',
  '.workbuddy',
  '.claude'
]

/** 默认排除的文件名/通配（对 basename 匹配）。 */
export const DEFAULT_EXCLUDE_FILE_PATTERNS = [
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '*.log',
  '*.tmp',
  '*.swp'
]

export interface IgnoreRule {
  /** 规则主体（不含 ! 前缀与尾部 /），正斜杠分隔。 */
  pattern: string
  /** true = 只匹配目录。 */
  dirOnly: boolean
  /** true = 反选（! 开头），命中则不排除。 */
  negated: boolean
}

/** 把 .gitignore 风格的文本解析成规则列表。 */
export function parseIgnoreLines(content: string): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    let body = line
    let negated = false
    if (body.startsWith('!')) {
      negated = true
      body = body.slice(1)
    }
    if (body === '') continue
    let dirOnly = false
    if (body.endsWith('/')) {
      dirOnly = true
      body = body.slice(0, -1)
    }
    // 去掉锚定的根前缀斜杠（我们统一按相对根路径匹配）
    if (body.startsWith('/')) body = body.slice(1)
    if (body === '') continue
    rules.push({ pattern: body, dirOnly, negated })
  }
  return rules
}

export interface ExcludeOptions {
  /** 是否启用内置默认集（默认 true）。 */
  useDefaults?: boolean
  /** 源项目 .gitignore 解析出的规则。 */
  gitignoreRules?: IgnoreRule[]
  /** 用户自定义规则（.gitignore 语法）。 */
  customRules?: IgnoreRule[]
}

interface CompiledRule extends IgnoreRule {
  re: RegExp
  /** 模式里含 / 时按整条相对路径匹配，否则按 basename 匹配。 */
  matchFullPath: boolean
}

/** 把一条规则编译成正则。只支持 `*`（段内通配）与 `**`（跨段通配）。 */
function compileRule(rule: IgnoreRule): CompiledRule {
  const segs = rule.pattern.split('/')
  const reBody = segs
    .map((seg) => {
      if (seg === '**') return '(?:[^/]+/)*[^/]+'
      return seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
    })
    .join('/')
  const matchFullPath = segs.length > 1
  return {
    ...rule,
    matchFullPath,
    re: new RegExp(`(?:^|/|^)${reBody}$`)
  }
}

function compileAll(rules: IgnoreRule[]): CompiledRule[] {
  return rules.map(compileRule)
}

const DEFAULT_COMPILED: {
  dirs: Set<string>
  files: CompiledRule[]
} = {
  dirs: new Set(DEFAULT_EXCLUDE_DIR_NAMES),
  files: compileAll(parseIgnoreLines(DEFAULT_EXCLUDE_FILE_PATTERNS.join('\n')))
}

function ruleMatches(rule: CompiledRule, relPath: string, basename: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false
  const target = rule.matchFullPath ? relPath : basename
  return rule.re.test(target)
}

/**
 * 判断一个路径是否应被排除出备份。
 *
 * @param relPath 相对源项目根的路径，正斜杠分隔，如 `node_modules/foo/x.js`
 * @param isDir 该路径是否是目录
 */
export function shouldExclude(relPath: string, isDir: boolean, options: ExcludeOptions = {}): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (normalized === '') return false
  const segments = normalized.split('/')
  const basename = segments[segments.length - 1]

  let excluded = false

  // 第 1 层：内置默认集（目录整段名 + 文件 basename 通配）。
  if (options.useDefaults !== false) {
    // 目录自身的名字也算：shouldExclude('node_modules', true) 应命中。
    const dirSegs = isDir ? segments : segments.slice(0, -1)
    if (dirSegs.some((seg) => DEFAULT_COMPILED.dirs.has(seg))) {
      excluded = true
    }
    for (const rule of DEFAULT_COMPILED.files) {
      if (ruleMatches(rule, normalized, basename, isDir)) {
        excluded = !rule.negated
      }
    }
  }

  // 第 2、3 层：gitignore 与自定义规则按顺序求值，后者覆盖前者。
  const layers = [...(options.gitignoreRules ?? []), ...(options.customRules ?? [])]
  for (const raw of layers) {
    const rule = compileRule(raw)
    // 目录规则：路径本身是目录，或路径位于某条被排除的目录下（段前缀命中）。
    const dirHit = isDir
      ? ruleMatches(rule, normalized, basename, true)
      : segments.some((_, i) => {
          if (i === segments.length - 1) return false
          const prefix = segments.slice(0, i + 1).join('/')
          return ruleMatches(rule, prefix, segments[i], true)
        })
    const fileHit = !isDir && ruleMatches(rule, normalized, basename, false)
    if (dirHit || fileHit) {
      excluded = !rule.negated
    }
  }

  return excluded
}

/** 读取源项目根的 .gitignore（不存在返回空数组）。 */
export async function loadGitignoreRules(
  fsp: Pick<typeof import('node:fs/promises'), 'readFile'>,
  projectPath: string
): Promise<IgnoreRule[]> {
  try {
    const content = await fsp.readFile(`${projectPath}/.gitignore`, 'utf8')
    return parseIgnoreLines(content)
  } catch {
    return []
  }
}

/**
 * 只按**内置默认集**判断一个根级条目是不是噪音。
 *
 * 用途是内容比对：本地目录和远端仓库列表必须用同一把尺子筛，
 * 否则一边有 `dist/`、一边没有，重合度会被无谓拉低。
 * 这里不知道条目是文件还是目录，所以两种解释都试一遍——任一说该排除就排除。
 */
export function isNoiseEntry(name: string): boolean {
  if (name === '' || name === '.git') return true
  return shouldExclude(name, true) || shouldExclude(name, false)
}
