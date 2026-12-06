# -*- coding: utf-8 -*-
"""
清理计划判据的隔离验证（开发者工具，不触碰任何真实项目）。

构造一棵覆盖各种边界情况的临时项目树，跑一遍 build_clean_plan，
把每项的分类结果打出来。改动判据后跑一次，能立刻看出有没有退化：

    python scripts/verify-clean-plan.py

期望结果：
    vite-app/dist          caution   Node 产物
    cargo-app/target       caution   Rust 产物
    py-app/__pycache__     safe      纯缓存
    py-app/dist            caution   Python 产物
    dirty-node/node_modules risky    依赖目录
    ext/out                caution   浏览器扩展产物
    git-app/dist           caution   git 未跟踪的产物
    cpp-app/build          SKIP      含手写 main.cpp
    git-app/build          SKIP      含被 git 跟踪的 keep.txt
"""
import io
import json
import os
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "resources", "agent-scanner"))
import agent_scanner as S  # noqa: E402


def write(path, text=""):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with io.open(path, "w", encoding="utf-8") as f:
        f.write(text)


def build_fixture():
    root = tempfile.mkdtemp(prefix="cleanplan-")

    vite = os.path.join(root, "vite-app")
    write(os.path.join(vite, "package.json"), '{"name":"vite-app"}')
    write(os.path.join(vite, "vite.config.ts"), "export default {}\n")
    write(os.path.join(vite, "dist", "index.html"), "<html></html>")
    write(os.path.join(vite, "dist", "assets", "a.js"), "console.log(1)")

    cargo = os.path.join(root, "cargo-app")
    write(os.path.join(cargo, "Cargo.toml"), "[package]\nname='x'\n")
    write(os.path.join(cargo, "target", "debug", "x.exe"), "binary")

    cpp = os.path.join(root, "cpp-app")
    write(os.path.join(cpp, "CMakeLists.txt"), "project(x)\n")
    write(os.path.join(cpp, "build", "main.cpp"), "int main(){}")

    py = os.path.join(root, "py-app")
    write(os.path.join(py, "pyproject.toml"), "[project]\nname='x'\n")
    write(os.path.join(py, "__pycache__", "m.cpython-311.pyc"), "x")
    write(os.path.join(py, "dist", "x-1.0.tar.gz"), "x")

    dep = os.path.join(root, "dirty-node")
    write(os.path.join(dep, "package.json"), '{"name":"d"}')
    write(os.path.join(dep, "node_modules", "lib", "index.js"), "x")

    g = os.path.join(root, "git-app")
    write(os.path.join(g, "package.json"), '{"name":"g"}')
    write(os.path.join(g, "build", "keep.txt"), "hand written")
    env = dict(os.environ)
    env.update({
        "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
        "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
    })
    for cmd in (["git", "init", "-q"], ["git", "add", "-A"], ["git", "commit", "-qm", "init"]):
        subprocess.run(cmd, cwd=g, env=env, capture_output=True)
    write(os.path.join(g, "dist", "app.js"), "bundled")
    # 把项目根目录的 mtime 改成 400 天前，模拟「只在文件内容里改了东西、顶层没增删」：
    # 这时单看根目录 mtime 会误判成陈旧项目，必须靠 git 最近提交时间纠正。
    old = time.time() - 400 * 86400
    os.utime(g, (old, old))

    ext = os.path.join(root, "ext")
    write(os.path.join(ext, "manifest.json"), '{"manifest_version":3}')
    write(os.path.join(ext, "out", "bundle.js"), "x")

    names = ("vite-app", "cargo-app", "cpp-app", "py-app", "dirty-node", "git-app", "ext")
    return root, [{"path": os.path.join(root, n), "name": n} for n in names]


def _run_scanner_cli(args, output_dir):
    """以子进程跑 CLI，用 AGENT_SCANNER_OUTPUT_DIR 把扫描结果目录指到临时目录。

    cmd_clean_temp 读的是 agent_projects.json，直接 import 调用会写到仓库里，
    所以范围过滤这块必须走真实 CLI。
    """
    env = dict(os.environ)
    env["AGENT_SCANNER_OUTPUT_DIR"] = output_dir
    script = os.path.join(ROOT, "resources", "agent-scanner", "agent_scanner.py")
    proc = subprocess.run(
        [sys.executable, script, *args],
        env=env, capture_output=True, encoding="utf-8", text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"CLI 退出码 {proc.returncode}: {proc.stderr.strip()[:400]}")
    return json.loads(proc.stdout)


def verify_only_scope(root, projects):
    """--only 范围过滤：只处理勾选的项目；不传 --only 仍是全量。"""
    out_dir = tempfile.mkdtemp(prefix="cleanplan-result-")
    try:
        with io.open(os.path.join(out_dir, "agent_projects.json"), "w", encoding="utf-8") as f:
            json.dump(projects, f, ensure_ascii=False)

        bad = []
        vite_root = os.path.join(root, "vite-app")

        one = _run_scanner_cli(["clean-temp", "--json", "--only", vite_root], out_dir)
        got = {os.path.relpath(t["projectPath"], root).replace("\\", "/") for t in one["targets"]}
        if got != {"vite-app"}:
            bad.append(f"--only vite-app 应只含 vite-app，实际 {sorted(got) or '空'}")

        two_paths = [os.path.join(root, "vite-app"), os.path.join(root, "py-app")]
        two = _run_scanner_cli(
            ["clean-temp", "--json", "--only", two_paths[0], "--only", two_paths[1]], out_dir)
        got2 = {os.path.relpath(t["projectPath"], root).replace("\\", "/") for t in two["targets"]}
        if got2 != {"vite-app", "py-app"}:
            bad.append(f"--only 两个项目应只含这两个，实际 {sorted(got2) or '空'}")

        full = _run_scanner_cli(["clean-temp", "--json"], out_dir)
        got3 = {os.path.relpath(t["projectPath"], root).replace("\\", "/") for t in full["targets"]}
        if not {"vite-app", "py-app", "cargo-app"}.issubset(got3):
            bad.append(f"不传 --only 应为全量，实际 {sorted(got3)}")

        miss = _run_scanner_cli(
            ["clean-temp", "--json", "--only", os.path.join(root, "not-in-result")], out_dir)
        if miss.get("error") != "no-scope-match":
            bad.append(f"勾选项目不在扫描结果里应报 no-scope-match，实际 {miss.get('error')}")

        # 尾部分隔符 / 大小写差异不应漏匹配（Windows 上用户路径常见）
        messy = os.path.join(root, "vite-app") + os.sep
        loose = _run_scanner_cli(["clean-temp", "--json", "--only", messy], out_dir)
        got4 = {os.path.relpath(t["projectPath"], root).replace("\\", "/") for t in loose["targets"]}
        if got4 != {"vite-app"}:
            bad.append(f"--only 带尾分隔符应仍匹配，实际 {sorted(got4) or '空'}")

        return bad
    finally:
        import shutil
        shutil.rmtree(out_dir, ignore_errors=True)


def verify_last_active(root, plan):
    """lastActive：所有目标都带时间戳；git 项目要用提交时间纠正过旧的根目录 mtime。"""
    bad = []
    missing = [t["path"] for t in plan["targets"] if not t.get("lastActive")]
    if missing:
        bad.append(f"目标缺少 lastActive：{missing[0]}")

    git_targets = [t for t in plan["targets"]
                   if os.path.normcase(os.path.abspath(t.get("projectPath") or ""))
                   == os.path.normcase(os.path.abspath(os.path.join(root, "git-app")))]
    if not git_targets:
        bad.append("git-app 没有清理目标，无法校验新鲜度")
    else:
        # fixture 把 git-app 根目录 mtime 改成了 400 天前，最近一次 commit 是刚才；
        # 拿到的 lastActive 必须是「近期」，否则说明只看了根目录 mtime。
        age_days = (time.time() - git_targets[0]["lastActive"]) / 86400
        if age_days > 1:
            bad.append(f"git 项目的 lastActive 应为近期，实际 {age_days:.0f} 天前"
                       "（说明没使用 commit 时间纠正根目录 mtime）")
    return bad


def main():
    root, projects = build_fixture()
    plan = S.build_clean_plan(projects)

    print("summary:", json.dumps(plan["summary"], ensure_ascii=False))
    print()
    for t in plan["targets"]:
        rel = os.path.relpath(t["path"], root)
        print(f"  TARGET  {t['level']:<8}{rel:<28}{t['reason'][:52]}")
    print()
    for s in plan["skipped"]:
        rel = os.path.relpath(s["path"], root)
        print(f"  SKIP    {s['reason']:<8}{rel:<28}{s.get('reasonText', '')[:48]}")

    level_of = {os.path.relpath(t["path"], root).replace("\\", "/"): t["level"] for t in plan["targets"]}
    skip_of = {os.path.relpath(s["path"], root).replace("\\", "/"): s["reason"] for s in plan["skipped"]}
    expected_level = {
        "vite-app/dist": "caution",
        "cargo-app/target": "caution",
        "py-app/dist": "caution",
        "py-app/__pycache__": "safe",
        "dirty-node/node_modules": "risky",
        "ext/out": "caution",
        "git-app/dist": "caution",
    }
    expected_skip = {"cpp-app/build": "source", "git-app/build": "tracked"}

    bad = []
    for path, lv in expected_level.items():
        if level_of.get(path) != lv:
            bad.append(f"{path} 期望 {lv}，实际 {level_of.get(path) or '未列出'}")
    for path, reason in expected_skip.items():
        if skip_of.get(path) != reason:
            bad.append(f"{path} 期望 skip:{reason}，实际 {skip_of.get(path) or '未跳过'}")

    bad.extend(verify_only_scope(root, projects))
    bad.extend(verify_last_active(root, plan))

    if bad:
        print("\n[FAIL] 判据与预期不符：")
        for line in bad:
            print("  -", line)
        return 1
    print("\n[OK] 9 种目录判据场景 + 5 项 --only 范围过滤 + 3 项新鲜度 全部符合预期")
    return 0


if __name__ == "__main__":
    sys.exit(main())
