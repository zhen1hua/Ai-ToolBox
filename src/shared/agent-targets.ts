/**
 * 技能安装目标 Agent 注册表
 *
 * 技能商店里的技能默认是 WorkBuddy（Claude Agent Skills 风格，SKILL.md）格式。
 * 安装到其它 Agent 时，需要按目标 Agent 的技能/提示词规范做一次适配。
 * 这里集中定义各 Agent 的：落盘子目录名、适配说明（喂给 AI 的约束）、默认入口文件名。
 *
 * 统一根目录下每个 Agent 一个子目录：{统一根}/{dir}/{分类}/{skillId}/
 */

export interface AgentTargetDef {
  /** 稳定标识（落盘/设置用） */
  id: string;
  /** 界面显示名 */
  label: string;
  /** 统一根目录下的子目录名 */
  dir: string;
  /** 适配后的技能入口文件名 */
  entryFile: string;
  /** 该 Agent 是否需要 AI 适配（WorkBuddy 原生格式，无需改写） */
  needsAdapt: boolean;
  /** 喂给 AI 的目标格式约束（needsAdapt=true 时用） */
  adaptHint: string;
}

export const AGENT_TARGETS: AgentTargetDef[] = [
  {
    id: 'workbuddy',
    label: 'WorkBuddy',
    dir: 'workbuddy',
    entryFile: 'SKILL.md',
    needsAdapt: false,
    adaptHint: '',
  },
  {
    id: 'claude-code',
    label: 'Claude Code',
    dir: 'claude-code',
    entryFile: 'SKILL.md',
    needsAdapt: true,
    adaptHint:
      'Claude Code 使用 Agent Skills 规范：一个目录一个 SKILL.md，开头是 YAML front matter，' +
      '必填字段为 name（小写字母数字与连字符，≤64 字符）与 description（说明何时使用该技能，≤1024 字符），' +
      '可选字段 allowed-tools。正文用 Markdown 写操作步骤，可引用同目录的脚本或资源文件（相对路径）。' +
      '保持技能的原意与能力不变，只调整结构、字段与措辞以符合该规范。',
  },
  {
    id: 'joycode',
    label: 'JoyCode',
    dir: 'joycode',
    entryFile: 'SKILL.md',
    needsAdapt: true,
    adaptHint:
      'JoyCode（京东）兼容 Claude Agent Skills 风格：目录内一个 SKILL.md，开头 YAML front matter，' +
      '含 name 与 description 字段。正文为 Markdown 操作指引。' +
      '保持原技能能力不变，按此结构改写。',
  },
  {
    id: 'codex',
    label: 'Codex',
    dir: 'codex',
    entryFile: 'AGENTS.md',
    needsAdapt: true,
    adaptHint:
      'Codex（OpenAI）使用 AGENTS.md 作为代理说明文件，纯 Markdown，无 YAML front matter。' +
      '开头用一级标题写技能名，随后用简洁段落说明用途与适用场景，再用小标题分节列出' +
      '「何时使用 / 操作步骤 / 注意事项」。指令要明确、可执行，面向一个自主编码代理阅读。' +
      '保持原技能能力不变，按此结构改写。',
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    dir: 'codebuddy',
    entryFile: 'SKILL.md',
    needsAdapt: true,
    adaptHint:
      'CodeBuddy（腾讯）技能遵循 Claude Agent Skills 风格：目录内 SKILL.md，开头 YAML front matter，' +
      '含 name 与 description 字段，正文 Markdown。如原技能含 .codebuddy-plugin 描述可保留引用。' +
      '保持原技能能力不变，按此结构改写。',
  },
  {
    id: 'loomy',
    label: 'Loomy',
    dir: 'loomy',
    entryFile: 'SKILL.md',
    needsAdapt: true,
    adaptHint:
      'Loomy 使用 SKILL.md + YAML front matter（name / description）的 Agent Skills 风格，' +
      '正文为 Markdown 操作指引，可引用同目录资源文件。保持原技能能力不变，按此结构改写。',
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    dir: 'deepseek-harness',
    entryFile: 'SKILL.md',
    needsAdapt: true,
    adaptHint:
      'DeepSeek Harness 使用 SKILL.md + YAML front matter（name / description）的 Agent Skills 风格，' +
      '正文为 Markdown 操作指引。保持原技能能力不变，按此结构改写。',
  },
  {
    id: 'marvis',
    label: 'Marvis',
    dir: 'marvis',
    entryFile: 'SKILL.md',
    needsAdapt: true,
    adaptHint:
      'Marvis 使用 SKILL.md + YAML front matter（name / description）的 Agent Skills 风格，' +
      '正文为 Markdown 操作指引。保持原技能能力不变，按此结构改写。',
  },
  {
    id: 'qoder-cn',
    label: 'Qoder CN',
    dir: 'qoder-cn',
    entryFile: 'SKILL.md',
    needsAdapt: true,
    adaptHint:
      'Qoder（阿里，国内版）使用 SKILL.md + YAML front matter（name / description）的 Agent Skills 风格，' +
      '正文为 Markdown 操作指引。保持原技能能力不变，按此结构改写。',
  },
];

/** 按 id 找目标 Agent，找不到回退 WorkBuddy */
export function getAgentTarget(id?: string | null): AgentTargetDef {
  return AGENT_TARGETS.find((a) => a.id === id) ?? AGENT_TARGETS[0];
}
