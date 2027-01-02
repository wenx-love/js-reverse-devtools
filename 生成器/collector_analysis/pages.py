"""看页面本身：表单、HTML 列表、详情链接、图片型接口。"""
from __future__ import annotations

import html as html_lib
import json
import re
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from collector_data.runtime.picking import find_rows, object_lists
from collector_data.writers.sqlite_file import column_value
from html_list import extract_html_rows, html_pagination_pages, html_total_count, infer_html_list_spec

from .fields import _dig_path
from .files import _read_text_if_exists
from .model import HtmlList
from .scripts import _page_script_sources


def html_forms(round_dir: Path, meta: dict) -> list:
    """把阶段页面里的 <form> 解析出来：[{action, method, enctype, fields}]（input/select/textarea 的 name→value）。"""
    stage2 = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
    seen = set()
    out = []
    for hname in [stage2.get("html") or "", "200.html", "seed.html", "412.html", "200返回的HTML.html", "412返回的HTML.html"]:
        if not hname or hname in seen:
            continue
        seen.add(hname)
        hp = Path(round_dir) / hname
        if not hp.is_file():
            continue
        try:
            htext = _read_text_if_exists(hp)
        except Exception:
            continue
        for fm in re.finditer(r"<form[^>]*>(.*?)</form>", htext, re.S | re.I):
            tag, inner = fm.group(0), fm.group(1)
            act_m = re.search(r'action\s*=\s*["\']([^"\']*)', tag, re.I)
            met_m = re.search(r'method\s*=\s*["\']?([a-zA-Z]+)', tag, re.I)
            enc_m = re.search(r'enctype\s*=\s*["\']([^"\']*)', tag, re.I)
            fields = {}
            for im in re.finditer(r"<input[^>]*>", inner, re.I):
                itag = im.group(0)
                nm = re.search(r'\bname\s*=\s*["\']([^"\']+)', itag, re.I)
                if not nm:
                    continue
                name = html_lib.unescape(nm.group(1))
                typ = (re.search(r'\btype\s*=\s*["\']([^"\']+)', itag, re.I) or [None, "text"])[1].lower()
                if typ in ("submit", "button", "image", "reset", "file"):
                    continue
                if typ in ("checkbox", "radio") and "checked" not in itag.lower():
                    continue
                vm = re.search(r'\bvalue\s*=\s*["\']([^"\']*)', itag, re.I)
                val = html_lib.unescape(vm.group(1)) if vm else ("true" if typ == "checkbox" else "")
                if name not in fields:
                    fields[name] = val
            for sm in re.finditer(r"<select[^>]*name\s*=\s*[\"']([^\"']+)[\"'][^>]*>(.*?)</select>", inner, re.S | re.I):
                name = html_lib.unescape(sm.group(1))
                sel = re.search(r'<option[^>]*selected[^>]*value\s*=\s*["\']([^"\']*)', sm.group(2), re.I) or \
                    re.search(r'<option[^>]*value\s*=\s*["\']([^"\']*)', sm.group(2), re.I)
                if name not in fields:
                    fields[name] = html_lib.unescape(sel.group(1)) if sel else ""
            for tm in re.finditer(r"<textarea[^>]*name\s*=\s*[\"']([^\"']+)[\"'][^>]*>(.*?)</textarea>", inner, re.S | re.I):
                name = html_lib.unescape(tm.group(1))
                if name not in fields:
                    fields[name] = html_lib.unescape(tm.group(2)).strip()
            out.append({"action": html_lib.unescape(act_m.group(1)) if act_m else "",
                        "method": (met_m.group(1) if met_m else "get").lower(),
                        "enctype": (enc_m.group(1) if enc_m else "").lower(),
                        "fields": fields})
    return out


def form_template_from_html(round_dir: Path, meta: dict, api_path: str, body_fields: list) -> dict | None:
    """没样例时用页面表单组请求体：action 对得上接口路径、或字段名重叠最多的那个 form。"""
    want = {str(b).split(".")[-1].lower() for b in body_fields if b}
    best = None
    for fm in html_forms(round_dir, meta):
        fields = fm["fields"]
        if not fields:
            continue
        act_path = fm["action"].split("?")[0]
        if "://" in fm["action"]:
            act_path = urlsplit(fm["action"]).path
        overlap = len({n.split(".")[-1].lower() for n in fields} & want)
        action_match = bool(api_path) and act_path.rstrip("/") == api_path.rstrip("/")
        score = (2 if action_match else 0) + overlap
        if score <= 0:
            continue
        if best is None or score > best[0]:
            best = (score, fields)
    return best[1] if best else None


def _detect_record_range_params(round_dir: Path, meta: dict, first_page_html: str, api_path: str):
    """TRS jpage 一类记录区间翻页：从本地 JS 里找 `url: proxyUrl + "?startrecord="+...+"&endrecord="+...+"&perpage="+...`
    的 query 参数名，并从页面内联 `.jpage({... perPage:20, groupSize:3, proxyUrl:'...' ...})` 取每页条数/组大小。"""
    names = None
    for _name, txt in _page_script_sources(round_dir, meta):
        if not isinstance(txt, str) or not txt or len(txt) > 3_000_000:
            continue
        m = re.search(
            r"""["']\?([A-Za-z_][\w]*)=["']\s*\+\s*[^+]{1,120}\+\s*["']&([A-Za-z_][\w]*)=["']\s*\+\s*[^+]{1,120}\+\s*["']&([A-Za-z_][\w]*)=["']""",
            txt)
        if m:
            names = [m.group(1), m.group(2), m.group(3)]
            break
    if not names or not isinstance(first_page_html, str) or not first_page_html:
        return None
    per_page, group_size, proxy_url, total_record = 0, 0, "", 0
    for m in re.finditer(r"\.jpage\s*\(\s*\{", first_page_html):
        i = m.end() - 1
        depth, j = 0, i
        end_lim = min(len(first_page_html), i + 4000)
        while j < end_lim:
            ch = first_page_html[j]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    break
            j += 1
        chunk = first_page_html[i:j + 1]
        if "proxyUrl" not in chunk:
            continue
        pm = re.search(r"\bperPage\s*:\s*(\d+)", chunk)
        gm = re.search(r"\bgroupSize\s*:\s*[\"']?(\d+)", chunk)
        um = re.search(r"\bproxyUrl\s*:\s*[\"']([^\"']+)", chunk)
        tm = re.search(r"\btotalRecord\s*:\s*(\d+)", chunk)
        # 页面通常有两处配置：函数里模板配置（totalRecord:1000）和首次初始化（带 dataStore、真实总条数），优先后者
        is_init = ("dataStore" in chunk)
        if pm and (is_init or not per_page):
            per_page = int(pm.group(1))
        if gm and (is_init or not group_size):
            group_size = int(gm.group(1))
        if um and (is_init or not proxy_url):
            proxy_url = um.group(1)
        if tm and (is_init or not total_record):
            total_record = int(tm.group(1))
        if is_init:
            break
    if proxy_url:
        pp = urlsplit(urljoin(str(meta.get("url") or ""), proxy_url)).path.rstrip("/")
        if api_path and pp and pp != api_path.rstrip("/"):
            return None
    elif api_path:
        # 内联配置没写 proxyUrl 时不启用，避免误判普通站点
        return None
    if not per_page:
        return None
    return {"names": names, "perPage": per_page, "groupSize": group_size or 1,
            "proxyUrl": proxy_url, "totalRecord": total_record}


def _detect_xml_recordset(first_page_html: str, sample):
    """响应是 XML（<datastore><recordset><record><![CDATA[<li>...HTML...</li>]]></record>）：
    从页面内联 <script type="text/xml"> 的初始 dataStore（或样例 response）取 record 里的 HTML，
    拼成 <ul> 交给通用 HTML 列表推断，并读 <totalrecord>/<totalpage>。"""
    xml_text = ""
    if isinstance(first_page_html, str) and first_page_html:
        for m in re.finditer(r"<script[^>]*type\s*=\s*[\"']text/xml[\"'][^>]*>(.*?)</script>", first_page_html, re.S | re.I):
            if "<record" in m.group(1):
                xml_text = m.group(1)
                break
    if not xml_text and isinstance(sample, dict) and isinstance(sample.get("response"), str):
        r = sample["response"]
        if "<record" in r and ("<recordset" in r or "<datastore" in r):
            xml_text = r
    if not xml_text or "<record" not in xml_text:
        return None
    recs = []
    for rm in re.finditer(r"<record>\s*(?:<!\[CDATA\[(.*?)\]\]>|(.*?))</record>", xml_text, re.S):
        recs.append(rm.group(1) if rm.group(1) is not None else html_lib.unescape(rm.group(2) or ""))
    if not recs:
        return None
    combined = "<html><body><ul>" + "".join(recs) + "</ul></body></html>"
    try:
        spec = infer_html_list_spec(combined)
        rows = extract_html_rows(combined, spec, "")
    except Exception:
        return None
    # base_url 为空时 url 保持原样；这里只用来验证 spec 能抽出多条记录
    if not spec or len(rows) < 2:
        return None
    total = pages = None
    mt = re.search(r"<totalrecord>\s*(\d+)", xml_text)
    mp = re.search(r"<totalpage>\s*(\d+)", xml_text)
    if mt:
        total = int(mt.group(1))
    if mp:
        pages = int(mp.group(1))
    return {"spec": spec, "total": total, "pages": pages or 0, "records": len(recs), "rows": len(rows)}


_IMAGE_EXT_RE = re.compile(r"\.(?:jpe?g|png|gif|webp|bmp|svg)(?:[?#]|$)", re.I)
_IMAGE_KEY_RE = re.compile(r"image|img|pic|picture|photo|cover|thumb", re.I)


def _looks_image_url(v) -> bool:
    if not isinstance(v, str):
        return False
    s = v.strip()
    if not s or len(s) > 2000 or s[:1] in "{[<":
        return False
    if s.startswith("data:image/"):
        return True
    if not s.startswith(("http://", "https://", "//", "/")):
        return False
    return bool(_IMAGE_EXT_RE.search(s))


def _has_object_rows(obj) -> bool:
    """响应里有没有对象行列表（如 data/list/rows 里是 dict）。"""
    found = False

    def walk(x, depth=0):
        nonlocal found
        if found or depth > 6:
            return
        if isinstance(x, list):
            if any(isinstance(i, dict) for i in x):
                found = True
                return
            for i in x[:8]:
                walk(i, depth + 1)
        elif isinstance(x, dict):
            for k, v in x.items():
                if str(k).lower() in ("errors", "error"):
                    continue
                walk(v, depth + 1)

    walk(obj)
    return found


def _detect_image_spec(resp_obj) -> dict | None:
    """识别「每页返回名单图片 + ID 列表」的 JSON（如学信网公示名单）。"""
    if not isinstance(resp_obj, dict) or _has_object_rows(resp_obj):
        return None
    images, scalars = [], []

    def walk(obj, prefix, depth):
        if depth > 5 or not isinstance(obj, dict):
            return
        for k, v in obj.items():
            kl = re.sub(r"[^a-z0-9]", "", str(k).lower())
            path = prefix + [k]
            if isinstance(v, str):
                if _looks_image_url(v) and (_IMAGE_KEY_RE.search(kl) or _IMAGE_EXT_RE.search(v)):
                    sc = 10 if kl in ("imageurl", "imgurl", "picurl", "image", "img", "picture", "coverurl") else 5
                    images.append((sc, -depth, path, v))
            elif isinstance(v, list):
                if v and all(isinstance(x, (str, int, float)) and not isinstance(x, bool) for x in v):
                    sc = 10 if kl in ("list", "ids", "idlist", "items", "values", "studentids") else 0
                    if all(str(x).isdigit() for x in v):
                        sc += 2
                    if all(isinstance(x, str) for x in v):
                        sc += 1
                    scalars.append((sc, len(v), -depth, path, list(v), kl))
                elif v and all(isinstance(x, str) and _looks_image_url(x) for x in v) and _IMAGE_KEY_RE.search(kl):
                    images.append((8, -depth, path, list(v)))
            elif isinstance(v, dict):
                walk(v, path, depth + 1)

    walk(resp_obj, [], 0)
    if not images:
        return None
    images.sort(key=lambda it: (it[0], it[1]), reverse=True)
    spec = {"kind": "image", "urlPath": images[0][2]}
    if isinstance(images[0][3], list):
        spec["multiple"] = True
    if scalars:
        scalars.sort(key=lambda it: (it[0], it[1], it[2]), reverse=True)
        sc, ln, _nd, spath, items, kl = scalars[0]
        if sc >= 10 or sc >= 2:
            numeric_ids = all(str(x).isdigit() for x in items)
            field = "id" if (kl in ("list", "ids", "idlist", "studentids") and numeric_ids) else str(spath[-1])
            spec["itemsPath"] = spath
            spec["itemField"] = field
            spec["itemCount"] = len(items)
    return spec


def _sample_lists(sample):
    """样例响应里的记录列表，用采集时同一套规则认。
    返回（记录, 它在响应里的路径, 响应里的全部对象列表 [(路径, 条数)]）。"""
    try:
        data = json.loads(str((sample or {}).get("response") or ""))
    except ValueError:
        return [], [], []
    path, rows = find_rows(data)
    rows = [x for x in rows if isinstance(x, dict)]
    return rows, path if rows else [], object_lists(data)


def _settled_rows_path(path, lists, page_size):
    """样例足够认定记录列表时返回它的路径（写进 site.json），不够就返回 []，留给采集时的第 1 页去认。
    导出时可能停在末页，那时推荐、置顶这类列表反而更长；有别的列表时，只认唯一一个正好装满一页的。"""
    if len(lists) < 2:
        return path
    return path if [p for p, count in lists if count == page_size] == [path] else []


_NG = r"(?:\\u0275|ɵ)"  # Angular 内部函数名的前缀，编译产物里多写成转义序列
_NG_TEMPLATE = _NG + r'and"\]\(\d+,null,null,\d+,null,([\w$]+)\)'
_NG_VIEW_END = re.compile(
    r'function [\w$]+\([\w$]+\)\{(?:var [\w$]+=[\w$]+\.component;)?return [\w$]+\["' + _NG + r'vid"\]'
    r'|var [\w$]+=[\w$]+\["' + _NG + r'c(?:cf|rt)"\]')


def _angular_view(text: str, name: str, before: int) -> str:
    """一个视图函数的全文。压缩后的函数名在各模块里重复，取 before 之前最近的那个。"""
    starts = [m.start() for m in re.finditer(r"function " + re.escape(name) + r"\([\w$]+\)\{", text)]
    if not starts:
        return ""
    start = max((x for x in starts if x < before), default=starts[0])
    end = _NG_VIEW_END.search(text, start + 1)
    return text[start:end.start() if end else len(text)]


def _route_path(args: str) -> str:
    """routerLink 的各段（字符串和本行字段相加）拼成 /doc/{type}/{id}；有认不出的项返回空串。"""
    outside_quotes = r'(?=(?:[^"]*"[^"]*")*[^"]*$)'
    path = []
    for segment in re.split("," + outside_quotes, args):
        text = ""
        for part in re.split(r"\+" + outside_quotes, segment):
            literal = re.fullmatch(r'"([^"\\]*)"', part)
            member = re.fullmatch(r"[\w$]+\.context\.\$implicit\.([A-Za-z_$][\w$]*)", part)
            if not literal and not member:
                return ""
            text += literal.group(1) if literal else "{" + member.group(1) + "}"
        path.append(text.strip("/"))
    return "/" + "/".join(path)


def _angular_row_links(text: str, segment: str, list_key: str) -> list:
    """Angular（AOT 编译）页面的详情链接不写 href，而是行模板上的 routerLink 数组。
    顺着“调接口的组件 → 它的视图 → 绑定接口返回列表的 *ngFor → 行模板”去取：同一个脚本里常有
    别的列表、别的拼法，不能全文乱抓。（国家电网：/doc/{doctype}/{id}_{firstPageMenuId}）"""
    found = []
    assign = r"\.([A-Za-z_$][\w$]*)=[\w$]+(?:\.[\w$]+)*\." + re.escape(list_key) + r"\b"
    for hit in re.finditer(assign, text):
        classes = list(re.finditer(r"([A-Za-z_$][\w$]*)=function\(\)\{function [\w$]+\(", text[:hit.start()]))
        if not classes or not re.search(r"[/'\"]" + re.escape(segment) + r"['\"?]",
                                        text[classes[-1].start():hit.start()]):
            continue
        # 组件标签所在的宿主视图上写着：组件视图函数叫什么、对应哪个类
        host = re.compile(r'null,null,null,([\w$]+),[\w$]+\)\),[\w$]+\["' + _NG + r'did"\]\(1,\d+,null,0,'
                          + re.escape(classes[-1].group(1)) + ",").search(text, hit.end())
        if not host:
            continue
        bound = r"[\w$]+(?:\.component)?\." + re.escape(hit.group(1)) + r"\)"
        todo, seen = [host.group(1)], set()
        while todo:
            name = todo.pop()
            if name in seen:
                continue
            seen.add(name)
            view = _angular_view(text, name, host.start())
            todo += re.findall(_NG_TEMPLATE, view)  # *ngIf 之类的子模板
            for row, index in re.findall(
                    _NG_TEMPLATE + r'\),[\w$]+\["' + _NG + r'did"\]\((\d+),\d+,null,0,[\w$.]+,\[[^\]]*\],\{ngForOf:',
                    view):
                if not re.search(r"[\w$]+\([\w$]+," + index + ",0," + bound, view):
                    continue
                links = re.findall(r'[\w$]+\([\w$]+,\d+,0,[\w$]+\([\w$]+,\d+,0,("/[^(){}]*)\)\)',
                                   _angular_view(text, row, host.start()))
                found += [path for path in map(_route_path, links) if path]
    return found


def _detail_link_template(texts: list, rows: list, api_path: str, page_url: str, body_template,
                          list_key: str = "") -> str:
    """记录里没有链接字段时，看渲染列表的页面脚本怎么拼链接，得到 …?id={id} 这样的拼法。
    认两种写法：字符串拼的 href，和 Angular 行模板上的 routerLink（只限 # 路由）。
    只认调了这个接口的脚本；拼接里的每一项都要能落到记录字段或请求参数上，推出的链接逐条不同且拼法唯一，
    否则返回空串（宁可没有链接，也不给错的）。"""
    segment = (api_path or "").rstrip("/").rsplit("/", 1)[-1]
    if not rows or not segment or any(column_value(row, "url") for row in rows):
        return ""
    params = body_template if isinstance(body_template, dict) else {}
    hashed = any(re.search(r"\buseHash\s*:\s*(?:!0|true)\b", t) for t in texts)
    found = set()

    def consider(template: str, fields: list):
        links = [tuple(str(row.get(f) if row.get(f) is not None else "") for f in fields) for row in rows]
        filled = [x for x in links if all(x)]
        if fields and len(filled) >= 0.8 * len(rows) and len(set(filled)) >= 0.8 * len(filled):
            found.add(urljoin(page_url, template))

    for text in texts:
        if not re.search(r"[/'\"]" + re.escape(segment) + r"(?![\w])", text):
            continue
        aliases = dict(re.findall(
            r"\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*(?:\[[\w$]+\])?"
            r"\.([A-Za-z_$][\w$]*)\s*(?:\|\|\s*(?:''|\"\")\s*)?[;,\n]", text))
        for content in re.findall(r"""href=\\?"((?:[^"'\\\n<>]|'\s*\+\s*[^'"\n;<>]{1,60}?\s*\+\s*')*)\\?\"""", text):
            pieces = re.split(r"'\s*\+\s*(.*?)\s*\+\s*'", content)
            template, fields = "", []
            for i, piece in enumerate(pieces):
                if i % 2 == 0:
                    if "{" in piece or "}" in piece:
                        break
                    template += piece
                    continue
                for expr in (x.strip() for x in piece.split("+")):
                    wrapped = re.fullmatch(r"encodeURI(?:Component)?\((.*)\)", expr)
                    expr = wrapped.group(1).strip() if wrapped else expr
                    member = re.fullmatch(r"[A-Za-z_$][\w$]*(?:\[[\w$]+\])?\.([A-Za-z_$][\w$]*)", expr)
                    field = aliases.get(expr) or (member.group(1) if member else "")
                    if field:
                        fields.append(field)
                        template += "{" + field + "}"
                    elif isinstance(params.get(expr), (str, int)) and str(params[expr]):
                        template += str(params[expr])
                    else:
                        break
                else:
                    continue
                break
            else:
                if not template.lower().startswith(("#", "javascript:")):
                    consider(template, fields)
        if hashed and list_key:
            for path in _angular_row_links(text, segment, list_key):
                consider(page_url.split("#")[0].split("?")[0] + "#" + path, re.findall(r"\{([^{}]+)\}", path))
    return found.pop() if len(found) == 1 else ""


def _html_list(export, api, request, paging, sample, why):
    """接口返回的是网页时：路径翻页、列表结构、XML 记录集。认出路径翻页、记录区间翻页时直接补进 paging。"""
    meta, round_dir, url = export.meta, export.round_dir, export.url
    api_path, http_method, chosen, page_url = api.path, api.method, api.chosen, api.page_url
    body_template, form_cipher = request.template, request.form_cipher
    # 2026-12-19：数据接口是页面文档（Document GET）或样例返回 HTML 的站：从导出的第 1 页 HTML 推断通用列表结构
    # （容器/标题/日期/摘要/来源/栏目标签），采集时把每页 HTML 解析成行写入 result.json；认不出就维持原来的存 HTML 行为。
    first_page_html = ""
    stage2_meta = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
    for _hname in (stage2_meta.get("html") or "", "200.html", "200返回的HTML.html", "seed.html"):
        if not _hname:
            continue
        _hp = round_dir / _hname
        if _hp.is_file():
            try:
                first_page_html = _read_text_if_exists(_hp)
            except Exception:
                first_page_html = ""
            if first_page_html:
                break
    resp_is_html = False
    if api_path:
        if isinstance(chosen, dict) and str(chosen.get("type") or "").lower() == "document":
            resp_is_html = True
        if not form_cipher and isinstance(sample, dict) and "html" in str(sample.get("responseContentType") or "").lower():
            resp_is_html = True
        if not resp_is_html and not sample and http_method == "GET" and \
                (urlsplit(url).path or "").rstrip("/") == api_path.rstrip("/"):
            # 页面即接口：没有 JSON 样例，数据请求就是当前页面 URL 的 GET 请求
            resp_is_html = True
    # 2026-12-24 www.chengdu.gov.cn：页码在 URL 路径里（column-index-2.shtml?page=2），
    # 只在 query 里替换 page 会反复拿到同一页；从当前页码和路径里同名数字推出路径模板。
    if (resp_is_html and http_method == "GET" and isinstance(body_template, dict)
            and paging.get("page") and not paging.get("cursor") and paging.get("mode") == "index"
            and not paging.get("viaForm") and api_path):
        _path_page = _dig_path(body_template, paging.get("page"))
        if isinstance(_path_page, bool):
            _path_page = None
        elif isinstance(_path_page, (int, float)):
            _path_page = int(_path_page)
        elif isinstance(_path_page, str) and _path_page.strip().lstrip("-").isdigit():
            _path_page = int(_path_page.strip())
        else:
            _path_page = None
        if _path_page is not None and paging.get("zeroBased"):
            _path_page += 1
        if _path_page is not None and _path_page > 0:
            _path_hits = list(re.finditer(r"(?<![0-9])" + str(_path_page) + r"(?![0-9])", api_path))
            if _path_hits:
                _path_hit = _path_hits[-1]
                paging["urlPathTemplate"] = (api_path[:_path_hit.start()] + "{page}"
                                             + api_path[_path_hit.end():])
                why["分页"] = "地址路径和参数里的页码（推测）"

    html_spec, html_total, html_pages, page_size = None, None, 0, None
    if resp_is_html and first_page_html:
        try:
            html_spec = infer_html_list_spec(first_page_html)
        except Exception:
            html_spec = None
        try:
            html_total = html_total_count(first_page_html)
        except Exception:
            html_total = None
        try:
            html_pages = html_pagination_pages(first_page_html, page_url)
        except Exception:
            html_pages = 0

    # 2026-12-23：XML 记录集响应（如兰州 TRS jpage dataproxy.jsp）：页面内联 text/xml dataStore 里有初始记录，
    # 用 record 里的 HTML 推断列表结构；翻页参数在 URL query（startrecord/endrecord/perpage）。
    xml_rec = _detect_xml_recordset(first_page_html, sample)
    if xml_rec:
        html_spec = xml_rec["spec"]
        if xml_rec.get("total") is not None:
            html_total = xml_rec["total"]
        html_pages = xml_rec.get("pages") or 0
        _rr = _detect_record_range_params(round_dir, meta, first_page_html, api_path)
        if _rr:
            paging["page"] = None
            paging["size"] = None
            paging["mode"] = "record_range"
            why["分页"] = "XML 记录集页面的翻页参数"
            paging["zeroBased"] = False
            paging["recordRange"] = {"start": _rr["names"][0], "end": _rr["names"][1], "per": _rr["names"][2]}
            paging["perPage"] = _rr["perPage"]
            if _rr.get("groupSize"):
                paging["groupSize"] = _rr["groupSize"]
            _xr_total = xml_rec.get("total") if xml_rec.get("total") is not None else (_rr.get("totalRecord") or None)
            if _xr_total is not None:
                html_total = _xr_total
                paging["totalRecord"] = _xr_total
                _xr_pages = xml_rec.get("pages") or 0
                if not _xr_pages and _rr["perPage"]:
                    _xr_pages = (int(_xr_total) + _rr["perPage"] - 1) // _rr["perPage"]
                if _xr_pages:
                    html_pages = _xr_pages
                    paging["totalPages"] = _xr_pages
            elif xml_rec.get("pages"):
                html_pages = xml_rec["pages"]
                paging["totalPages"] = xml_rec["pages"]
            page_size = _rr["perPage"]
    return HtmlList(spec=html_spec, total=html_total, pages=html_pages, page_size=page_size)
