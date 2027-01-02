"""读导出目录里的文件：定位一轮、列文件、带缓存读 JS、认挑战类型。"""
from __future__ import annotations

import os
import stat
import threading
from datetime import datetime
from pathlib import Path

from collector_data.runtime.config import CREDENTIALS_NAME


def next_cookie_name(name: str) -> str:
    """瑞数的配对 cookie：名字末位字符码 +1（S→T、O→P）。"""
    if not name:
        return ""
    last = name[-1]
    return name[:-1] + chr(ord(last) + 1)


_TEXT_CACHE: dict = {}
_TEXT_CACHE_MAX = 80
_JS_BLOB_CACHE: dict = {}


def _round_js_blob(round_dir: Path, max_per_file: int | None = None) -> str:
    """把导出目录里全部 *.js 拼成一个字符串（按 文件列表+mtime+size 缓存；analyze_round 多处扫描 JS 复用）。"""
    try:
        entries = []
        for jp in sorted(Path(round_dir).glob("*.js")):
            try:
                st = jp.stat()
            except OSError:
                continue
            entries.append((jp.name, st.st_mtime_ns, st.st_size, getattr(st, "st_ino", 0),
                            getattr(st, "st_ctime_ns", 0), jp))
        key = (str(Path(round_dir).resolve()), max_per_file,
               tuple((a, b, c, d, e) for a, b, c, d, e, _ in entries))
        hit = _JS_BLOB_CACHE.get(key)
        if hit is not None:
            return hit
        parts = []
        for _, _, _, _, _, jp in entries:
            text = _read_text_cached(jp)
            if text is None:
                # 任意文件读取失败时不缓存半成品，等权限/占用恢复后下次可重试
                return ""
            if max_per_file:
                text = text[:int(max_per_file)]
            if text:
                parts.append(text)
        blob = "\n".join(parts)
        if len(_JS_BLOB_CACHE) >= 8:
            _JS_BLOB_CACHE.clear()
        _JS_BLOB_CACHE[key] = blob
        return blob
    except Exception:
        return ""


def _read_text_cached(path) -> str | None:
    """读文本文件（按 路径+mtime+size 缓存）；读取失败返回 None 且不写缓存。"""
    try:
        p = Path(path)
        if not p.is_file():
            return None
        st = p.stat()
        key = (str(p), st.st_mtime_ns, st.st_size, getattr(st, "st_ino", 0), getattr(st, "st_ctime_ns", 0))
        hit = _TEXT_CACHE.get(key)
        if hit is not None:
            return hit
        text = p.read_text(encoding="utf-8", errors="replace")
        if len(_TEXT_CACHE) >= _TEXT_CACHE_MAX:
            _TEXT_CACHE.clear()
        _TEXT_CACHE[key] = text
        return text
    except Exception:
        return None


def _read_text_if_exists(path) -> str:
    """读文本文件（存在则返回内容，失败/不存在返回空串）。"""
    value = _read_text_cached(path)
    return value if value is not None else ""


def detect_challenge_kinds(round_dir: Path, meta: dict, secret: dict) -> dict:
    """从导出件里认挑战类型（只读本机文件，不发网络请求）。

    瑞数：challengeJs / ts / entry / bundle，或 HTML 里的 r='m'、$_ts。
    加速乐：X-Via-JSL 响应头、__jsluid_*/__jsl_clearance_* Cookie、521 状态，
    或导出件显式写了 challengeKind="jiasule" / jiasule 对象（留给以后的加速乐导出）。
    """
    round_dir = Path(round_dir)
    header = ""
    for name in ("seed.headers.txt", "seed.header", "412.headers.txt", "412返回头.txt"):
        header = _read_text_if_exists(round_dir / name)
        if header:
            break
    html = "\n".join(
        t for t in (
            _read_text_if_exists(round_dir / n)
            for n in ("seed.html", "412.html", "412返回的HTML.html",
                      "200.html", "200返回的HTML.html", "521.html")
        )
        if t
    )

    cookie_names: set[str] = set()

    def _collect_cookies(items):
        for c in items or []:
            if isinstance(c, dict) and c.get("name"):
                cookie_names.add(str(c["name"]).lower())
            elif isinstance(c, str) and c:
                cookie_names.add(c.lower())

    _collect_cookies(meta.get("seedCookies"))
    _collect_cookies(secret.get("seedCookies"))
    for src in (meta.get("stage2"), secret.get("stage2")):
        if isinstance(src, dict):
            _collect_cookies(src.get("newCookies"))
            _collect_cookies(src.get("setCookies"))

    status = meta.get("status")
    status1 = status.get("stage1") if isinstance(status, dict) else status
    ck = str(meta.get("challengeKind") or "").lower()

    jiasule = bool(
        "x-via-jsl" in header.lower()
        or any(n.startswith("__jsl") for n in cookie_names)
        or "__jsluid" in html.lower()
        or "__jsl_clearance" in html.lower()
        or meta.get("jiasule")
        or "jiasule" in ck
        or "jsl" in ck
        or str(status1) == "521"
    )
    ruishu = bool(
        meta.get("ts")
        or meta.get("entry")
        or meta.get("metas")
        or "r='m'" in html
        or 'r="m"' in html
        or "$_ts" in html
        or "_ts.nsd" in html
        or (meta.get("challengeJs") and "jiasule" not in ck and "jsl" not in ck)
        or (meta.get("bundle") and "jiasule" not in ck and "jsl" not in ck)
    )
    if meta.get("ruishu") is False:
        ruishu = False

    parts = []
    if jiasule:
        parts.append("jiasule")
    if ruishu:
        parts.append("ruishu")
    return {
        "kind": "+".join(parts) or "unknown",
        "hasJiasule": jiasule,
        "hasRuishu": ruishu,
    }


def file_overview(folder: Path, stop: threading.Event) -> list[str]:
    """只看文件属性。统计整棵目录树，限制预览行数，避免大目录拖慢窗口。"""
    limit = 200
    rows: list[tuple[str, str, int, float]] = []
    subdirs = direct = skipped = total = total_bytes = 0
    pending = [folder]
    while pending:
        if stop.is_set():
            return []
        current = pending.pop()
        try:
            with os.scandir(current) as entries:
                for item in entries:
                    if stop.is_set():
                        return []
                    try:
                        info = item.stat(follow_symlinks=False)
                    except OSError:
                        skipped += 1
                        continue
                    if (stat.S_ISLNK(info.st_mode) or
                            getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
                        skipped += 1
                        continue
                    if stat.S_ISDIR(info.st_mode):
                        pending.append(Path(item.path))
                        subdirs += 1
                    elif stat.S_ISREG(info.st_mode):
                        total += 1
                        total_bytes += info.st_size
                        direct += int(current == folder)
                        if len(rows) < limit:
                            parent = str(current.relative_to(folder)) if current != folder else ''
                            rows.append((parent, item.name, info.st_size, info.st_mtime))
        except OSError:
            if current == folder:
                raise
            skipped += 1

    lines = [f'扫描目录：{folder}',
             f'共 {total:,} 个文件，{total_bytes:,} 字节（本层 {direct:,} 个，{subdirs:,} 个子目录中 {total-direct:,} 个）']
    if skipped:
        lines.append(f'已跳过 {skipped:,} 个链接、联接或无法访问的项目。')
    if not total:
        return lines + ['没有找到可统计的文件。']
    if total > limit:
        lines.append(f'下方仅预览前 {limit} 个文件，统计已包含全部文件。')
    lines.append('')
    for parent, name, size, modified in sorted(rows, key=lambda item: (item[0].casefold(), item[1].casefold())):
        try:
            date = datetime.fromtimestamp(modified).strftime('%Y-%m-%d %H:%M')
        except (OverflowError, OSError, ValueError):
            date = '未知'
        location = f'  （{parent}）' if parent else ''
        lines.append(f'{date:<16}  {size:>12,} 字节   {name}{location}')
    return lines


def find_round_dir(folder: Path, stop_event: threading.Event | None = None) -> Path | None:
    """给的是项目目录（导出的那一轮在它下面）时，找出下面最新的一轮；本身是一轮就直接返回。

    2026-12-15 用户：导出改成直接放所选目录下之后，选中的往往是项目目录（如「瑞数测试」），
    一轮在它子目录里（如 ec.chng.com.cn-20261215-175821）—— 生成时要自己往下找。
    2026-12-20：增加 stop_event，供后台线程在用户取消/切换目录时尽快中止遍历。
    """
    folder = Path(folder)
    html_names = ("412.html", "412返回的HTML.html", "seed.html", "521.html")
    meta_names = ("round.json", "这一轮的说明.json")

    def stopped() -> bool:
        return bool(stop_event is not None and stop_event.is_set())

    def is_round(p: Path) -> bool:
        return any((p / n).is_file() for n in meta_names) and any((p / n).is_file() for n in html_names)

    if is_round(folder):
        return folder
    found: list[Path] = []
    for root, dirs, _files in os.walk(folder):
        if stopped():
            return None
        cur = Path(root)
        try:
            if is_round(cur):
                found.append(cur)
                dirs[:] = []
                continue
        except OSError:
            continue
        dirs[:] = [d for d in dirs if not d.startswith('.')]
    if stopped():
        return None
    if not found:
        return None
    return max(found, key=lambda p: p.stat().st_mtime)

