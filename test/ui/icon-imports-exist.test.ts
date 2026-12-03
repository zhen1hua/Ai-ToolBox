import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 图标名必须真实存在。
 *
 * vitest 不做打包，坏 import（如 `SettingsAdjust` 这类不存在的图标名）
 * 能逃过全部单测，只在 `yarn build` 时才炸。
 * 这个检查把「打包期才发现」提前到「提交前」。
 */
function collectFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'node_modules') continue;
      collectFiles(full, out);
    } else if (/\.(vue|ts)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function exportedIconNames(): Set<string> {
  const indexPath = 'node_modules/@vicons/tabler/es/index.js';
  const src = readFileSync(indexPath, 'utf-8');
  const names = new Set<string>();
  const re = /export\s*\{\s*default as (\w+)\s*\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    names.add(m[1]);
  }
  return names;
}

describe('图标导入检查', () => {
  it('@vicons/tabler 至少导出了一批图标（防止检查器本身失效）', () => {
    expect(exportedIconNames().size).toBeGreaterThan(100);
  });

  it('源码里导入的图标名都真实存在', () => {
    const exported = exportedIconNames();
    const importRe = /import\s*\{([^}]+)\}\s*from\s*['"](@vicons\/tabler[^'"]*)['"]/gs;

    const problems: string[] = [];
    let checked = 0;

    for (const file of collectFiles('src')) {
      const src = readFileSync(file, 'utf-8');
      for (const m of src.matchAll(importRe)) {
        const names = m[1].split(',').map(n => n.trim()).filter(Boolean);
        for (const name of names) {
          if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
          checked += 1;
          if (!exported.has(name)) {
            const line = src.slice(0, m.index).split('\n').length;
            problems.push(`${relative('.', file)}:${line} 导入了不存在的图标 ${name}`);
          }
        }
      }
    }

    expect(checked, '没有检查到任何图标导入，检查器可能失效').toBeGreaterThan(50);
    expect(problems, `以下图标导入无效，只在打包时才会报错：\n${problems.join('\n')}`).toEqual([]);
  });
});
