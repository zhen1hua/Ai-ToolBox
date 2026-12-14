/**
 * agency-agents 数据源常量（主进程 / 渲染进程共用）
 *
 * 上游项目：msitarzewski/agency-agents —— https://github.com/msitarzewski/agency-agents
 * License：MIT。仅作提示词内容源，不复制代码；运行时按需下载，不进安装包。
 *
 * 不用 Gitee 中文翻译版：那几个仓库落后上游数月且只有译文，
 * 无法满足「英文原文喂 AI、中文只做展示」的要求。
 */

/** 上游仓库标识（owner/repo） */
export const AGENCY_AGENTS_REPO = 'msitarzewski/agency-agents';

/** raw 内容根地址，不带尾部斜杠 */
export const AGENCY_AGENTS_RAW_BASE = 'https://raw.githubusercontent.com/msitarzewski/agency-agents';

/** 单篇正文下载上限：超过则拒绝，防止异常大文件进入提示词库 */
export const AGENCY_AGENT_MAX_BYTES = 64 * 1024;
