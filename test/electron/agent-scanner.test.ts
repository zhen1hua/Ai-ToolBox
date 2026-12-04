// @vitest-environment node

/**
 * 回归：项目扫描器的两条不变式。
 *
 * ① 根目录本身也是候选项目。default_roots() 把「每个盘的一级子目录」直接当 root，
 *    旧实现只检测 root 的子目录，于是 D:\某项目 这种放在盘根下的项目永远扫不到
 *    （用户实测：迁移后的项目在列表里消失，只有 Everything 引擎才碰巧能命中）。
 * ② 占用统计必须完整。旧实现数到 3 万个文件就 return，node_modules 稍大的项目
 *    全被压到 2G 以下（实测 2.81G / 79,588 文件只报 1.x G）。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

const repoRoot = process.cwd();
const scriptPath = path.join(repoRoot, 'resources', 'agent-scanner', 'agent_scanner.py');
const source = fs.readFileSync(scriptPath, 'utf8');

function findPython(): string | null {
  for (const bin of ['python', 'py', 'python3']) {
    const result = spawnSync(bin, ['--version'], { encoding: 'utf8' });
    const text = `${result.stdout ?? ''}${result.stderr ?? ''}`;
    if (result.status === 0 && /Python 3/.test(text)) return bin;
  }
  return null;
}

describe('agent-scanner 源码契约', () => {
  it('完整统计：默认上限是防跑飞的百万级，不是 3 万', () => {
    const cap = Number(/SIZE_WALK_SAFETY_CAP\s*=\s*([0-9_]+)/.exec(source)?.[1]?.replace(/_/g, ''));
    expect(cap).toBeGreaterThanOrEqual(1_000_000);
    expect(source).toContain('def dir_size_ex(');
    expect(source).toContain('return total, count, False');
    // 旧写法（数到上限直接返回字节数）不能复活
    expect(source).not.toMatch(/def dir_size\(path, max_entries=30000\)/);
  });

  it('根目录自身参与识别，且盘根/用户目录被排除', () => {
    expect(source).toContain('def _is_scan_container(');
    expect(source).toMatch(/if depth == 0 and not _is_scan_container\(root\):/);
    expect(source).toMatch(/hits = detect_markers\(root\)/);
  });

  it('扫描结果带 git origin 与包名（供搬家后认亲）', () => {
    expect(source).toContain('def read_project_identity(');
    expect(source).toContain('"git_origin": git_origin');
    expect(source).toContain('"package_name": package_name');
  });
});

const python = findPython();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-scanner-root-'));
const projectPath = path.join(tmp, 'proj-alpha');
const outputDir = path.join(tmp, 'out');

afterAll(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不影响结论 */
  }
});

describe.skipIf(!python)('agent-scanner 行为（需要本机 Python 3）', () => {
  it(
    '直接作为 --roots 的项目也必须被扫出来，并带身份字段',
    () => {
      fs.mkdirSync(path.join(projectPath, '.workbuddy'), { recursive: true });
      fs.mkdirSync(path.join(projectPath, '.git'), { recursive: true });
      fs.writeFileSync(path.join(projectPath, 'package.json'), JSON.stringify({ name: 'alpha-pkg' }));
      fs.writeFileSync(
        path.join(projectPath, '.git', 'config'),
        '[remote "origin"]\n\turl = https://github.com/acme/alpha.git\n'
      );
      fs.mkdirSync(outputDir, { recursive: true });
      const fakeHome = path.join(tmp, 'home');
      fs.mkdirSync(fakeHome, { recursive: true });

      const result = spawnSync(
        python!,
        [
          scriptPath,
          'scan',
          '--engine',
          'walk',
          '--roots',
          projectPath,
          '--max-depth',
          '0',
          '--no-size'
        ],
        {
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            AGENT_SCANNER_OUTPUT_DIR: outputDir
          }
        }
      );
      expect(result.status, result.stderr).toBe(0);

      const items = JSON.parse(
        fs.readFileSync(path.join(outputDir, 'agent_projects.json'), 'utf8')
      ) as { path: string; package_name?: string; git_origin?: string; tools: string[] }[];
      const hit = items.find((item) => item.path.toLowerCase() === projectPath.toLowerCase());
      expect(hit, '--roots 指向的项目本身没被发现').toBeTruthy();
      expect(hit!.package_name).toBe('alpha-pkg');
      expect(hit!.git_origin).toContain('acme/alpha');
      expect(hit!.tools).toContain('WorkBuddy');
    },
    30_000
  );
});
