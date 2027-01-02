"""分析一轮导出件：把上面各步串起来。"""
from __future__ import annotations

import json
import re
from pathlib import Path
from urllib.parse import urlsplit

from collector_data.round_files import round_file

from .files import detect_challenge_kinds
from .interface import _captured_headers, _cookie_names, _pick_interface, _pick_samples, INTERFACE_EVIDENCE
from .model import Export
from .pages import _detail_link_template, _html_list, _sample_lists, _settled_rows_path
from .paging import _finish_template, _paging_elsewhere, _paging_from_template, _zero_based_in_page
from .preflight import _template_page_size
from .request_template import _request_template
from .scripts import _page_script_texts
from .security import _detect_captcha, _exported_analysis, _page_sign_mode, _request_signing


# 2026-12-17 用户：不要按站点写死的表 —— 请求体模板、Content-Type、分页字段都从
# round.secret.json 的 observedSamples 里自动读（reproContract 4）。这里只留一个空表
# 给老导出兜底（老导出没有 observedSamples）。
KNOWN_SITES: dict = {}


def _load_export(round_dir: Path) -> Export:
    meta = json.loads(round_file(round_dir, "meta").read_text(encoding="utf-8-sig"))
    try:
        secret = json.loads(round_file(round_dir, "secret").read_text(encoding="utf-8-sig"))
    except Exception:  # noqa: BLE001
        secret = {}
    return Export(round_dir, meta, secret)


def analyze_round(round_dir: Path, extra_sources=None) -> dict:
    """读导出的这一轮，抽出生成采集器需要的全部信息。
    extra_sources 仅由 generate 在表单加密接口现场取到页面脚本后传入，用于还原明文请求模板和公共默认字段。"""
    export = _load_export(Path(round_dir))
    round_dir, meta, secret, url = export.round_dir, export.meta, export.secret, export.url
    host = urlsplit(url).hostname or ""
    known = KNOWN_SITES.get(host, {})

    # 挑战类型：瑞数 / 加速乐 / 双层（jiasule 在前，瑞数在后）
    challenge = detect_challenge_kinds(round_dir, meta, secret)
    has_ruishu = challenge["hasRuishu"]
    why = {}  # 各步骤记下凭什么这么判断，预判里列出来
    enable_name, o_name, p_name = _cookie_names(has_ruishu, meta, secret)

    # 接口和它的样例请求
    api = _pick_interface(known, export)
    sign_mode, signer_found = _page_sign_mode(export, api, has_ruishu)
    samples = _pick_samples(api.path, api.method, secret)
    exported, samples.sample = _exported_analysis(api.path, api.method, samples.sample, secret)

    # 请求怎么发、怎么翻页。后面几步会往请求模板里补字段，每一步都把新模板交回来
    request = _request_template(export, api, samples.sample, extra_sources, why)
    found = _paging_from_template(api.added, request.template, api.method, samples.pair, samples.sample, why)
    request.template, paging = found.template, found.paging
    request.template = _paging_elsewhere(export, api, request, paging, found.candidates, why)
    script_texts = _page_script_texts(round_dir, meta)
    # 页面即接口时，页面自己的翻页脚本最清楚地址里的页码从几起
    if (paging.get("page") and paging.get("mode") == "index" and not paging.get("zeroBased")
            and not paging.get("viaForm") and api.method == "GET" and api.path
            and (urlsplit(url).path or "").rstrip("/") == api.path.rstrip("/")
            and _zero_based_in_page(script_texts, str(paging["page"][-1]))):
        paging["zeroBased"] = True
        why["分页"] = "页面脚本写明页码从 0 起"
    finished = _finish_template(export, request, paging)
    request.template, request.fields = finished.template, finished.fields
    html = _html_list(export, api, request, paging, samples.sample, why)
    page_size = finished.page_size if html.page_size is None else html.page_size

    # 请求头和签名
    extra_cookies, extra_headers = _captured_headers(meta, secret, signer_found)
    signing = _request_signing(api, request, samples, exported, finished.body_sign, extra_headers, signer_found)
    request.template = signing.template

    captcha = _detect_captcha(api.host, api.path, round_dir, url)
    # 返回 JSON 时，记录在响应的哪个列表里
    rows, rows_path, row_lists = ([], [], []) if html.spec or finished.image_spec else _sample_lists(samples.sample)
    link_template = _detail_link_template(
        script_texts, rows, api.path, url, request.template, str(rows_path[-1]) if rows_path else "")
    # 第 1/2 段脚本文件的真实名字（给 源码文件/ 用）
    files = sorted(p.name for p in round_dir.iterdir() if p.is_file())
    scripts = [n for n in files if re.match(r"^\d{3}_.*\.m?js$", n, re.I)]
    if api.origin in INTERFACE_EVIDENCE:
        why["接口"] = INTERFACE_EVIDENCE[api.origin]
    if not request.template:
        why.pop("请求参数", None)
    if not (paging.get("page") or paging.get("cursor") or paging.get("mode") == "record_range"):
        why.pop("分页", None)
    template_size = _template_page_size(
        {"bodyTemplate": request.template, "paging": paging, "pageSize": page_size})
    return {
        "roundDir": str(round_dir),
        "meta": meta,
        "host": host,
        "url": url,
        "userAgent": meta.get("userAgent") or "",
        "oName": o_name,
        "pName": p_name,
        "enableName": enable_name,
        "apiPath": api.path,
        "apiMatch": api.match,
        "apiUrl": (f"{urlsplit(url).scheme}://{api.host}{api.path}"
                   + (f"?{signing.api_query}" if signing.api_query else "") if api.path else ""),
        "bodyFields": request.fields,
        "httpMethod": api.method,
        "signMode": sign_mode,
        "contentType": request.content_type,
        "bodyKind": request.body_kind,
        "bodyTemplate": request.template,
        "paramsFrom": request.params_from,
        "jsonFields": found.json_fields,
        "paging": paging,
        "pageSize": page_size or 0,
        "rowsPath": _settled_rows_path(rows_path, row_lists, template_size),
        "rowLists": [(path == rows_path, ".".join(str(x) for x in path), count) for path, count in row_lists],
        "imageSpec": finished.image_spec or None,
        "imageTotal": finished.image_total or 0,
        "imageItemCount": finished.image_item_count or 0,
        "defaults": known.get("defaults", {}),
        "pageUrl": known.get("pageUrl") or api.page_url,
        "challengeUrl": known.get("challengeUrl") or api.page_url,
        "files": files,
        "scripts": scripts,
        "hasObserved": bool(api.observed),
        "hasSamples": bool(samples.all),
        "entry": meta.get("entry") or "",
        "captcha": captcha,
        "wrappedXhr": request.wrapped_xhr,
        "formCipher": request.form_cipher,
        "bodySign": signing.body_sign,
        "signBodyFields": (signing.body_sign or {}).get("fields") or [],
        "signJs": (signing.body_sign or {}).get("js") or "",
        "wrappedRequest": bool(request.request_wrapped),
        "wrappedResponse": bool(request.response_wrapped),
        "apiFrom": api.origin,
        "evidence": {k: why[k] for k in ("接口", "请求参数", "分页") if k in why},
        "expectJson": isinstance(request.response, (dict, list)) and not html.spec,
        "htmlSpec": html.spec,
        "htmlTotal": html.total,
        "htmlPages": html.pages,
        "extraHeaders": signing.extra_headers,
        "extraCookies": extra_cookies,
        "signerFound": signer_found,
        "staleSignHeaders": signing.stale_headers,
        "changedHeaders": [k for k in signing.extra_headers if k.lower() in signing.changed_headers],
        "pairPaging": found.pair_paging,
        "linkTemplate": link_template,
        "exportSigners": [{k: s[k] for k in ("endpoint", "fields", "js", "body") if s.get(k)}
                          for s in signing.export_signers],
        "signerTests": sum(len(s["tests"]) for s in signing.export_signers),
        "signerUnsure": [str(x) for s in signing.export_signers for x in (s.get("unsure") or [])],
        "signerProblems": signing.signer_problems,
        "exportDecrypts": [{k: d[k] for k in ("endpoint", "input", "js") if d.get(k)} for d in exported.decrypts],
        "decryptProblems": exported.decrypt_problems,
        "otherSigners": exported.other_signers,
        "signCoveredByExport": any(str(f["name"]).lower() in ("sign", "signature", "x-sign")
                                   for f in signing.signed_fields),
        "heuristicSignJs": signing.heuristic_js,
        "contract": int(meta["reproContract"]) if str(meta.get("reproContract") or "").isdigit() else 0,
        "missingAuthHeaders": signing.missing_headers,
        "challengeKind": challenge["kind"],
        "hasJiasule": challenge["hasJiasule"],
        "hasRuishu": challenge["hasRuishu"],
    }
