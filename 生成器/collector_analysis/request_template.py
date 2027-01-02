"""还原请求体模板和请求格式。"""
from __future__ import annotations

import html as html_lib
import json
import re
from pathlib import Path
from urllib.parse import parse_qsl, unquote_plus, urlsplit

from .fields import (
    _find_number_by_keys, _sent_without_params, looks_dynamic_token, OFFSET_KEYS, PAGE_KEYS, query_fields,
    SEARCH_KEYS, SIZE_KEYS,
)
from .files import _read_text_if_exists
from .jsvalues import (
    _html_input_defaults, _js_concat_parts, _JS_STRING_RE, _js_var_defaults, _parse_js_object_literal,
    _resolve_js_template, _vue_data_defaults,
)
from .model import RequestTemplate
from .pages import form_template_from_html
from .scripts import _page_script_sources
from .security import _detect_form_cipher


def _looks_wrapped_envelope(text) -> bool:
    """瑞数 XHR 加密后的请求/响应正文：不是 JSON，而是「随机字段名=0...」这种信封串（如 1xMnGSpN=0rm1j3...）。"""
    if not isinstance(text, str):
        return False
    t = text.strip()
    if not t or t[:1] in '{["<':
        return False
    return bool(re.match(r"^[A-Za-z0-9_][A-Za-z0-9_$\-]{1,64}=", t))


def _inline_js_param_template(round_dir: Path, meta: dict, body_fields: list):
    """没样例时从页面内联/外链 JS 的对象字面量还原请求体（如 TRS jpage 的
    `var param_77162 = {col:1,appid:'1',webid:1,...}`）：要求键覆盖点击请求的 bodyNames。"""
    want = [str(b) for b in (body_fields or []) if b]
    if not want:
        return None
    want_low = {w.lower() for w in want}
    best = None
    for _name, txt in _page_script_sources(round_dir, meta):
        if not txt or len(txt) > 3_000_000:
            continue
        for m in re.finditer(r"\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*\{", txt):
            brace = m.end() - 1
            try:
                shape, _end = _parse_js_object_literal(txt, brace)
            except Exception:
                continue
            if not isinstance(shape, dict) or not shape:
                continue
            resolved = {}
            for k, v in shape.items():
                if isinstance(v, tuple):
                    if v and v[0] == "lit":
                        resolved[str(k)] = v[1]
                    else:
                        resolved[str(k)] = ""
                elif isinstance(v, (str, int, float, bool)) or v is None:
                    resolved[str(k)] = v
                else:
                    resolved[str(k)] = ""
            low_keys = {k.lower() for k in resolved}
            if not want_low.issubset(low_keys):
                continue
            score = len(want_low) * 2 + (5 if m.group(1).lower().startswith(("param", "ajax", "data")) else 0)
            if best is None or score > best[0]:
                best = (score, resolved)
    return best[1] if best else None


def body_template_from_js(round_dir: Path, meta: dict, api_path: str, extra_sources=None):
    """瑞数 XHR 加密站：样例请求体是加密串，读不出 JSON 模板 →
    在页面 HTML/JS 里找发给这个接口的 data: JSON.stringify({...}) / parameter: {...} 等参数对象，
    结构照抄，默认值取页面隐藏 input。extra_sources 是生成时现场取到的页面脚本 [(name, text)]。"""
    if not api_path:
        return None
    inputs = _html_input_defaults(round_dir, meta)
    sources = []
    stage2 = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
    for name in (stage2.get("html") or "", "200.html", "200返回的HTML.html", "seed.html"):
        if not name:
            continue
        p = round_dir / name
        if p.is_file():
            try:
                sources.append((name, _read_text_if_exists(p)))
            except Exception:
                pass
    try:
        for p in sorted(round_dir.iterdir()):
            if p.is_file() and p.suffix.lower() in (".js", ".mjs"):
                try:
                    sources.append((p.name, _read_text_if_exists(p)))
                except Exception:
                    pass
    except Exception:
        pass
    for _name, _txt in (extra_sources or []):
        if isinstance(_txt, str) and _txt:
            sources.append((str(_name or "remote.js"), _txt))
    api_tail = api_path.rsplit("/", 1)[-1]
    for _name, txt in sources:
        if api_path in txt:
            needle = api_path
        elif api_tail and api_tail in txt:
            needle = api_tail
        else:
            continue
        js_vars = _js_var_defaults(txt)
        for m in re.finditer(re.escape(needle), txt):
            start = max(0, m.start() - 600)
            end = min(len(txt), m.end() + 3200)
            chunk = txt[start:end]
            for dm in re.finditer(r'(?:data|parameter|params|query|formData)\s*:\s*(?:JSON\.stringify\s*\(\s*)?\{', chunk):
                brace = start + dm.end() - 1
                try:
                    shape, _ = _parse_js_object_literal(txt, brace)
                except Exception:
                    continue
                if isinstance(shape, dict) and shape:
                    tpl = _resolve_js_template(shape, inputs, js_vars)
                    if isinstance(tpl, dict) and tpl:
                        return tpl
    return None


def _resolve_param_shape(shape, inputs: dict, js_vars: dict, vue_defaults: dict) -> dict:
    """把 JS 参数对象里的 this.xxx / _this.xxx 换成页面初始数据或隐藏 input 的值。"""
    def lookup(raw: str, key: str):
        s = raw.strip()
        while s.startswith("(") and s.endswith(")"):
            s = s[1:-1].strip()
        for pref in ("_this.", "this.", "self.", "that.", "vm.", "_vm."):
            if s.startswith(pref):
                s = s[len(pref):]
                break
        last = s.split(".")[-1]
        for cand in (s, last):
            if cand in vue_defaults:
                return True, vue_defaults[cand]
        for cand in (s, last):
            if cand in js_vars:
                return True, js_vars[cand]
        for cand in (last.lower(), str(key).lower()):
            if cand in inputs:
                return True, inputs[cand]
        if s in ("undefined", "null"):
            return True, ""
        return False, ""

    def walk(obj):
        dst = {}
        for k, v in obj.items():
            if isinstance(v, dict):
                dst[k] = walk(v)
            elif isinstance(v, tuple):
                if v[0] == "lit":
                    dst[k] = v[1]
                elif v[0] == "expr":
                    ok, val = lookup(str(v[1]), str(k))
                    dst[k] = val if ok else ""
                else:
                    dst[k] = ""
            elif isinstance(v, (str, int, float, bool)) or v is None:
                dst[k] = v
            else:
                dst[k] = ""
        return dst

    return walk(shape)


def params_template_from_js(round_dir: Path, meta: dict, api_path: str):
    """GET 接口的 query 被瑞数等加密成动态参数时，从页面脚本的参数对象反推原始字段和默认值。

    例：api.syncAjax('get', '/wap/.../liststuinfo', { params: { prizeId: _this.prizeId, ssdm: _this.ssdm, start: _this.start } })
    初始值取同页面 Vue data() 的 return 对象、JS 变量或隐藏 input。
    """
    if not api_path:
        return None
    inputs = _html_input_defaults(round_dir, meta)
    api_leaf = api_path.rstrip("/").rsplit("/", 1)[-1]
    for _name, txt in _page_script_sources(round_dir, meta):
        if api_path in txt:
            hits = list(re.finditer(re.escape(api_path), txt))
        elif api_leaf and len(api_leaf) >= 3:
            # 2026-12-24 zxgk：页面用 base + '/getPage' 拼接口地址，脚本里只出现最后一段；
            # 匹配引号里的路径片段，避免把 unwrapGetPagePayload 这类同名函数当接口位置。
            leaf_pat = re.compile(r"""(['"`])(?:[^'"`\s]*/)?%s(?:[?#][^'"`\s]*)?\1""" % re.escape(api_leaf))
            hits = list(leaf_pat.finditer(txt))
        else:
            hits = []
        if not hits:
            continue
        js_vars = _js_var_defaults(txt)
        vue_defaults = _vue_data_defaults(txt)
        for m in hits:
            w0 = max(0, m.start() - 400)
            w1 = min(len(txt), m.end() + 3200)
            chunk = txt[w0:w1]
            cands = []
            for pm in re.finditer(r"(?<![\w$])(params|query|data|body)\s*:\s*(?:JSON\.stringify\s*\(\s*)?\{", chunk):
                brace = w0 + pm.end() - 1
                dist = abs(brace - m.end())
                cands.append((0 if pm.group(1) in ("params", "query") else 1, dist, brace))
            for _pref, _dist, brace in sorted(cands):
                try:
                    shape, _ = _parse_js_object_literal(txt, brace)
                except Exception:
                    continue
                if not isinstance(shape, dict) or not shape:
                    continue
                tpl = _resolve_param_shape(shape, inputs, js_vars, vue_defaults)
                if not isinstance(tpl, dict) or not tpl:
                    continue
                if any(v not in ("", None) for v in tpl.values()) or any(
                        str(k).lower() in (PAGE_KEYS | OFFSET_KEYS | SIZE_KEYS | SEARCH_KEYS) for k in tpl):
                    return tpl
    return None


def _url_path_matches(parts: list, api_path: str) -> bool:
    """拼接地址的路径部分（? 之前）是不是这个接口：变量处可以是任意一段，开头的基地址变量、相对地址只对尾部。"""
    based = False
    while parts and (not parts[0][0] or not parts[0][1]):  # base + '/x'、'' + base + 'x'
        based = based or not parts[0][0]
        parts = parts[1:]
    literal = "".join(text for is_lit, text in parts if is_lit)
    if len(literal.strip("/.")) < 3:  # url + '?page=' 这种看不出是哪个接口
        return False
    scheme = re.match(r"(?:https?:)?//[^/]+", parts[0][1])
    head = parts[0][1][scheme.end():] if scheme else parts[0][1]
    pattern = "".join(re.escape(text) if is_lit else "[^/]+" for is_lit, text in [(True, head)] + parts[1:])
    anchor = "(?:^|/)" if not head.startswith("/") else "" if based else "^"
    return bool(re.search(anchor + pattern + "$", api_path))


def _element_value(htmls: list, expr: str):
    """$("#id").val()、$('[name=x]').val()、document.getElementById("id").value → 页面里那个 input 的值。"""
    m = (re.fullmatch(r"""(?:\$|jQuery)\s*\(\s*(['"])(.+?)\1\s*\)\s*\.val\(\s*\)""", expr)
         or re.fullmatch(r"""document\.(getElementById)\s*\(\s*(['"])(.+?)\2\s*\)\s*\.value""", expr))
    if not m:
        return None
    if m.group(1) == "getElementById":
        attr, want = "id", m.group(3)
    else:
        sel = m.group(2).strip()
        named = re.fullmatch(r"""(?:input)?\[\s*(name|id)\s*=\s*['"]?([\w.-]+)['"]?\s*\]""", sel)
        simple = re.fullmatch(r"(?:input)?([#.])([\w-]+)", sel)
        if named:
            attr, want = named.group(1), named.group(2)
        elif simple:
            attr, want = "id" if simple.group(1) == "#" else "class", simple.group(2)
        else:
            return None
    for text in htmls:
        for tag in re.findall(r"<input\b[^>]*>", text, re.I):
            attrs = {a.lower(): html_lib.unescape(v) for a, _q, v in re.findall(r"""([\w:-]+)\s*=\s*(["'])(.*?)\2""", tag, re.S)}
            found = attrs.get(attr, "")
            if "value" in attrs and (want in found.split() if attr == "class" else want == found):
                return attrs["value"]
    return None


def params_template_from_url_concat(round_dir: Path, meta: dict, api_path: str, resp_obj=None):
    """GET 接口的 query 被保护脚本整个加密时，从页面脚本拼地址的写法还原参数和取值。

    例（www.nhc.gov.cn）：url: '/search/'+channelId+'?_isAgg=true&_pageSize='+$("#pageSize").val()+'&page='+$("#page").val()
    取不到值的字段：页码写 1，每页条数照响应回显，别的留空。
    """
    if not api_path:
        return None
    sources = _page_script_sources(round_dir, meta)
    htmls = [text for name, text in sources if name.lower().endswith((".html", ".htm"))]
    inputs = _html_input_defaults(round_dir, meta)
    echo_size = _find_number_by_keys(resp_obj, ("pagesize", "perpage", "rows", "limit", "size")) if resp_obj else None
    best = None
    for name, src in sources:
        if name.lower().endswith(".min.js"):
            continue
        js_vars = None
        done = 0
        for lit in _JS_STRING_RE.finditer(src):
            if lit.start() < done:  # 已经算在前一条拼接里
                continue
            parts, done = _js_concat_parts(src, lit)
            cut = next((i for i, (is_lit, text) in enumerate(parts) if is_lit and "?" in text), None)
            if cut is None:
                continue
            before, after = parts[cut][1].split("?", 1)
            path_parts = parts[:cut] + ([(True, before)] if before else [])
            if src[max(0, lit.start() - 80):lit.start()].rstrip().endswith("+"):  # 前面还接着基地址
                path_parts = [(False, "")] + path_parts
            if not _url_path_matches(path_parts, api_path):
                continue
            # 表达式先换成占位符，再按 & 和 = 切开
            exprs, query = [], ""
            for is_lit, text in [(True, after)] + parts[cut + 1:]:
                if is_lit:
                    query += text
                else:
                    query += f"\x00{len(exprs)}\x00"
                    exprs.append(text.strip())
            query = query.split("#", 1)[0]
            if js_vars is None:
                js_vars = _js_var_defaults(src)

            def resolve(expr):
                wrapped = re.fullmatch(r"(?:encodeURIComponent|encodeURI|escape)\s*\((.*)\)", expr, re.S)
                expr = wrapped.group(1).strip() if wrapped else expr
                value = _element_value(htmls, expr)
                if value is None and re.fullmatch(r"[A-Za-z_$][\w$]*", expr):
                    value = js_vars.get(expr, inputs.get(expr.lower()))
                return value

            template, resolved = {}, 0
            for pair in query.split("&"):
                key, sep, raw = pair.partition("=")
                if not sep or not key or "\x00" in key:
                    continue
                pieces = re.split(r"\x00(\d+)\x00", raw)  # 偶数位是字面文字，奇数位是第几个表达式
                values = [resolve(exprs[int(i)]) for i in pieces[1::2]]
                if any(v is None for v in values):
                    plain = key.lstrip("_").lower()
                    value = "1" if plain in PAGE_KEYS else str(echo_size or "") if plain in SIZE_KEYS else ""
                else:  # 字面部分是编码好的，这里解开，发送时再统一编码
                    value = "".join(str(values[n // 2]) if n % 2 else unquote_plus(piece)
                                    for n, piece in enumerate(pieces))
                    resolved += 1
                template[key] = int(value) if re.fullmatch(r"0|[1-9][0-9]{0,6}", value) else value
            # 几处写法不一样时，取能落实的值最多的；一样多取先出现的
            if template and (best is None or resolved > best[0]):
                best = (resolved, template)
    return best[1] if best else None


def _base_ajax_defaults_from_js(round_dir: Path, meta: dict, extra_sources=None) -> dict:
    """从页面 JS 的公共 ajax 封装里找默认请求数据对象（如 var r={responseFormat:"JSON",...};
    后续 extend(data, r) 合并进请求 data）。解析出字面量和能从脚本常量表找到的成员表达式值。"""
    sources = list(_page_script_sources(round_dir, meta))
    for name, txt in (extra_sources or []):
        if isinstance(txt, str) and txt:
            sources.append((str(name or "remote.js"), txt))
    best = (0, {})
    for _name, txt in sources:
        if not txt or len(txt) > 3_000_000:
            continue
        for m in re.finditer(r"\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*\{", txt):
            var = m.group(1)
            brace = m.end() - 1
            try:
                obj, end = _parse_js_object_literal(txt, brace)
            except Exception:
                continue
            if not isinstance(obj, dict) or len(obj) < 3:
                continue
            tail = txt[end:end + 8000]
            if not re.search(r"extend\s*\([^;)]{0,300}\bdata\b[^;)]{0,120},\s*" + re.escape(var) + r"\s*\)", tail):
                continue
            if not all(isinstance(v, tuple) and v and v[0] in ("lit", "expr") for v in obj.values()):
                continue
            resolved, lit_count = {}, 0
            for k, v in obj.items():
                if v[0] == "lit":
                    resolved[str(k)] = v[1]
                    lit_count += 1
                    continue
                expr = str(v[1] or "")
                prop = re.split(r"[.\[\]]+", expr)[-1] if expr else ""
                if not prop:
                    continue
                pm = re.search(r"(?<![\w$])" + re.escape(prop) + r"\s*:\s*['\"]([^'\"]*)['\"]", txt)
                if not pm:
                    pm = re.search(r"(?<![\w$])" + re.escape(prop) + r"\s*=\s*['\"]([^'\"]*)['\"]", txt)
                if pm:
                    resolved[str(k)] = pm.group(1)
            nonempty = sum(1 for v in resolved.values() if isinstance(v, str) and v)
            score = len(resolved) * 2 + nonempty * 3
            if lit_count >= 1 and nonempty >= 1 and len(resolved) >= 3 and score > best[0]:
                best = (score, resolved)
    return best[1] if best else {}


def _request_template(export, api, sample, extra_sources, why):
    """请求体格式和请求参数模板。"""
    meta, round_dir, url = export.meta, export.round_dir, export.url
    added, api_path, http_method, body_fields = api.added, api.path, api.method, api.fields
    chosen, form_api, observed, page_url = api.chosen, api.form, api.observed, api.page_url

    ct = ""
    if chosen and chosen.get("contentType"):
        ct = str(chosen.get("contentType"))
    elif sample and sample.get("contentType"):
        ct = str(sample.get("contentType"))
    if not ct:
        for r in observed:
            if (r.get("path") or "") == api_path and (r.get("method") or "").upper() == http_method and r.get("contentType"):
                ct = str(r.get("contentType"))
                break
    if not ct and form_api is not None:
        ct = "multipart/form-data" if "multipart" in form_api.get("enctype", "") else "application/x-www-form-urlencoded"
    ct_l = ct.lower()
    if ct_l.startswith("multipart"):
        body_kind = "multipart"
    elif "x-www-form-urlencoded" in ct_l:
        body_kind = "form"
    else:
        body_kind = "json"

    body_template = None

    def _note(source):
        if body_template is not None:
            why.setdefault("请求参数", source)

    raw_body = sample.get("body") if sample else None
    if isinstance(raw_body, str) and raw_body.strip():
        txt = raw_body.strip()
        try:
            obj = json.loads(txt)
            if isinstance(obj, (dict, list)):
                body_template = obj
        except Exception:
            if body_kind == "form":
                body_template = {k: v for k, v in parse_qsl(txt, keep_blank_values=True)}
    _note("导出的请求样例")

    # GET 接口的参数在地址里：样例的 query 是地址「?」后面的原文，瑞数加的那个导出时已经去掉（2026-12-17 以前的导出没有这一项）
    # 2026-12-19：有的站保护脚本把业务参数整个加密成一个长动态参数（如 creditchina 的 rcwCQitg），样例里只剩这一串：
    # 先去掉这种动态参数；模板空了就从页面脚本的参数对象还原（瑞数加密 query），再退到页面地址上的查询参数（搜索条件在地址里的站）。
    params_from = ""
    if body_template is None and http_method == "GET" and sample and isinstance(sample.get("query"), str):
        qf = query_fields(sample["query"], added)
        qf = {k: v for k, v in qf.items() if not looks_dynamic_token(v)}
        body_template = qf or None
        _note("导出的请求样例")
    if body_template is None and http_method == "GET" and api_path and not _sent_without_params(meta, api_path):
        js_params = params_template_from_js(round_dir, meta, api_path)
        source = "页面脚本里的参数（推测）"
        if not js_params:
            # 页面脚本不传参数对象、直接把查询串拼在地址上的
            try:
                echoed = json.loads(sample["response"]) if sample else None
            except (KeyError, TypeError, ValueError):
                echoed = None
            js_params = params_template_from_url_concat(round_dir, meta, api_path, echoed)
            source = "页面脚本里拼接的地址（推测）"
        if isinstance(js_params, dict) and js_params:
            body_template = js_params
            params_from = "js"
            _note(source)
    if body_template is None and http_method == "GET" and url:
        pq = query_fields(urlsplit(page_url).query, added)
        pq = {k: v for k, v in pq.items() if not looks_dynamic_token(v)}
        if pq:
            body_template = pq
            _note("页面地址上的参数")

    # 2026-12-19：接口返回 HTML（不是 JSON）时插件不给样例（如 qikan.cqvip.com 的 /Search/SearchList）。
    # 退一步从阶段二页面的隐藏 input 里找 JSON 值（名字和请求的正文/参数名对得上，如 preSearchParamModelJson → searchParamModel）。
    if body_template is None and body_fields and api_path:
        stage2 = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
        for hname in (stage2.get("html") or "", "200.html", "200返回的HTML.html"):
            if not hname:
                continue
            hp = round_dir / hname
            if not hp.is_file():
                continue
            try:
                htext = _read_text_if_exists(hp)
            except Exception:
                continue
            names = [(str(b), str(b).lower()) for b in body_fields if b]
            for tagm in re.finditer(r"<input[^>]*>", htext, re.I):
                tag = tagm.group(0)
                tl = tag.lower()
                vm = re.search(r"value\s*=\s*(['\"])(.*?)\1", tag, re.S | re.I)
                if not vm:
                    continue
                val = html_lib.unescape(vm.group(2)).strip()
                if val[:1] not in "{[":
                    continue
                try:
                    parsed = json.loads(val)
                except Exception:
                    continue
                hit = next((orig for orig, low in names if low in tl), None)
                if hit is None:
                    continue
                body_template = {hit: json.dumps(parsed, ensure_ascii=False)}
                break
            if body_template is not None:
                break
        _note("页面隐藏字段（推测）")

    # 2026-12-23：没样例时先找页面 JS 里的请求参数对象（如 var param_77162 = {col:1,...}），键要覆盖 bodyNames；
    # 找不到再用页面表单（避免把无关搜索表单的 5 个字段当成接口模板）。
    if body_template is None and body_fields and api_path:
        js_param_tpl = _inline_js_param_template(round_dir, meta, body_fields)
        if isinstance(js_param_tpl, dict) and js_param_tpl:
            body_template = js_param_tpl
            _note("页面脚本里的参数对象（推测）")
    # 没有样例、页面里也没有同名 hidden JSON → 用页面表单（action 对得上 / 字段重叠）组请求体
    if body_template is None and body_fields and api_path:
        form_tpl = form_template_from_html(round_dir, meta, api_path, body_fields)
        if form_tpl:
            body_template = form_tpl
            _note("页面表单（推测）")

    # 2026-12-19：瑞数 XHR 加密站：样例请求体/响应体都是「随机字段=0...」加密串，不是 JSON。
    # 请求模板从页面 JS 的 data: JSON.stringify({...}) 反推（默认值取隐藏 input）；采集时走 iv8 XHR 往返：
    # 请求体用页面脚本加密后的正文，响应 add_resource 注回同一个 XHR 让页面脚本解密。
    resp_text = sample.get("response") if isinstance(sample, dict) else None
    request_wrapped = (body_kind != "form" and body_template is None and _looks_wrapped_envelope(raw_body))
    resp_ct = str((sample or {}).get("responseContentType") or "").lower()
    response_wrapped = bool(_looks_wrapped_envelope(resp_text) and ("json" in resp_ct or request_wrapped))
    wrapped_xhr = bool(request_wrapped or response_wrapped)
    if body_template is None and wrapped_xhr and api_path and http_method.upper() != "GET":
        js_tpl = body_template_from_js(round_dir, meta, api_path)
        if isinstance(js_tpl, dict) and js_tpl:
            body_template = js_tpl
            _note("从页面脚本反推（推测）")

    resp_obj = None
    if sample and isinstance(sample.get("response"), str):
        try:
            resp_obj = json.loads(sample["response"])
        except Exception:
            resp_obj = None

    # 表单加密接口（如 psbc）：样例里的密文字段不是业务字段；明文请求模板从页面业务 JS 还原，
    # 公共 ajax 默认字段从页面公共 JS 的默认数据对象补全。
    form_cipher = _detect_form_cipher(body_kind, body_template, resp_obj)
    if not form_cipher and body_fields:
        form_cipher = _detect_form_cipher(body_kind, {k: None for k in body_fields if isinstance(k, str)}, None)
    if form_cipher:
        body_template, body_fields, resp_obj = None, [], None
        why.pop("请求参数", None)
        if api_path:
            js_tpl = body_template_from_js(round_dir, meta, api_path, extra_sources=extra_sources)
            if isinstance(js_tpl, dict) and js_tpl:
                base_tpl = _base_ajax_defaults_from_js(round_dir, meta, extra_sources)
                merged = dict(base_tpl) if isinstance(base_tpl, dict) else {}
                merged.update(js_tpl)
                body_template = merged
                body_fields = list(merged.keys())
                _note("页面脚本里还原的明文请求（推测）")

    # 2026-12-24 zxgk：GET 参数模板从页面脚本还原时（base + '/getPage' 的 data:{system,page}），
    # 变量初始值可能只是空或 0 占位；页面地址上的同名非动态参数才是当前真实值（system=zxzx&page=2），
    # 用它补全模板，既能带对固定筛选条件，也能让页码按 1 起而非误判成 0 起。
    if http_method == "GET" and isinstance(body_template, dict) and body_template and page_url:
        try:
            _url_q = query_fields(urlsplit(page_url).query, added)
        except Exception:
            _url_q = {}
        for _qk, _qv in _url_q.items():
            if _qk in body_template and not looks_dynamic_token(str(_qv)):
                body_template[_qk] = _qv
    return RequestTemplate(content_type=ct, body_kind=body_kind, template=body_template, fields=body_fields,
                           params_from=params_from, form_cipher=form_cipher, request_wrapped=request_wrapped,
                           response_wrapped=response_wrapped, response=resp_obj)
