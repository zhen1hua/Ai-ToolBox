# -*- coding: utf-8 -*-
"""WorkBuddy 官方本地账号适配层。

跟随官方账号库：不自己登录、不碰 token，一切调用经官方客户端本地 IPC（wbipc）
透传，自动携带官方客户端当前登录账号的凭据。登录失效、token 过期等全部由
官方客户端自己续期，本适配层零维护。

来源声明（依项目规范标注引用）：
- IPC 协议客户端 workbuddy_ipc.py 原样取自 WorkBuddy 5.12.3 内置技能
  workbuddy-builtin/skills/library/workbuddy_ipc/（官方随包分发，未修改）。

两个入口：

    from official_account import list_local_accounts, call_api
    accounts = list_local_accounts()      # 官方本地账号库清单（含最近活跃）
    r = call_api("POST", "/space/api/agent/v1/list-user-spaces",
                 body={"scene": "agent", "limit": 20, "offset": 0})

命令行：
    python official_account.py accounts
    python official_account.py api POST /space/api/agent/v1/list-user-spaces --body '{"scene":"agent","limit":5,"offset":0}'
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import sqlite3
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from workbuddy_ipc import (  # noqa: E402
    ConsentRequired,
    NotWorkBuddyEnv,
    WbipcError,
    connect,
)

WORKBUDDY_DIR = os.path.join(os.path.expanduser("~"), ".workbuddy")
DB_PATH = os.path.join(WORKBUDDY_DIR, "workbuddy.db")
SNAPSHOT_PATH = os.path.join(WORKBUDDY_DIR, "storage", "skeleton", "account-snapshot.json")
REQUEST_PIPE = "wb.request"
REQUEST_METHOD = "http.fetch"

_channel = None  # (client, pipe) 复用连接


# ─── 官方本地账号库（清单） ───


def read_official_snapshot() -> dict | None:
    """读官方客户端落盘的当前账号快照（含昵称）。

    官方写入：渲染进程经 `account-snapshot:persist` IPC → 主进程写
    `storage/skeleton/account-snapshot.json`（结构 {primary: {version:1, uid,
    nickname, type, editionType, avatarUrl, isPro, savedAt, ...}}，校验规则
    与官方一致：version==1、uid/nickname 为字符串、savedAt 为有限数字）。
    仅覆盖**当前登录**账号；历史账号本地无昵称快照。
    """
    try:
        with open(SNAPSHOT_PATH, "r", encoding="utf-8") as fh:
            snap = json.load(fh).get("primary")
    except (OSError, ValueError):
        return None
    if not isinstance(snap, dict):
        return None
    if (
        snap.get("version") != 1
        or not isinstance(snap.get("uid"), str)
        or not snap.get("uid")
        or not isinstance(snap.get("nickname"), str)
        or not isinstance(snap.get("savedAt"), (int, float))
    ):
        return None
    return snap


def list_local_accounts() -> list:
    """读官方本地账号库：db 会话记录 + user-<uuid>-personal 目录 + settings.json。

    返回按最近活跃降序的账号列表，字段：
      uid / last_active（ISO，可能为 None）/ session_count / personal_dir / sources
    注意：这是本地留存的历史账号清单；实际调用走的是客户端当前登录账号。
    """
    stats = {}
    try:
        con = sqlite3.connect("file:%s?mode=ro" % DB_PATH.replace("\\", "/"), uri=True)
        for uid, cnt, last_ms in con.execute(
            "SELECT user_id, COUNT(*), MAX(updated_at) FROM sessions "
            "WHERE user_id IS NOT NULL AND user_id != '' GROUP BY user_id"
        ):
            stats[uid] = {"session_count": cnt, "last_ms": last_ms}
        con.close()
    except sqlite3.Error:
        pass

    personal = {}
    for p in glob.glob(os.path.join(WORKBUDDY_DIR, "user-*-personal")):
        name = os.path.basename(p)[: -len("-personal")]
        uid = name[len("user-"):] if name.startswith("user-") else name
        personal[uid] = p
    uids = set(stats) | set(personal)

    settings_users = []
    try:
        with open(os.path.join(WORKBUDDY_DIR, "settings.json"), "r", encoding="utf-8") as fh:
            settings = json.load(fh)
        settings_users = [
            k for k in (settings.get("claw", {}).get("users") or {}).keys() if k in uids
        ]
    except (OSError, ValueError):
        pass

    accounts = []
    snap = read_official_snapshot() or {}
    snap_uid = snap.get("uid")
    for uid in uids:
        st = stats.get(uid, {})
        last_ms = st.get("last_ms")
        is_current = uid == snap_uid
        accounts.append(
            {
                "uid": uid,
                "nickname": snap.get("nickname") if is_current else None,
                "is_current": is_current,
                "avatar_url": snap.get("avatarUrl") if is_current else None,
                "edition_type": snap.get("editionType") if is_current else None,
                "last_active": (
                    time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(last_ms / 1000))
                    if last_ms
                    else None
                ),
                "session_count": st.get("session_count", 0),
                "personal_dir": personal.get(uid),
                "sources": {
                    "db": uid in stats,
                    "personal_dir": uid in personal,
                    "settings": uid in settings_users,
                    "snapshot": is_current,
                },
            }
        )
    # 当前账号永远置顶，其余按最近活跃降序
    current = [a for a in accounts if a["is_current"]]
    others = sorted(
        [a for a in accounts if not a["is_current"]],
        key=lambda a: a["last_active"] or "",
        reverse=True,
    )
    return current + others


def current_login_state() -> dict:
    """官方客户端在线状态：wbipc 端点是否可握手（可握手=客户端在跑且已登录）。"""
    ep = os.path.join(WORKBUDDY_DIR, "wbipc", "endpoint.json")
    if not os.path.exists(ep):
        return {"online": False, "reason": "wbipc endpoint.json 不存在（客户端未运行）"}
    try:
        client = connect(client_id="account-adapter", client_kind="skill")
        pipes = list(client.pipes)
        client.close()
        return {"online": True, "pipes": pipes}
    except NotWorkBuddyEnv as e:
        return {"online": False, "reason": str(e)}
    except ConsentRequired:
        return {"online": False, "reason": "客户端在运行，但未授权（请在 WorkBuddy 内确认授权）"}
    except WbipcError as e:
        return {"online": False, "reason": "%s: %s" % (e.code, e.message)}


# ─── 官方通道调用（跟随官方登录账号） ───


def _channel():
    global _channel
    if _channel is not None:
        return _channel
    client = connect(client_id="account-adapter", client_kind="skill")
    if REQUEST_PIPE not in (client.pipes or []):
        client.close()
        raise WbipcError("E_NO_PIPE", "宿主未开放 %s 通道；请确认客户端已登录并授权" % REQUEST_PIPE)
    pipe = client.get_pipe(REQUEST_PIPE)
    if REQUEST_METHOD not in (pipe.methods or []):
        client.close()
        raise WbipcError("E_NO_METHOD", "宿主未提供 %s 方法；请升级 WorkBuddy 客户端" % REQUEST_METHOD)
    _channel = (client, pipe)
    return _channel


def call_api(method: str, path: str, *, params=None, body=None, timeout: float = 30.0,
             extra_headers=None):
    """经官方 IPC 调用官方 REST API（自动携带当前登录账号凭据）。

    method: GET/POST...  path: 如 /space/api/agent/v1/list-user-spaces
    返回响应 JSON dict（附 traceid）。HTTP/业务错误统一抛 HttpError；
    登录/token 全由官方客户端托管。
    """
    from workbuddy_ipc import http_request  # 官方透传实现

    headers = {"content-type": "application/json"} if body is not None else {}
    headers.update(extra_headers or {})
    return http_request(
        method.upper(), path, params=params, body=body, timeout=timeout,
        extra_headers=headers or None,
    )


def close():
    global _channel
    if _channel is not None:
        _channel[0].close()
        _channel = None


# ─── CLI ───


def _cli():
    ap = argparse.ArgumentParser(description="WorkBuddy 官方账号适配器")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("accounts", help="列出官方本地账号库")
    sub.add_parser("me", help="当前登录账号（官方快照，含昵称）")
    sub.add_parser("status", help="官方客户端在线状态")
    p_api = sub.add_parser("api", help="经官方通道调用 API")
    p_api.add_argument("method")
    p_api.add_argument("path")
    p_api.add_argument("--body", default=None, help="JSON 字符串")
    p_api.add_argument("--params", default=None, help="JSON 字符串")
    args = ap.parse_args()

    if args.cmd == "accounts":
        print(json.dumps(list_local_accounts(), ensure_ascii=False, indent=2))
    elif args.cmd == "me":
        print(json.dumps(read_official_snapshot(), ensure_ascii=False, indent=2))
    elif args.cmd == "status":
        print(json.dumps(current_login_state(), ensure_ascii=False, indent=2))
    elif args.cmd == "api":
        result = call_api(
            args.method, args.path,
            params=json.loads(args.params) if args.params else None,
            body=json.loads(args.body) if args.body else None,
        )
        print(json.dumps(result, ensure_ascii=False, indent=2)[:4000])


if __name__ == "__main__":
    _cli()
