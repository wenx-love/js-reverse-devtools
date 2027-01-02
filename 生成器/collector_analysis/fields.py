"""翻页、搜索、条数这些参数名的约定，和处理参数的小函数。"""
from __future__ import annotations

import re
from urllib.parse import parse_qsl, urlsplit


def query_fields(query: str, skip=()) -> dict:
    """地址参数的原文拆成字段，名字在 skip 里的不要；同一个名字出现几次的放成列表。

    地址里的值都是文字，页码、每页条数要是数字才认得出来：7 位以内、写回去还是原样的转成数字；
    更长的多半是日期、时间戳、编号，留成文字（begin=20261201 不是从第几条开始）。
    """
    out: dict = {}
    for k, v in parse_qsl(query, keep_blank_values=True):
        if k in skip:
            continue
        value = int(v) if re.fullmatch(r"0|[1-9][0-9]{0,6}", v) else v
        if k not in out:
            out[k] = value
        elif isinstance(out[k], list):
            out[k].append(value)
        else:
            out[k] = [out[k], value]
    return out


def looks_dynamic_token(v) -> bool:
    """保护脚本塞进地址里的动态参数值：很长的一串字母数字（可带 . _ - ~ + / =），不是业务字段。"""
    if not isinstance(v, str):
        return False
    s = v.strip()
    if len(s) < 40 or not re.fullmatch(r"[A-Za-z0-9_.~+/=\-]+", s):
        return False
    return bool(re.search(r"\d", s)) and bool(re.search(r"[A-Za-z]", s))


def strip_dynamic_url_params(raw_url: str, names=None) -> str:
    """去掉地址里保护脚本现加的动态参数（名字在 names 里，或值像动态 token），其余参数原文保留。
    瑞数的动态参数也可能加在页面地址本身（如 www.acftu.org 的 ?JBO7hFaq=<130 字符>）：导出件里插件没有 XHR
    可以对照时 addedParams 为空，但拿这个旧值重新过挑战后页面会跳回不带它的地址，带旧值请求仍是 412。"""
    from urllib.parse import unquote_plus, urlunsplit
    sp = urlsplit(raw_url)
    if not sp.query:
        return raw_url
    skip = {str(x) for x in (names or ())}
    kept = []
    dropped = False
    for part in sp.query.split("&"):
        if not part:
            continue
        name, _, value = part.partition("=")
        key = unquote_plus(name)
        val = unquote_plus(value)
        if key in skip or looks_dynamic_token(val):
            dropped = True
            continue
        kept.append(part)
    if not dropped:
        return raw_url
    return urlunsplit((sp.scheme, sp.netloc, sp.path, "&".join(kept), sp.fragment))


# 分页/搜索参数名（不区分大小写；带点号的字段按最后一段认）
PAGE_KEYS = {"pageindex", "pageno", "pagenum", "page", "pageidx", "currpage", "currentpage", "pagenumber"}
OFFSET_KEYS = {"start", "offset", "begin", "from"}
# 2026-12-23 psbc：turnPageBeginPos 是「从第几条开始」的 1 起偏移（第 1 页=1，第 2 页=1+每页条数）
OFFSET_BASE1_KEYS = {"turnpagebeginpos"}
AMBIG_PAGE_KEYS = {"index", "idx"}  # 模糊名字，只在没有任何明确页码/偏移字段时才当页码
SIZE_KEYS = {"limit", "pagesize", "size", "rows", "perpage", "rowsperpage", "turnpageshownum"}
SEARCH_KEYS = {"search", "keyword", "keywords", "key", "q", "key_search", "keysearch", "query", "searchvalue"}
# 同一个请求里有多个像搜索词的字段时（国家电网：searchValue 是下拉框，keyWord 才是搜索框），
# 先看哪个填了像搜索词的值，再按名字排（没列的按 2）
SEARCH_KEY_RANK = {"keyword": 3, "keywords": 3, "keysearch": 3, "key_search": 3, "key": 1}
_SEARCH_PLACEHOLDERS = {"全部", "不限", "all", "null", "none", "undefined", "true", "false"}
CURSOR_KEYS = {"cursor", "nextcursor", "scrollid", "searchafter", "pagetoken", "nexttoken", "continuationtoken", "marker", "nextmark"}


PAGE_SHORT_KEYS = {"p", "pn", "pg", "cp", "pi", "cur", "curr", "current"}  # 只在两条样例确实在变时才当页码


def _set_default_path(obj, path, value) -> bool:
    """模板里缺这个字段时补上（第 1 页不带页码的接口）；上层结构对不上返回 False。"""
    for key in path[:-1]:
        if isinstance(obj, dict) and key in obj:
            obj = obj[key]
        elif isinstance(obj, list) and isinstance(key, int) and key < len(obj):
            obj = obj[key]
        else:
            return False
    if isinstance(obj, dict):
        obj.setdefault(path[-1], value)
        return True
    return isinstance(obj, list) and isinstance(path[-1], int) and path[-1] < len(obj)


def _header_values(sample) -> dict:
    return {str(h["name"]).lower(): str(h.get("value") or "")
            for h in ((sample or {}).get("headers") or []) if isinstance(h, dict) and h.get("name")}


def _last_name(name) -> str:
    return str(name).split(".")[-1].lower()


def _sent_without_params(meta: dict, api_path: str) -> bool:
    """这个接口抓到过、而且每次都没带任何地址参数：没有什么被加密，不能去页面脚本里找参数。

    2026-12-25 jsph：点开的是静态列表页本身，却套上了页面里搜索组件的 keyWord、token。
    """
    seen = [r for r in meta.get("observedRequests") or [] if isinstance(r, dict) and r.get("path") == api_path
            and str(r.get("method") or "").upper() == "GET" and "paramNames" in r]
    return bool(seen) and not any(r["paramNames"] for r in seen)


def _find_number_by_keys(obj, keys, depth=0):
    """按 keys 的优先级在嵌套 dict 里找第一个数字（字符串数字也算）。"""
    prio = {k: i for i, k in enumerate(keys)}
    found = []

    def walk(x, d):
        if d > 6 or not isinstance(x, dict):
            return
        for k, v in x.items():
            kl = re.sub(r"[^a-z0-9]", "", str(k).lower())
            if kl in prio:
                num = None
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    num = int(v)
                elif isinstance(v, str) and re.fullmatch(r"-?\d+", v.strip()):
                    num = int(v.strip())
                if num is not None:
                    found.append((prio[kl], d, num))
            if isinstance(v, dict):
                walk(v, d + 1)

    walk(obj, depth)
    if not found:
        return None
    found.sort()
    return found[0][2]


def _dig_path(obj, path):
    cur = obj
    for k in path or []:
        if isinstance(cur, dict) and k in cur:
            cur = cur[k]
        elif isinstance(cur, list) and isinstance(k, int) and 0 <= k < len(cur):
            cur = cur[k]
        else:
            return None
    return cur


def _search_term(value) -> str:
    """字段值像用户填的搜索词就返回它；空、纯数字、“全部”之类的选项值和长令牌不算。"""
    if not isinstance(value, str):
        return ""
    text = value.strip()
    if not text or text.lower() in _SEARCH_PLACEHOLDERS or re.fullmatch(r"-?\d+", text):
        return ""
    if re.fullmatch(r"[A-Za-z0-9_\-+/=]{16,}", text) and re.search(r"\d", text) and re.search(r"[A-Za-z]", text):
        return ""
    return value
