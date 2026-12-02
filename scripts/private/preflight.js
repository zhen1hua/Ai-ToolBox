/**
 * 启动前体检
 * ------------------------------------------------------------------
 * 在真正拉起 dev-server 之前，把历史上导致「启动不了 / 白屏」的根因
 * 全部查一遍，任何一项失败都以非零码退出，并把精确定位写到错误文件。
 *
 * 两种模式：
 *   - 快速模式（默认，start-dev.bat 启动链路调用）：只跑 1、2、5。
 *     这几项才真正影响「能否启动 / 会不会白屏」：
 *       package.json 损坏 -> Vite 加载不了；
 *       Vue 模板/SCSS 编译错 -> 运行时白屏；
 *       残留进程占端口 -> 假死。
 *     vue-tsc（实测 24 秒）和主进程 tsc 不在启动路径上——
 *     Vite 是转译不做类型检查，类型错误不会阻止启动；真正的主进程编译
 *     由 dev-server 启动时执行，失败它自己会拒绝起 Electron。
 *   - 全量模式（--full，手动/CI 跑）：额外跑 3、4，用于提交前体检。
 *
 * 用法：
 *   node scripts/private/preflight.js [--full] [--error-file <path>] [--no-clean]
 *
 * 退出码：
 *   0  全部通过，可以启动
 *   1  存在错误，错误明细写入 --error-file 指定文件
 *
 * 检查项：
 *   1. package.json 是否为合法 JSON（曾被写空导致 Vite 起不来）
 *   2. 全部 .vue 模板能否编译（曾因嵌套 #footer 抛 Codegen node missing）
 *   3. 主进程 TypeScript 编译（仅 --full；dev-server 启动时会真编译）
 *   4. 渲染层类型检查 vue-tsc（仅 --full；不影响启动，故移出启动路径）
 *   5. 启动前清理本项目的残留进程（占着端口却不起窗口的假死元凶）
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const projectRoot = path.join(__dirname, '..', '..');
const errors = [];
const warnings = [];

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
const errorFile = arg('--error-file', null);
const doClean = process.argv.indexOf('--no-clean') === -1;
const fullCheck = process.argv.indexOf('--full') !== -1;

function nodeEnv() {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function addErrors(lines) {
  for (const line of lines) errors.push('  ' + line.trim());
}

function fail(label, detailLines) {
  console.log(' [FAIL]');
  console.log('[preflight]   ' + label + ' 发现 ' + detailLines.length + ' 处问题：');
  addErrors(detailLines);
}

function ok() { console.log(' [OK]'); }

// ── 1. package.json ──────────────────────────────────────────────────────
function checkPackageJson() {
  process.stdout.write('[preflight] ' + (fullCheck ? '1/5' : '1/3') + ' 检查 package.json ... ');
  const p = path.join(projectRoot, 'package.json');
  try {
    const text = fs.readFileSync(p, 'utf8');
    JSON.parse(text);
    if (text.trim().length === 0) throw new Error('文件为空');
    ok();
  } catch (e) {
    fail('package.json', [p + ': ' + e.message + '（JSON 损坏会让 Vite 无法加载配置）']);
  }
}

// ── 2. Vue 模板编译 ──────────────────────────────────────────────────────
function checkVueTemplates() {
  const dir = path.join(projectRoot, 'src', 'renderer');
  const files = [];
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.vue')) files.push(full);
    }
  })(dir);

  process.stdout.write('[preflight] ' + (fullCheck ? '2/5' : '2/3') + ' 编译 Vue 模板与 SCSS（' + files.length + ' 个） ... ');

  let compiler;
  try {
    compiler = require('@vue/compiler-sfc');
  } catch (e) {
    fail('Vue 模板编译', ['无法加载 @vue/compiler-sfc: ' + e.message]);
    return;
  }

  const problems = [];
  for (const f of files) {
    const rel = path.relative(projectRoot, f).replace(/\\/g, '/');
    let src;
    try { src = fs.readFileSync(f, 'utf8'); } catch (e) { problems.push(rel + ': 读取失败 ' + e.message); continue; }
    let descriptor, parseErrors;
    try {
      const parsed = compiler.parse(src, { filename: f });
      descriptor = parsed.descriptor;
      parseErrors = parsed.errors || [];
    } catch (e) {
      problems.push(rel + ': SFC 解析异常 ' + e.message);
      continue;
    }
    for (const pe of parseErrors) problems.push(rel + ': ' + (pe.message || String(pe)));
    if (!descriptor || !descriptor.template) continue;
    try {
      const res = compiler.compileTemplate({
        source: descriptor.template.content,
        filename: f,
        id: 'preflight',
      });
      for (const te of (res.errors || [])) {
        const msg = typeof te === 'string' ? te : (te.message || String(te));
        const loc = te && te.loc ? ':' + te.loc.start.line + ':' + (te.loc.start.column + 1) : '';
        problems.push(rel + loc + ': ' + msg);
      }
    } catch (e) {
      problems.push(rel + ': 模板编译异常 ' + e.message);
    }
    // 顺带编译 <style lang=scss>，防止 SCSS 语法错导致 Vite 运行时白屏
    if (descriptor && descriptor.styles) {
      for (const st of descriptor.styles) {
        if (!/scss|sass/i.test(st.lang || '')) continue;
        try {
          require('sass').compileString(st.content);
        } catch (e) {
          const loc = e.span ? ':' + e.span.start.line : '';
          problems.push(rel + loc + ': SCSS 编译错误 ' + String(e.message || e).split('\n')[0]);
        }
      }
    }
  }

  if (problems.length) fail('Vue 模板/SCSS 编译', problems);
  else ok();
}

// ── 通用：跑一个 node 检查命令 ──────────────────────────────────────────
function runNodeCheck(scriptRel, args, label) {
  const script = path.join(projectRoot, scriptRel);
  const res = spawnSync(process.execPath, [script, ...args], {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 12 * 1024 * 1024,
    env: nodeEnv(),
  });
  if (res.error) return { code: -1, lines: ['命令执行失败: ' + res.error.message] };
  if (res.status === 0) return { code: 0, lines: [] };
  const combined = ((res.stdout || '') + '\n' + (res.stderr || ''));
  const lines = combined.split(/\r?\n/).filter(l =>
    /error TS\d+:/.test(l) || /\(\d+,\d+\): error/.test(l) || l.trim().startsWith('error')
  ).filter(Boolean);
  return { code: res.status || -1, lines: lines.length ? lines : combined.split(/\r?\n/).filter(Boolean).slice(-20) };
}

// ── 3. 主进程 tsc ────────────────────────────────────────────────────────
function checkMainTsc() {
  process.stdout.write('[preflight] 3/5 检查主进程 TypeScript ... ');
  const r = runNodeCheck('node_modules/typescript/bin/tsc', ['-p', 'src/main/tsconfig.json', '--noEmit'], 'main tsc');
  if (r.code !== 0) fail('主进程 TypeScript', r.lines);
  else ok();
}

// ── 4. 渲染层 vue-tsc ────────────────────────────────────────────────────
function checkRendererTypes() {
  process.stdout.write('[preflight] 4/5 检查渲染层类型（vue-tsc） ... ');
  const r = runNodeCheck('node_modules/vue-tsc/bin/vue-tsc.js', ['--noEmit', '-p', 'tsconfig.json'], 'vue-tsc');
  if (r.code !== 0) fail('渲染层类型', r.lines);
  else ok();
}

// ── 5. 清理残留进程 ──────────────────────────────────────────────────────
// 只清理明确属于本项目 dev 的进程：yarn CLI / dev-server.js / Electron 主进程。
// 绝不触碰 WorkBuddy、Loomy 或其它应用的进程。
function cleanStaleProcesses() {
  process.stdout.write('[preflight] ' + (fullCheck ? '5/5' : '3/3') + ' 清理本项目残留进程 ... ');
  if (!doClean) { console.log(' [SKIP]'); return; }

  const psScript = [
    '$proj = ' + JSON.stringify(projectRoot) + ';',
    '$needle1 = $proj + "\\\\.yarn\\\\releases\\\\yarn-";',
    '$needle2 = $proj + "\\\\scripts\\\\dev-server.js";',
    '$needle3 = $proj + "\\\\build\\\\main\\\\main.js";',
    '$procs = Get-CimInstance Win32_Process | Where-Object {',
    '  $cl = $_.CommandLine;',
    '  if (-not $cl) { return $false }',
    '  ($cl -like "*" + $needle1 + "*") -or',
    '  ($cl -like "*" + $needle2 + "*") -or',
    '  ($cl -like "*" + $needle3 + "*")',
    '};',
    '$n = 0;',
    'foreach ($p in $procs) {',
    '  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $n++ } catch {}',
    '}',
    'Write-Output $n',
  ].join('\n');

  const res = spawnSync('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psScript],
    { cwd: projectRoot, encoding: 'utf8', timeout: 30000, env: nodeEnv() });

  if (res.error || res.status !== 0) {
    console.log(' [WARN]');
    warnings.push('残留进程清理未执行成功，启动时若端口被占用会自动换端口。');
    return;
  }
  const n = parseInt((res.stdout || '').trim(), 10) || 0;
  console.log(n > 0 ? ('已清理 ' + n + ' 个') : ' [OK]');
}

// ── 主流程 ───────────────────────────────────────────────────────────────
function main() {
  console.log('[preflight] 启动前体检开始（' + (fullCheck ? '全量模式' : '快速模式') + '）...');
  checkPackageJson();
  checkVueTemplates();
  if (fullCheck) {
    // 全量模式才跑类型检查：vue-tsc 实测约 24 秒、主进程 tsc 约 3 秒，
    // 二者对「能否启动」没有影响，故不放进 start-dev.bat 的启动链路。
    checkMainTsc();
    checkRendererTypes();
  }
  cleanStaleProcesses();

  if (errors.length) {
    const report = [
      '小马过河Ai-ToolBox 启动前体检未通过，已阻止启动。',
      '请在修复下列错误后重新启动（双击 start-dev.bat）。',
      '',
      ...errors,
      '',
      '提示：错误同时保存在 .preflight-error.txt。',
    ].join('\r\n');
    if (errorFile) {
      try { fs.writeFileSync(errorFile, report, 'utf8'); } catch (e) { /* 忽略 */ }
    }
    console.log('\n[preflight] ✗ 体检失败，共 ' + errors.length + ' 处错误：');
    for (const e of errors) console.log(e);
    process.exit(1);
  }

  for (const w of warnings) console.log('[preflight] 警告: ' + w);
  console.log('[preflight] ✓ 全部通过，可以启动。');
  process.exit(0);
}

main();
