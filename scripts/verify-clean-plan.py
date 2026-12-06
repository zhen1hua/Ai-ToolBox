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

    ext = os.path.join(root, "ext")
    write(os.path.join(ext, "manifest.json"), '{"manifest_version":3}')
    write(os.path.join(ext, "out", "bundle.js"), "x")

    names = ("vite-app", "cargo-app", "cpp-app", "py-app", "dirty-node", "git-app", "ext")
    return root, [{"path": os.path.join(root, n), "name": n} for n in names]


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

    if bad:
        print("\n[FAIL] 判据与预期不符：")
        for line in bad:
            print("  -", line)
        return 1
    print("\n[OK] 9 种边界场景全部符合预期")
    return 0


if __name__ == "__main__":
    sys.exit(main())
