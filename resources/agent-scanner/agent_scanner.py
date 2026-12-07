# -*- coding: utf-8 -*-
"""
agent-scanner —— AI 编码工具开发过的项目识别与管理工作台(独立软件)
=====================================================================
发现本机所有盘符上由各类 AI 编码助手 / Agent 工具开发过的项目，
提供管理功能：一键扫描、清空空项目、直达项目文件夹、清理临时文件、AI 生成简介。

发现引擎：Everything(es.exe) NTFS 索引秒级全盘检索(缺省)，可回退 os.walk。
占用统计：disk-usage(Rust, 簇对齐+硬链接去重)，可回退 Python 递归。
内容签名：fingerprint(JSONL/SQLite/cwd 反推/会话去重)，--fingerprint 默认关闭。

用法:
  python agent_scanner.py scan                     # 发现+大小统计(默认)
  python agent_scanner.py scan --fingerprint       # 追加内容签名层
  python agent_scanner.py scan --engine walk       # 用 os.walk 发现
  python agent_scanner.py list                     # 打印上次扫描结果
  python agent_scanner.py report                   # 重新生成 json/csv/md
  python agent_scanner.py clear-empty              # 清空空项目(dry-run 默认)
  python agent_scanner.py clear-empty --yes        # 实际删除
  python agent_scanner.py open <path|name>         # 在资源管理器中打开项目
  python agent_scanner.py clean-temp               # 扫描项目临时文件(dry-run)
  python agent_scanner.py clean-temp --only <路径>  # 只处理指定项目(可重复)
  python agent_scanner.py clean-temp --yes         # 实际清理
  python agent_scanner.py intro <path|name>        # AI 生成项目简介

输出: agent_projects.json / .csv / .md(位于本脚本同目录)
"""
import os
import sys
import re
import json
import csv
import time
import stat
import glob
import shutil
import subprocess
import argparse
from datetime import datetime

# 随包分发的 Python embeddable 使用 ._pth 隔离模式，不会像普通解释器那样
# 自动把「脚本所在目录」放进 sys.path；显式补上，保证同目录的 fingerprint.py
# 在随包运行时下也能被导入（普通 Python 下这段是安全的空操作）。
_HERE_FOR_IMPORT = os.path.dirname(os.path.abspath(__file__))
if _HERE_FOR_IMPORT not in sys.path:
    sys.path.insert(0, _HERE_FOR_IMPORT)

try:
    from .fingerprint import (
        fingerprint_project, summarize_fingerprint, DSH_TOOL,
        resolve_dsh_home, read_dsh_workspaces, dsh_fingerprint,
        CODEBUDDY_TOOL, LINGMA_TOOL, CLAUDE_CODE_TOOL, GLOBAL_SOURCE_TOOLS,
        KIRO_TOOL, KIMI_CODE_TOOL, GROK_TOOL, COPILOT_CLI_TOOL,
        GOOSE_TOOL, OPENCODE_TOOL, JOYCODE_TOOL, OPENHANDS_TOOL,
        codebuddy_project_paths, lingma_project_paths,
        claude_code_project_paths, _jsonl_cwd_project_paths,
        _sqlite_cwd_project_paths,
        joycode_project_paths, qoder_session_project_paths,
        openhands_project_paths,
        global_source_fingerprint,
    )
except ImportError:
    from fingerprint import (
        fingerprint_project, summarize_fingerprint, DSH_TOOL,
        resolve_dsh_home, read_dsh_workspaces, dsh_fingerprint,
        CODEBUDDY_TOOL, LINGMA_TOOL, CLAUDE_CODE_TOOL, GLOBAL_SOURCE_TOOLS,
        KIRO_TOOL, KIMI_CODE_TOOL, GROK_TOOL, COPILOT_CLI_TOOL,
        GOOSE_TOOL, OPENCODE_TOOL, JOYCODE_TOOL, OPENHANDS_TOOL,
        codebuddy_project_paths, lingma_project_paths,
        claude_code_project_paths, _jsonl_cwd_project_paths,
        _sqlite_cwd_project_paths,
        joycode_project_paths, qoder_session_project_paths,
        openhands_project_paths,
        global_source_fingerprint,
    )

HERE = os.path.dirname(os.path.abspath(__file__))
# 可执行文件路径(默认相对本脚本，可用环境变量覆盖)
# es.exe 查询客户端随 agent-scanner/bin/ 分发；打包后由宿主(PromptHub)经
# AGENT_SCANNER_ES 注入绝对路径，此默认值用于开发环境直跑脚本。
ES_EXE = os.environ.get("AGENT_SCANNER_ES", os.path.join(HERE, "bin", "es.exe"))
DISK_USAGE_EXE = os.environ.get(
    "AGENT_SCANNER_DISKUSAGE",
    os.path.join(HERE, "..", "disk-usage", "target", "release", "disk-usage.exe"),
)
# 内嵌托管 Everything(方案 A)：随包分发的便携 everything.exe，用于目标机器
# 没装 Everything 服务时，由 scanner 自行拉起一个「命名实例」做 NTFS 索引，
# 免装、免管理员、免 UAC。留空表示没有内嵌 Everything(开发环境可不给)。
EVERYTHING_EXE = os.environ.get(
    "AGENT_SCANNER_EVERYTHING",
    os.path.join(HERE, "..", "everything", "everything.exe"),
)
# 托管命名实例：用独立实例名隔离，避免与用户已装的 Everything(服务/桌面版)冲突。
EVERYTHING_INSTANCE = "PromptHubScan"
# 命名实例冷启动到能出查询结果的等待上限(秒)。本机实测非管理员便携实例
# 10~20s 内即可索引 NTFS 并返回结果；超时则放弃托管实例回退 os.walk。
EVERYTHING_STARTUP_TIMEOUT = 25
# 托管实例进程句柄：扫描期间保持存活，扫描结束 -exit 优雅关闭。
_EVERYTHING_PROC = None
# 当前 es 查询应附加的实例参数(空列表=连默认实例)。
ES_INSTANCE_ARGS = []
# 结果文件目录：默认脚本同目录；打包后由宿主(如 PromptHub)经 AGENT_SCANNER_OUTPUT_DIR
# 指向用户可写目录(如 userData)，避免安装目录(Program Files)不可写导致扫描结果落盘失败。
OUTPUT_DIR = os.environ.get("AGENT_SCANNER_OUTPUT_DIR") or HERE
try:
    os.makedirs(OUTPUT_DIR, exist_ok=True)
except OSError:
    # 目录不可用(如传入了无效路径)时回退脚本目录
    OUTPUT_DIR = HERE
RESULT_JSON = os.path.join(OUTPUT_DIR, "agent_projects.json")
RESULT_CSV = os.path.join(OUTPUT_DIR, "agent_projects.csv")
RESULT_MD = os.path.join(OUTPUT_DIR, "agent_projects_report.md")

# ---------------------------------------------------------------------------
# 1. 工具 -> 项目标志 映射
# ---------------------------------------------------------------------------
TOOL_MARKERS = {
    "Claude Code":        [(".claude", "dir")],
    "WorkBuddy":          [(".workbuddy", "dir")],
    "JoyCode":            [(".joycode", "dir")],
    # DeepSeek Harness 不在项目目录留标志，数据在 $DSH_HOME(~/.dsh)，
    # 由 collect_dsh_projects() 读 storages/workspace.json 识别。
    # 注意 ~/.deepseek 是另一款「DeepSeek TUI」，旧版误标成 Harness，已移除。
    "OpenClaw":           [(".openclaw", "dir")],
    "EasyClaw":           [(".easyclaw", "dir")],
    "Qoder CN / 通义灵码": [(".lingma", "dir")],
    "Cursor":             [(".cursor", "dir")],
    "Windsurf":           [(".windsurf", "dir")],
    "Continue":           [(".continue", "dir")],
    "Cline":              [(".clinerules", "any")],
    "Roo Code":           [(".roo", "dir")],
    "Codex":              [(".codex", "dir")],
    "Qwen Code":          [(".qwen", "dir")],
    "Gemini CLI":         [("GEMINI.md", "file"), (".gemini", "dir")],
    "GitHub Copilot":     [("copilot-instructions.md", "file")],
    "Marvis":             [(".marvis", "dir")],
    "Loomy":              [(".loomy", "dir")],
    # --- 本轮新增：主流工具的项目级标志 ---------------------------------
    # 依据：Ruler 官方 README「Supported AI Agents」32 款配置路径表
    #   (https://github.com/intellectronica/ruler) + cass connector 清单。
    # 只收「工具专属」的目录/文件；AGENTS.md / CLAUDE.md 等跨工具通用规则
    # 一律不作为标志，否则一个项目会被同时标成十几个工具。
    # 这些映射在本机没有对应数据，属「未经本机验证」，详见适配依据文档。
    "Aider":              [(".aider.conf.yml", "file"),
                           (".aider.chat.history.md", "file")],
    "OpenCode":           [(".opencode", "dir"), ("opencode.json", "file")],
    "Kiro":               [(".kiro", "dir")],
    "Trae AI":            [(".trae", "dir")],
    "Crush":              [(".crush.json", "file"), ("CRUSH.md", "file")],
    "Goose":              [(".goosehints", "file")],
    "Amazon Q CLI":       [(".amazonq", "dir")],
    "Kilo Code":          [(".kilocode", "dir")],
    "Zed":                [(".zed", "dir")],
    "Warp":               [("WARP.md", "file")],
    "Firebase Studio":    [(".idx", "dir")],
    "JetBrains AI":       [(".aiassistant", "dir")],
    "Antigravity":        [(".agent", "dir")],
    "Augment Code":       [(".augment", "dir")],
    "Junie":              [(".junie", "dir")],
    "Open Hands":         [(".openhands", "dir")],
    "Factory Droid":      [(".factory", "dir")],
    "Mistral Vibe":       [(".vibe", "dir")],
    "Firebender":         [("firebender.json", "file")],
    "Pi Coding Agent":    [(".pi", "dir")],
    # 本机实证：DeepSeek TUI 与 DeepSeek Harness 是两款不同产品，分开记。
    "DeepSeek TUI":       [(".deepseek", "dir")],
    # 本机实证：CodeBuddy 项目里通常**没有** .codebuddy 标志，真正生效的是
    # 下面的 ~/.codebuddy/projects 全局数据源；这里只作为有标志时的补充。
    "CodeBuddy":          [(".codebuddy", "dir")],
}
MARKER_TO_TOOL = {}
for _t, _ms in TOOL_MARKERS.items():
    for _n, _ in _ms:
        MARKER_TO_TOOL.setdefault(_n, _t)

# 不以 "." 开头的规则/说明文件名会被技能包、示例资料直接引用。只凭文件名
# 做全盘匹配时，本机实测 H:\workbuddy\skill\...\references\warp.md 命中 4 次，
# 把「参考资料目录」误判成 AI 项目。这类文件出现在资料型目录里一律不算标志
# （项目根下出现仍然算，不误伤真实项目）。
DOC_LIKE_MARKERS = {
    "WARP.md", "CRUSH.md", "GEMINI.md", "copilot-instructions.md",
}
NON_PROJECT_DIRS = {
    "references", "docs", "doc", "samples", "examples", "assets",
    "vendor", "third_party", "fixtures", "testdata", "templates",
}

# ---------------------------------------------------------------------------
# 2. 扫描时跳过的目录名(任何层级)与顶层绝对路径
# ---------------------------------------------------------------------------
SKIP_DIR_NAMES = {
    "AppData", "Application Data", "Local Settings", "Cookies", "Recent",
    "SendTo", "Templates", "NetHood", "PrintHood", "Searches", "Saved Games",
    "Favorites", "Contacts", "Links", "Music", "Videos", "3D Objects",
    "$RECYCLE.BIN", "System Volume Information", "Windows", "Recovery",
    "PerfLogs", "Documents and Settings", "ProgramData", "Config.Msi",
    "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv",
    ".idea", ".vscode", ".vs", "dist", "build", "target", ".nuxt", ".next",
    ".cache", ".gradle", ".m2", "site-packages", "obj", "out",
    "vendor", ".turbo", ".pytest_cache", ".mypy_cache", ".ruff_cache",
}
# 当前用户主目录：跳过项 / 工作区全部按登录用户动态计算，
# 换电脑、换用户名都不再依赖硬编码的 Administrator。
HOME = os.path.expanduser("~")
_HOME = HOME.lower()
SKIP_TOP_DIRS = {
    r"c:\windows", r"c:\program files", r"c:\program files (x86)",
    r"c:\programdata", r"c:\$recycle.bin", r"c:\recovery", r"c:\perflogs",
    r"c:\documents and settings", r"c:\users", r"c:\users\public",
    r"c:\users\default", r"c:\users\all users", r"c:\intel",
    r"d:\$recycle.bin", r"d:\system volume information",
    r"d:\program files", r"d:\program files (x86)", r"d:\programdata",
    r"f:\$recycle.bin", r"f:\system volume information",
    r"g:\$recycle.bin", r"g:\system volume information",
}
# 用户目录下的系统/工具目录不递归，避免 os.walk 回退时扫进无关数据。
for _sub in ("appdata", "application data", "my documents", "downloads",
             "desktop", "videos", "music", "pictures", "onedrive",
             ".claude", ".workbuddy", ".joycode", ".deepseek", ".dsh", ".openclaw",
             ".marvis", ".lingma", ".config", ".cursor", ".windsurf",
             ".continue", ".roo", ".codex", ".qwen", ".gemini",
             ".easyclaw", ".loomy",
             # 本轮新增工具的全局配置目录：不递归，避免 walk 回退时
             # 把会话正文/索引缓存当成项目标志扫进来。
             ".codebuddy", ".qoder-cn", ".roo-cline", ".kiro", ".trae",
             ".opencode", ".factory", ".vibe", ".pi", ".agent", ".augment",
             ".junie", ".idx", ".amazonq", ".kilocode", ".zed",
             ".openhands", ".aiassistant"):
    SKIP_TOP_DIRS.add(_HOME + "\\" + _sub)
# 工作区特殊目录(其子目录作为项目，由 SPECIAL_WORKSPACES 处理，es 不重复)
WORKSPACE_ROOTS = [
    os.path.join(_HOME, "workbuddy"),
    os.path.join(_HOME, ".marvis"),
    os.path.join(_HOME, "documents", "loomy workspace"),
]
SPECIAL_WORKSPACES = [
    (os.path.join(HOME, "WorkBuddy"), "WorkBuddy", True),
    (os.path.join(HOME, ".marvis", "workspace"), "Marvis", True),
    (os.path.join(HOME, "Documents", "Loomy Workspace"), "Loomy", True),
]
# 临时文件/构建产物目录名(clean-temp 清理目标)
# 注意：node_modules / .venv / venv 等"依赖目录"不在这里——它们单独归入 risky 级别
# （见 TEMP_KIND_LABELS），默认不勾选，只有用户显式确认后才会被清理。
# 理由：依赖重装慢、易受安全软件/文件占用影响，误删会让项目（尤其本应用自身）起不来。
TEMP_DIR_NAMES = ("dist", "build", "target", "__pycache__",
                  ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache",
                  ".turbo", ".nuxt", ".next", "coverage",
                  ".vite", ".parcel-cache")
# 注意：刻意不含 .idea / .vs 等 IDE 配置目录——删它们会丢失用户的 IDE 个人设置，
# 违反「清理后对项目本身不影响」。

# 两类临时目录区分对待，兼顾「清理彻底」与「100% 不误删源文件」：
#   ALWAYS_SAFE_TEMP_DIRS：纯依赖 / 包管理缓存 / 字节码缓存，内容 100% 可由锁文件或
#     编译器再生(package.json/lockfile、pyproject 等)，无论里面有什么都可直接删。
#     注意 node_modules 里普遍含 package.json/.sh/.py(node-gyp)，若做源码检查会几乎
#     全被误跳过、清理失效，故这类目录不做源码检查。
#   AMBIGUOUS_BUILD_DIRS：构建输出目录，名字有歧义——多数是产物，但 C/Go 等项目可能
#     把手写源码放进 build/、target/。这类目录先做「疑似手写源文件」检查，命中则跳过。
ALWAYS_SAFE_TEMP_DIRS = (
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache",
    ".cache", ".turbo", ".nuxt", ".next", ".vite", ".parcel-cache",
)
AMBIGUOUS_BUILD_DIRS = ("dist", "build", "target", "coverage", "out")

# 「疑似手写源文件」：编译型/框架源码后缀 + 工程清单文件。这些出现在构建输出目录里时，
# 极可能是开发者手写、不可再生的源码，命中即跳过删除。
SUSPICIOUS_SOURCE_EXTS = (
    ".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".hh",
    ".go", ".rs", ".java", ".kt", ".swift", ".rb", ".php",
    ".py", ".cs", ".scala", ".vue", ".svelte", ".astro",
)
SUSPICIOUS_SOURCE_NAMES = ("makefile", "cargo.toml", "go.mod", "pom.xml",
                           "build.gradle", "cmakelists.txt")


def _has_suspicious_source(path, max_entries=5000):
    """判断构建输出目录内是否含疑似手写源文件(不可再生)。

    构建产物目录正常只含 .js/.css/.map/.d.ts/.wasm 等再生文件；若出现 .c/.go/.py 等
    编译型源码或 Makefile/Cargo.toml 等清单，判为开发者手写源码，跳过删除以保安全。
    """
    count = 0
    for _root, _dirs, files in os.walk(path):
        for f in files:
            low = f.lower()
            if low in SUSPICIOUS_SOURCE_NAMES or low.endswith(SUSPICIOUS_SOURCE_EXTS):
                return True
            count += 1
            if count >= max_entries:
                return False
    return False


# ---------------------------------------------------------------------------
# 清理计划：分级判据 / 生态识别 / git 证据
#
# 核心原则：不靠目录名猜，靠「证据链」判断。
#   safe    纯缓存，删了自动重建（__pycache__ / .pytest_cache / .vite ...）
#   caution 构建产物，删了要重新构建（dist / build / target，且生态能对上）
#   risky   依赖目录，删了要重新安装（node_modules / .venv，默认不勾选）
# 判据叠加：生态清单确认归属 + git 说明「不在版本控制里」+ 无手写源码特征。
#     git 只跟踪源文件，产物天然不在索引里；反过来，目录里只要有被跟踪的文件，
#     它就是源码目录，绝不列入清理。这是比后缀检查硬得多的证据。
# ---------------------------------------------------------------------------
LEVEL_SAFE = "safe"
LEVEL_CAUTION = "caution"
LEVEL_RISKY = "risky"

# 目录名 -> (级别, 展示名)
TEMP_KIND_LABELS = {
    "__pycache__": (LEVEL_SAFE, "Python 字节码缓存"),
    ".pytest_cache": (LEVEL_SAFE, "pytest 缓存"),
    ".mypy_cache": (LEVEL_SAFE, "mypy 类型检查缓存"),
    ".ruff_cache": (LEVEL_SAFE, "ruff 缓存"),
    ".cache": (LEVEL_SAFE, "通用缓存目录"),
    ".turbo": (LEVEL_SAFE, "Turborepo 缓存"),
    ".vite": (LEVEL_SAFE, "Vite 依赖预构建缓存"),
    ".parcel-cache": (LEVEL_SAFE, "Parcel 缓存"),
    ".nuxt": (LEVEL_CAUTION, "Nuxt 构建产物"),
    ".next": (LEVEL_CAUTION, "Next.js 构建产物"),
    "coverage": (LEVEL_CAUTION, "测试覆盖率报告"),
    "dist": (LEVEL_CAUTION, "构建输出目录"),
    "build": (LEVEL_CAUTION, "构建输出目录"),
    "target": (LEVEL_CAUTION, "编译输出目录"),
    "out": (LEVEL_CAUTION, "构建输出目录"),
    "bin": (LEVEL_CAUTION, "编译输出目录"),
    "obj": (LEVEL_CAUTION, "编译中间产物"),
    "node_modules": (LEVEL_RISKY, "Node 依赖目录"),
    ".venv": (LEVEL_RISKY, "Python 虚拟环境"),
    "venv": (LEVEL_RISKY, "Python 虚拟环境"),
    ".tox": (LEVEL_RISKY, "tox 环境"),
    ".nox": (LEVEL_RISKY, "nox 环境"),
}

# 清单文件 -> 生态。按顺序匹配，先命中先用。
ECOSYSTEM_MARKERS = (
    ("Cargo.toml", "rust"),
    ("package.json", "node"),
    ("pyproject.toml", "python"),
    ("setup.py", "python"),
    ("requirements.txt", "python"),
    ("pom.xml", "maven"),
    ("build.gradle.kts", "gradle"),
    ("build.gradle", "gradle"),
    ("CMakeLists.txt", "cmake"),
    ("go.mod", "go"),
    ("manifest.json", "browserext"),
    ("*.csproj", "dotnet"),
    ("*.sln", "dotnet"),
)

# 生态 -> 这个生态里「哪些目录名算产物」+ 重建命令
ECOSYSTEM_BUILD_DIRS = {
    "rust": {"target": "cargo build"},
    "node": {"dist": "npm install && npm run build", "build": "npm install && npm run build",
             "out": "npm install && npm run build",
             ".next": "npm install && npm run build", ".nuxt": "npm install && npm run build"},
    "python": {"dist": "python -m build", "build": "python -m build"},
    "maven": {"target": "mvn package"},
    "gradle": {"build": "./gradlew build"},
    "cmake": {"build": "cmake -B build && cmake --build build"},
    "dotnet": {"bin": "dotnet build", "obj": "dotnet build"},
    "browserext": {"out": "重新打包扩展（zip/crx）", "dist": "重新打包扩展（zip/crx）"},
    "go": {},
}

ECOSYSTEM_LABELS = {
    "rust": "Rust (Cargo)", "node": "Node.js", "python": "Python",
    "maven": "Java (Maven)", "gradle": "Java/Kotlin (Gradle)",
    "cmake": "C/C++ (CMake)", "dotnet": ".NET", "go": "Go",
    "browserext": "浏览器扩展",
}

REBUILD_SAFE = "删了自动重建，无需操作"


def _is_reparse_point(path):
    """目录本身是不是 symlink / junction / 其它重解析点。

    删一个 junction 有可能牵连它指向的真实目录。node_modules 里用 mklink /J
    很常见，宁可跳过也不冒这个险。
    """
    try:
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode):
            return True
        if getattr(st, "st_reparse_tag", 0):
            return True
        attrs = getattr(st, "st_file_attributes", 0)
        # FILE_ATTRIBUTE_REPARSE_POINT = 0x400
        return bool(attrs & 0x400)
    except OSError:
        return False


def _git_run(root, args, timeout=10):
    """在 root 下执行 git，返回 (returncode, stdout)。git 缺失/超时一律当失败。"""
    kwargs = {}
    if hasattr(subprocess, "CREATE_NO_WINDOW"):
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
    try:
        r = subprocess.run(["git", "-C", root] + args, capture_output=True,
                           timeout=timeout, **kwargs)
        return r.returncode, r.stdout.decode("utf-8", "replace")
    except Exception:
        return -1, ""


def _git_top_level(project_root, cache):
    key = os.path.normcase(project_root)
    if key in cache:
        return cache[key]
    rc, out = _git_run(project_root, ["rev-parse", "--show-toplevel"])
    top = out.strip() if rc == 0 else ""
    # realpath 关键：Windows 上 TEMP/Program Files 常以 8.3 短名(ADMINI~1)出现，
    # git 返回的却是长名，不统一会导致 relpath 算出「../../..」并误判成非仓库。
    top = os.path.realpath(os.path.abspath(top)) if top else ""
    cache[key] = top
    return top


def _git_tracked_under(top, target_abs):
    """target_abs 目录内有没有被 git 跟踪的文件。返回 (has_tracked, file_count)。"""
    if not top:
        return False, 0
    try:
        rel = os.path.relpath(os.path.realpath(target_abs), top)
    except ValueError:
        return False, 0
    if rel.startswith(".."):
        return False, 0
    rel = rel.replace("\\", "/")
    rc, out = _git_run(top, ["ls-files", "-z", "--", rel])
    if rc != 0:
        return False, 0
    paths = [p for p in out.split("\0") if p.strip()]
    return len(paths) > 0, len(paths)


def _git_ignore_rule(top, target_abs):
    """target_abs 是否被 .gitignore 忽略；返回命中的规则文本（含来源文件与行号）。"""
    if not top:
        return ""
    try:
        rel = os.path.relpath(os.path.realpath(target_abs), top).replace("\\", "/")
    except ValueError:
        return ""
    if rel.startswith(".."):
        return ""
    rc, out = _git_run(top, ["check-ignore", "-v", "--", rel + "/"])
    if rc != 0 or not out.strip():
        # 目录规则可能只对内部文件生效，再试一次不带斜杠
        rc, out = _git_run(top, ["check-ignore", "-v", "--", rel])
    line = out.strip().splitlines()[0] if out.strip() else ""
    if not line:
        return ""
    # 格式：<source>:<linenum>:<pattern>\t<path>
    rule = line.split("\t")[0]
    return rule


def _detect_ecosystems(project_root):
    """看项目根有哪些清单文件，返回命中生态列表（按清单顺序）。"""
    hits = []
    try:
        names = os.listdir(project_root)
    except OSError:
        return hits
    lower = {n.lower(): n for n in names}
    for marker, eco in ECOSYSTEM_MARKERS:
        if eco in hits:
            continue
        if marker.startswith("*."):
            suffix = marker[1:].lower()
            if any(n.lower().endswith(suffix) for n in names):
                hits.append(eco)
        elif marker.lower() in lower:
            hits.append(eco)
    return hits


def _expand_workspace_globs(project_root, patterns):
    """把 workspaces 里的 glob 展开成实际目录（只支持 * 与 ** 的一层）。"""
    out = []
    for pat in patterns:
        pat = pat.replace("\\", "/").strip().strip("'\"")
        if not pat or pat.startswith("!"):
            continue
        try:
            hits = glob.glob(os.path.join(project_root, pat))
        except Exception:
            continue
        for h in hits:
            if os.path.isdir(h):
                out.append(os.path.abspath(h))
    return out


def _workspace_dirs(project_root):
    """读 monorepo 配置，返回子包目录。

    pnpm / yarn / lerna 的项目把产物放在 packages/*/dist、apps/*/node_modules，
    按原来的「只看项目根和下一层」会整片漏掉。
    """
    patterns = []
    # pnpm-workspace.yaml（不引入 yaml 依赖，按行解析 packages: 下的 - 列表）
    pw = os.path.join(project_root, "pnpm-workspace.yaml")
    if os.path.isfile(pw):
        try:
            in_packages = False
            with open(pw, "r", encoding="utf-8", errors="replace") as f:
                for raw in f:
                    line = raw.rstrip()
                    if re.match(r"^\s*packages\s*:", line):
                        in_packages = True
                        continue
                    if in_packages:
                        m = re.match(r"^\s*-\s*(.+?)\s*$", line)
                        if m:
                            patterns.append(m.group(1))
                        elif line.strip() and not line.lstrip().startswith("#"):
                            in_packages = False
        except OSError:
            pass
    # package.json 的 workspaces
    pj = os.path.join(project_root, "package.json")
    if os.path.isfile(pj):
        try:
            with open(pj, "r", encoding="utf-8", errors="replace") as f:
                data = json.load(f)
            ws = data.get("workspaces")
            if isinstance(ws, list):
                patterns.extend([str(x) for x in ws])
            elif isinstance(ws, dict) and isinstance(ws.get("packages"), list):
                patterns.extend([str(x) for x in ws["packages"]])
        except Exception:
            pass
    # lerna.json
    lj = os.path.join(project_root, "lerna.json")
    if os.path.isfile(lj):
        try:
            with open(lj, "r", encoding="utf-8", errors="replace") as f:
                data = json.load(f)
            if isinstance(data.get("packages"), list):
                patterns.extend([str(x) for x in data["packages"]])
        except Exception:
            pass
    return _expand_workspace_globs(project_root, patterns)


def _ecosystems_near(target_abs, project_root):
    """从目标目录的父目录向上探测清单文件，就近优先。

    只看项目根是不够的：monorepo 里的 packages/a 是独立项目，清单在
    packages/a/package.json 而不是根。按「离得近的先算」合并，才能认出
    「cf-watch/out 是 Node 产物」这种嵌套结构。
    """
    hits = []
    try:
        root = os.path.normcase(os.path.abspath(project_root))
    except Exception:
        return hits
    cur = os.path.dirname(os.path.abspath(target_abs))
    guard = 0
    while cur and guard < 8:
        for eco in _detect_ecosystems(cur):
            if eco not in hits:
                hits.append(eco)
        if os.path.normcase(cur) == root:
            break
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
        guard += 1
    return hits


def _project_display_name(p):
    for key in ("custom_name", "display_name", "name", "project_name"):
        v = p.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
    return os.path.basename(p.get("path", "")) or "未知项目"


def _classify_target(dirname, project_root, target_abs, ecosystems, git_cache):
    """判断一个候选目录能不能清，返回 dict（含 level/reason/rebuild）或 None（跳过）。

    返回 (target_dict_or_None, skip_dict_or_None)。
    """
    dl = dirname.lower()
    level, label = TEMP_KIND_LABELS.get(dl, (None, None))
    if level is None:
        return None, None

    # 依赖目录：不做 git 检查，直接归 risky（它们一定被 ignore，且删了要重装）
    if level == LEVEL_RISKY:
        rebuild = {
            "node_modules": "npm install（或 pnpm i / yarn）",
            ".venv": "python -m venv .venv && pip install -r requirements.txt",
            "venv": "python -m venv venv && pip install -r requirements.txt",
            ".tox": "tox --recreate", ".nox": "nox --recreate",
        }.get(dl, "重新安装依赖")
        return {
            "level": LEVEL_RISKY, "kind": dl, "label": label,
            "reason": "依赖目录，删后需要重新安装（耗时可能较久），默认不勾选",
            "rebuild": rebuild,
        }, None

    # 纯缓存：不看 git，直接可清
    if level == LEVEL_SAFE:
        return {
            "level": LEVEL_SAFE, "kind": dl, "label": label,
            "reason": "纯缓存/中间产物，删后下次运行或构建时自动重建",
            "rebuild": REBUILD_SAFE,
        }, None

    # ── 构建产物：名字有歧义，走证据链 ──────────────────────────────
    top = _git_top_level(project_root, git_cache)
    has_tracked, tracked_count = _git_tracked_under(top, target_abs)
    if has_tracked:
        return None, {
            "reason": "tracked",
            "reasonText": f"目录内有 {tracked_count} 个文件被 git 跟踪，是源码目录，已保护",
        }

    # 生态归属：这个目录名在当前项目里到底是不是产物
    owner = ""
    rebuild = "重新构建该项目"
    for eco in _ecosystems_near(target_abs, project_root) or ecosystems:
        dirs = ECOSYSTEM_BUILD_DIRS.get(eco, {})
        if dl in dirs:
            owner = eco
            rebuild = dirs[dl]
            break

    if not owner:
        # 生态对不上（例如纯 C++ 项目里没有 CMakeLists 的 build/），再用源码特征兜底
        if _has_suspicious_source(target_abs):
            return None, {
                "reason": "source",
                "reasonText": "目录内含疑似手写源码，无法确认是可再生产物，已保护",
            }
        return None, {
            "reason": "unknown",
            "reasonText": "无法确认该目录属于哪个构建系统，为安全起见不清理（可用 git 忽略规则确认）",
        }

    if _has_suspicious_source(target_abs):
        return None, {
            "reason": "source",
            "reasonText": "目录内含疑似手写源码，已保护",
        }

    rule = _git_ignore_rule(top, target_abs)
    eco_label = ECOSYSTEM_LABELS.get(owner, owner)
    if rule:
        reason = f"{eco_label} 的构建产物，已被 .gitignore 排除（{rule}）"
    elif top:
        reason = f"{eco_label} 的构建产物，不在版本控制中，删后重新构建即可"
    else:
        reason = f"{eco_label} 的构建产物（项目未使用 git），删后重新构建即可"

    return {
        "level": LEVEL_CAUTION, "kind": dl, "label": label,
        "reason": reason, "rebuild": rebuild, "ecosystem": owner,
    }, None


def _project_last_active(project_root, git_cache):
    """项目「最后一次动过」的时间（epoch 秒）。

    取 max(项目根目录 mtime, 最近一次 commit 时间)：
    - 根目录 mtime 只在顶层新增/删除/改名时变化，改文件内容不会动它，单靠它会低估新鲜度；
    - git 项目用 HEAD 提交时间补上这个盲区（`git log -1 --format=%ct`）。

    两个都拿不到时返回 0，界面按「时间未知」处理：不做新鲜度判断、照常默认勾选。
    宁可少清也不要误清——判不出新旧时按「可能还在用」对待。
    """
    ts = 0.0
    try:
        ts = os.stat(project_root).st_mtime
    except OSError:
        pass
    top = _git_top_level(project_root, git_cache)
    if top:
        rc, out = _git_run(top, ["log", "-1", "--format=%ct"])
        if rc == 0:
            try:
                ts = max(ts, float(out.strip() or 0))
            except ValueError:
                pass
    return int(ts)


def build_clean_plan(projects, max_targets=2000, workers=8):
    """构建清理计划。纯计算，不删除任何东西。

    返回结构（与宿主 IPC 约定，版本化便于以后扩展）：
      { version, summary{count,bytes,byLevel,skipped}, targets[], skipped[] }
    """
    protected_roots = _protected_project_roots()
    git_cache = {}
    targets = []
    skipped = []
    seen = set()

    for p in projects:
        root = p.get("path") or ""
        if not root or not os.path.isdir(root):
            continue
        display = _project_display_name(p)

        if _is_under(root, protected_roots):
            skipped.append({
                "path": root, "size": 0, "reason": "protected",
                "reasonText": "位于应用自身或宿主目录，整棵跳过",
                "project": display,
            })
            continue

        ecosystems = _detect_ecosystems(root)
        # 每个项目只算一次「最近活动」，同一项目的多个目标共用
        last_active = _project_last_active(root, git_cache)
        scan_roots = [root]
        try:
            scan_roots.extend(_workspace_dirs(root))
        except Exception:
            pass

        for sr in scan_roots:
            if len(targets) >= max_targets:
                break
            base_depth = sr.rstrip("\\/").count(os.sep)
            for dirpath, dirnames, _files in os.walk(sr):
                if len(targets) >= max_targets:
                    break
                depth = dirpath.rstrip("\\/").count(os.sep) - base_depth
                if depth > 1:
                    dirnames[:] = []
                    continue
                for d in list(dirnames):
                    dl = d.lower()
                    if dl not in TEMP_KIND_LABELS:
                        # 版本库与无关目录不深入
                        if dl in (".git", ".svn", ".hg"):
                            dirnames.remove(d)
                        continue
                    full = os.path.join(dirpath, d)
                    key = os.path.normcase(os.path.abspath(full))
                    if key in seen:
                        dirnames.remove(d)
                        continue
                    seen.add(key)

                    if _is_reparse_point(full):
                        skipped.append({
                            "path": full, "size": 0, "reason": "reparse",
                            "reasonText": "该目录是符号链接/联接点，删除可能影响其它位置，已跳过",
                            "project": display,
                        })
                        dirnames.remove(d)
                        continue

                    info, skip = _classify_target(dl, root, full, ecosystems, git_cache)
                    if info is None:
                        if skip:
                            skipped.append({**skip, "path": full, "size": 0, "project": display})
                        dirnames.remove(d)
                        continue

                    targets.append({
                        "path": full,
                        "size": 0,
                        "level": info["level"],
                        "kind": info["kind"],
                        "label": info["label"],
                        "reason": info["reason"],
                        "rebuild": info["rebuild"],
                        "ecosystem": info.get("ecosystem", ""),
                        "project": display,
                        "projectPath": root,
                        # 「最近活动」时间戳，界面据此决定是否默认勾选（老项目才放心清）
                        "lastActive": last_active,
                    })
                    # 目标目录自身不再深入，避免把内部同名目录重复计入
                    dirnames.remove(d)

    # 并行统计大小（IO 密集，8 线程足够；每个目录独立，无共享状态）
    if targets:
        try:
            from concurrent.futures import ThreadPoolExecutor
            def _size(t):
                try:
                    return dir_size(t["path"])
                except Exception:
                    return 0
            with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
                for t, s in zip(targets, pool.map(_size, targets)):
                    t["size"] = int(s)
        except Exception:
            for t in targets:
                try:
                    t["size"] = int(dir_size(t["path"]))
                except Exception:
                    t["size"] = 0

    targets.sort(key=lambda t: t["size"], reverse=True)

    by_level = {LEVEL_SAFE: 0, LEVEL_CAUTION: 0, LEVEL_RISKY: 0}
    for t in targets:
        by_level[t["level"]] = by_level.get(t["level"], 0) + 1

    safe_bytes = sum(t["size"] for t in targets)
    return {
        "version": 1,
        "summary": {
            "count": len(targets),
            "bytes": safe_bytes,
            "byLevel": by_level,
            "skipped": len(skipped),
            "maxTargetsReached": len(targets) >= max_targets,
        },
        "targets": targets,
        "skipped": skipped,
    }


def human_size(nbytes):
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if nbytes < 1024.0:
            return f"{nbytes:.2f} {unit}" if unit != "B" else f"{int(nbytes)} B"
        nbytes /= 1024.0
    return f"{nbytes:.2f} PB"


def fmt_time(ts):
    try:
        return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")
    except Exception:
        return "-"


# 完整统计的安全阀：只防「误把盘根当项目」这类跑飞，不参与常规统计。
# 一个真实项目极少超过 200 万个文件；旧实现用 3 万，node_modules 稍大就截断，
# 直接把几 G 的项目压到 2G 以下（用户实测 2.81G / 7.9 万文件只报 1.x G）。
SIZE_WALK_SAFETY_CAP = 2_000_000


def dir_size_ex(path, max_entries=SIZE_WALK_SAFETY_CAP):
    """完整统计目录占用：返回 (bytes, file_count, complete)。

    旧版数到 3 万个文件就 return，导致文件多、体积大的项目全部低报；
    现在默认走完整遍历，只有撞到 200 万文件的防跑飞上限才标 complete=False。

    硬链接去重：pnpm / yarn 的 node_modules 里同一份包会被多条路径硬链接到同一个
    inode，逐条累加会把 500MB 算成 2GB。用户按虚高的数字清理，清完发现没释放那么多，
    一次之后就再也不信「可清理 X GB」这个数了。这里维护 (st_dev, st_ino) 集合，
    nlink>1 的文件只计一次（gdu / disk-usage 都是这个口径）。
    """
    total = 0
    count = 0
    complete = True
    seen_links = set()
    try:
        for root, dirs, files in os.walk(path):
            dirs[:] = [d for d in dirs if not d.lower().startswith("ntuser")]
            for f in files:
                fp = os.path.join(root, f)
                try:
                    st = os.lstat(fp)
                    if stat.S_ISLNK(st.st_mode):
                        continue
                    # 硬链接去重：只有 nlink>1 才需要记账，普通文件不进集合（省内存）
                    if getattr(st, "st_nlink", 1) > 1:
                        key = (getattr(st, "st_dev", 0), getattr(st, "st_ino", 0))
                        if key in seen_links:
                            count += 1
                            continue
                        seen_links.add(key)
                    total += st.st_size
                    count += 1
                    if count >= max_entries:
                        return total, count, False
                except OSError:
                    continue
    except Exception:
        pass
    return total, count, complete


def dir_size(path, max_entries=SIZE_WALK_SAFETY_CAP):
    """只要字节数时的兼容包装（清理统计等场景）。"""
    return dir_size_ex(path, max_entries)[0]


def re_escape(s):
    return s.replace("\\", "\\\\").replace(".", "\\.").replace(
        "^", "\\^").replace("$", "\\$").replace("|", "\\|").replace(
        "(", "\\(").replace(")", "\\)").replace("[", "\\[").replace(
        "]", "\\]").replace("*", "\\*").replace("+", "\\+").replace(
        "?", "\\?").replace("{", "\\{").replace("}", "\\}").replace(
        "/", "\\/")


# ---------------------------------------------------------------------------
# 发现引擎：Everything(es.exe)
# ---------------------------------------------------------------------------
def es_query_dirs(marker):
    if not os.path.exists(ES_EXE):
        return []
    pattern = "^" + re_escape(marker) + "$"
    try:
        r = subprocess.run([ES_EXE, *ES_INSTANCE_ARGS, "-r", pattern],
                           capture_output=True, timeout=30)
    except Exception:
        return []
    raw = r.stdout
    text = None
    for enc in ("utf-8", "gbk"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = raw.decode("utf-8", "replace")
    out = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        norm = line.replace("/", "\\")
        if not norm.lower().endswith("\\" + marker.lower()):
            continue
        low = norm.lower()
        if any(s in low for s in (r"\$recycle.bin", r"\node_modules",
                                  r"\npm-cache", r"\appdata\local\temp",
                                  r"\program files", "\\windows")):
            continue
        out.append(norm)
    return out


def _es_service_alive(timeout=12, instance_args=None):
    """探测 Everything(默认实例或指定命名实例)是否可用。

    es.exe 本体秒回，但底层 Everything 索引没在跑时，任何查询都会
    干等到超时且无输出。健康预检用一个必然有结果的高频查询 + 短超时区分两种情况：
      - 索引可用：亚秒级返回非空结果 -> True
      - 不可用：等满 timeout 且无结果 -> False（上层立即回退 os.walk，
        而不是对几十个标志逐个 es_query_dirs 各等 30s，累计拖垮整个扫描）
    instance_args：如 ["-instance", "PromptHubScan"]，探测指定命名实例。
    """
    if not os.path.exists(ES_EXE):
        return False
    try:
        r = subprocess.run(
            [ES_EXE, *(instance_args or []), "-r", "explorer.exe", "-n", "1"],
            capture_output=True, timeout=timeout)
    except Exception:
        return False
    return bool(r.stdout.strip())


def _start_managed_everything():
    """启动内嵌托管的 Everything 命名实例(方案 A 核心)。

    目标机器没装 Everything 服务时，用随包便携 everything.exe 拉起一个独立
    命名实例(EVERYTHING_INSTANCE)，让它自己索引 NTFS。本机实测：非管理员、
    无系统服务也能在 10~20s 内建好索引并返回结果，全程免安装/免管理员/免 UAC。
    成功返回 True 并把实例参数写入 ES_INSTANCE_ARGS；失败返回 False。
    """
    global _EVERYTHING_PROC, ES_INSTANCE_ARGS
    if not os.path.exists(EVERYTHING_EXE):
        print(f"  [es] 未找到内嵌 Everything({EVERYTHING_EXE})，无法启动托管实例")
        return False
    print(f"  [es] 启动内嵌 Everything 托管实例 \"{EVERYTHING_INSTANCE}\"(免安装/免管理员)...")
    try:
        # -startup：后台运行不弹窗；-instance：独立命名实例，不干扰用户已装版本；
        # -no-app-data：便携模式，不写 %APPDATA%，随包即用。
        _EVERYTHING_PROC = subprocess.Popen(
            [EVERYTHING_EXE, "-instance", EVERYTHING_INSTANCE,
             "-startup", "-no-app-data"],
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception as e:
        print(f"  [es] 托管实例启动失败: {e}")
        _EVERYTHING_PROC = None
        return False
    instance_args = ["-instance", EVERYTHING_INSTANCE]
    deadline = time.time() + EVERYTHING_STARTUP_TIMEOUT
    while time.time() < deadline:
        if _es_service_alive(timeout=3, instance_args=instance_args):
            ES_INSTANCE_ARGS.clear()
            ES_INSTANCE_ARGS.extend(instance_args)
            print(f"  [es] 托管实例已就绪(索引可用)")
            return True
        time.sleep(1)
    print(f"  [es] 托管实例 {EVERYTHING_STARTUP_TIMEOUT}s 内未就绪，放弃(回退 os.walk)")
    _stop_managed_everything()
    return False


def _stop_managed_everything():
    """优雅关闭托管命名实例(仅当我们自己拉起的实例)。"""
    global _EVERYTHING_PROC
    if ES_INSTANCE_ARGS:
        try:
            subprocess.run([ES_EXE, *ES_INSTANCE_ARGS, "-exit"],
                           capture_output=True, timeout=5)
        except Exception:
            pass
    if _EVERYTHING_PROC is not None:
        try:
            _EVERYTHING_PROC.terminate()
        except Exception:
            pass
        _EVERYTHING_PROC = None
    if ES_INSTANCE_ARGS:
        print("  [es] 托管实例已关闭")


def ensure_es_ready():
    """确保 es 引擎可用，返回是否成功。

    三级策略：
      1. 系统已装 Everything(服务/桌面版在跑) -> 直连默认实例，零开销。
      2. 没有系统 Everything 但随包了内嵌版 -> 启动托管命名实例兜底。
      3. 两者都不可用 -> 返回 False，上层回退 os.walk。
    """
    # 1. 优先连系统默认实例(用户已装 Everything 时零额外开销)
    if _es_service_alive():
        ES_INSTANCE_ARGS.clear()
        print("  [es] 检测到系统 Everything，直连默认实例")
        return True
    # 2. 启动内嵌托管实例
    return _start_managed_everything()


def discover_with_es():
    print("  [es] 全盘检索 AI 工具标志目录(Everything NTFS 索引)...")
    t0 = time.time()

    # 三级就绪策略：系统 Everything -> 内嵌托管实例 -> 放弃回退 os.walk。
    if not ensure_es_ready():
        print("  [es] Everything 不可用(未安装，且内嵌实例无法启动——"
              "非管理员下 NTFS 索引需 Everything 服务在场)，跳过 es 引擎")
        print("  [es] 提示：安装并启动 Everything 可获得秒级全盘扫描")
        return []
    try:
        return _discover_with_es_inner(t0)
    finally:
        # 托管实例(仅当我们自己拉起时)在发现阶段结束即关闭，释放索引内存；
        # 系统 Everything 不受影响(ES_INSTANCE_ARGS 为空，_stop 直接返回)。
        _stop_managed_everything()


def _discover_with_es_inner(t0):
    agg = {}

    def _add(marker_dir, marker):
        parent = os.path.dirname(marker_dir)
        plow = parent.lower()
        if plow in SKIP_TOP_DIRS or plow in WORKSPACE_ROOTS:
            return
        if "\\appdata\\" in plow:
            return
        if parent.lower() == _HOME:
            return
        # 用户主目录下的隐藏配置目录(~/.workbuddy / ~/.codebuddy / ~/.claude ...)
        # 装的是插件市场、全局设置与会话，不是「AI 开发过的项目」。
        # 实测 codebuddy-plugins-official/plugins/plugin-finder 会被 .codebuddy
        # 标志命中，属于误报。
        if plow.startswith(_HOME + "\\"):
            first = plow[len(_HOME) + 1:].split("\\")[0]
            if first.startswith("."):
                return
        # 共享公共目录里的运行时组件(如 C:\Users\Public\Loomy\...\opencode)
        if "\\users\\public\\" in plow:
            return
        # 通用规则文档出现在参考资料目录（含任意层子目录）里只是被引用，
        # 不是项目标志。实测 references\design-systems\warp.md 这类嵌套路径
        # 只看直接父目录会漏掉，所以检查整条路径的每一段。
        if marker in DOC_LIKE_MARKERS:
            segs = [s for s in re.split(r"[\\/]", parent) if s]
            if any(s.lower() in NON_PROJECT_DIRS for s in segs):
                return
        tool = MARKER_TO_TOOL.get(marker, "Unknown")
        rec = agg.setdefault(plow, {"parent": parent, "tools": set(),
                                    "markers": set()})
        rec["tools"].add(tool)
        rec["markers"].add(marker)

    # 旧版只查以 "." 开头的目录标志，导致 GEMINI.md / copilot-instructions.md /
    # WARP.md / opencode.json 这类文件型标志在有 Everything 的主路径下从未生效
    #（只有 os.walk 回退分支会检查文件）。es_query_dirs 对目录和文件都返回
    # 完整路径，_add 统一取父目录，所以这里把两类标志一并查询。
    for marker in sorted({n for v in TOOL_MARKERS.values() for n, _ in v
                          if "/" not in n and "\\" not in n}):
        for d in es_query_dirs(marker):
            _add(d, marker)
    print(f"  [es] 检索到 {len(agg)} 个候选项目根，耗时 {time.time()-t0:.1f}s")
    found = []
    for rec in agg.values():
        found.append((rec["parent"], sorted(rec["tools"]),
                      ", ".join(sorted(rec["markers"]))))
    return found


# ---------------------------------------------------------------------------
# 发现引擎：os.walk(回退)
# ---------------------------------------------------------------------------
# os.walk 回退的总时间预算：没有 Everything 索引时避免无限遍历，
# 保证宿主 10 分钟 IPC 超时之前一定能拿到（可能不完整的）结果。
SCAN_STATE = {"deadline": None, "budget": 90}


def _is_scan_container(path):
    """盘根与用户主目录只是扫描容器，本身不能算项目（它们下面是整片目录树）。"""
    p = os.path.normcase(os.path.abspath(path)).rstrip("\\/")
    if re.fullmatch(r"[a-z]:", p):
        return True
    return p == _HOME.rstrip("\\/")


def scan_tree(root, found, depth, max_depth, all_marker_names):
    if depth > max_depth:
        return
    if SCAN_STATE["deadline"] is not None and time.time() > SCAN_STATE["deadline"]:
        return
    # 根目录本身也要参与识别。default_roots() 把「每个盘的一级子目录」直接当 root，
    # 旧实现只检测 root 的子目录，于是直接放在盘根下的项目（如 D:\某项目）
    # 永远扫不到，只有 Everything 引擎才碰巧能命中——这正是「迁移后项目消失」的根因。
    # 语义与 es 分支保持一致：命中即视为项目，不再向项目内部下钻。
    if depth == 0 and not _is_scan_container(root):
        hits = detect_markers(root)
        if hits:
            meta = build_project(root, [h[0] for h in hits],
                                 ", ".join(h[1] for h in hits))
            if meta:
                found.append(meta)
            return
    try:
        entries = os.listdir(root)
    except OSError:
        return
    for name in entries:
        if name in SKIP_DIR_NAMES or name in all_marker_names:
            continue
        full = os.path.join(root, name)
        try:
            if not os.path.isdir(full):
                continue
        except OSError:
            continue
        if full.lower() in SKIP_TOP_DIRS:
            continue
        hits = detect_markers(full)
        if hits:
            # 必须与 es 分支一致地生成项目 dict；原来这里 append 的是 tuple，
            # 后续 merged 用 m["path"] 取值会直接 TypeError，walk 引擎从来跑不通。
            meta = build_project(full, [h[0] for h in hits],
                                 ", ".join(h[1] for h in hits))
            if meta:
                found.append(meta)
        scan_tree(full, found, depth + 1, max_depth, all_marker_names)


def detect_markers(path):
    hits = []
    try:
        names = os.listdir(path)
    except OSError:
        return hits
    by_lower = {n.lower(): n for n in names}
    # 与 es 分支同一套判定：资料型目录（含任意层子目录）里的通用说明文档不算标志
    doc_only_dir = any(s.lower() in NON_PROJECT_DIRS
                       for s in re.split(r"[\\/]", path) if s)
    for tool, markers in TOOL_MARKERS.items():
        for name, mtype in markers:
            if mtype == "file" and name in DOC_LIKE_MARKERS and doc_only_dir:
                continue
            actual = by_lower.get(name.lower())
            if actual is None:
                continue
            full = os.path.join(path, actual)
            try:
                if mtype == "dir" and os.path.isdir(full):
                    hits.append((tool, name))
                elif mtype == "file" and os.path.isfile(full):
                    hits.append((tool, name))
                elif mtype == "any" and os.path.exists(full):
                    hits.append((tool, name))
            except OSError:
                continue
    gh = os.path.join(path, ".github", "copilot-instructions.md")
    if os.path.isfile(gh):
        hits.append(("GitHub Copilot", ".github/copilot-instructions.md"))
    return hits


# ---------------------------------------------------------------------------
# 统计：disk-usage(独立 Rust 工具)
# ---------------------------------------------------------------------------
def stat_with_diskusage(projects):
    if not os.path.exists(DISK_USAGE_EXE):
        print("  [disk-usage] 未找到, 回退 Python 递归", file=sys.stderr)
        return None
    roots = ",".join(p["path"] for p in projects)
    print(f"  [disk-usage] 批量统计 {len(projects)} 个项目(簇对齐+硬链接去重)...")
    try:
        r = subprocess.run([DISK_USAGE_EXE, "scan", "--roots", roots,
                            "--format", "json"], capture_output=True,
                           timeout=1800)
    except Exception as e:
        print(f"  [disk-usage] 调用失败: {e}", file=sys.stderr)
        return None
    try:
        data = json.loads(r.stdout.decode("utf-8"))
    except Exception as e:
        print(f"  [disk-usage] 输出解析失败: {e}", file=sys.stderr)
        return None
    by_path = {}
    for item in data.get("roots", []):
        key = os.path.normcase(item["root"].replace("/", "\\"))
        by_path[key] = item
    return by_path


# ---------------------------------------------------------------------------
# 项目元数据构造
# ---------------------------------------------------------------------------
def read_project_identity(path):
    """读取项目的稳定身份特征：git origin 与 package.json 的 name。

    项目改名/搬家后路径全变，只有这两个字段还能把新扫描结果与旧记录对上。
    只读文件、不执行 git 命令；缺失或格式异常返回 None，不影响扫描本身。
    """
    origin = None
    try:
        with open(os.path.join(path, ".git", "config"), "r",
                  encoding="utf-8", errors="replace") as fh:
            text = fh.read()
        section = re.search(r'\[remote\s+"origin"\]([^\[]*)', text)
        if section:
            url = re.search(r'^\s*url\s*=\s*(.+)$', section.group(1), re.M)
            if url and url.group(1).strip():
                origin = url.group(1).strip()
    except OSError:
        origin = None
    package_name = None
    try:
        with open(os.path.join(path, "package.json"), "r",
                  encoding="utf-8", errors="replace") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("name"), str):
            if data["name"].strip():
                package_name = data["name"].strip()
    except (OSError, ValueError):
        package_name = None
    return origin, package_name


def build_project(path, tools, marker):
    try:
        st = os.stat(path)
    except OSError:
        return None
    git_origin, package_name = read_project_identity(path)
    return {
        "name": os.path.basename(path.rstrip("\\/")) or path,
        "path": os.path.abspath(path),
        "tools": list(tools) if isinstance(tools, (list, tuple)) else [tools],
        "marker": marker,
        "git_origin": git_origin,
        "package_name": package_name,
        "size_bytes": 0,
        "logical_bytes": 0,
        "file_count": 0,
        "hardlink_count": 0,
        "is_complete": True,
        "created": fmt_time(getattr(st, "st_ctime", 0)),
        "modified": fmt_time(getattr(st, "st_mtime", 0)),
        "mtime": getattr(st, "st_mtime", 0),
        "fingerprint": None,
    }


def _parse_iso_ms(value):
    """把 dsh 的 ISO-8601 时间转成 epoch 秒；任何异常返回 None。"""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def collect_dsh_projects():
    """从 $DSH_HOME/storages/workspace.json 识别 DeepSeek Harness 项目。

    dsh 不在项目自身目录留下标志文件，权威映射在全局 workspace.json；
    workspace.sessionIds 只含当前活动会话，历史会话由 projcache 的
    identity.cwd 归并补齐（见 fingerprint._dsh_snapshot），两者按 id 去重。
    全程只读元数据、不解压会话正文；缺失或格式变化都不影响其它工具扫描。
    """
    dsh_home = resolve_dsh_home()
    workspaces = read_dsh_workspaces()
    if not workspaces:
        print(f"  [dsh] 未检测到 DeepSeek Harness 工作区({dsh_home})，跳过")
        return []
    out = []
    for w in workspaces:
        p = w["path"]
        if not os.path.isdir(p):
            print(f"  [dsh] 工作区路径已不存在，跳过: {p}")
            continue
        meta = build_project(p, DSH_TOOL, "dsh workspace.json")
        if not meta:
            continue
        if w.get("title"):
            meta["name"] = w["title"]
        created = _parse_iso_ms(w.get("created_at"))
        if created:
            meta["created"] = fmt_time(created)
        updated = _parse_iso_ms(w.get("updated_at"))
        if updated:
            meta["modified"] = fmt_time(updated)
            meta["mtime"] = updated
        meta["fingerprint"] = dsh_fingerprint(p)
        out.append(meta)
    total = sum((m["fingerprint"] or {}).get("session_count", 0) for m in out)
    print(f"  [dsh] workspace.json 识别 {len(out)} 个项目 / {total} 个会话")
    return out


def _collect_paths_projects(tool, paths, source_label):
    """把全局数据源给出的真实项目根注入结果列表(A 层：项目识别 + 会话数)。"""
    out, seen = [], set()
    for p in paths:
        key = os.path.normcase(os.path.normpath(p))
        if key in seen:
            continue
        seen.add(key)
        if not os.path.isdir(p):
            print(f"  [{tool}] 路径已不存在，跳过: {p}")
            continue
        meta = build_project(p, tool, source_label)
        if not meta:
            continue
        meta["fingerprint"] = global_source_fingerprint(tool, p)
        out.append(meta)
    total = sum((m["fingerprint"] or {}).get("session_count", 0) for m in out)
    print(f"  [{tool}] {source_label} 识别 {len(out)} 个项目 / {total} 个会话")
    return out


def collect_global_source_projects():
    """统一注入「权威项目映射在全局元数据里」的工具。

    这些工具要么完全不在项目目录留标志(CodeBuddy / dsh)，要么项目标志
    不足以反映真实项目(Qoder CN 的项目清单在 ~/.lingma 索引里)。缺这一步
    永远扫不到它们；已被 es / walk 发现的同路径项目会在后面的 merged 合并。
    """
    found = []
    found.extend(collect_dsh_projects())
    found.extend(_collect_paths_projects(
        CODEBUDDY_TOOL, codebuddy_project_paths(),
        "CodeBuddy projects JSONL cwd"))
    # Qoder CN / 通义灵码：chat_session 会话库是权威源（含真实会话数），
    # 取代旧的仅索引 rootPath 识别（那只证明项目归属、会话数为 0）。
    found.extend(_collect_paths_projects(
        LINGMA_TOOL, qoder_session_project_paths(), "Qoder CN chat_session db"))
    found.extend(_collect_paths_projects(
        CLAUDE_CODE_TOOL, claude_code_project_paths(),
        "Claude Code projects JSONL cwd"))
    # A 类(JSONL 行内 cwd)主流工具：会话在全局目录、项目无标志，cwd 命中即注入。
    for _t in (KIRO_TOOL, KIMI_CODE_TOOL, GROK_TOOL, COPILOT_CLI_TOOL):
        found.extend(_collect_paths_projects(
            _t, _jsonl_cwd_project_paths(_t), f"{_t} global sessions cwd"))
    # SQLite 类(Goose/OpenCode)：会话库在 ~/.local/share/...，cwd 在 sessions 表。
    for _t in (GOOSE_TOOL, OPENCODE_TOOL):
        found.extend(_collect_paths_projects(
            _t, _sqlite_cwd_project_paths(_t), f"{_t} sqlite sessions cwd"))
    # JoyCode(京东 AI IDE)：workspaceStorage/<hash>/workspace.json 项目 + tasks/ 会话。
    found.extend(_collect_paths_projects(
        JOYCODE_TOOL, joycode_project_paths(), "JoyCode workspace tasks"))
    # OpenHands：conversations/<id>/events 的 working_dir 定位项目(B 类唯一有确定性 cwd)。
    found.extend(_collect_paths_projects(
        OPENHANDS_TOOL, openhands_project_paths(), "OpenHands conversations events"))
    return found


def load_result():
    if not os.path.exists(RESULT_JSON):
        return []
    try:
        with open(RESULT_JSON, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def save_result(projects):
    with open(RESULT_JSON, "w", encoding="utf-8") as f:
        json.dump(projects, f, ensure_ascii=False, indent=2)
    with open(RESULT_CSV, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["项目名称", "绝对路径", "开发工具", "占用空间(字节)",
                    "占用空间(可读)", "创建时间", "最后修改时间", "标志",
                    "会话数", "指纹摘要"])
        for p in projects:
            fp = p.get("fingerprint") or {}
            w.writerow([p["name"], p["path"], ", ".join(p["tools"]),
                        p["size_bytes"], human_size(p["size_bytes"]),
                        p["created"], p["modified"], p.get("marker", ""),
                        fp.get("session_count", ""),
                        summarize_fingerprint(fp) if fp else ""])
    lines = ["# AI 编码工具开发过的项目汇总(agent-scanner)",
             "",
             f"- 生成时间: {fmt_time(time.time())}",
             f"- 项目总数: {len(projects)}",
             "",
             "| # | 项目名称 | 开发工具 | 占用空间 | 创建时间 | 最后修改时间 | 会话 |",
             "|---|----------|----------|----------|----------|--------------|------|"]
    for i, p in enumerate(projects, 1):
        fp = p.get("fingerprint") or {}
        lines.append(f"| {i} | {p['name']} | {', '.join(p['tools'])} | "
                     f"{human_size(p['size_bytes'])} | {p['created']} | "
                     f"{p['modified']} | {fp.get('session_count', '-')} |")
    lines += ["", "## 按工具汇总", ""]
    by_tool = {}
    for p in projects:
        for t in p["tools"]:
            by_tool.setdefault(t, []).append(p)
    for t in sorted(by_tool):
        items = by_tool[t]
        total = sum(i["size_bytes"] for i in items)
        lines.append(f"- **{t}**: {len(items)} 个项目，共 {human_size(total)}")
    with open(RESULT_MD, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return RESULT_JSON, RESULT_CSV, RESULT_MD


# ---------------------------------------------------------------------------
# 子命令实现
# ---------------------------------------------------------------------------
def cmd_scan(args):
    print("=" * 92)
    print("AI 编码工具开发过的项目汇总(agent-scanner)  [发现引擎: %s]" %
          ("Everything(es.exe)" if args.engine == "es" else "os.walk"))
    print("=" * 92)
    print(f"开始时间: {fmt_time(time.time())}")
    print()

    found = []
    engine = args.engine
    if engine == "es":
        es_hits = list(discover_with_es())
        if not es_hits:
            # Everything 服务/索引不可用(例如目标机器没装 Everything)时自动回退。
            # 否则 es 只会静默返回 0 个候选，用户以为"这台机器没有 AI 项目"。
            print("[fallback] 未检测到可用的 Everything 索引，自动回退 os.walk（较慢）")
            print("[fallback] 如需秒级全盘扫描，请在目标机器安装并启动 Everything 服务")
            engine = "walk"
        else:
            for parent, tools, marker in es_hits:
                meta = build_project(parent, tools, marker)
                if meta:
                    found.append(meta)
    if engine == "walk":
        from concurrent.futures import ThreadPoolExecutor
        SCAN_STATE["deadline"] = time.time() + SCAN_STATE["budget"]
        roots = [r.strip() for r in args.roots.split(",") if r.strip()]
        all_marker_names = {n for v in TOOL_MARKERS.values() for n, _ in v}
        pending = []
        for root in roots:
            if not os.path.isdir(root):
                print(f"  [跳过] 目录不存在: {root}")
                continue
            pending.append(root)
        print(f"  [walk] 并行扫描 {len(pending)} 个根目录(深度 {args.max_depth}) ...")

        def _scan(root):
            local = []
            scan_tree(root, local, 0, args.max_depth, all_marker_names)
            return local

        with ThreadPoolExecutor(max_workers=min(12, max(2, len(pending)))) as ex:
            for items in ex.map(_scan, pending):
                found.extend(items)
        if time.time() > SCAN_STATE["deadline"]:
            print("[fallback] 回退扫描达到 %ds 上限，结果可能不完整；"
                  "安装并启动 Everything 可获得秒级全盘结果" % SCAN_STATE["budget"])
        SCAN_STATE["deadline"] = None

    # 特殊工作区
    for ws_path, tool, sub_as_proj in SPECIAL_WORKSPACES:
        if not os.path.isdir(ws_path):
            continue
        print(f"  特殊工作区 {ws_path} ({tool}) ...")
        try:
            subs = [os.path.join(ws_path, s) for s in os.listdir(ws_path)
                    if os.path.isdir(os.path.join(ws_path, s))
                    and not s.startswith(".")]
        except OSError:
            subs = []
        if sub_as_proj:
            for s in subs:
                meta = build_project(s, tool, f"{tool} 工作区")
                if meta:
                    found.append(meta)
        else:
            meta = build_project(ws_path, tool, f"{tool} 工作区")
            if meta:
                found.append(meta)

    # 全局数据源工具(dsh / CodeBuddy / Qoder CN)的权威项目映射在用户全局
    # 目录里、不在项目目录留标志，因此独立于 es / walk 引擎单独注入。
    found.extend(collect_global_source_projects())

    # 去重合并(同路径多工具)
    merged = {}
    for m in found:
        key = os.path.normcase(m["path"])
        if key in merged:
            for t in m["tools"]:
                if t not in merged[key]["tools"]:
                    merged[key]["tools"].append(t)
            if m["marker"] and m["marker"] not in merged[key]["marker"]:
                merged[key]["marker"] += " | " + m["marker"]
            # dsh 的会话数来自全局 workspace.json；若同路径先被其它引擎发现
            # (fingerprint 为 None)，不能把它丢掉。
            if m.get("fingerprint") and not merged[key].get("fingerprint"):
                merged[key]["fingerprint"] = m["fingerprint"]
        else:
            merged[key] = m
    projects = list(merged.values())

    # 大小统计
    if args.no_size:
        print(f"\n  命中 {len(projects)} 个项目(--no-size，跳过大小统计)")
    else:
        by_path = stat_with_diskusage(projects)
        if by_path is not None:
            matched = 0
            for p in projects:
                key = os.path.normcase(p["path"].replace("/", "\\"))
                item = by_path.get(key)
                if item:
                    p["size_bytes"] = item.get("alloc_size", 0)
                    p["logical_bytes"] = item.get("logical_size", 0)
                    p["file_count"] = item.get("file_count", 0)
                    p["hardlink_count"] = item.get("hardlink_count", 0)
                    p["is_complete"] = item.get("is_complete", True)
                    matched += 1
            print(f"  [disk-usage] 匹配 {matched}/{len(projects)} 个项目")
        else:
            print(f"\n  命中 {len(projects)} 个项目，正在统计占用空间(并行递归回退)...")
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(max_workers=min(16, max(4, len(projects) or 1))) as ex:
                sizes = list(ex.map(lambda p: dir_size_ex(p["path"]), projects))
            for p, (sz, files, complete) in zip(projects, sizes):
                p["size_bytes"] = sz
                p["file_count"] = files
                p["is_complete"] = complete

    # 内容签名层(默认关闭)
    if args.fingerprint:
        print(f"\n  内容签名层开启，对 {len(projects)} 个项目做指纹识别...")
        for p in projects:
            # 全局数据源工具的会话与项目映射都在用户全局目录里，项目内
            # 没有可嗅探的会话文件，必须走各自的元数据层，否则会话数恒为 0。
            special_tool = next(
                (t for t in p["tools"] if t in GLOBAL_SOURCE_TOOLS), None)
            if special_tool:
                p["fingerprint"] = global_source_fingerprint(
                    special_tool, p["path"])
            else:
                p["fingerprint"] = fingerprint_project(p["path"], p["tools"][0])
            fp = p["fingerprint"]
            summary = summarize_fingerprint(fp)
            if summary and summary != "无会话/痕迹证据":
                print(f"    [{p['name'][:24]}] {summary}")
        print("  内容签名完成")

    projects.sort(key=lambda p: p.get("mtime", 0), reverse=True)

    # 打印
    print("\n" + "-" * 96)
    print(f"{'项目名称':<34}{'占用空间':>12}{'创建时间':>20}{'最后修改':>20}  工具")
    print("-" * 96)
    for p in projects:
        print(f"{p['name'][:33]:<34}{human_size(p['size_bytes']):>12}"
              f"{p['created']:>20}{p['modified']:>20}  {', '.join(p['tools'])}")
    print("-" * 96)
    print(f"共 {len(projects)} 个项目")

    j, c, m = save_result(projects)
    print(f"\n已生成: {j}\n  {c}\n  {m}")
    print(f"\n完成时间: {fmt_time(time.time())}")


def cmd_list(args):
    projects = load_result()
    if not projects:
        print("暂无扫描结果，请先运行: python agent_scanner.py scan")
        return
    print("-" * 96)
    print(f"{'项目名称':<34}{'占用空间':>12}{'创建时间':>20}{'最后修改':>20}  工具")
    print("-" * 96)
    for p in projects:
        print(f"{p['name'][:33]:<34}{human_size(p['size_bytes']):>12}"
              f"{p['created']:>20}{p['modified']:>20}  {', '.join(p['tools'])}")
    print("-" * 96)
    print(f"共 {len(projects)} 个项目")


def cmd_report(args):
    projects = load_result()
    if not projects:
        print("暂无扫描结果，请先运行: python agent_scanner.py scan")
        return
    j, c, m = save_result(projects)
    print(f"已生成: {j}\n  {c}\n  {m}")


def cmd_recalc_sizes(args):
    """只重算现有项目的占用大小（清理临时文件后调用）。

    不重新发现项目、不改动 tools/intro/created 等字段，仅刷新 size_bytes 等
    占用相关字段并保存结果。这样界面统计能反映清理后的真实磁盘占用，
    同时完整保留用户数据（简介、分类等）。
    """
    projects = load_result()
    if not projects:
        print("暂无扫描结果，请先运行: python agent_scanner.py scan")
        return
    alive = [p for p in projects if os.path.isdir(p.get("path", ""))]
    if not alive:
        print("没有可统计的项目目录")
        return
    print(f"[recalc] 重新统计 {len(alive)} 个项目的占用空间...", flush=True)
    by_path = stat_with_diskusage(alive)
    matched = 0
    if by_path is not None:
        for p in alive:
            key = os.path.normcase(p["path"].replace("/", "\\"))
            item = by_path.get(key)
            if item:
                p["size_bytes"] = item.get("alloc_size", 0)
                p["logical_bytes"] = item.get("logical_size", 0)
                p["file_count"] = item.get("file_count", 0)
                p["hardlink_count"] = item.get("hardlink_count", 0)
                p["is_complete"] = item.get("is_complete", True)
                matched += 1
        print(f"[recalc] [disk-usage] 匹配 {matched}/{len(alive)} 个项目")
    else:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=min(16, max(4, len(alive)))) as ex:
            sizes = list(ex.map(lambda p: dir_size_ex(p["path"]), alive))
        for p, (sz, files, complete) in zip(alive, sizes):
            p["size_bytes"] = sz
            p["file_count"] = files
            p["is_complete"] = complete
        matched = len(alive)
        print(f"[recalc] 递归回退统计 {matched} 个项目")

    save_result(projects)
    total = sum(p.get("size_bytes", 0) for p in projects)
    print(f"[recalc] 完成，当前共 {len(projects)} 个项目，占用 {human_size(total)}")


def _resolve_project(target, projects=None):
    """按路径或名称解析项目。"""
    projects = projects if projects is not None else load_result()
    t = (target or "").strip()
    if not t:
        return None
    # 路径匹配
    for p in projects:
        if os.path.normcase(p["path"]) == os.path.normcase(t):
            return p
    # 名称/模糊匹配
    for p in projects:
        if p["name"].lower() == t.lower():
            return p
    for p in projects:
        if t.lower() in p["name"].lower():
            return p
    return None


def cmd_open(args):
    projects = load_result()
    if not projects:
        print("暂无扫描结果，请先运行: python agent_scanner.py scan")
        return
    p = _resolve_project(args.target, projects)
    if not p:
        print(f"未找到项目: {args.target}")
        return
    if not os.path.isdir(p["path"]):
        print(f"项目目录不存在: {p['path']}")
        return
    print(f"打开: {p['path']}")
    if sys.platform == "win32":
        os.startfile(p["path"])  # noqa: S606
    elif sys.platform == "darwin":
        subprocess.run(["open", p["path"]])
    else:
        subprocess.run(["xdg-open", p["path"]])


def _is_truly_empty(path):
    """100% 空判定：递归遍历整个目录树，没有任何文件(含隐藏)才视为空。
    仅存在空子目录或空标志目录(如无会话记录的 .workbuddy 空壳)也视为空；
    只要任一文件存在(如 .workbuddy 会话记录)即非空，绝不删除，杜绝误删。"""
    for _root, _dirs, files in os.walk(path):
        if files:
            return False
    return True


def cmd_clear_empty(args):
    projects = load_result()
    if not projects:
        print("暂无扫描结果，请先运行: python agent_scanner.py scan")
        return
    empty = []
    for p in projects:
        path = p["path"]
        if not os.path.isdir(path):
            continue
        try:
            if _is_truly_empty(path):
                empty.append(p)
        except OSError:
            continue
    if not empty:
        print("没有空项目")
        return
    print(f"发现 {len(empty)} 个空项目:")
    for p in empty:
        print(f"  - {p['path']}")
    if not args.yes:
        print("\n[dry-run] 未实际删除。确认后请加 --yes 执行删除。")
        return
    print("\n正在删除...")
    deleted = 0
    for p in empty:
        try:
            shutil.rmtree(p["path"], ignore_errors=True)
            deleted += 1
            print(f"  已删除: {p['path']}")
        except Exception as e:
            print(f"  删除失败 {p['path']}: {e}")
    print(f"共删除 {deleted} 个空项目")
    # 更新结果
    projects = [p for p in projects
                if not (os.path.isdir(p["path"]) and p in empty)]
    save_result(projects)


def _protected_project_roots():
    """返回"永不清理"的目录根集合（小写规范化路径）。

    清理临时文件时，位于这些根之下的任何目录都会被跳过，即使名字命中清理目标。
    来源：
      1. 扫描器脚本所在项目根（HERE 与其父目录）——开发态即 D:////xiaoma-guohe。
      2. 宿主 Electron 主进程经环境变量 AGENT_SCANNER_PROTECT_PATHS 注入的路径
         （应用自身 app.getAppPath() 与运行目录），覆盖打包/冷启动等场景。
    """
    roots = set()

    def _add(p):
        try:
            ap = os.path.abspath(p)
            if os.path.isdir(ap):
                roots.add(os.path.normcase(ap))
        except Exception:
            pass

    _add(HERE)
    _add(os.path.dirname(HERE))            # resources/
    _add(os.path.dirname(os.path.dirname(HERE)))  # 项目根 D://xiaoma-guohe
    raw = os.environ.get("AGENT_SCANNER_PROTECT_PATHS", "")
    for part in re.split(r"[;:]", raw):
        if part.strip():
            _add(part.strip())
    return roots


def _is_under(path, roots):
    """path 是否位于 roots 中任一保护根之下（含自身）。"""
    try:
        p = os.path.normcase(os.path.abspath(path))
        for r in roots:
            if p == r or p.startswith(r + os.sep):
                return True
    except Exception:
        pass
    return False


def cmd_clean_temp(args):
    as_json = bool(getattr(args, "json", False))
    if as_json:
        # Windows 上 stdout 走管道时默认是本地代码页(GBK)，宿主按 UTF-8 解析会乱码
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass

    def log(msg):
        if not as_json:
            print(msg, flush=True)

    projects = load_result()
    if not projects:
        if as_json:
            print(json.dumps({"version": 1, "error": "no-scan-result",
                              "message": "暂无扫描结果，请先运行 scan"}, ensure_ascii=False))
        else:
            print("暂无扫描结果，请先运行: python agent_scanner.py scan")
        return

    # 界面勾选了项目时只处理勾选范围；不传 --only 就是全部。
    # 用 realpath + normcase 比对，避免 Windows 8.3 短名 / 大小写 / 尾部分隔符造成的漏匹配。
    only = [p for p in (getattr(args, "only", None) or []) if p]
    if only:
        wanted = set()
        for p in only:
            try:
                wanted.add(os.path.normcase(os.path.realpath(p)))
            except Exception:
                wanted.add(os.path.normcase(os.path.abspath(p)))
        scoped = []
        for item in projects:
            root = item.get("path") or ""
            try:
                key = os.path.normcase(os.path.realpath(root))
            except Exception:
                key = os.path.normcase(os.path.abspath(root))
            if key in wanted:
                scoped.append(item)
        if not scoped:
            if as_json:
                print(json.dumps({"version": 1, "error": "no-scope-match",
                                  "message": "勾选的项目不在扫描结果里，请重新扫描后再试"},
                                 ensure_ascii=False))
            else:
                print("勾选的项目不在扫描结果里，请重新扫描后再试。")
            return
        projects = scoped

    log(f"正在为 {len(projects)} 个项目构建清理计划（只看证据，不靠目录名猜）...")
    plan = build_clean_plan(projects)

    if as_json:
        print(json.dumps(plan, ensure_ascii=False))
        return

    summary = plan["summary"]
    targets = plan["targets"]

    if plan["skipped"]:
        tag_of = {"protected": "🛡 整体保护", "source": "⚠ 含源码",
                  "tracked": "⚠ git 跟踪", "reparse": "⚠ 链接目录",
                  "unknown": "· 无法确认"}
        print(f"\n已保护/跳过 {len(plan['skipped'])} 项：")
        for item in plan["skipped"][:30]:
            print(f"  {tag_of.get(item['reason'], '· 跳过')}: {item['path']}")
            print(f"      {item.get('reasonText', '')}")
        if len(plan["skipped"]) > 30:
            print(f"  ... 另有 {len(plan['skipped']) - 30} 项")

    if not targets:
        print("\n没有可清理的临时文件目录")
        return

    level_names = {
        LEVEL_SAFE: "可安全清理（删了自动重建）",
        LEVEL_CAUTION: "建议清理（删了需重新构建）",
        LEVEL_RISKY: "高风险（删了需重装依赖，默认不选）",
    }
    for lv in (LEVEL_SAFE, LEVEL_CAUTION, LEVEL_RISKY):
        group = [t for t in targets if t["level"] == lv]
        if not group:
            continue
        group_bytes = sum(t["size"] for t in group)
        print(f"\n[{level_names.get(lv, lv)}] {len(group)} 个，共 {human_size(group_bytes)}")
        for t in group[:40]:
            print(f"  - {t['path']}  {human_size(t['size'])}")
            print(f"      理由: {t['reason']}")
            print(f"      恢复: {t['rebuild']}")
            la = t.get("lastActive") or 0
            if la:
                days = max(0, int((time.time() - la) / 86400))
                print(f"      最近活动: {days} 天前")
        if len(group) > 40:
            print(f"  ... 另有 {len(group) - 40} 个")

    print(f"\n合计 {summary['count']} 个目录，约 {human_size(summary['bytes'])}")

    if not args.yes:
        print("\n[dry-run] 未做任何清理。")
        print("  图形界面：确认后走系统回收站，可还原。")
        print("  命令行：--yes 只清「可安全清理 + 建议清理」；"
              "要连依赖目录一起清再加 --include-risky。")
        return

    allow = {LEVEL_SAFE, LEVEL_CAUTION}
    if getattr(args, "include_risky", False):
        allow.add(LEVEL_RISKY)
    selected = [t for t in targets if t["level"] in allow]

    print(f"\n[警告] 命令行 --yes 是永久删除，不进回收站。开始清理 {len(selected)} 个目录...")
    freed = 0
    freed_bytes = 0
    for t in selected:
        try:
            shutil.rmtree(t["path"], ignore_errors=True)
            freed += 1
            freed_bytes += t["size"]
        except Exception:
            pass
    print(f"已清理 {freed}/{len(selected)} 个目录，约 {human_size(freed_bytes)}")




def _read_readme(path):
    for name in ("README.md", "readme.md", "README.rst", "README.txt"):
        fp = os.path.join(path, name)
        if os.path.isfile(fp):
            try:
                with open(fp, "r", encoding="utf-8", errors="replace") as f:
                    return f.read(2000)
            except Exception:
                return None
    return None


def _extract_md_essence(text, limit=800):
    """从 Markdown 提取真正描述项目用途的正文，跳过 logo/徽章/HTML/代码块等噪声。

    README 开头常是 <div>、![badge]、纯链接，直接读前 N 字符读不到正文。
    这里先清洗噪声，再优先返回「简介/介绍/概述/功能/Description」等章节后的段落。
    """
    import re as _re
    raw = str(text or "")

    # 去掉 fenced 代码块（安装命令、示例 JSON 等，不是简介）
    raw = _re.sub(r"```[\s\S]*?```", "", raw)
    # 去掉 HTML 标签（<div align=center>、<img>、<p> 等）
    raw = _re.sub(r"<[^>]+>", " ", raw)
    lines = raw.splitlines()

    cleaned = []
    for ln in lines:
        t = ln.strip()
        if not t:
            cleaned.append("")
            continue
        # 徽章/图片行：整行是 ![..](..) 或多个 [![..](..)](..)
        if _re.match(r"^(!\[|\[!\[)", t):
            continue
        # 去掉行内残留的图片/链接语法，保留文字
        t = _re.sub(r"!\[[^\]]*\]\([^)]*\)", "", t)   # ![alt](url)
        t = _re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)  # [text](url) -> text
        t = _re.sub(r"<[^>]+>", "", t)
        t = _re.sub(r"^[#>\s\-\*\+]+", "", t).strip()  # 去标题/引用/列表符号
        # 去掉百分比编码噪声（如 100%25）
        t = t.replace("%25", "%")
        if t:
            cleaned.append(t)

    # 合并连续行为段落，折叠多余空行
    paras, buf = [], []
    for t in cleaned:
        if t == "":
            if buf:
                paras.append(" ".join(buf))
                buf = []
        else:
            buf.append(t)
    if buf:
        paras.append(" ".join(buf))

    # 优先级：① 定义性句子（"是一款…/是一个…/提供…功能/致力于…"）
    #         ② 简介/介绍/概述等章节正文  ③ 其余
    define_kw = ("是一款", "是一个", "是一套", "是one", "致力于", "提供", "专为", "用于",
                 "tool for", "is a ", "is an ", "designed to", "provides", "library for")
    section_kw = ("简介", "介绍", "概述", "关于", "功能", "特性", "是什么", "用途",
                  "description", "introduction", "about", "overview", "features", "what is")
    def_score = 0
    priority, secondary, normal = [], [], []
    for i, para in enumerate(paras):
        low = para.lower()
        # 定义句优先（长度适中，避免把整个长段落当定义）
        if 12 <= len(para) <= 160 and any(k in low for k in define_kw):
            priority.append(para)
            continue
        if any(k in low for k in section_kw) and len(para) < 40:
            if i + 1 < len(paras):
                secondary.append(paras[i + 1])
            continue
        if any(k in low for k in section_kw) and len(para) >= 40:
            secondary.append(para)
            continue
        normal.append(para)

    ordered = priority + secondary + normal
    out = []
    total = 0
    for para in ordered:
        if total >= limit:
            break
        out.append(para)
        total += len(para)
    return "\n".join(out)[:limit]


def _read_md_context(path, max_files=4, max_chars=2400):
    """搜索项目下的 .md 文件(README / 项目计划 / 设计说明等)，拼出供 AI 简介的文档上下文。

    扫描范围: 项目根目录 + 一层子目录(如 docs/)，避免递归全树拖慢扫描。
    优先级: README* > 计划/方案类关键词文件 > 其余 .md。返回拼接文本，找不到返回 None。
    """
    try:
        root_entries = sorted(os.listdir(path))
    except OSError:
        return None

    plan_kw = ("plan", "计划", "方案", "设计", "design", "spec", "todo", "readme", "说明", "需求")
    candidates = []  # (优先级, 文件路径)；优先级越小越靠前

    def _consider(fp, rel):
        low = os.path.basename(rel).lower()
        if not low.endswith(".md"):
            return
        pri = 0 if low.startswith("readme") else (1 if any(k in low for k in plan_kw) else 2)
        candidates.append((pri, fp))

    # 根目录 .md
    for name in root_entries:
        fp = os.path.join(path, name)
        if os.path.isfile(fp):
            _consider(fp, name)

    # 一层子目录里的 .md（如 docs/）
    if len([c for c in candidates]) < max_files:
        for name in root_entries:
            sub = os.path.join(path, name)
            if not os.path.isdir(sub) or name.startswith(".") or name in ("node_modules", "__pycache__"):
                continue
            try:
                for sub_name in sorted(os.listdir(sub)):
                    fp = os.path.join(sub, sub_name)
                    if os.path.isfile(fp):
                        _consider(fp, os.path.join(name, sub_name))
            except OSError:
                continue

    candidates.sort(key=lambda x: x[0])
    parts = []
    used = 0
    for _, fp in candidates:
        if used >= max_files:
            break
        try:
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                raw_text = f.read(20000)  # 读足够多，再从中提取正文
        except Exception:
            continue
        text = _extract_md_essence(raw_text, limit=max_chars)
        if not text:
            continue
        rel = os.path.relpath(fp, path)
        parts.append(f"【{rel}】\n{text}")
        used += 1
        if sum(len(x) for x in parts) >= max_chars * 2:
            break
    return "\n\n".join(parts) if parts else None


def _project_context(p):
    """生成项目上下文(供 AI 简介)。"""
    path = p["path"]
    lines = [
        f"项目名称: {p['name']}",
        f"绝对路径: {p['path']}",
        f"开发工具: {', '.join(p['tools'])}",
        f"占用空间: {human_size(p['size_bytes'])}",
        f"创建时间: {p['created']}  最后修改: {p['modified']}",
    ]
    fp = p.get("fingerprint")
    if fp:
        lines.append(f"会话数: {fp.get('session_count', 0)}  辅助痕迹: {fp.get('aux') or '无'}")
    # 优先用项目下的 .md 文档(README / 项目计划 / 设计说明等)作为简介依据
    md_ctx = _read_md_context(path)
    if md_ctx:
        lines.append("项目文档摘要(来自 .md 文件):")
        lines.append(md_ctx)
    else:
        readme = _read_readme(path)
        if readme:
            lines.append("README 摘要:")
            lines.append(readme.strip()[:800])
    # 顶层文件/目录样例
    try:
        entries = sorted(os.listdir(path))[:25]
        if entries:
            lines.append("顶层条目:")
            lines.append(", ".join(entries))
    except OSError:
        pass
    return "\n".join(lines)


def _ai_intro(project_name, context, ai_url, ai_key, ai_model, provider=""):
    """调用 OpenAI 兼容接口生成中文简介。失败返回 None。"""
    import json as _json
    import urllib.request as _urlreq

    api_key = (ai_key or "").strip()
    base_url = (ai_url or "").strip().rstrip("/")
    model = (ai_model or "").strip()
    if not base_url or not api_key or not model:
        return None
    endpoint = base_url if base_url.endswith("/chat/completions") \
        else base_url + "/v1/chat/completions"
    prompt = (
        "根据以下项目信息，用中文写一句项目简介，控制在 30 字以内，"
        "只说清这个项目大概是做什么的即可，不要罗列技术细节、不要写维护状态、不要编号、不要句末句号。\n\n"
        f"项目: {project_name}\n{context}"
    )
    body = {
        "model": model,
        "messages": [
            {"role": "system", "content": "你是项目简介生成器，只输出一句简短中文简介。"},
            {"role": "user", "content": prompt},
        ],
        "temperature": 0.4,
        "max_tokens": 120,
    }
    req = _urlreq.Request(
        endpoint,
        data=_json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
        method="POST",
    )
    try:
        opener = _urlreq.build_opener(_urlreq.ProxyHandler({}))  # 绕过系统代理
        with opener.open(req, timeout=60) as resp:
            data = _json.loads(resp.read().decode("utf-8"))
        return (data.get("choices") or [{}])[0].get("message", {}).get("content")
    except Exception:
        return None


def cmd_intro(args):
    projects = load_result()
    if not projects:
        print("暂无扫描结果，请先运行: python agent_scanner.py scan")
        return
    p = _resolve_project(args.target, projects)
    if not p:
        print(f"未找到项目: {args.target}")
        return
    context = _project_context(p)
    # --context-only：只输出上下文 JSON，AI 调用交给宿主(可对齐多协议/跨模型回退)
    if getattr(args, "context_only", False):
        print(json.dumps({"name": p["name"], "path": p["path"],
                          "context": context}, ensure_ascii=False))
        return
    print(f"项目: {p['name']}  ({p['path']})")
    print(f"工具: {', '.join(p['tools'])}  占用: {human_size(p['size_bytes'])}")
    print(f"创建: {p['created']}  修改: {p['modified']}")
    fp = p.get("fingerprint")
    if fp:
        print(f"指纹: {summarize_fingerprint(fp)}")
    # AI 生成简介(需配置模型，经环境变量传入)
    ai_url = os.environ.get("AGENT_SCANNER_AI_URL", "")
    ai_key = os.environ.get("AGENT_SCANNER_AI_KEY", "")
    ai_model = os.environ.get("AGENT_SCANNER_AI_MODEL", "")
    if ai_url and ai_key and ai_model:
        print("\n[AI 简介] 调用模型生成中...", flush=True)
        intro = _ai_intro(p["name"], context, ai_url, ai_key, ai_model)
        if intro:
            print("\n[AI 简介] " + intro.strip())
            return
        print("\n[AI 简介] 模型调用失败，回退本地摘要。")
    # 本地确定性摘要(无 AI 配置或模型调用失败时的兜底)：人类可读中文，不罗列文件名
    fp = p.get("fingerprint")
    sessions = fp.get("session_count", 0) if fp else 0
    try:
        top = [e for e in os.listdir(p["path"]) if not e.startswith(".")]
        top_n = len(top)
        top_sample = "、".join(sorted(top)[:6])
    except OSError:
        top_n, top_sample = 0, ""
    summary = (
        f"「{p['name']}」是一个由 {', '.join(p['tools'])} 创建/使用过的项目，"
        f"位于 {p['path']}。\n"
        f"创建于 {p['created']}，最后修改于 {p['modified']}，"
        f"占用 {human_size(p['size_bytes'])}。"
    )
    if sessions:
        summary += f"\n检测到 {sessions} 段 AI 会话记录。"
    if top_n:
        summary += f"\n目录内含 {top_n} 个顶层条目（如 {top_sample} 等）。"
    else:
        summary += "\n目录目前为空，或仅包含隐藏文件。"
    summary += "\n（AI 模型未配置或调用失败，以上为本地生成的摘要。）"
    print("\n[项目摘要]")
    print(summary)


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------
def default_roots():
    """os.walk 回退时的默认扫描根：当前用户目录 + 各盘的一级子目录。

    不写死用户名或盘符；只取盘的顶层子目录而不是整个盘根，
    因为从盘根递归 6 层在没有 Everything 索引时实测会跑到 7 分钟以上，
    直接撞上宿主 10 分钟的 IPC 超时。
    """
    roots = [HOME]
    for letter in "CDEFGHIJKLMNOPQRSTUVWXYZ":
        drive = letter + ":\\"
        try:
            if not os.path.isdir(drive):
                continue
            for name in os.listdir(drive):
                if name in SKIP_DIR_NAMES:
                    continue
                full = os.path.join(drive, name)
                if full.lower() in SKIP_TOP_DIRS:
                    continue
                try:
                    if os.path.isdir(full):
                        roots.append(full)
                except OSError:
                    continue
        except OSError:
            continue
    seen, out = set(), []
    for r in roots:
        key = os.path.normcase(os.path.abspath(r))
        if key not in seen:
            seen.add(key)
            out.append(r)
    return ",".join(out)


def main():
    parser = argparse.ArgumentParser(description="AI 工具开发过的项目识别与管理")
    sub = parser.add_subparsers(dest="command")

    sp = sub.add_parser("scan", help="发现并统计 AI 项目")
    sp.add_argument("--engine", default="es", choices=["es", "walk"])
    sp.add_argument("--roots", default=default_roots())
    # 回退 os.walk 时的默认深度：无 Everything 索引时 6 层过慢，4 层足够覆盖常见项目布局。
    sp.add_argument("--max-depth", type=int, default=4)
    sp.add_argument("--no-size", action="store_true")
    sp.add_argument("--fingerprint", action="store_true",
                    help="开启内容签名层(默认关闭)")
    sp.set_defaults(func=cmd_scan)

    lp = sub.add_parser("list", help="打印上次扫描结果")
    lp.set_defaults(func=cmd_list)

    rp = sub.add_parser("report", help="重新生成 json/csv/md")
    rp.set_defaults(func=cmd_report)

    op = sub.add_parser("open", help="打开项目文件夹")
    op.add_argument("target", help="项目路径或名称")
    op.set_defaults(func=cmd_open)

    cp = sub.add_parser("clear-empty", help="清空空项目(dry-run 默认)")
    cp.add_argument("--yes", action="store_true", help="实际删除")
    cp.set_defaults(func=cmd_clear_empty)

    tp = sub.add_parser("clean-temp", help="构建清理计划（默认 dry-run，不删除）")
    tp.add_argument("--json", action="store_true",
                    help="输出结构化清理计划(JSON)，供宿主界面渲染")
    tp.add_argument("--yes", action="store_true",
                    help="命令行直接永久删除(不进回收站)；只清 safe+caution")
    tp.add_argument("--include-risky", action="store_true",
                    help="配合 --yes：连依赖目录(node_modules/.venv)一起永久删除")
    tp.add_argument("--only", action="append", metavar="项目路径", default=None,
                    help="只处理指定项目根目录（可重复）；不传则处理全部已扫描项目")
    tp.set_defaults(func=cmd_clean_temp)

    rlp = sub.add_parser("recalc-sizes", help="只重算现有项目占用大小(清理后刷新统计)")
    rlp.set_defaults(func=cmd_recalc_sizes)

    ip = sub.add_parser("intro", help="AI 生成项目简介")
    ip.add_argument("target", help="项目路径或名称")
    ip.add_argument("--context-only", action="store_true",
                    help="只打印项目上下文(JSON)，供宿主调用 AI；不本地生成摘要")
    ip.set_defaults(func=cmd_intro)

    args = parser.parse_args()
    if not args.command:
        parser.print_help()
        return
    args.func(args)


if __name__ == "__main__":
    main()
