# -*- coding: utf-8 -*-
"""WorkBuddy 应用商店适配层（免登录）。

应用商店（连接器/插件/专家市场）的数据全部来自**公开静态源**，不需要任何
账号登录，官方客户端没登录、甚至没运行都能用：

  - WorkBuddy 连接器市场静态包（腾讯 COS，公开）：
      https://static.workbuddy.cn/connector-agent-plugins/connector-plugins.zip
  - CodeBuddy 插件市场静态包（URL 记录在官方本地缓存
      plugins/marketplaces/codebuddy-plugins-official/.zip-metadata.json）

而官方客户端本地的市场缓存（~/.workbuddy/connectors-marketplace-sources/
与 ~/.workbuddy/plugins/marketplaces/）本身就是同一份 marketplace.json
格式，直接作为离线兜底。

刷新策略：先试公开 zip（只抽 marketplace.json，存到本适配器 cache/），
失败/离线时回落官方本地缓存。不影响、不写官方目录。

命令行：
    python market_store.py search 腾讯文档
    python market_store.py list [--market connectors|plugins|experts]
    python market_store.py detail tdx-connector
    python market_store.py refresh      # 从公开静态源刷新缓存
"""
from __future__ import annotations

import argparse
import io
import json
import os
import zipfile
import urllib.request

WORKBUDDY_DIR = os.path.join(os.path.expanduser("~"), ".workbuddy")
CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "cache")

CONNECTOR_ZIP_URL = "https://static.workbuddy.cn/connector-agent-plugins/connector-plugins.zip"

# 各市场的官方本地缓存位置与远端刷新源
MARKETS = {
    "connectors": {
        "title": "WorkBuddy 连接器市场",
        "local": [
            os.path.join(WORKBUDDY_DIR, "connectors-marketplace-sources",
                         "workbuddy-connector-plugins-official",
                         ".codebuddy-plugin", "marketplace.json"),
        ],
        "remote": CONNECTOR_ZIP_URL,
        "remote_entry": ".codebuddy-plugin/marketplace.json",
    },
    "plugins": {
        "title": "CodeBuddy 插件市场",
        "local": [
            os.path.join(WORKBUDDY_DIR, "plugins", "marketplaces",
                         "codebuddy-plugins-official",
                         ".codebuddy-plugin", "marketplace.json"),
        ],
        "remote": None,  # URL 运行时从官方 .zip-metadata.json 读取
        "remote_meta": os.path.join(WORKBUDDY_DIR, "plugins", "marketplaces",
                                    "codebuddy-plugins-official", ".zip-metadata.json"),
        "remote_entry": ".codebuddy-plugin/marketplace.json",
    },
    "experts": {
        "title": "专家市场",
        "local": [
            os.path.join(WORKBUDDY_DIR, "plugins", "marketplaces",
                         "experts", ".codebuddy-plugin", "marketplace.json"),
        ],
        "remote": None,
    },
}


def _load_marketplace(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict) or not isinstance(data.get("plugins"), list):
        raise ValueError("bad marketplace.json: %s" % path)
    return data


def _extract_marketplace_json(zip_path_or_file, entry: str) -> dict:
    with zipfile.ZipFile(zip_path_or_file) as zf:
        names = zf.namelist()
        target = entry if entry in names else next(
            (n for n in names if n.endswith("/" + entry) or n.endswith(entry)), None)
        if not target:
            raise FileNotFoundError("marketplace.json not found in zip")
        with zf.open(target) as fh:
            return json.loads(fh.read().decode("utf-8"))


def _remote_url(key: str) -> str | None:
    meta = MARKETS[key]
    if meta.get("remote"):
        return meta["remote"]
    mp = meta.get("remote_meta")
    if mp and os.path.exists(mp):
        try:
            with open(mp, "r", encoding="utf-8") as fh:
                return json.load(fh).get("url")
        except (OSError, ValueError):
            return None
    return None


def refresh(key: str | None = None) -> dict:
    """从公开静态源刷新各市场缓存到本适配器 cache/。失败返回原因，不影响本地兜底。"""
    keys = [key] if key else ["connectors", "plugins"]
    report = {}
    for k in keys:
        meta = MARKETS[k]
        url = _remote_url(k)
        if not url:
            report[k] = {"ok": False, "reason": "无远端刷新源，使用本地缓存"}
            continue
        try:
            os.makedirs(CACHE_DIR, exist_ok=True)
            tmp = os.path.join(CACHE_DIR, "%s.zip" % k)
            req = urllib.request.Request(url, headers={"User-Agent": "account-adapter"})
            with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
                out.write(resp.read())
            data = _extract_marketplace_json(tmp, meta["remote_entry"])
            os.remove(tmp)
            with open(os.path.join(CACHE_DIR, "%s-marketplace.json" % k), "w",
                      encoding="utf-8") as fh:
                json.dump(data, fh, ensure_ascii=False, indent=2)
            report[k] = {"ok": True, "count": len(data["plugins"]), "url": url}
        except Exception as e:  # noqa: BLE001 刷新失败属预期，回落本地
            report[k] = {"ok": False, "reason": str(e)}
    return report


def _market_data(key: str) -> dict:
    cache = os.path.join(CACHE_DIR, "%s-marketplace.json" % key)
    if os.path.exists(cache):
        return _load_marketplace(cache)
    for p in MARKETS[key]["local"]:
        if os.path.exists(p):
            return _load_marketplace(p)
    raise FileNotFoundError("市场 %s 无缓存也无远端刷新源" % key)


def _entries(key: str) -> list:
    items = _market_data(key)["plugins"]
    out = []
    for it in items:
        if not isinstance(it, dict) or not it.get("name"):
            continue
        out.append({
            "name": it.get("name"),
            "description": (it.get("description") or "").strip(),
            "version": it.get("version") or "",
            "category": it.get("category") or "",
            "author": (it.get("author") or {}).get("name") if isinstance(it.get("author"), dict) else it.get("author") or "",
            "source": it.get("source") or "",
            "market": key,
        })
    return out


def search(keyword: str, market: str | None = None) -> list:
    """免登录搜索应用商店（连接器/插件/专家，子串匹配名称与描述）。"""
    kw = keyword.strip().lower()
    keys = [market] if market else list(MARKETS)
    hits = []
    for k in keys:
        for it in _entries(k):
            hay = (it["name"] + " " + it["description"]).lower()
            if kw in hay:
                hits.append(it)
    return hits


def list_items(market: str = "connectors", page: int = 1, page_size: int = 20,
               category: str | None = None) -> dict:
    """免登录分页浏览市场（含全部类目统计）。"""
    items = _entries(market)
    if category:
        items = [it for it in items if it["category"] == category]
    cats: dict = {}
    for it in _entries(market):
        if it["category"]:
            cats[it["category"]] = cats.get(it["category"], 0) + 1
    start = (page - 1) * page_size
    return {
        "market": market,
        "total": len(items),
        "page": page,
        "page_size": page_size,
        "categories": dict(sorted(cats.items(), key=lambda x: -x[1])),
        "items": items[start:start + page_size],
    }


def detail(name: str, market: str | None = None) -> dict | None:
    keys = [market] if market else list(MARKETS)
    for k in keys:
        for it in _entries(k):
            if it["name"] == name:
                # 附加本地缓存里的完整原始条目（含技能清单等）
                for p in MARKETS[k]["local"]:
                    src_dir = os.path.normpath(os.path.join(os.path.dirname(p), "..", ".."))
                    full = os.path.join(src_dir, it["source"])
                    if os.path.isdir(full):
                        it["local_dir"] = full
                        it["files"] = os.listdir(full)[:20]
                        break
                return it
    return None


def _cli():
    ap = argparse.ArgumentParser(description="WorkBuddy 应用商店适配器（免登录）")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p_s = sub.add_parser("search", help="搜索（无需登录）")
    p_s.add_argument("keyword")
    p_s.add_argument("--market", choices=list(MARKETS), default=None)
    p_l = sub.add_parser("list", help="分页浏览")
    p_l.add_argument("--market", choices=list(MARKETS), default="connectors")
    p_l.add_argument("--page", type=int, default=1)
    p_l.add_argument("--page-size", type=int, default=20)
    p_l.add_argument("--category", default=None)
    p_d = sub.add_parser("detail", help="条目详情")
    p_d.add_argument("name")
    p_d.add_argument("--market", choices=list(MARKETS), default=None)
    p_r = sub.add_parser("refresh", help="从公开静态源刷新缓存")
    p_r.add_argument("--market", choices=list(MARKETS), default=None)
    args = ap.parse_args()

    if args.cmd == "search":
        print(json.dumps(search(args.keyword, args.market), ensure_ascii=False, indent=2))
    elif args.cmd == "list":
        print(json.dumps(list_items(args.market, args.page, args.page_size, args.category),
                         ensure_ascii=False, indent=2))
    elif args.cmd == "detail":
        print(json.dumps(detail(args.name, args.market), ensure_ascii=False, indent=2))
    elif args.cmd == "refresh":
        print(json.dumps(refresh(args.market), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    _cli()
