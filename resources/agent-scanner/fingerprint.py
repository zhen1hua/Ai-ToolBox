# -*- coding: utf-8 -*-
"""
内容签名层(fingerprint)
=======================
在目录级标志(.claude/.workbuddy/...)之外，用"会话内容签名"二次确认真实性，
并补充真实 project_root、会话数量、辅助痕迹等元数据。

能力(全部可选，由 --fingerprint 开关控制，默认关闭)：
  1) JSONL 会话文件：首行解析 `"type":"message"` + `"role"`，或含
     tool_use/tool_result/model/sessionId 视为合法 AI 会话。
  2) SQLite 会话文件：PRAGMA table_info 检查是否存在 session/message/
     transcript/rollout 表。
  3) cwd 反推真实 project_root：JSONL 内部 `cwd` 字段(可信，不受目录名欺骗)，
     兼容 Claude Code 的路径编码(-home-deploy-apps-api -> /home/deploy/apps/api)。
  4) 会话级去重：以 (tool, project_root, session_id) 三元组去重。
  5) credentials 只记"存在"不记内容；导出/输出一律打码。
  6) binaries/ vector-db/ chroma/ logs/ 等辅助痕迹单独归类。

对外主函数：fingerprint_project(root, tool, limit=...) -> dict
"""
import os
import re
import json
import gzip
import sqlite3
import urllib.parse

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
JSONL_EXTS = (".jsonl", ".jsonl.zst", ".jsonl.zstd")
SQLITE_EXTS = (".db", ".sqlite", ".sqlite3", ".db3")
# 侧车会话文件
SIDECAR_NAMES = ("session.json", "messages.json")
# 项目级伴随文件(存在即增强可信度)
COMPANION_FILES = (
    "CLAUDE.md", "AGENTS.md", "SOUL.md", "USER.md", "SKILL.md",
    ".mcp.json", ".cursorrules", ".clinerules",
)
# 辅助痕迹目录(单独归类，不参与会话计数)
AUX_DIRS = {
    "binaries": ("binaries", "bin", "dist", "build", "target", "out"),
    "vector-db": ("vector-db", "vector_db", "chroma", "chromadb", "embeddings",
                  ".vector-store", "vectorstore"),
    "credentials": ("credentials", ".credentials"),
    "logs": ("logs", "log"),
    "file-history": ("file-history", "file_history", ".history"),
    "cache": (".cache", ".turbo", ".parcel-cache", "__pycache__", ".pytest_cache",
              ".mypy_cache", ".ruff_cache"),
}
# 需要打码的敏感文件名(只记存在)
SENSITIVE_NAMES = ("auth.json", "credentials.json", "token.json", ".env",
                   "secrets.json", "api_key.json", "models.json")

# 工具 -> 全局会话存储目录(其下的 JSONL 含 cwd，可反推项目根)
# 用于把散落在全局配置目录里的会话匹配回项目。
TOOL_SESSION_DIRS = {
    "WorkBuddy": (".workbuddy", os.path.join("projects")),
    "Claude Code": (".claude", os.path.join("projects")),
    "Codex": (".codex", os.path.join("sessions")),
    "JoyCode": (".joycode", ""),
    "Cursor": (".cursor", ""),
    "Continue": (".continue", ""),
    "Roo Code": (".roo", ""),
    "Qwen Code": (".qwen", ""),
    # dsh 的真实数据在 ~/.dsh；~/.deepseek 是另一款「DeepSeek TUI」，旧映射是错的。
    # dsh 会话为 zstd 多帧，通用 JSONL 嗅探读不了；会话数由 dsh_fingerprint()
    # 从 workspace.json + projcache 元数据统计，这里只保留正确的全局根路径。
    "DeepSeek Harness": (".dsh", ""),
    "OpenClaw": (".openclaw", ""),
    "EasyClaw": (".easyclaw", ""),
    # 以下为本轮新增：本机实证的全局目录 + 主流工具登记。
    # 目录里没有 JSONL 时通用嗅探自然返回 0，不会凭空造会话数。
    "CodeBuddy": (".codebuddy", os.path.join("projects")),
    "Qoder CN / 通义灵码": (".lingma", ""),
    "DeepSeek TUI": (".deepseek", "sessions"),
    "Roo Code / Cline": (".roo-cline", os.path.join("workspaceStorage")),
    # A 类(JSONL 行内明文 cwd)主流工具：会话在全局目录，cwd 在会话记录里，
    # 通用 match_global_sessions 按 cwd 匹配回 es 发现的项目。路径依据
    # franken_agent_detection connector 源码；本机未装的工具有会话才计数，不凭空造数。
    "Kiro": (".kiro", os.path.join("sessions", "cli")),
    "Kimi Code": (".kimi-code", os.path.join("sessions")),
    "Grok": (".grok", os.path.join("sessions")),
    "GitHub Copilot CLI": (".copilot", "session-state"),
}
# 全局会话索引缓存：tool -> {norm_cwd: [session]}
_GLOBAL_SESSION_CACHE = {}


def _home():
    return os.path.expanduser("~")


# ---------------------------------------------------------------------------
# DeepSeek Harness (dsh) 数据层
# ---------------------------------------------------------------------------
# 官方契约(见《DeepSeek-Harness_目录结构与适配依据.md》)：
#   $DSH_HOME 优先环境变量，缺省 ~/.dsh；~/.deepseek 是另一款「DeepSeek TUI」，勿混用。
#   storages/workspace.json 的 tables.workspaces[id] = {path,title,sessionIds[],...}
#   storages/session_projcache/sessions/<sid>.json 的 record.identity.cwd 是真实工作目录。
# 只读元数据：绝不读 titleInput / goal / userQuestions 等用户正文，也不读 .credentials.yaml。
# 不解压 session.vN.jsonl.zstd（官方格式代际化且为多帧），会话数由元数据并集得出。
DSH_TOOL = "DeepSeek Harness"
CODEBUDDY_TOOL = "CodeBuddy"
LINGMA_TOOL = "Qoder CN / 通义灵码"
CLAUDE_CODE_TOOL = "Claude Code"
KIRO_TOOL = "Kiro"
KIMI_CODE_TOOL = "Kimi Code"
GROK_TOOL = "Grok"
COPILOT_CLI_TOOL = "GitHub Copilot CLI"
GOOSE_TOOL = "Goose"
OPENCODE_TOOL = "OpenCode"
JOYCODE_TOOL = "JoyCode"
OPENHANDS_TOOL = "OpenHands"
# 「全局数据源」工具：权威项目映射在全局元数据里，会话计数不能靠项目内
# 的 JSONL/SQLite 嗅探（要么根本没有，要么会重复计数）。
# Claude Code / Kiro / Kimi Code / Grok / Copilot CLI 会话在 ~/.xxx/ JSONL；
# Goose / OpenCode 会话在 ~/.local/share/... 的 SQLite 库，cwd 在 sessions 表。
# JoyCode 会话在 AppData/Roaming/JoyCode 的 workspaceStorage tasks/；
# Qoder CN(=LINGMA_TOOL) 会话在 ~/.lingma/db/local.db 的 chat_session 表；
# OpenHands 会话在 ~/.openhands/conversations/<id>/events/，cwd 在 event JSON 的
# /observation/metadata/working_dir（B 类里唯一有确定性 cwd 的；Vibe/Clawdbot
# connector 全文 workspace:None 不解析 cwd，Gemini 靠正文正则猜+hash fallback，均不接）。
GLOBAL_SOURCE_TOOLS = frozenset((
    DSH_TOOL, CODEBUDDY_TOOL, LINGMA_TOOL, CLAUDE_CODE_TOOL,
    KIRO_TOOL, KIMI_CODE_TOOL, GROK_TOOL, COPILOT_CLI_TOOL,
    GOOSE_TOOL, OPENCODE_TOOL, JOYCODE_TOOL, OPENHANDS_TOOL,
))
_DSH_SNAPSHOT = None  # 单次进程内缓存，避免每个项目重复读盘


def resolve_dsh_home():
    env = (os.environ.get("DSH_HOME") or "").strip()
    return os.path.abspath(env) if env else os.path.join(_home(), ".dsh")


def _dsh_norm_path(value):
    if not isinstance(value, str) or not value.strip():
        return ""
    try:
        return os.path.normcase(os.path.normpath(value.replace("/", "\\")))
    except Exception:
        return ""


def read_dsh_workspaces():
    """读取 workspace.json，返回工作区列表；缺失/格式变化一律宽容返回 []。"""
    ws_json = os.path.join(resolve_dsh_home(), "storages", "workspace.json")
    try:
        with open(ws_json, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return []
        tables = data.get("tables")
        raw = tables.get("workspaces") if isinstance(tables, dict) else None
        if not isinstance(raw, dict):
            return []
        glob = data.get("global")
        order = (glob.get("workspaceIds") or []) if isinstance(glob, dict) else []
        if not isinstance(order, list):
            order = []
        order = [i for i in order if isinstance(i, str)]
        ids = [i for i in order if i in raw] + [i for i in raw if i not in order]
        out = []
        for wid in ids:
            w = raw.get(wid)
            if not isinstance(w, dict):
                continue
            p = w.get("path")
            if not isinstance(p, str) or not p.strip():
                continue
            sids = w.get("sessionIds")
            out.append({
                "id": wid,
                "path": p,
                "title": w.get("title") if isinstance(w.get("title"), str) else "",
                "session_ids": [s for s in sids if isinstance(s, str)]
                               if isinstance(sids, list) else [],
                "created_at": w.get("createdAt"),
                "updated_at": w.get("updatedAt"),
            })
        return out
    except Exception:
        return []


def _dsh_snapshot():
    """一次读齐 workspace.json + projcache，返回 {norm_path: set(session_id)}。"""
    global _DSH_SNAPSHOT
    if _DSH_SNAPSHOT is not None:
        return _DSH_SNAPSHOT
    by_path = {}
    for w in read_dsh_workspaces():
        key = _dsh_norm_path(w["path"])
        if key:
            by_path.setdefault(key, set()).update(w["session_ids"])

    cache_dir = os.path.join(resolve_dsh_home(), "storages",
                             "session_projcache", "sessions")
    try:
        names = os.listdir(cache_dir)
    except OSError:
        names = []
    for name in names:
        if not name.lower().endswith(".json"):
            continue
        try:
            with open(os.path.join(cache_dir, name), "r", encoding="utf-8") as f:
                doc = json.load(f)
            record = doc.get("record") if isinstance(doc, dict) else None
            record = record if isinstance(record, dict) else {}
            ident = record.get("identity")
            ident = ident if isinstance(ident, dict) else {}
            rows = record.get("rows")
            rows = rows if isinstance(rows, dict) else {}
            cwd = ident.get("cwd")
            if not isinstance(cwd, str) or not cwd:
                wd = rows.get("workingDirectory")
                wd = wd.get("val") if isinstance(wd, dict) else None
                cwd = wd if isinstance(wd, str) else ""
            key = _dsh_norm_path(cwd)
            if key:
                by_path.setdefault(key, set()).add(name[:-5])
        except Exception:
            continue
    _DSH_SNAPSHOT = by_path
    return by_path


def dsh_session_count(root):
    return len(_dsh_snapshot().get(_dsh_norm_path(root), set()))


def dsh_fingerprint(root):
    """dsh 项目的内容签名：只报会话数量，不输出任何会话明细或正文。"""
    ids = _dsh_snapshot().get(_dsh_norm_path(root), set())
    n = len(ids)
    return {
        "session_count": n,
        "sessions": [],  # A 层不输出明细，避免会话正文/首条提问外泄
        "cwd_hits": [os.path.normpath(root)] if n else [],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": n > 0,
        "has_tool_evidence": False,
        "source": "dsh-workspace+projcache",
    }



# ---------------------------------------------------------------------------
# CodeBuddy / Qoder CN(通义灵码) 全局数据层
# ---------------------------------------------------------------------------
# 依据（2026-11-12 本机实证）：
#   CodeBuddy ~/.codebuddy/projects/<编码目录>/*.jsonl，首行即含 cwd / sessionId。
#     cwd 是明文绝对路径，无需反解有损目录名（比 Claude Code 更可靠）；
#     CodeBuddy 在项目目录里**不留** .codebuddy 标志，必须靠全局源注入项目。
#   Qoder CN / 通义灵码 ~/.lingma/index/tree/v1/*.json 的 rootPath 是明文项目根。
#     它是代码索引缓存而非会话记录，因此只用于项目识别，会话数如实为 0。
# 全程只读元数据：不读 content / 会话正文 / 密钥。
_CODEBUDDY_DATA = None
_LINGMA_PATHS = None


def resolve_codebuddy_home():
    env = (os.environ.get("CODEBUDDY_HOME") or "").strip()
    return os.path.abspath(env) if env else os.path.join(_home(), ".codebuddy")


def resolve_lingma_home():
    env = (os.environ.get("LINGMA_HOME") or "").strip()
    return os.path.abspath(env) if env else os.path.join(_home(), ".lingma")


def _codebuddy_data():
    """一次读齐 CodeBuddy 会话首行元数据，返回
    {"by_path": {norm_cwd: set(session_id)}, "paths": [原始 cwd, ...]}。"""
    global _CODEBUDDY_DATA
    if _CODEBUDDY_DATA is not None:
        return _CODEBUDDY_DATA
    by_path, paths, seen = {}, [], set()
    root = os.path.join(resolve_codebuddy_home(), "projects")
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames
                       if d not in ("node_modules", ".git", "tool-results")]
        for fn in filenames:
            if not fn.lower().endswith(".jsonl"):
                continue
            full = os.path.join(dirpath, fn)
            cwd, sid = "", ""
            try:
                with open(full, "r", encoding="utf-8", errors="replace") as f:
                    for i, line in enumerate(f):
                        if i >= 20 or cwd:
                            break
                        try:
                            d = json.loads(line)
                        except Exception:
                            continue
                        if not isinstance(d, dict):
                            continue
                        cwd = d.get("cwd") if isinstance(d.get("cwd"), str) else ""
                        sid = (d.get("sessionId")
                               if isinstance(d.get("sessionId"), str) else "")
            except OSError:
                continue
            key = _dsh_norm_path(cwd)
            if not key:
                continue
            by_path.setdefault(key, set()).add(sid or fn[:-6])
            if key not in seen:
                seen.add(key)
                paths.append(os.path.normpath(cwd))
    _CODEBUDDY_DATA = {"by_path": by_path, "paths": paths}
    return _CODEBUDDY_DATA


def codebuddy_project_paths():
    """CodeBuddy 会话里出现的真实项目根（明文 cwd，保留原大小写）。"""
    return list(_codebuddy_data()["paths"])


def codebuddy_session_count(root):
    return len(_codebuddy_data()["by_path"].get(_dsh_norm_path(root), set()))


def codebuddy_fingerprint(root):
    n = len(_codebuddy_data()["by_path"].get(_dsh_norm_path(root), set()))
    return {
        "session_count": n,
        "sessions": [],  # A 层不输出明细，避免会话正文外泄
        "cwd_hits": [os.path.normpath(root)] if n else [],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": n > 0,
        "has_tool_evidence": False,
        "source": "codebuddy-projects-jsonl",
    }


def lingma_project_paths():
    """从 Lingma / Qoder CN 的代码索引缓存读取真实项目根。
    rootPath 是明文路径（非有损编码）；索引文件不是会话，故不产出会话数。"""
    global _LINGMA_PATHS
    if _LINGMA_PATHS is not None:
        return list(_LINGMA_PATHS)
    out, seen = [], set()
    bases = [
        os.path.join(resolve_lingma_home(), "index", "tree", "v1"),
        os.path.join(resolve_lingma_home(), "qoder-cn", "index", "tree", "v1"),
        os.path.join(_home(), ".qoder-cn", "index", "tree", "v1"),
    ]
    for base in bases:
        if not os.path.isdir(base):
            continue
        try:
            names = os.listdir(base)
        except OSError:
            continue
        for name in names:
            if not name.lower().endswith(".json"):
                continue
            try:
                with open(os.path.join(base, name), "r", encoding="utf-8") as f:
                    doc = json.load(f)
                p = doc.get("rootPath") if isinstance(doc, dict) else None
            except Exception:
                continue
            if not isinstance(p, str) or not p.strip():
                continue
            key = _dsh_norm_path(p)
            if not key or key in seen:
                continue
            seen.add(key)
            out.append(os.path.normpath(p))
    _LINGMA_PATHS = out
    return list(out)


def lingma_fingerprint(root):
    """Lingma 索引只证明项目归属，不含会话；会话数如实为 0。"""
    return {
        "session_count": 0,
        "sessions": [],
        "cwd_hits": [os.path.normpath(root)],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": False,
        "has_tool_evidence": True,
        "source": "lingma-index-rootPath",
    }


def claude_code_home():
    """Claude Code 数据根：$CLAUDE_CONFIG_DIR 优先，缺省 ~/.claude。
    （与 franken_agent_detection 的 projects_root 优先级一致，忽略 XDG 分支。）"""
    env = (os.environ.get("CLAUDE_CONFIG_DIR") or "").strip()
    return os.path.abspath(env) if env else os.path.join(_home(), ".claude")


_CLAUDE_CODE_DATA = None


def _claude_code_data():
    """一次读齐 Claude Code 会话元数据，返回
    {"by_path": {norm_cwd: set(session_id)}, "paths": [原始 cwd, ...]}。

    权威布局（见 franken_agent_detection/src/connectors/claude_code.rs）：
      ~/.claude/projects/<编码 cwd>/<session-uuid>.jsonl
    会话 JSONL 的每行多为 assistant/user/queue-operation 等记录，行内带明文
    cwd 字段。首行可能是 queue-operation（无 cwd），故扫描前若干行直到命中。
    优先采信 JSONL 明文 cwd；目录名反解(_claude_decode_cwd)仅作兜底。
    只读元数据(cwd/sessionId)，不读会话正文。
    """
    global _CLAUDE_CODE_DATA
    if _CLAUDE_CODE_DATA is not None:
        return _CLAUDE_CODE_DATA
    by_path, paths, seen = {}, [], set()
    root = os.path.join(claude_code_home(), "projects")
    if os.path.isdir(root):
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames
                           if d not in ("node_modules", ".git")]
            for fn in filenames:
                if not fn.lower().endswith(".jsonl"):
                    continue
                full = os.path.join(dirpath, fn)
                cwd, sid = "", ""
                try:
                    with open(full, "r", encoding="utf-8", errors="replace") as f:
                        for i, line in enumerate(f):
                            if i >= 20 or cwd:
                                break
                            line = line.strip()
                            if not line.startswith("{"):
                                continue
                            try:
                                d = json.loads(line)
                            except Exception:
                                continue
                            if not isinstance(d, dict):
                                continue
                            c = d.get("cwd")
                            if isinstance(c, str) and c.strip():
                                cwd = c
                            s = d.get("sessionId") or d.get("session_id")
                            if isinstance(s, str) and s.strip() and not sid:
                                sid = s
                except OSError:
                    continue
                # 明文 cwd 优先；缺失时用目录名兜底反解
                if not cwd:
                    cwd = _claude_decode_cwd(os.path.basename(dirpath))
                key = _dsh_norm_path(cwd)
                if not key:
                    continue
                by_path.setdefault(key, set()).add(sid or fn[:-6])
                if key not in seen:
                    seen.add(key)
                    paths.append(os.path.normpath(cwd))
    _CLAUDE_CODE_DATA = {"by_path": by_path, "paths": paths}
    return _CLAUDE_CODE_DATA


def claude_code_project_paths():
    """Claude Code 会话里出现的真实项目根（明文 cwd，保留原大小写）。"""
    return list(_claude_code_data()["paths"])


# A 类(JSONL 行内 cwd)通用数据层：Kiro / Kimi Code / Grok / GitHub Copilot CLI
# 与 Claude Code 同构——会话集中在各自全局目录，cwd 在会话记录里，项目目录无标志。
# 复用 _build_global_session_index 的多行嗅探，把 cwd 命中的项目注入结果。
_JSONL_CWD_TOOLS = {
    # tool -> TOOL_SESSION_DIRS 的 (base, sub)
    "Kiro": (".kiro", os.path.join("sessions", "cli")),
    "Kimi Code": (".kimi-code", os.path.join("sessions")),
    "Grok": (".grok", os.path.join("sessions")),
    "GitHub Copilot CLI": (".copilot", "session-state"),
}

_JSONL_CWD_DATA = {}  # tool -> {"by_path": {norm: set(sid)}, "paths": [...]}


def _jsonl_cwd_data(tool):
    """一次读齐某工具全局会话的 cwd→session 映射（多行嗅探，按 session_id 去重）。"""
    if tool in _JSONL_CWD_DATA:
        return _JSONL_CWD_DATA[tool]
    by_path, paths, seen = {}, [], set()
    spec = _JSONL_CWD_TOOLS.get(tool)
    if spec:
        base, sub = spec
        root = os.path.join(_home(), base)
        if sub:
            root = os.path.join(root, sub)
        if os.path.isdir(root):
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames[:] = [d for d in dirnames
                               if d not in ("node_modules", ".git", ".cache")]
                for fn in filenames:
                    low = fn.lower()
                    if not (low.endswith(JSONL_EXTS) or
                            (low.endswith(".json") and ("session" in low or "state" in low))):
                        continue
                    full = os.path.join(dirpath, fn)
                    info = _sniff_jsonl_multiline(full) if low.endswith(JSONL_EXTS) \
                        else _sniff_json_doc(full)
                    if not info:
                        continue
                    cwd = info.get("cwd")
                    if not cwd:
                        continue
                    decoded = _claude_decode_cwd(cwd)
                    key = _dsh_norm_path(decoded) if decoded else ""
                    if not key:
                        continue
                    sid = info.get("session_id") or fn
                    by_path.setdefault(key, set()).add(sid)
                    if key not in seen:
                        seen.add(key)
                        paths.append(os.path.normpath(decoded))
    _JSONL_CWD_DATA[tool] = {"by_path": by_path, "paths": paths}
    return _JSONL_CWD_DATA[tool]


def _jsonl_cwd_project_paths(tool):
    return list(_jsonl_cwd_data(tool)["paths"])


def _jsonl_cwd_fingerprint(tool, root):
    n = len(_jsonl_cwd_data(tool)["by_path"].get(_dsh_norm_path(root), set()))
    return {
        "session_count": n,
        "sessions": [],
        "cwd_hits": [os.path.normpath(root)] if n else [],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": n > 0,
        "has_tool_evidence": False,
        "source": f"{tool.lower().replace(' ', '-')}-global-sessions",
    }


# SQLite 类全局数据源：Goose v1.20+ / OpenCode v1.2+ 会话库存于固定全局路径，
# sessions 表带 cwd 列(Goose=working_dir, OpenCode=directory)。项目目录无标志。
_SQLITE_CWD_TOOLS = {
    # tool -> [(db 绝对路径, sessions 表名, cwd 列名)]
    "Goose": [(os.path.join(_home(), ".local", "share", "goose", "sessions", "sessions.db"),
               "sessions", "working_dir")],
    "OpenCode": [(os.path.join(_home(), ".local", "share", "opencode", "opencode.db"),
                  "sessions", "directory")],
}
_SQLITE_CWD_DATA = {}


def _sqlite_cwd_data(tool):
    """读 SQLite 会话库的 cwd→session 映射。只读 sessions 表的 id/cwd 两列，
    不碰 messages 正文。表/列缺失或格式变化一律宽容返回空。"""
    if tool in _SQLITE_CWD_DATA:
        return _SQLITE_CWD_DATA[tool]
    by_path, paths, seen = {}, [], set()
    for db_path, table, cwd_col in _SQLITE_CWD_TOOLS.get(tool, []):
        if not os.path.isfile(db_path):
            continue
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=2)
            # 先确认 cwd 列存在(避免 schema 演进后报错)
            cols = [r[1].lower() for r in conn.execute(f"PRAGMA table_info({table})")]
            if cwd_col.lower() not in cols:
                conn.close()
                continue
            idc = "id" if "id" in cols else cols[0]
            for sid, cwd in conn.execute(
                    f"SELECT {idc}, {cwd_col} FROM {table} WHERE {cwd_col} IS NOT NULL"):
                if not isinstance(cwd, str) or not cwd.strip():
                    continue
                key = _dsh_norm_path(cwd)
                if not key:
                    continue
                by_path.setdefault(key, set()).add(str(sid))
                if key not in seen:
                    seen.add(key)
                    paths.append(os.path.normpath(cwd))
            conn.close()
        except Exception:
            continue
    _SQLITE_CWD_DATA[tool] = {"by_path": by_path, "paths": paths}
    return _SQLITE_CWD_DATA[tool]


def _sqlite_cwd_project_paths(tool):
    return list(_sqlite_cwd_data(tool)["paths"])


def _sqlite_cwd_fingerprint(tool, root):
    n = len(_sqlite_cwd_data(tool)["by_path"].get(_dsh_norm_path(root), set()))
    return {
        "session_count": n,
        "sessions": [],
        "cwd_hits": [os.path.normpath(root)] if n else [],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": n > 0,
        "has_tool_evidence": False,
        "source": f"{tool.lower().replace(' ', '-')}-sqlite-cwd",
    }


def claude_code_session_count(root):
    return len(_claude_code_data()["by_path"].get(_dsh_norm_path(root), set()))


def claude_code_fingerprint(root):
    n = claude_code_session_count(root)
    return {
        "session_count": n,
        "sessions": [],  # A 层不输出明细，避免会话正文外泄
        "cwd_hits": [os.path.normpath(root)] if n else [],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": n > 0,
        "has_tool_evidence": False,
        "source": "claude-code-projects-jsonl",
    }


# JoyCode(京东 VSCode 套壳 AI IDE)：workspaceStorage/<hash>/workspace.json 记明文项目路径
# (file:/// URL 编码)，AI 会话在同目录 JoyCode.joycoder-editor/tasks/task-<uuid>/ 下，
# 每个 task-* 目录 = 一个会话。只数目录、只读 workspace.json 的 folder 字段，不读会话正文。
_JOYCODE_DATA = None


def _joycode_roaming():
    appdata = os.environ.get("APPDATA") or os.path.join(_home(), "AppData", "Roaming")
    return os.path.join(appdata, "JoyCode")


def _joycode_data():
    global _JOYCODE_DATA
    if _JOYCODE_DATA is not None:
        return _JOYCODE_DATA
    by_path, paths, seen = {}, [], set()
    ws_root = os.path.join(_joycode_roaming(), "User", "workspaceStorage")
    if os.path.isdir(ws_root):
        for entry in os.listdir(ws_root):
            ws_dir = os.path.join(ws_root, entry)
            wj = os.path.join(ws_dir, "workspace.json")
            if not os.path.isfile(wj):
                continue
            folder = ""
            try:
                with open(wj, "r", encoding="utf-8") as f:
                    doc = json.load(f)
                folder = doc.get("folder") if isinstance(doc, dict) else ""
            except Exception:
                continue
            if not isinstance(folder, str) or not folder.strip():
                continue
            # file:///c%3A/Users/... -> c:/Users/...
            proj = urllib.parse.unquote(folder)
            for prefix in ("file:///", "file://"):
                if proj.startswith(prefix):
                    proj = proj[len(prefix):]
                    break
            proj = proj.replace("\\", "/")
            key = _dsh_norm_path(proj)
            if not key:
                continue
            # 数 tasks/task-* 会话目录
            task_root = os.path.join(ws_dir, "JoyCode.joycoder-editor", "tasks")
            sids = set()
            if os.path.isdir(task_root):
                for t in os.listdir(task_root):
                    if t.startswith("task-") and os.path.isdir(os.path.join(task_root, t)):
                        sids.add(t)
            by_path.setdefault(key, set()).update(sids)
            if key not in seen:
                seen.add(key)
                paths.append(os.path.normpath(proj))
    _JOYCODE_DATA = {"by_path": by_path, "paths": paths}
    return _JOYCODE_DATA


def joycode_project_paths():
    return list(_joycode_data()["paths"])


def joycode_fingerprint(root):
    n = len(_joycode_data()["by_path"].get(_dsh_norm_path(root), set()))
    return {
        "session_count": n,
        "sessions": [],
        "cwd_hits": [os.path.normpath(root)] if n else [],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": n > 0,
        "has_tool_evidence": False,
        "source": "joycode-workspace-tasks",
    }


# Qoder CN / 通义灵码 会话库：~/.lingma/db/local.db 的 chat_session 表，
# project_id / project_uri 是明文项目路径、session_id 是会话主键。
# 此前的 lingma 层只读 index/tree/v1/*.json 的 rootPath（代码索引，会话数如实为 0）；
# 本层读真正会话表，把会话数做实。只取 project_id + session_id 两列，不读会话正文。
_QODER_SESSION_DATA = None


def _resolve_lingma_db():
    local = os.environ.get("LOCALAPPDATA") or os.path.join(_home(), "AppData", "Local")
    candidates = [
        os.path.join(local, ".lingma", "db", "local.db"),
        os.path.join(_home(), ".lingma", "db", "local.db"),
        os.path.join(_home(), ".qoder-cn", "db", "local.db"),
    ]
    for p in candidates:
        if os.path.isfile(p):
            return p
    return None


def _qoder_session_data():
    global _QODER_SESSION_DATA
    if _QODER_SESSION_DATA is not None:
        return _QODER_SESSION_DATA
    by_path, paths, seen = {}, [], set()
    db = _resolve_lingma_db()
    if db:
        try:
            conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=2)
            cols = [r[1].lower() for r in conn.execute("PRAGMA table_info(chat_session)")]
            if "project_id" in cols and "session_id" in cols:
                for pid, sid in conn.execute(
                        "SELECT project_id, session_id FROM chat_session"):
                    if not isinstance(pid, str) or not pid.strip():
                        continue
                    key = _dsh_norm_path(pid)
                    if not key:
                        continue
                    by_path.setdefault(key, set()).add(str(sid))
                    if key not in seen:
                        seen.add(key)
                        paths.append(os.path.normpath(pid))
            conn.close()
        except Exception:
            pass
    _QODER_SESSION_DATA = {"by_path": by_path, "paths": paths}
    return _QODER_SESSION_DATA


def qoder_session_project_paths():
    return list(_qoder_session_data()["paths"])


def qoder_session_fingerprint(root):
    n = len(_qoder_session_data()["by_path"].get(_dsh_norm_path(root), set()))
    return {
        "session_count": n,
        "sessions": [],
        "cwd_hits": [os.path.normpath(root)] if n else [],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": n > 0,
        "has_tool_evidence": False,
        "source": "qoder-chat-session-db",
    }


# OpenHands 会话：~/.openhands/conversations/<conv-id>/events/event-*.json，
# cwd 在每个 event JSON 的 /observation/metadata/working_dir（确定性，非启发式）。
# 每个 <conv-id> 目录 = 一个会话。只读 event JSON 的 working_dir 一个字段定位项目，
# 不读会话正文；base_state.json 无 cwd，故须遍历 events 取首个非空 working_dir。
_OPENHANDS_DATA = None


def _openhands_home():
    env = (os.environ.get("OPENHANDS_HOME") or "").strip()
    return os.path.abspath(env) if env else os.path.join(_home(), ".openhands")


def _openhands_data(limit_conv=2000, limit_events=200):
    """扫 ~/.openhands/conversations/<id>/events/*.json 的 working_dir。
    返回 {"by_path": {norm_cwd: set(conv_id)}, "paths": [原始 cwd, ...]}。"""
    global _OPENHANDS_DATA
    if _OPENHANDS_DATA is not None:
        return _OPENHANDS_DATA
    by_path, paths, seen = {}, [], set()
    root = os.path.join(_openhands_home(), "conversations")
    if os.path.isdir(root):
        conv_count = 0
        for conv_id in sorted(os.listdir(root)):
            if conv_count >= limit_conv:
                break
            conv_dir = os.path.join(root, conv_id)
            if not os.path.isdir(conv_dir):
                continue
            events_dir = os.path.join(conv_dir, "events")
            cwd = ""
            # 事件文件名 event-NNNNN-<uuid>.json，字典序≈时间序；找到首个 working_dir 即止
            event_files = []
            if os.path.isdir(events_dir):
                event_files = sorted(
                    f for f in os.listdir(events_dir)
                    if f.startswith("event-") and f.endswith(".json"))
            for fn in event_files[:limit_events]:
                if cwd:
                    break
                try:
                    with open(os.path.join(events_dir, fn), "r",
                              encoding="utf-8", errors="replace") as f:
                        doc = json.load(f)
                except Exception:
                    continue
                if not isinstance(doc, dict):
                    continue
                obs = doc.get("observation")
                meta = obs.get("metadata") if isinstance(obs, dict) else None
                wd = meta.get("working_dir") if isinstance(meta, dict) else None
                if isinstance(wd, str) and wd.strip():
                    cwd = wd
            # 兜底：个别版本把 cwd 放在顶层 working_dir / cwd 字段
            if not cwd:
                for fallback in ("base_state.json",):
                    bp = os.path.join(conv_dir, fallback)
                    if os.path.isfile(bp):
                        try:
                            with open(bp, "r", encoding="utf-8", errors="replace") as f:
                                bs = json.load(f)
                            for key in ("working_dir", "cwd"):
                                v = bs.get(key) if isinstance(bs, dict) else None
                                if isinstance(v, str) and v.strip():
                                    cwd = v
                                    break
                        except Exception:
                            pass
                    if cwd:
                        break
            conv_count += 1
            if not cwd:
                continue
            key = _dsh_norm_path(cwd)
            if not key:
                continue
            by_path.setdefault(key, set()).add(conv_id)
            if key not in seen:
                seen.add(key)
                paths.append(os.path.normpath(cwd))
    _OPENHANDS_DATA = {"by_path": by_path, "paths": paths}
    return _OPENHANDS_DATA


def openhands_project_paths():
    return list(_openhands_data()["paths"])


def openhands_fingerprint(root):
    n = len(_openhands_data()["by_path"].get(_dsh_norm_path(root), set()))
    return {
        "session_count": n,
        "sessions": [],
        "cwd_hits": [os.path.normpath(root)] if n else [],
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": n > 0,
        "has_tool_evidence": False,
        "source": "openhands-conversations-events",
    }


def global_source_fingerprint(tool, root):
    """全局数据源工具的统一指纹入口；非本类工具返回 None。"""
    if tool == DSH_TOOL:
        return dsh_fingerprint(root)
    if tool == CODEBUDDY_TOOL:
        return codebuddy_fingerprint(root)
    if tool == LINGMA_TOOL:
        # Qoder CN / 通义灵码：优先用 chat_session 会话库；无会话库时回落索引层
        return qoder_session_fingerprint(root)
    if tool == CLAUDE_CODE_TOOL:
        return claude_code_fingerprint(root)
    if tool == JOYCODE_TOOL:
        return joycode_fingerprint(root)
    if tool == OPENHANDS_TOOL:
        return openhands_fingerprint(root)
    if tool in (KIRO_TOOL, KIMI_CODE_TOOL, GROK_TOOL, COPILOT_CLI_TOOL):
        return _jsonl_cwd_fingerprint(tool, root)
    if tool in (GOOSE_TOOL, OPENCODE_TOOL):
        return _sqlite_cwd_fingerprint(tool, root)
    return None


def _tool_global_session_roots(tool):
    """返回该工具全局会话根目录列表(可能为空)。"""
    spec = TOOL_SESSION_DIRS.get(tool)
    if not spec:
        return []
    base, sub = spec
    root = os.path.join(_home(), base)
    if sub:
        root = os.path.join(root, sub)
    return [root]


def _build_global_session_index(tool, limit=2000):
    """懒构建 tool 的全局会话索引: {norm_cwd: [{session_id, file, cwd}]}。

    扫描全局会话目录下的 JSONL/JSON 会话文件，多行嗅探 cwd(部分工具首行
    是 meta/queue-operation)。结果缓存，仅构建一次。只读元数据不读正文。
    """
    if tool in _GLOBAL_SESSION_CACHE:
        return _GLOBAL_SESSION_CACHE[tool]
    index = {}
    for root in _tool_global_session_roots(tool):
        if not os.path.isdir(root):
            continue
        count = 0
        for dirpath, dirnames, filenames in os.walk(root):
            if count >= limit:
                break
            dirnames[:] = [d for d in dirnames if d not in
                           ("node_modules", ".git", ".cache")]
            for fn in filenames:
                if count >= limit:
                    break
                low = fn.lower()
                # JSONL 会话(Claude/Codex/Kiro/Qwen) + 单文档 JSON 会话(Qwen session-*.json)
                is_session_file = low.endswith(JSONL_EXTS) or (
                    low.endswith(".json") and ("session" in low or "chat" in low))
                if not is_session_file:
                    continue
                full = os.path.join(dirpath, fn)
                # 多行嗅探：Codex/Kiro 首行可能是 meta，cwd 在后续行
                info = _sniff_jsonl_multiline(full) if low.endswith(JSONL_EXTS) \
                    else _sniff_json_doc(full)
                if not info:
                    continue
                count += 1
                cwd = info.get("cwd")
                if not cwd:
                    continue
                decoded = _claude_decode_cwd(cwd)
                if not decoded:
                    continue
                key = os.path.normcase(decoded.replace("/", "\\"))
                # 同一会话可能同时有 .jsonl 与 .json(Kiro)，按 session_id 去重
                sid = info.get("session_id") or full
                bucket = index.setdefault(key, [])
                if any(s.get("session_id") == info.get("session_id")
                       and info.get("session_id") for s in bucket):
                    continue
                bucket.append({
                    "session_id": info.get("session_id"),
                    "file": full,
                    "cwd_raw": cwd,
                })
    _GLOBAL_SESSION_CACHE[tool] = index
    return index


def match_global_sessions(tool, root):
    """把全局会话目录里 cwd 命中该项目的会话匹配回来。
    返回 [{session_id, file, project_root, cwd_raw}, ...]。"""
    index = _build_global_session_index(tool)
    if not index:
        return []
    root_norm = os.path.normcase(os.path.normpath(root).replace("/", "\\"))
    matches = []
    # 精确命中 + 祖先命中(会话 cwd 是项目内子目录，或项目是会话 cwd 的子目录)
    for cwd_key, sessions in index.items():
        if cwd_key == root_norm or cwd_key.startswith(root_norm + "\\"):
            for s in sessions:
                matches.append({**s, "project_root": os.path.normpath(root)})
    return matches

# 会话表关键字(SQLite)
SESSION_TABLE_KEYS = ("session", "message", "transcript", "rollout")
# JSONL 会话关键字
JSONL_MESSAGE_KEYS = ("type", "role")
JSONL_TOOL_KEYS = ("tool_use", "tool_result", "model", "sessionId", "session_id")

# 目录遍历上限(防止超大项目拖慢扫描)
MAX_SESSION_DIRS = 400
MAX_SESSION_FILES = 200


def _claude_decode_cwd(encoded):
    """反解 Claude Code 的项目目录名编码，返回明文路径；非编码形式原样返回。

    Claude Code 把项目 cwd 编码成目录名存于 ~/.claude/projects/：
      Unix:   /home/deploy/apps/api -> -home-deploy-apps-api
      Windows: D:\\python\\PythonProject2 -> D--python-PythonProject2
              （盘符后跟两个连字符，路径分隔符各一个连字符）
    优先采信会话 JSONL 内的明文 cwd（见 claude_code_data），本函数用于
    目录名兜底反解，故对「段内含连字符」的目录名不做无损还原（会保守返回原样，
    由 JSONL 明文 cwd 补齐真实路径）。
    """
    if not encoded or not isinstance(encoded, str):
        return encoded
    # Unix 形式：-a-b-c
    if encoded.startswith("-") and "-" in encoded[1:]:
        segs = [s for s in encoded.split("-") if s]
        if segs and all(re.match(r"^[A-Za-z0-9_.]+$", s) for s in segs):
            return "/" + "/".join(segs)
    # Windows 形式：盘符 + 两个连字符，如 D--python-PythonProject2
    m = re.match(r"^([A-Za-z])--(.+)$", encoded)
    if m:
        drive = m.group(1)
        rest = m.group(2)
        # 仅当各段都是「无连字符」的常规字符时才还原，避免把段内连字符当分隔符
        segs = [s for s in rest.split("-") if s]
        if segs and all(re.match(r"^[A-Za-z0-9_.]+$", s) for s in segs):
            return drive + ":/" + "/".join(segs)
    return encoded


def _safe_read_first(path, max_bytes=8 * 1024):
    """读取文件开头若干字节，处理 gzip/普通文本，返回 str 或 None。"""
    try:
        with open(path, "rb") as f:
            head = f.read(max_bytes)
    except OSError:
        return None
    if not head:
        return None
    # gzip 魔数
    if head[:2] == b"\x1f\x8b":
        try:
            return gzip.decompress(head).decode("utf-8", "replace")
        except Exception:
            return None
    # zstd 魔数(0x28 0xB5 0x2F 0xFD)，无库则跳过
    if head[:4] == b"\x28\xb5\x2f\xfd":
        return None
    return head.decode("utf-8", "replace")


def _sniff_jsonl(path):
    """解析 JSONL 首行，返回 dict 或 None。"""
    text = _safe_read_first(path)
    if not text:
        return None
    first_line = text.splitlines()[0] if text.splitlines() else ""
    first_line = first_line.strip()
    if not first_line.startswith("{"):
        return None
    try:
        obj = json.loads(first_line)
    except Exception:
        return None
    if not isinstance(obj, dict):
        return None
    keys = set(obj.keys())
    # 判断是否像 AI 会话消息
    is_message = bool(keys & set(JSONL_MESSAGE_KEYS)) or bool(
        keys & set(JSONL_TOOL_KEYS))
    if not is_message:
        return None
    return {
        "type": obj.get("type"),
        "role": obj.get("role"),
        "session_id": obj.get("sessionId") or obj.get("session_id"),
        "cwd": obj.get("cwd"),
        "model": obj.get("model"),
        "has_tool_use": bool(keys & {"tool_use", "tool_use_id"}),
        "has_tool_result": "tool_result" in keys,
    }


def _sniff_jsonl_multiline(path, max_lines=20):
    """扫描 JSONL 前若干行，返回 {cwd, session_id} 或 None。

    部分工具(Codex rollout / Kiro event log)首行是 meta/queue-operation，
    cwd 出现在后续行；逐行找到第一个非空 cwd 即止。只读元数据，不读正文。
    """
    cwd, sid = "", ""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for i, line in enumerate(f):
                if i >= max_lines or cwd:
                    break
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                if not isinstance(d, dict):
                    continue
                if not cwd:
                    c = d.get("cwd")
                    if isinstance(c, str) and c.strip():
                        cwd = c
                if not sid:
                    s = d.get("sessionId") or d.get("session_id")
                    if isinstance(s, str) and s.strip():
                        sid = s
    except OSError:
        return None
    if not cwd and not sid:
        return None
    return {"cwd": cwd or None, "session_id": sid or None}


def _sniff_json_doc(path):
    """解析单文档 JSON 会话(Qwen session-*.json / Kiro sidecar)，返回
    {cwd, session_id} 或 None。cwd 可能在顶层，也可能嵌在 record/history。"""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            doc = json.load(f)
    except Exception:
        return None
    if not isinstance(doc, dict):
        return None
    cwd, sid = "", ""
    c = doc.get("cwd")
    if isinstance(c, str) and c.strip():
        cwd = c
    s = doc.get("sessionId") or doc.get("session_id") or doc.get("id")
    if isinstance(s, str) and s.strip():
        sid = s
    # Qwen: cwd 可能嵌在 record / history 子对象
    if not cwd:
        for sub in ("record", "history", "session", "metadata", "config"):
            node = doc.get(sub)
            if isinstance(node, dict):
                c = node.get("cwd")
                if isinstance(c, str) and c.strip():
                    cwd = c
                    break
    if not cwd and not sid:
        return None
    return {"cwd": cwd or None, "session_id": sid or None}


def _sniff_sqlite(path):
    """检查 SQLite 是否含会话表，返回 dict 或 None。"""
    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True,
                               timeout=2)
    except Exception:
        return None
    try:
        cur = conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        tables = [r[0].lower() for r in cur.fetchall()]
    except Exception:
        tables = []
    finally:
        try:
            conn.close()
        except Exception:
            pass
    if not tables:
        return None
    hit = [t for t in tables if any(k in t for k in SESSION_TABLE_KEYS)]
    if not hit:
        return None
    return {"tables": hit[:10]}


def _sniff_sidecar(dirpath):
    """session.json + messages.json 侧车。返回 dict 或 None。"""
    session_path = os.path.join(dirpath, "session.json")
    messages_path = os.path.join(dirpath, "messages.json")
    if not (os.path.isfile(session_path) or os.path.isfile(messages_path)):
        return None
    info = {"session_file": os.path.isfile(session_path),
            "messages_file": os.path.isfile(messages_path)}
    # 尝试读取 session.json 的 cwd
    if os.path.isfile(session_path):
        text = _safe_read_first(session_path)
        if text:
            try:
                obj = json.loads(text.splitlines()[0] if text.splitlines() else text)
                if isinstance(obj, dict):
                    info["cwd"] = obj.get("cwd") or obj.get("project_dir") or obj.get("root")
                    info["session_id"] = obj.get("sessionId") or obj.get("session_id") or obj.get("id")
            except Exception:
                pass
    return info


def fingerprint_project(root, tool, scan_session=True):
    """对一个项目根做内容签名。返回 dict：
    {
      "session_count": int,
      "sessions": [ {tool, project_root, session_id, carrier, confidence} ... ],
      "cwd_hits": set(project_root),      # 由 JSONL/侧车 cwd 反推
      "companion_files": [...],
      "aux": {"binaries": n, "vector-db": n, ...},
      "sensitive_present": [...],
      "has_session_evidence": bool,
      "has_tool_evidence": bool,
    }
    """
    # 全局数据源工具(dsh / CodeBuddy / Qoder CN)的会话与项目映射都在
    # 用户全局目录里，项目内既没有可嗅探的会话文件、也可能根本没有标志目录，
    # 通用 JSONL/SQLite 嗅探读不到还会误数，统一走各自的元数据层。
    special = global_source_fingerprint(tool, root)
    if special is not None:
        return special
    result = {
        "session_count": 0,
        "sessions": [],
        "cwd_hits": set(),
        "companion_files": [],
        "aux": {},
        "sensitive_present": [],
        "has_session_evidence": False,
        "has_tool_evidence": False,
    }
    if not root or not os.path.isdir(root):
        return result

    # 1) 项目级伴随文件
    for cf in COMPANION_FILES:
        if os.path.exists(os.path.join(root, cf)):
            result["companion_files"].append(cf)

    # 2) 辅助痕迹目录(根级 + 一层，避免深入)
    for cat, names in AUX_DIRS.items():
        count = 0
        try:
            entries = os.listdir(root)
        except OSError:
            entries = []
        for name in entries:
            low = name.lower()
            if any(low == n.lower() or low == n for n in names):
                full = os.path.join(root, name)
                if os.path.isdir(full):
                    count += 1
        if count:
            result["aux"][cat] = count

    # 3) 敏感文件只记存在
    for sn in SENSITIVE_NAMES:
        if os.path.exists(os.path.join(root, sn)):
            result["sensitive_present"].append(sn)

    if not scan_session:
        return result

    # 4) 会话痕迹扫描(受深度/数量上限约束，避免大项目拖慢)
    sessions = result["sessions"]
    seen_keys = set()
    visited_dirs = 0

    def _consider_file(full, carrier, confidence):
        nonlocal result
        if full.lower().endswith((".jsonl", ".jsonl.zst", ".jsonl.zstd")):
            info = _sniff_jsonl(full)
        elif full.lower().endswith(SQLITE_EXTS):
            info = _sniff_sqlite(full)
        else:
            return
        if not info:
            return
        # 由 cwd 反推真实 project_root
        cwd_raw = info.get("cwd") if isinstance(info, dict) else None
        real_root = _claude_decode_cwd(cwd_raw) if cwd_raw else None
        if real_root and os.path.isdir(real_root):
            result["cwd_hits"].add(os.path.normpath(real_root))
        session_id = info.get("session_id") if isinstance(info, dict) else None
        key = (tool, os.path.normpath(real_root or root), session_id or "")
        if key in seen_keys:
            return
        seen_keys.add(key)
        sessions.append({
            "tool": tool,
            "project_root": os.path.normpath(real_root or root),
            "session_id": session_id,
            "carrier": carrier,
            "confidence": confidence,
            "cwd_raw": cwd_raw,
        })
        result["session_count"] += 1
        result["has_session_evidence"] = True
        if isinstance(info, dict) and (info.get("has_tool_use")
                                      or info.get("has_tool_result")):
            result["has_tool_evidence"] = True

    # 4a) 根级 JSONL/DB 直接命中
    try:
        entries = os.listdir(root)
    except OSError:
        entries = []
    for name in entries:
        if len(sessions) >= MAX_SESSION_FILES:
            break
        full = os.path.join(root, name)
        low = name.lower()
        if low.endswith(JSONL_EXTS) or low.endswith(SQLITE_EXTS):
            _consider_file(full, "root-file", "high")
        elif name in SIDECAR_NAMES:
            info = _sniff_sidecar(root)
            if info:
                sessions.append({
                    "tool": tool,
                    "project_root": os.path.normpath(root),
                    "session_id": info.get("session_id"),
                    "carrier": "sidecar",
                    "confidence": "medium",
                    "cwd_raw": info.get("cwd"),
                })
                result["session_count"] += 1
                result["has_session_evidence"] = True

    # 4b) 递归找 .claude/projects、.workbuddy、.codex 等会话子目录
    for dirpath, dirnames, filenames in os.walk(root):
        if visited_dirs >= MAX_SESSION_DIRS:
            break
        visited_dirs += 1
        # 深潜限制
        depth = dirpath[len(root):].count(os.sep)
        if depth > 6:
            dirnames[:] = []
            continue
        # 跳过依赖/构建目录
        dirnames[:] = [d for d in dirnames if d.lower() not in
                       ("node_modules", ".git", "venv", ".venv", "dist",
                        "build", "target", "__pycache__", ".cache")]
        for fn in filenames:
            if len(sessions) >= MAX_SESSION_FILES:
                break
            low = fn.lower()
            full = os.path.join(dirpath, fn)
            if low.endswith(JSONL_EXTS):
                _consider_file(full, "jsonl", "high")
            elif low.endswith(SQLITE_EXTS):
                _consider_file(full, "sqlite", "medium")

    # 去重 cwd_hits(已 set)
    result["cwd_hits"] = sorted(result["cwd_hits"])

    # 5) 全局会话目录匹配(WorkBuddy/Claude/Codex 等把会话放在全局配置目录)
    global_sessions = match_global_sessions(tool, root)
    for gs in global_sessions:
        key = (tool, os.path.normpath(gs["project_root"]), gs["session_id"] or "")
        if key in seen_keys:
            continue
        seen_keys.add(key)
        sessions.append({
            "tool": tool,
            "project_root": os.path.normpath(gs["project_root"]),
            "session_id": gs["session_id"],
            "carrier": "global-session",
            "confidence": "high",
            "cwd_raw": gs["cwd_raw"],
        })
        result["session_count"] += 1
        result["has_session_evidence"] = True

    return result


def redact_sensitive(paths):
    """打码敏感路径(只输出路径存在与否，不含内容)。"""
    return [{"path": p, "present": True} for p in paths]


def summarize_fingerprint(fp):
    """生成人类可读摘要。"""
    if not fp:
        return "无指纹信息"
    parts = []
    if fp.get("has_session_evidence"):
        parts.append(f"会话证据 {fp.get('session_count', 0)} 个")
    if fp.get("companion_files"):
        parts.append("伴随文件:" + ",".join(fp["companion_files"]))
    if fp.get("aux"):
        parts.append("辅助痕迹:" + ",".join(f"{k}x{v}" for k, v in fp["aux"].items()))
    if fp.get("sensitive_present"):
        parts.append("敏感文件:" + ",".join(fp["sensitive_present"]) + "(已打码)")
    if fp.get("cwd_hits"):
        parts.append("真实项目根:" + ",".join(fp["cwd_hits"][:3]))
    return " | ".join(parts) if parts else "无会话/痕迹证据"
