"""认翻页方式和要带的搜索词。"""
from __future__ import annotations

import json
import re
from urllib.parse import urlsplit

from .fields import (
    _dig_path, _find_number_by_keys, _search_term, _set_default_path, AMBIG_PAGE_KEYS, CURSOR_KEYS,
    OFFSET_BASE1_KEYS, OFFSET_KEYS, PAGE_KEYS, PAGE_SHORT_KEYS, SEARCH_KEY_RANK, SEARCH_KEYS, SIZE_KEYS,
)
from .files import _round_js_blob
from .interface import _sample_request
from .model import Finished, PagingCandidates, TemplatePaging
from .pages import _detect_image_spec, html_forms
from .security import _detect_body_sign


def _diff_paging(first: dict, second: dict):
    """两次请求里唯一在变的页码/偏移字段：(路径, 第一条的值, 第二条的值, "index"/"offset")；认不准返回 None。"""
    def number(v):
        if isinstance(v, str) and re.fullmatch(r"\d{1,7}", v.strip()):
            return int(v)
        return v if type(v) is int and 0 <= v < 10**7 else None

    sizes = {number(v) for p, v in first.items() if str(p[-1]).lower() in SIZE_KEYS} - {None}
    page_names = PAGE_KEYS | OFFSET_KEYS | OFFSET_BASE1_KEYS | AMBIG_PAGE_KEYS | PAGE_SHORT_KEYS
    found = []
    for path in set(first) | set(second):
        name = str(path[-1]).lower()
        # id 结尾的是编号：两条样例常常只是打开了两篇不同的内容
        if name in SIZE_KEYS or re.search(r"sign|time|stamp|nonce|rand|token|^_|id$", name):
            continue
        a, b = number(first.get(path)), number(second.get(path))
        pagey = name in page_names or "page" in name
        if path not in first or path not in second:
            if pagey and (a is None) != (b is None):   # 第 1 页常常不带页码：只认名字像页码的
                found.append((path, a, b))
        elif a is not None and b is not None and a != b:
            # 名字不像页码的，只认正好差一页条数的偏移量（切换分类之类的数字也会变）
            if pagey or abs(a - b) in sizes:
                found.append((path, a, b))
    if len(found) != 1:
        return None
    path, a, b = found[0]
    name = str(path[-1]).lower()
    offset = name in OFFSET_KEYS | OFFSET_BASE1_KEYS or (
        name not in PAGE_KEYS and a is not None and b is not None and abs(a - b) > 1 and abs(a - b) in sizes)
    return path, a, b, "offset" if offset else "index"


def _captured_search(info: dict):
    """导出时实际搜的词挪到 config.json 的 search 里（留在请求模板里，改 search 之前看不出在搜什么）。
    返回 (搜索词, 清掉该字段后的模板)；不适合挪时返回 ("", 原模板)。"""
    template = info.get("bodyTemplate") or {}
    paging = info.get("paging") or {}
    path = paging.get("search")
    if not path or paging.get("viaForm"):  # 表单翻页不经过 build_body，挪走就丢了
        return "", template
    term = _search_term(_dig_path(template, path))
    if (not term or len(term) > 60 or re.search(r"%[0-9A-Fa-f]{2}", term)  # 页面自己编码过的词原样留着
            or SEARCH_KEY_RANK.get(str(path[-1]).lower(), 2) < 2):
        return "", template
    template = json.loads(json.dumps(template, ensure_ascii=False))
    node = template
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = ""
    return term, template


def _zero_based_in_page(texts: list, field: str) -> bool:
    """页面脚本自己写明页码从 0 起：当前页 = 参数 + 1，点第 n 页时参数 = n - 1，同一段脚本里两条都有才算。
    （甘肃省公共资源交易中心：current_page = Number(pageNum) + 1；$("#pageNum").val(num - 1)）
    只看一条容易认错：“下一页/上一页”按钮里也会出现单独的 +1 / -1。"""
    name = re.escape(field)
    owner = r"(?:[A-Za-z_$][\w$]*\.)*"  # this. / obj. 之类的前缀
    shown = re.compile(r"\b(?i:current_?page|cur_?page|curr_?page|curr|current)\s*[:=]\s*"
                       r"(?:(?:Number|parseInt|parseFloat)\s*\(\s*|\+\s*)?" + owner + name
                       + r"\b\s*(?:,\s*10\s*)?\)?\s*(?:\*\s*1\s*)?\+\s*1\b")
    sent = re.compile(r"(?:#" + name + r"['\"]\s*\)\s*\.val\(\s*|\b" + name + r"\s*[:=]\s*)" + owner
                      + r"(?P<op>num|curr|page|p|n|val|index|pageIndex)\s*-\s*1\b")
    return any(shown.search(t) and any(m.group("op").lower() != field.lower() for m in sent.finditer(t))
               for t in texts)


def _paging_from_template(added, body_template, http_method, pair, sample, why):
    """在请求模板里认页码、每页条数、搜索词；两条样例对比的结果优先。"""
    json_fields: list[list[str]] = []

    def _parse_nested(obj, prefix):
        if isinstance(obj, dict):
            for k, v in list(obj.items()):
                if isinstance(v, str) and v.strip()[:1] in "{[":
                    try:
                        sub = json.loads(v)
                    except Exception:
                        sub = None
                    if isinstance(sub, (dict, list)):
                        obj[k] = sub
                        json_fields.append(prefix + [k])
                        _parse_nested(sub, prefix + [k])
                elif isinstance(v, dict):
                    _parse_nested(v, prefix + [k])

    if isinstance(body_template, dict):
        _parse_nested(body_template, [])

    paging = {"page": None, "size": None, "search": None, "mode": None, "zeroBased": None}
    ambig_page = []  # [(路径, 样例值)]
    fuzzy_page = []  # [(路径, 样例值, 名字)]：名字里带 page 但不在 PAGE_KEYS 里（如 currPageX / pageCurrent）
    cursor_page = []  # [(路径, 名字)]：请求模板里像游标/翻页 token 的字符串字段（nextCursor/scrollId/searchAfter 等）
    page_cands = []  # [(优先级, 路径, mode, zeroBased, 额外字段)]：多个同名 page 字段时选更具体的
    size_cands = []  # [(优先级, 路径, 名字)]
    search_cands = []  # [((有没有填词, 名字优先级), 路径)]

    def _find_paging(obj, prefix):
        if isinstance(obj, dict):
            _keys_lower = {str(k).lower() for k in obj.keys()}
            _is_graphql = ("query" in _keys_lower and ("variables" in _keys_lower or "operationname" in _keys_lower))
            _is_rpc = ("jsonrpc" in _keys_lower) or ({"method", "params", "id"}.issubset(_keys_lower))
            for k, v in obj.items():
                kl = str(k).lower()
                if isinstance(v, bool) or v is None:
                    num, vnum = False, None
                elif isinstance(v, (int, float)):
                    num, vnum = True, v
                elif isinstance(v, str) and re.fullmatch(r"-?\d+", v.strip()):
                    num, vnum = True, int(v)
                else:
                    num, vnum = False, None
                if num:
                    if kl in PAGE_KEYS:
                        # 2026-12-24 欧冶宝华：同时有顶层 page 和嵌套 searchRequestVo.pageNum 时，
                        # 带 num/no/index 的字段或嵌套请求对象里的分页字段更具体，优先于泛化的 page。
                        _psc = (2 if kl != "page" else 1) + (1 if prefix else 0)
                        page_cands.append((_psc, prefix + [k], "index", vnum == 0, {}))
                    elif kl in OFFSET_KEYS:
                        page_cands.append((2 + (1 if prefix else 0), prefix + [k], "offset", True, {}))
                    elif kl in OFFSET_BASE1_KEYS:
                        page_cands.append((2 + (1 if prefix else 0), prefix + [k], "offset", True, {"offsetBase": 1}))
                    elif kl in AMBIG_PAGE_KEYS and not ambig_page:
                        ambig_page.append((prefix + [k], vnum))
                    elif "page" in kl and not re.search(r"size|limit|count|total|rows|perpage|length|sum|pages", kl):
                        # 2026-12-20：找不到标准分页字段时的兜底——名字里带 page 的数字字段（排除 pageSize/totalPage/pageCount 等）
                        fuzzy_page.append((prefix + [k], vnum, kl))
                    sk = kl.lstrip("_")  # _pageSize、_limit 这类带下划线前缀的
                    if sk in SIZE_KEYS:
                        _ssc = (2 if sk in ("pagesize", "perpage", "rowsperpage") else 1) + (1 if prefix else 0)
                        size_cands.append((_ssc, prefix + [k], sk))
                if kl in SEARCH_KEYS and not isinstance(v, (dict, list)):
                    _skip_search = False
                    if not prefix and _is_graphql and kl in ("query", "operationname", "variables"):
                        _skip_search = True
                    if not prefix and _is_rpc and kl in ("jsonrpc", "method", "params", "id"):
                        _skip_search = True
                    if kl == "query" and isinstance(v, str) and (
                            "{" in v or v.lstrip().startswith(("query ", "mutation ", "subscription "))):
                        _skip_search = True
                    if not _skip_search:
                        search_cands.append(((bool(_search_term(v)), SEARCH_KEY_RANK.get(kl, 2)), prefix + [k]))
                if isinstance(v, str) and kl.replace("_", "") in CURSOR_KEYS:
                    cursor_page.append((prefix + [k], kl.replace("_", "")))
                if isinstance(v, dict):
                    _find_paging(v, prefix + [k])
                elif isinstance(v, list):
                    for _i, _item in enumerate(v):
                        if isinstance(_item, dict):
                            _find_paging(_item, prefix + [k, _i])

    if isinstance(body_template, dict):
        _find_paging(body_template, [])
    elif isinstance(body_template, list):
        for _i, _item in enumerate(body_template):
            if isinstance(_item, dict):
                _find_paging(_item, [_i])
    if page_cands:
        _pbest = max(range(len(page_cands)), key=lambda i: (page_cands[i][0], -i))
        _psc, _ppath, _pmode, _pzero, _pextra = page_cands[_pbest]
        paging["page"] = _ppath
        paging["mode"] = _pmode
        paging["zeroBased"] = _pzero
        paging.update(_pextra)
        why["分页"] = "请求里的字段名"
    if search_cands:
        paging["search"] = max(search_cands, key=lambda c: c[0])[1]  # 并列时取先出现的
    if size_cands:
        _pprefix = (paging.get("page") or [])[:-1]
        _spool = [it for it in size_cands if _pprefix and it[1][:-1] == _pprefix] or size_cands
        _sbest = max(range(len(_spool)), key=lambda i: (_spool[i][0], -i))
        paging["size"] = _spool[_sbest][1]

    # 两条样例对比出来的分页字段是实证，盖过按名字猜的。采集器只改 GET 的地址参数或其他方法的请求体，只比这一部分
    pair_paging = None
    if pair is not None and (body_template is None or isinstance(body_template, dict)):
        _part = "query" if http_method == "GET" else "body"
        _found = _diff_paging(_sample_request(sample, _part, added), _sample_request(pair, _part, added))
        if _found:
            _path, _va, _vb, _mode = _found
            _tpl = {} if body_template is None else body_template
            if _set_default_path(_tpl, list(_path), _va if _va is not None else _vb):
                body_template = _tpl
                _values = [v for v in (_va, _vb) if v is not None]
                if paging["page"] != list(_path):
                    paging.pop("offsetBase", None)
                paging["page"] = list(_path)
                paging["mode"] = _mode
                # 只有一次带页码、且值是 1：不带的那次是第 1 页，页码从 0 起
                paging["zeroBased"] = _mode == "offset" or min(_values) == 0 or _values == [1]
                if str(_path[-1]).lower() in OFFSET_BASE1_KEYS:
                    paging["offsetBase"] = 1
                why["分页"] = "两条样例对比"
                pair_paging = {"path": list(_path), "values": [_va, _vb]}
    return TemplatePaging(template=body_template, paging=paging, json_fields=json_fields, pair_paging=pair_paging,
                          candidates=PagingCandidates(ambiguous=ambig_page, fuzzy=fuzzy_page, cursor=cursor_page))


def _paging_elsewhere(export, api, request, paging, candidates, why):
    """请求模板里认不出时，从响应回显、页面表单、字段名线索里找分页。返回补过字段的请求模板。
    下面按可信程度依次来，前面认出了页码，后面的就不再认。"""
    template, response = request.template, request.response
    if isinstance(response, dict):
        if template is None:
            template = {}
        if isinstance(template, dict):
            _paging_from_echoed_fields(template, response, paging, why)
            if paging["page"] is None:
                _paging_from_echoed_object(template, response, paging, why)
            if api.method == "GET":
                if paging["page"] is None:
                    _paging_from_echoed_numbers(template, response, paging, why)
                if paging["size"] is None and paging["page"] and request.params_from != "js":
                    _add_page_size(template, response, paging, export.round_dir)
    if paging["page"] is None and not request.form_cipher:
        _paging_from_page_form(export, api, paging, why)
    if paging.get("viaForm") and (paging.get("action") or "").rstrip("/") == api.path.rstrip("/"):
        _add_first_page_submit(export, api, paging)
    if paging["page"] is None and candidates.fuzzy:
        _paging_from_fuzzy_name(candidates.fuzzy, paging, why)
    if paging["page"] is None and candidates.cursor:
        _paging_from_cursor(candidates.cursor, paging, why)
    if paging["page"] is None and not paging.get("cursor") and candidates.ambiguous:
        _paging_from_ambiguous_name(candidates.ambiguous, paging, why)
    return template


# 模板里没有分页字段（如华能电商抓到的请求只发了 type）→ 从响应回显补
def _paging_from_echoed_fields(template, resp_obj, paging, why):
    if paging["page"] is None:
        for k in ("start", "offset", "begin", "pageIndex", "pageNo"):
            if isinstance(resp_obj.get(k), (int, float)) and not isinstance(resp_obj.get(k), bool):
                template.setdefault(k, resp_obj[k])
                paging["page"] = [k]
                paging["mode"] = "offset" if k.lower() in OFFSET_KEYS else "index"
                paging["zeroBased"] = (resp_obj[k] == 0)
                why["分页"] = "响应里回显的页码"
                break
    if paging["size"] is None:
        for k in ("limit", "pageSize", "size"):
            if isinstance(resp_obj.get(k), (int, float)) and not isinstance(resp_obj.get(k), bool):
                template.setdefault(k, resp_obj[k])
                paging["size"] = [k]
                break


# 2026-12-24 cnipa：POST 搜索请求体本身不带页码，但响应在嵌套对象里回显了分页信息
# （如 t.pagination = {page:1, limit:10, totalCount:...}）；递归找「页码键 + 每页条数键」同处一个
# 对象的回显，按响应字段名补进请求模板对应容器（pagination/pageInfo 等）顶层或顶层字段。
def _paging_from_echoed_object(template, resp_obj, paging, why):
    def _echo_num(v):
        if isinstance(v, bool) or v is None:
            return None
        if isinstance(v, (int, float)):
            return int(v)
        if isinstance(v, str) and re.fullmatch(r"-?\d+", v.strip()):
            return int(v.strip())
        return None

    _pe_cands = []
    _page_name_rank = {k: i for i, k in enumerate(
        ("page", "pagenum", "pageno", "pagenumber", "currentpage", "currpage", "pageindex", "pageidx"))}
    _size_name_rank = {k: i for i, k in enumerate(
        ("limit", "pagesize", "perpage", "rowsperpage", "size", "rows"))}

    def _walk_pagination_echo(x, prefix, depth):
        if depth > 5 or not isinstance(x, dict):
            return
        _ph, _oh, _sh = [], [], []
        for _k, _v in x.items():
            _kn = re.sub(r"[^a-z0-9]", "", str(_k).lower())
            _n = _echo_num(_v)
            if _n is None:
                continue
            if _kn in PAGE_KEYS:
                _ph.append((_k, _kn, _n))
            elif _kn in OFFSET_KEYS:
                _oh.append((_k, _kn, _n))
            elif _kn in OFFSET_BASE1_KEYS:
                _oh.append((_k, _kn, _n))
            if _kn in SIZE_KEYS:
                _sh.append((_k, _kn, _n))
        if _sh and (_ph or _oh):
            _ctx = ""
            if prefix:
                _ctx = re.sub(r"[^a-z0-9]", "", str(prefix[-1]).lower())
            _sc = 0.0
            if any(tok in _ctx for tok in ("pagination", "paging", "pageinfo", "page")):
                _sc += 8.0
            if _ph:
                _sc += 4.0
                _sc += 1.0 if any(it[1] in _page_name_rank for it in _ph) else 0.0
            elif _oh:
                _sc += 2.0
            _sc -= depth * 0.25
            _best_page = sorted(_ph, key=lambda it: (_page_name_rank.get(it[1], 9), -it[2]))[0] if _ph else None
            _best_off = sorted(_oh, key=lambda it: (0 if it[1] in OFFSET_BASE1_KEYS else 1, -it[2]))[0] if _oh else None
            _best_size = sorted(_sh, key=lambda it: (_size_name_rank.get(it[1], 9), -it[2]))[0]
            _pe_cands.append((_sc, prefix, _best_page, _best_off, _best_size))
        for _k, _v in x.items():
            if isinstance(_v, dict):
                _walk_pagination_echo(_v, prefix + [_k], depth + 1)

    _walk_pagination_echo(resp_obj, [], 0)
    if _pe_cands:
        _pe_cands.sort(key=lambda it: -it[0])
        _wsc, _wprefix, _wpage, _woff, _wsize = _pe_cands[0]
        _wctx_key = ""
        if _wprefix:
            _ctx_last = str(_wprefix[-1])
            _ctx_norm = re.sub(r"[^a-z0-9]", "", _ctx_last.lower())
            if any(tok in _ctx_norm for tok in ("pagination", "paging", "pageinfo")) or _ctx_norm == "page":
                _wctx_key = _ctx_last
        _wtgt = template
        _wbase = []
        if _wctx_key and isinstance(template.get(_wctx_key), dict):
            _wtgt = template[_wctx_key]
            _wbase = [_wctx_key]
        elif _wctx_key and _wctx_key not in template:
            _wtgt = {}
            template[_wctx_key] = _wtgt
            _wbase = [_wctx_key]
        if _wpage:
            _wpk, _wpnorm, _wpv = _wpage
            _wmode, _wzero, _wextra = "index", (_wpv == 0), {}
        else:
            _wpk, _wpnorm, _wpv = _woff
            _wmode = "offset"
            if _wpnorm in OFFSET_BASE1_KEYS:
                _wzero, _wextra = True, {"offsetBase": 1}
            else:
                _wzero, _wextra = (_wpv == 0), {}
        _wsk, _wsnorm, _wsv = _wsize
        if _wsv > 0:
            _wtgt.setdefault(_wpk, _wpv)
            _wtgt.setdefault(_wsk, _wsv)
            paging["page"] = _wbase + [_wpk]
            paging["mode"] = _wmode
            paging["zeroBased"] = _wzero
            paging.update(_wextra)
            paging["size"] = _wbase + [_wsk]
            why["分页"] = "响应里回显的分页信息"


# 2026-12-19：GET 接口的请求模板里仍没有页码（如页面地址只带搜索条件）→ 看响应 JSON 回显的 page/pageNum（可嵌套，如 data.page）；
# 每页条数在模板/响应里都没有时，页面脚本里出现过 pageSize 之类的名字就补上（值取响应列表条数，取不到写 10）。
def _paging_from_echoed_numbers(template, resp_obj, paging, why):
    def _echo_number_pairs(obj, keys):
        out = []

        def walk(x):
            if isinstance(x, dict):
                for kk, vv in x.items():
                    if str(kk).lower() in keys:
                        if isinstance(vv, (int, float)) and not isinstance(vv, bool):
                            out.append((kk, int(vv)))
                        elif isinstance(vv, str) and re.fullmatch(r"-?\d+", vv.strip()):
                            out.append((kk, int(vv.strip())))
                    if isinstance(vv, dict):
                        walk(vv)
        walk(obj)
        return out

    pairs = _echo_number_pairs(resp_obj, PAGE_KEYS | OFFSET_KEYS)
    picked = next(((k, v) for k, v in pairs if k in template), None) or (pairs[0] if pairs else None)
    if picked:
        kk, val = picked
        template.setdefault(kk, val)
        kl = kk.lower()
        paging["page"] = [kk]
        paging["mode"] = "offset" if kl in OFFSET_KEYS else "index"
        paging["zeroBased"] = (val == 0) if kl in PAGE_KEYS else True
        why["分页"] = "响应里回显的页码"


def _add_page_size(template, resp_obj, paging, round_dir):
    """页面脚本里出现过每页条数的参数名时补进模板：值取响应列表的条数，取不到写 10。"""
    js_blob = ""
    try:
        js_blob = _round_js_blob(round_dir, 400000)
    except Exception:
        js_blob = ""
    for cand in ("pageSize", "page_size", "rowsPerPage", "perPage", "limit", "size"):
        if re.search(r"(?<![A-Za-z0-9_])" + re.escape(cand) + r"(?![A-Za-z0-9_])", js_blob):
            best, stack = [], [resp_obj]
            while stack:
                cur = stack.pop()
                if isinstance(cur, list):
                    if cur and any(isinstance(i, dict) for i in cur) and len(cur) > len(best):
                        best = cur
                    stack.extend(cur[:5])
                elif isinstance(cur, dict):
                    stack.extend(cur.values())
            template.setdefault(cand, len(best) if 1 < len(best) <= 100 else 10)
            paging["size"] = [cand]
            break


# 2026-12-19：请求体模板里没有分页字段（模板本身是搜索表单）→ 从这一页/返回 HTML 的 <form> 里找翻页表单。
# 字段名按最后一段认（pageModel.pageNum → pagenum，带点号也认），翻页接口和整套表单字段一起记下来。
def _paging_from_page_form(export, api, paging, why):
    meta, round_dir, api_path = export.meta, export.round_dir, api.path

    def _seg(name):
        return str(name).split(".")[-1].lower()

    best_form = None
    for fm in html_forms(round_dir, meta):
        flds = fm["fields"]
        if not flds:
            continue
        page_name = next((n for n in flds if _seg(n) in PAGE_KEYS), None) or \
            next((n for n in flds if _seg(n) in OFFSET_KEYS), None)
        if not page_name:
            continue
        act = fm["action"] or ""
        act_path = urlsplit(act).path if "://" in act else act.split("?")[0]
        if not act_path:
            continue
        size_name = next((n for n in flds if _seg(n) in SIZE_KEYS), None)
        raw_pv = str(flds.get(page_name, "")).strip()
        pv = int(raw_pv) if re.fullmatch(r"-?\d+", raw_pv) else None
        score = (3 if act_path.rstrip("/") != api_path.rstrip("/") else 0) \
            + (2 if fm["method"] == "post" else 0) \
            + (2 if size_name else 0) + (1 if pv is not None else 0)
        if best_form is None or score > best_form[0]:
            best_form = (score, fm, page_name, size_name, act_path, pv)
    if best_form is not None:
        _score, _fm, _page_name, _size_name, _act_path, _pv = best_form
        _mode = "offset" if _seg(_page_name) in OFFSET_KEYS else "index"
        paging["page"] = [_page_name]
        paging["size"] = [_size_name] if _size_name else None
        paging["mode"] = _mode
        paging["zeroBased"] = (_pv == 0) if _pv is not None else (_mode == "offset")
        paging["action"] = _act_path
        paging["method"] = (_fm["method"] or "post").upper()
        paging["viaForm"] = True
        why["分页"] = "页面里的翻页表单"
        paging["formFields"] = dict(_fm["fields"])


# 2026-12-20：导出时点开的是翻页接口（如 /Dxb/PageQuery）时，第 1 页的搜索表单提交是另一个接口
# （如 /Dxb/IndexQuery）：从 observedRequests 里的非 GET 表单提交（Document POST，带 bodyNames）或导出页面
# 里 action 不同的表单，找出第 1 页提交地址和字段；并从结果页表单字段的值里推搜索词（出现最多的非空文本值），
# 采集时填回首页搜索表单（如 searchStr），第 1 页提交后才能拿到结果页和最新 token。
def _add_first_page_submit(export, api, paging):
    meta, round_dir, api_path, observed = export.meta, export.round_dir, api.path, api.observed
    _page_cands = []
    for _r in observed:
        _rp = str(_r.get("path") or "")
        if not _rp or _rp.rstrip("/") == api_path.rstrip("/"):
            continue
        if str(_r.get("method") or "").upper() != "GET" and (_r.get("bodyNames") or []):
            _sc = (5 if str(_r.get("type") or "").lower() == "document" else 0) + len(_r.get("bodyNames") or []) * 0.1
            _page_cands.append((_sc, _rp, list(_r.get("bodyNames") or []), str(_r.get("method") or "POST").upper()))
    if not _page_cands:
        for _fm2 in html_forms(round_dir, meta):
            _act = _fm2.get("action") or ""
            _ap2 = (urlsplit(_act).path if "://" in _act else _act.split("?")[0]).rstrip("/")
            if _ap2 and _ap2 != api_path.rstrip("/") and _fm2.get("fields"):
                _page_cands.append((len(_fm2["fields"]) * 0.1, _ap2, list(_fm2["fields"].keys()), (_fm2.get("method") or "post").upper()))
    if _page_cands:
        _page_cands.sort(key=lambda x: -x[0])
        _sc0, _pa, _pf, _pm = _page_cands[0]
        paging["pageAction"] = _pa
        paging["pageFields"] = _pf
        paging["pageMethod"] = _pm
        _word_counts = {}
        for _k, _v in (paging.get("formFields") or {}).items():
            if not isinstance(_v, str):
                continue
            _s = _v.strip()
            if not (2 <= len(_s) <= 40):
                continue
            if re.fullmatch(r"[\d\s\-+.,:]+", _s) or _s.lower() in ("true", "false"):
                continue
            if re.fullmatch(r"[A-Za-z0-9_\-./=+]{24,}", _s):
                continue
            if _s.startswith(("{", "[", "<", "http")):
                continue
            _word_counts[_s] = _word_counts.get(_s, 0) + 1
        if _word_counts:
            _bw = max(_word_counts.items(), key=lambda kv: kv[1])
            if _bw[1] >= 2:
                paging["searchHint"] = _bw[0]


# 2026-12-20：标准分页字段都没认出来时，名字里带 page 的数字字段当页码（排除 size/limit/count/total/rows 等）；
# 越像页码名字的越优先（page 开头/结尾、带 num/no/index/cur/current 的优先），比后面的模糊 index 优先。
def _paging_from_fuzzy_name(fuzzy_page, paging, why):

    def _fuzzy_page_score(item):
        _kl = item[2]
        _sc = 0.0
        if _kl.startswith("page") or _kl.endswith("page") or "currpage" in _kl or "currentpage" in _kl:
            _sc += 6
        if any(x in _kl for x in ("num", "no", "index", "idx", "cur", "current")):
            _sc += 3
        return _sc - len(_kl) * 0.1
    fuzzy_page.sort(key=lambda it: -_fuzzy_page_score(it))
    _path, _val, _kl = fuzzy_page[0]
    paging["page"] = _path
    paging["mode"] = "index"
    paging["zeroBased"] = (_val == 0)
    why["分页"] = "名字里带 page 的字段（推测）"


# 2026-12-20：没有页码字段、但请求模板里有 nextCursor/scrollId/pageToken/searchAfter 这类游标字段时，
# 走游标翻页：每页把响应里的下一页游标填回该字段（响应里没游标或 hasNext=false 时停）。
def _paging_from_cursor(cursor_page, paging, why):
    _cur_order = {"nextcursor": 0, "scrollid": 1, "pagetoken": 2, "searchafter": 3,
                  "nexttoken": 4, "continuationtoken": 5, "nextmark": 6, "marker": 7, "cursor": 8}
    cursor_page.sort(key=lambda it: _cur_order.get(str(it[1]).replace("_", ""), 9))
    paging["cursor"] = cursor_page[0][0]
    paging["mode"] = "cursor"
    why["分页"] = "请求里的游标字段"


# 2026-12-19：请求体里没有明确页码字段、只有 index 这类模糊名字时（如 ecp.sgcc.com.cn 的
# {"index":2,"size":20}，响应里 rownum 从 21 开始说明 index 是 1 起的页码），没有其它页码线索才用它；
# 像 creditchina 同时有 index 和 page 时，明确的 page 优先，不会被 index 抢走。
def _paging_from_ambiguous_name(ambig_page, paging, why):
    _path, _val = ambig_page[0]
    paging["page"] = _path
    paging["mode"] = "index"
    paging["zeroBased"] = (_val == 0)
    why["分页"] = "index 这类含义不明的字段名（推测）"


def _finish_template(export, request, paging):
    """收尾：字段名、请求体签名、图片型响应、每页条数推断。"""
    meta, round_dir = export.meta, export.round_dir
    body_fields, body_template, resp_obj = request.fields, request.template, request.response
    if body_template is None:
        body_template = {}
    if isinstance(body_template, dict) and body_template:
        body_fields = list(body_template.keys())
    body_sign = _detect_body_sign(round_dir, meta, body_template) if isinstance(body_template, dict) and body_template else None

    # 2026-12-22：图片型 JSON（每页返回名单图片 + 字符串 ID 列表，如学信网公示名单）
    image_spec = _detect_image_spec(resp_obj) if isinstance(resp_obj, dict) else None
    image_total = image_item_count = 0
    if isinstance(resp_obj, dict):
        image_total = _find_number_by_keys(resp_obj, ("totalcount", "total", "totalrecords", "recordcount", "totalnum", "sumcount")) or 0
        if image_spec:
            image_item_count = int(image_spec.get("itemCount") or 0)
    else:
        image_spec = None

    # 2026-12-22：模板里没有 pageSize 字段时，从响应推断每页条数（size/pageSize/pageCount 等），
    # 供 offset 分页计算 start、以及 totalCount → 最大页数。只在本站模板缺 size 字段时启用，避免改动已有站点默认值。
    page_size_inferred = 0
    if isinstance(body_template, dict) and paging.get("page") and not paging.get("size") and isinstance(resp_obj, dict):
        ps = _find_number_by_keys(resp_obj, ("pagesize", "perpage", "rowsperpage", "size", "limit"))
        if ps and ps > 0:
            page_size_inferred = ps
        elif paging.get("mode") == "offset":
            cur = _dig_path(body_template, paging.get("page"))
            nxt = _find_number_by_keys(resp_obj, ("startofnextpage", "startofnext"))
            if isinstance(cur, (int, float)) and isinstance(nxt, (int, float)) and nxt > cur:
                page_size_inferred = int(nxt - cur)
        if not page_size_inferred and image_item_count:
            page_size_inferred = image_item_count
    return Finished(template=body_template, fields=body_fields, body_sign=body_sign, image_spec=image_spec,
                    image_total=image_total, image_item_count=image_item_count, page_size=page_size_inferred)
