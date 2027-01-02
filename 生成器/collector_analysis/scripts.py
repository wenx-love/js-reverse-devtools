"""找页面引用了哪些脚本。"""
from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import urlsplit

from .files import _read_text_if_exists


def _page_script_sources(round_dir: Path, meta: dict) -> list:
    """导出件里的页面 HTML 与 JS 源码（按文件名去重）。"""
    out = []
    seen = set()
    stage2 = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
    names = [stage2.get("html") or "", "200.html", "200返回的HTML.html", "seed.html", "412.html"]
    try:
        names += sorted(p.name for p in Path(round_dir).iterdir() if p.is_file() and p.suffix.lower() in (".html", ".htm"))
    except Exception:
        pass
    for name in names:
        if not name or name in seen:
            continue
        seen.add(name)
        p = Path(round_dir) / name
        if p.is_file():
            txt = _read_text_if_exists(p)
            if txt:
                out.append((name, txt))
    try:
        for p in sorted(Path(round_dir).iterdir()):
            if p.is_file() and p.suffix.lower() in (".js", ".mjs") and p.name not in seen:
                seen.add(p.name)
                txt = _read_text_if_exists(p)
                if txt:
                    out.append((p.name, txt))
    except Exception:
        pass
    return out


def _meta_script_urls(meta: dict) -> list:
    """从导出元数据收集所有页面脚本 URL（保留带 ?v= 版本参数的完整地址，按 scheme+host+path 去重）。"""
    urls, index = [], {}

    def add(u):
        if not isinstance(u, str):
            return
        u = u.strip()
        if not u.startswith(("http://", "https://")):
            return
        sp = urlsplit(u)
        key = (sp.scheme, sp.netloc, sp.path)
        if key in index:
            if len(u) > len(urls[index[key]]):
                urls[index[key]] = u
            return
        index[key] = len(urls)
        urls.append(u)

    for part in ("stage2", "stage1"):
        st = meta.get(part) if isinstance(meta.get(part), dict) else {}
        for key in ("scripts", "dropped"):
            for x in (st.get(key) or []):
                if isinstance(x, dict):
                    add(x.get("url"))
                elif isinstance(x, str):
                    add(x)
    page_scheme = "https" if str(meta.get("url") or "").startswith("https://") else "http"
    for r in (meta.get("observedRequests") or []):
        if not isinstance(r, dict):
            continue
        host = str(r.get("host") or "")
        path = str(r.get("path") or "")
        if host and path:
            scheme = "http" if host.endswith(":80") else page_scheme
            add(f"{scheme}://{host}{path}")
    return urls


def _page_script_texts(round_dir: Path, meta: dict) -> list:
    """导出页面的内联脚本，加上站点自己的外链脚本（不含压缩过的通用库和超大文件）。"""
    texts = []
    stage2 = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
    for name in dict.fromkeys((stage2.get("html") or "", "200.html", "200返回的HTML.html", "seed.html")):
        if name and (round_dir / name).is_file():
            texts += re.findall(r"<script\b[^>]*>(.*?)</script>", _read_text_if_exists(round_dir / name), re.S | re.I)
    for path in sorted(round_dir.iterdir()):
        name = path.name.lower()
        if (re.match(r"^\d{3}_.*\.m?js$", name) and not name.endswith(".min.js")
                and path.is_file() and path.stat().st_size < 800_000):
            texts.append(_read_text_if_exists(path))
    return [t for t in texts if t.strip()]
