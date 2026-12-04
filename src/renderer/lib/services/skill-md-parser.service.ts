/**
 * SKILL.md 解析服务
 * 从 PromptHub 迁移的 frontmatter 解析 + GitHub 仓库技能扫描
 */

import type { SkillCategory } from "@shared/types/database";
import type { RegistrySkillLite } from "./skill-store.service";

/** 解析 SKILL.md frontmatter */
export function parseFrontmatter(content: string): {
  name: string;
  description: string;
  tags: string[];
  version?: string;
  author?: string;
  category?: SkillCategory;
} {
  const result = {
    name: "",
    description: "",
    tags: [] as string[],
    version: undefined as string | undefined,
    author: undefined as string | undefined,
    category: undefined as SkillCategory | undefined,
  };

  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return result;

  const fm = fmMatch[1];
  const lines = fm.split(/\r?\n/);

  for (const line of lines) {
    const kv = line.match(/^(\w[\w-]*)\s*:\s*(.+)$/);
    if (!kv) continue;
    const [, key, rawValue] = kv;
    const value = rawValue.trim().replace(/^["']|["']$/g, "");

    switch (key.toLowerCase()) {
      case "name":
        result.name = value;
        break;
      case "description":
        result.description = value;
        break;
      case "version":
        result.version = value;
        break;
      case "author":
        result.author = value;
        break;
      case "tags":
        // 支持行内数组 [a, b, c] 或 YAML 列表
        if (value.startsWith("[")) {
          result.tags = value
            .replace(/[\[\]]/g, "")
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
        }
        break;
      case "category": {
        const validCategories: SkillCategory[] = [
          "general", "office", "dev", "ai", "data",
          "management", "deploy", "design", "security", "meta",
        ];
        if (validCategories.includes(value as SkillCategory)) {
          result.category = value as SkillCategory;
        }
        break;
      }
    }
  }

  // 如果没有 tags，尝试解析 YAML 列表格式
  if (result.tags.length === 0) {
    const tagsMatch = fm.match(/tags\s*:\s*\r?\n((?:\s+-\s+.+\r?\n?)+)/);
    if (tagsMatch) {
      result.tags = tagsMatch[1]
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*-\s*/, "").trim())
        .filter(Boolean);
    }
  }

  return result;
}

/** GitHub URL 解析 */
export interface ParsedGitHubUrl {
  owner: string;
  repo: string;
  branch: string;
  directory: string;
}

export function parseGitHubUrl(url: string, defaultBranch = "main"): ParsedGitHubUrl | null {
  const patterns = [
    /^https?:\/\/github\.com\/([^\/]+)\/([^\/\s]+?)(?:\.git)?(?:\/tree\/([^\/\s]+)(?:\/(.+))?)?$/,
    /^git@github\.com:([^\/]+)\/([^\/\s]+?)(?:\.git)?$/,
  ];

  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match) {
      return {
        owner: match[1],
        repo: match[2],
        branch: match[3] ?? defaultBranch,
        directory: match[4] ?? "",
      };
    }
  }
  return null;
}

/** 验证是否为合法的 git-repo 源 URL */
export function isSupportedGitRepoSource(url: string): boolean {
  return /^https?:\/\/(github\.com|gitee\.com|gitlab\.com)\//.test(url);
}

/** 检测远端源频道 */
export type RemoteSourceChannel = "github" | "gitee" | "gitlab" | "git" | "remote-link";

export function detectRemoteSourceChannel(url: string): RemoteSourceChannel | null {
  if (/github\.com/.test(url)) return "github";
  if (/gitee\.com/.test(url)) return "gitee";
  if (/gitlab\.com/.test(url)) return "gitlab";
  if (/^https?:\/\/.+/.test(url)) return "remote-link";
  return null;
}

/** 从 GitHub 仓库扫描技能 */
export async function loadGitHubSkillRepo(
  repoUrl: string,
  options: {
    branch?: string;
    directory?: string;
    fetchRemoteContent: (url: string) => Promise<string>;
  }
): Promise<RegistrySkillLite[]> {
  const parsed = parseGitHubUrl(repoUrl, options.branch);
  if (!parsed) throw new Error("无效的 GitHub 仓库 URL");

  const skills: RegistrySkillLite[] = [];
  const basePath = parsed.directory
    ? `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${parsed.branch}/${parsed.directory}`
    : `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${parsed.branch}`;

  // 尝试拉取根目录 SKILL.md
  try {
    const content = await options.fetchRemoteContent(`${basePath}/SKILL.md`);
    if (content) {
      const fm = parseFrontmatter(content);
      skills.push({
        slug: fm.name || parsed.repo,
        name: fm.name || parsed.repo,
        description: fm.description || "",
        category: fm.category ?? "general",
        author: fm.author || parsed.owner,
        source_url: repoUrl,
        source_branch: parsed.branch,
        source_directory: parsed.directory,
        tags: fm.tags,
        version: fm.version ?? "1.0.0",
        content,
      });
    }
  } catch {
    // 根目录无 SKILL.md，尝试扫描 skills/ 子目录
  }

  // 尝试拉取 skills/ 目录索引
  try {
    const indexContent = await options.fetchRemoteContent(`${basePath}/skills/index.json`);
    if (indexContent) {
      const index = JSON.parse(indexContent);
      if (Array.isArray(index)) {
        for (const entry of index) {
          const skillPath = entry.path ?? entry.slug;
          if (!skillPath) continue;
          try {
            const skillContent = await options.fetchRemoteContent(
              `${basePath}/skills/${skillPath}/SKILL.md`
            );
            if (skillContent) {
              const fm = parseFrontmatter(skillContent);
              skills.push({
                slug: entry.slug ?? fm.name ?? skillPath,
                name: fm.name || entry.name || skillPath,
                description: fm.description || entry.description || "",
                category: fm.category ?? (entry.category as SkillCategory) ?? "general",
                author: fm.author || parsed.owner,
                source_url: repoUrl,
                source_branch: parsed.branch,
                source_directory: `skills/${skillPath}`,
                tags: fm.tags,
                version: fm.version ?? "1.0.0",
                content: skillContent,
                icon_url: entry.icon_url,
              });
            }
          } catch {
            // 跳过单个技能加载失败
          }
        }
      }
    }
  } catch {
    // 无 skills/index.json
  }

  return skills;
}
