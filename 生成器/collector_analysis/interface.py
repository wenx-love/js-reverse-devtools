"""在抓到的请求里定下要采集的接口和它的样例。"""
from __future__ import annotations

import json
import re
from urllib.parse import parse_qsl, urlsplit

from .fields import (
    _last_name, AMBIG_PAGE_KEYS, looks_dynamic_token, OFFSET_KEYS, PAGE_KEYS, query_fields, SEARCH_KEYS, SIZE_KEYS,
    strip_dynamic_url_params,
)
from .files import next_cookie_name
from .model import Interface, Samples
from .pages import _has_object_rows, html_forms


def _sample_request(sample: dict, part: str, skip=()) -> dict:
    """一条样例实际发出的参数（part 是 query 或 body），嵌套对象和 JSON 字符串展开成 {路径: 值}。"""
    out: dict = {}

    def walk(value, path):
        if isinstance(value, str) and value.strip()[:1] in "{[":
            try:
                value = json.loads(value)
            except ValueError:
                pass
        if isinstance(value, dict):
            for k, v in value.items():
                walk(v, path + (k,))
        elif isinstance(value, list):
            for i, v in enumerate(value):
                walk(v, path + (i,))
        elif path:
            out[path] = value

    if part == "query":
        walk(query_fields(str(sample.get("query") or ""), skip), ())
    else:
        raw = str(sample.get("body") or "").strip()
        try:
            walk(json.loads(raw), ())
        except ValueError:
            walk(dict(parse_qsl(raw, keep_blank_values=True)), ())
    return out


def _cookie_names(has_ruishu, meta, secret):
    """种子 cookie 名和瑞数的 O/P/enable 配对名。"""

    # 种子 cookie 名（值不读，只读名字；P 名按末位+1 推）。纯加速乐轮没有瑞数 O/P 配对。
    seed_names = []
    for c in meta.get("seedCookies") or []:
        if isinstance(c, dict) and c.get("name"):
            seed_names.append(c["name"])
    if not seed_names:
        seed_names = [c["name"] for c in (secret.get("seedCookies") or []) if isinstance(c, dict) and c.get("name")]
    o_name = p_name = enable_name = ""
    if has_ruishu:
        o_name = seed_names[0] if seed_names else ""
        p_name = next_cookie_name(o_name)
        # 2026-12-17：导出件写明了成对的是哪两个，就用它。第一个种子不一定是瑞数的
        # （www.nmpa.gov.cn 的第一个是 acw_tc），第一次打开就返回 200 的可能没有种子（zxgk.court.gov.cn）
        pair = meta.get("cookiePair")
        if isinstance(pair, dict) and pair.get("server") and pair.get("script"):
            o_name, p_name = str(pair["server"]), str(pair["script"])
        if not o_name and not p_name:
            # 2026-12-20：有的瑞数轮 412 不 Set-Cookie（没有服务端种子 cookie），只有挑战脚本写的 cookie。
            # 这种轮次没有 O/P 配对，P_NAME 取导出件里挑战脚本写出的那个 cookie 名（stage2.newCookies / setCookies）。
            cand = []
            st2meta = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
            for c in (st2meta.get("newCookies") or []) + (st2meta.get("setCookies") or []):
                if isinstance(c, dict) and c.get("name"):
                    cand.append(str(c["name"]))
            if not cand:
                st2sec = secret.get("stage2") if isinstance(secret.get("stage2"), dict) else {}
                for c in (st2sec.get("newCookies") or []) + (st2sec.get("setCookies") or []):
                    if isinstance(c, dict) and c.get("name"):
                        cand.append(str(c["name"]))
            if cand:
                p_name = next((n for n in cand if len(n) >= 8), cand[0])
        enable_name = ("enable_" + o_name[:-1]) if len(o_name) > 1 else ""
    return enable_name, o_name, p_name


def _pick_interface(known, export):
    """要采集哪个接口：地址、方法、字段名、匹配串、来源。"""
    meta, round_dir, secret, url = export.meta, export.round_dir, export.secret, export.url
    # 请求线索：observedRequests（两段导出的索引）优先，老导出回落 KNOWN_SITES
    observed = [r for r in (meta.get("observedRequests") or []) if isinstance(r, dict)]
    # 本站的排前面：瑞数只改发给本站的请求，别的网站的（统计之类）不是业务接口
    page_host = urlsplit(url).netloc
    observed.sort(key=lambda r: (r.get("host") or page_host) != page_host)
    # 保护脚本给每个请求加的参数（导出件里有名字）：发请求时它自己会加，不算接口的字段
    added = {str(x) for x in (meta.get("addedParams") or [])}
    # 2026-12-23 www.acftu.org：动态参数加在页面地址本身（?JBO7hFaq=<长串>），导出件没有 XHR 可对照时
    # addedParams 里没有它；值像动态 token 的地址参数同样不算业务字段，生成挑战/页面地址时要去掉。
    from urllib.parse import parse_qsl as _parse_qsl
    for _k, _v in _parse_qsl(urlsplit(url).query, keep_blank_values=True):
        if looks_dynamic_token(_v):
            added.add(_k)
    api_path, body_fields, api_match, api_host = "", [], "", page_host
    http_method = "POST"
    api_origin = ""  # clicked / observed / post / known / observed_get / page_url / form
    # 2026-12-17：导出时点开的是哪个接口，就用哪个。没记的（老导出，或者点开的是页面那一行）：内置表里写了的接口这次看到了，就用它
    # （华能电商首页先发 saveClickCount，按下面「第一个带正文的 POST」会认错）
    clicked = meta.get("clickedRequest")
    chosen = clicked if isinstance(clicked, dict) and clicked.get("path") else None
    if chosen is not None:
        api_origin = "clicked"
    # 2026-12-24 zxgk：点开的是页面文档（如 secondPage.html?system=..&page=2），但同站 XHR 样例已经返回
    # 带总数/列表的 JSON，说明页面只是壳、真正数据在 XHR 里；优先采用该 XHR，避免把静态页面当数据接口。
    if chosen is not None and str(chosen.get("type") or "").lower() == "document":
        _raw_samples = [x for x in (secret.get("observedSamples") or []) if isinstance(x, dict)]
        _best_xhr = None
        for _xs in _raw_samples:
            _xspath = str(_xs.get("path") or "")
            if not _xspath or _xspath == str(chosen.get("path") or ""):
                continue
            _xsmethod = str(_xs.get("method") or "GET").upper()
            _xrct = str(_xs.get("responseContentType") or "").lower()
            _xrtext = _xs.get("response")
            if "json" not in _xrct and not str(_xrtext or "").lstrip().startswith(("{", "[")):
                continue
            try:
                _xsobj = json.loads(_xrtext)
            except Exception:
                continue
            if not _has_object_rows(_xsobj):
                continue
            _xsreq = next((r for r in observed
                           if (r.get("path") or "") == _xspath
                           and str(r.get("method") or "").upper() == _xsmethod
                           and str(r.get("type") or "").lower() in ("xhr", "fetch")), None)
            if _xsreq is None:
                continue
            _xkeys = set()

            def _collect_sample_keys(x, _d=0):
                if _d > 5 or not isinstance(x, dict):
                    return
                for _k, _v in x.items():
                    _xkeys.add(re.sub(r"[^a-z0-9]", "", str(_k).lower()))
                    if isinstance(_v, dict):
                        _collect_sample_keys(_v, _d + 1)

            _collect_sample_keys(_xsobj)
            _xsc = 0.0
            _xsc += sum(2.0 for _k in _xkeys if _k in (
                "total", "totalcount", "totalsize", "totalrecords", "totalrecord",
                "recordcount", "totalnum", "rowcount", "itemcount"))
            _xsc += sum(1.5 for _k in _xkeys if _k in (
                "pagesize", "pagecount", "totalpages", "totalpage", "currentpage",
                "pagination", "paging", "page", "pagenum", "limit"))
            if _xkeys & {"result", "list", "rows", "records", "items"}:
                _xsc += 1.0
            if _xsmethod == "GET":
                _xsc += 0.2
            # 至少要像分页数据接口（有总数或分页字段），避免切到无关的侧栏 JSON 列表
            if _xsc >= 3.0 and (_best_xhr is None or _xsc > _best_xhr[0]):
                _best_xhr = (_xsc, _xsreq)
        if _best_xhr is not None:
            chosen = _best_xhr[1]
            api_origin = "observed_json"
    if chosen is None and known.get("apiPath"):
        chosen = next((r for r in observed if r.get("path") == known["apiPath"]), None)
        if chosen is not None:
            api_origin = "observed"
    if chosen:
        http_method = (chosen.get("method") or "GET").upper()
        api_path = chosen["path"]
        api_match = api_path
        api_host = chosen.get("host") or page_host
        names = chosen.get("paramNames") if http_method == "GET" else chosen.get("bodyNames")
        body_fields = [n for n in (names or []) if n not in added]
    for r in observed:
        if api_path:
            break
        if r.get("method", "").upper() == "POST" and (r.get("bodyNames") or []):
            path = r.get("path") or ""
            if path:
                api_path = path
                body_fields = list(r.get("bodyNames") or [])
                api_match = path
                api_host = r.get("host") or page_host
                http_method = "POST"
                api_origin = "post"
                break
    if not api_path:
        api_path = known.get("apiPath", "")
        api_match = known.get("apiMatch", api_path.rstrip("/").rsplit("/", 1)[-1] if api_path else "")
        body_fields = list(known.get("bodyFields", []))
        if api_path:
            api_origin = "known"
    if not api_path:
        # 2026-12-19：从 observedRequests 里找带分页参数的 GET（含页面文档请求 Document：整页 HTML 就是数据接口）。
        # 不再只认 start/page/offset/pageNo 这几个精确名字，pageNum/pageSize 等分页参数也认；同名候选按
        # 「同站 + Document + 路径与页面一致 + 有明确页码 + 有每条条数 + 有搜索词」打分。
        page_path = urlsplit(url).path or ""
        scored = []
        for r in observed:
            if r.get("method", "").upper() != "GET":
                continue
            names = [str(n) for n in (r.get("paramNames") or [])]
            rpath = r.get("path") or ""
            if not names or not rpath:
                continue
            norm = {_last_name(n) for n in names}
            has_page = bool(norm & (PAGE_KEYS | OFFSET_KEYS))
            has_ambig = bool(norm & AMBIG_PAGE_KEYS)
            if not (has_page or has_ambig):
                continue
            score = 0.0
            if (r.get("host") or page_host) == page_host:
                score += 4
            if str(r.get("type") or "").lower() == "document":
                score += 4
            if page_path and rpath.rstrip("/") == page_path.rstrip("/"):
                score += 5
            if has_page:
                score += 5
            if norm & SIZE_KEYS:
                score += 2
            if norm & SEARCH_KEYS:
                score += 1
            score += min(len(names), 12) * 0.1
            scored.append((score, r))
        if scored:
            scored.sort(key=lambda x: -x[0])
            r = scored[0][1]
            api_path = r.get("path") or ""
            api_match = api_path
            api_host = r.get("host") or page_host
            body_fields = [n for n in (r.get("paramNames") or []) if n not in added]
            http_method = "GET"
            api_origin = "observed_get"
    if not api_path and urlsplit(url).query:
        # 没有 observedRequests 时，页面地址自己带分页参数的 GET 页面也可以当接口
        pq = query_fields(urlsplit(strip_dynamic_url_params(url, added)).query, added)
        if {_last_name(k) for k in pq} & (PAGE_KEYS | OFFSET_KEYS):
            api_path = urlsplit(url).path or ""
            api_match = api_path
            api_host = urlsplit(url).netloc or page_host
            body_fields = list(pq.keys())
            http_method = "GET"
            api_origin = "page_url"

    # 2026-12-19：没有 clickedRequest、请求里也没有能认的接口（导出时停在首页、还没发搜索请求）→ 用页面里的 POST 表单当接口
    form_api = None
    if not api_path:
        cands = [f for f in html_forms(round_dir, meta) if f["fields"]]

        def _fs(f):
            nm = " ".join(f["fields"]).lower()
            score = 2 if any(k in nm for k in ("search", "query", "keyword", "key")) else 0
            score += min(len(f["fields"]), 6)
            score += 1 if f["method"] == "post" else 0
            return score

        if cands:
            form_api = max(cands, key=_fs)
            act = form_api["action"]
            act_path = urlsplit(act).path if "://" in act else act.split("?")[0]
            if act_path:
                api_path = act_path
                api_match = api_path
                body_fields = list(form_api["fields"].keys())
                http_method = (form_api["method"] or "post").upper()
                api_origin = "form"

    # 2026-12-20：导出时的页面地址本身是 POST 接口/非 GET 数据接口（如 epub 的 /Dxb/IndexQuery 或点开的翻页接口
    # /Dxb/PageQuery，GET 这些路径只回 400）→ 挑战/加载页面改用站点根。只要页面地址路径出现在 observedRequests
    # 的非 GET 请求里（Document POST 等）也算，不只跟 clickedRequest 的 api_path 比。
    page_url = strip_dynamic_url_params(url, added)
    _pu = urlsplit(url)
    _non_get_paths = set()
    if api_path and http_method != "GET":
        _non_get_paths.add(api_path.rstrip("/"))
    for _r in observed:
        if str(_r.get("method") or "").upper() != "GET" and _r.get("path"):
            _non_get_paths.add(str(_r["path"]).split("?")[0].rstrip("/"))
    if _non_get_paths and _pu.path.rstrip("/") in _non_get_paths:
        page_url = f"{_pu.scheme}://{_pu.netloc}/"
    return Interface(path=api_path, method=http_method, host=api_host, match=api_match, origin=api_origin,
                     fields=body_fields, chosen=chosen, clicked=clicked, form=form_api, observed=observed, added=added,
                     page_url=page_url)


def _pick_samples(api_path, http_method, secret):
    """做模板的样例，以及同一接口用来对比的第二条。"""
    # ── 从 observedSamples 拿请求体模板、Content-Type、响应样例（reproContract 4）──
    samples = [x for x in (secret.get("observedSamples") or []) if isinstance(x, dict)]
    sample = None
    for x in samples:
        if (x.get("path") or "") == api_path and (x.get("method") or "").upper() == http_method:
            sample = x
            break
    if sample is None:
        sample = next((x for x in samples if (x.get("path") or "") == api_path), None)
    # 版本 5 起同一接口可以有两条：用点开的那条做模板，另一条拿来对比出分页字段和每次在变的请求头
    pair = None
    if sample is not None:
        same = [x for x in samples if (x.get("path") or "") == (sample.get("path") or "")
                and (x.get("method") or "").upper() == (sample.get("method") or "").upper()]
        sample = next((x for x in same if x.get("opened")), sample)
        pair = next((x for x in same if x is not sample), None)
    return Samples(sample=sample, pair=pair, all=samples)


def _captured_headers(meta, secret, signer_found):
    """导出时实际带的请求头里，哪些采集时要带上。"""
    # 2026-12-20：插件导出的「点开请求的实际请求头值」（round.secret.json 的 clickedRequestHeaders，仅 secret 文件）：
    # 用于登录态/鉴权接口（Authorization、EncryptAesKey、language、自定义签名头等）；生成时写进
    # 运行代码/登录凭据.json（不进代码和 config.json），采集时读出来带上（Cookie 拆开并进 session）。也可手改那个文件补值。
    extra_headers, extra_cookies = {}, {}
    raw_ch = secret.get("clickedRequestHeaders")
    if raw_ch is None:
        raw_ch = secret.get("clickedHeaders")
    _hdr_pairs = []
    if isinstance(raw_ch, list):
        for _it in raw_ch:
            if isinstance(_it, dict) and _it.get("name") is not None:
                _hdr_pairs.append((str(_it["name"]), str(_it.get("value") or "")))
            elif isinstance(_it, (list, tuple)) and len(_it) >= 2:
                _hdr_pairs.append((str(_it[0]), str(_it[1])))
    elif isinstance(raw_ch, dict):
        for _k, _v in raw_ch.items():
            _hdr_pairs.append((str(_k), str(_v)))
    _skip_replay_hdrs = {"host", "content-length", "connection", "transfer-encoding", "accept-encoding",
                         "cookie", "content-type", "referer", "origin", "user-agent"}
    # 保护脚本给每个请求现加的动态参数（round.json 的 addedParams）同名头也是现场现算的；
    # 导出里记下的旧值不能在采集时静态覆盖新值（瑞数等页面会 400），交给 iv8/页面脚本重新生成。
    _added_dynamic = {str(x).strip().lower() for x in (meta.get("addedParams") or []) if str(x).strip()}
    for _nm, _val in _hdr_pairs:
        _nl = _nm.strip().lower()
        if not _nl or _nl.startswith(":") or _nl.startswith("sec-"):
            continue
        if _nl in _added_dynamic:
            continue
        # 2026-12-24 药监：sign/timestamp 由页面脚本现场计算，导出里的旧值不能带上覆盖新签名。
        # 只有导出件里确实有那两个签名函数才丢（zfcg.jxf 有 sign 头但页面没有它们，丢了就一个签名都发不出去）。
        if signer_found and _nl in {"sign", "signature", "x-sign", "timestamp"}:
            continue
        if _nl == "cookie":
            for _part in _val.split(";"):
                if "=" in _part:
                    _ck, _cv = _part.strip().split("=", 1)
                    # 加速乐的 __jsluid_*/__jsl_clearance_* 由现场挑战生成，导出里的旧值不能覆盖新值
                    if _ck and not _ck.lower().startswith("__jsl"):
                        extra_cookies[_ck] = _cv
            continue
        if _nl in _skip_replay_hdrs or len(_val) > 16384:
            continue
        extra_headers[_nm.strip()] = _val
    return extra_cookies, extra_headers


# 接口是怎么定下来的（analyze_round 里的 api_origin）；带“推测”的，预判会提醒核对
INTERFACE_EVIDENCE = {
    "clicked": "导出时点开的请求",
    "observed_json": "点开的是网页本身，改用同一页面返回数据的请求（推测）",
    "observed": "内置站点表指定的请求",
    "known": "内置站点表",
    "post": "抓到的第一个带正文的 POST（推测）",
    "observed_get": "按分页参数从抓到的请求里挑的（推测）",
    "page_url": "页面地址本身（推测）",
    "form": "页面里的表单（推测）",
}
