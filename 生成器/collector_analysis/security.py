"""认签名、表单加密、验证码，处理导出件自带的签名和解密函数。"""
from __future__ import annotations

import html as html_lib
import re
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit

from collector_data.export_analysis import decrypt_apply, decrypt_check, signer_check

from .fields import _header_values, looks_dynamic_token, query_fields
from .files import _read_text_if_exists, _round_js_blob
from .model import ExportedAnalysis, Signing
from .scripts import _meta_script_urls, _page_script_sources


def _detect_form_cipher(body_kind: str, body_template, resp_obj):
    """仅标记不支持的加密表单。即使响应样本丢失，也不能把已知的密文当成普通表单。"""
    if body_kind != "form" or not isinstance(body_template, dict):
        return None
    fields = {str(k).lower(): k for k in body_template}
    for stem in ("cipher", "chipher", "encrypted"):
        if stem + "data" in fields and stem + "key" in fields:
            return {"dataField": fields[stem + "data"], "keyField": fields[stem + "key"]}
    if not isinstance(resp_obj, dict):
        return None

    def _hexval(v):
        return isinstance(v, str) and len(v.strip()) >= 32 and bool(re.fullmatch(r"[0-9a-fA-F]+", v.strip()))
    req_hex = [k for k, v in body_template.items() if _hexval(v)]
    if len(req_hex) < 2:
        return None
    resp_hex = [k for k, v in resp_obj.items() if _hexval(v)]
    common = [k for k in resp_hex if k in body_template]
    if len(common) != 1:
        return None
    data_field = common[0]
    key_field = next((k for k in req_hex if k != data_field), "")
    if not key_field or not re.search(r"chiphe|ciphe|crypt|enc", (str(data_field) + str(key_field)).lower()):
        return None
    return {"dataField": str(data_field), "keyField": str(key_field)}


def _export_defines_signer(round_dir: Path, meta: dict) -> bool:
    """导出件的页面脚本里有没有运行时默认签名要用的 getSign 和 jsonMD5ToStr（药监这类站的 ajax.js）。"""
    texts = [text for _name, text in _page_script_sources(round_dir, meta)]
    return all(
        any(re.search(rf"\bfunction\s+{name}\s*\(|\b{name}\s*[=:]\s*(?:async\s+)?(?:function\b|\()", t) for t in texts)
        for name in ("getSign", "jsonMD5ToStr"))


def _detect_body_sign(round_dir: Path, meta: dict, body_template):
    """请求体里有 sign/signature（及 timestamp）字段时，在页面 JS 里找返回这些字段的签名函数
    （如 function getKeyVal(data){... return {"sign": Encrypt(...), "timestamp": ...};}），
    生成包装函数（config.json 的 sign.js） + 签名字段列表，采集时每页调用页面函数重新计算，保留 timestamp 数值类型。"""
    if not isinstance(body_template, dict) or not body_template:
        return None
    sign_key = next((str(k) for k in body_template if re.search(r"sign|signature", str(k), re.I)), None)
    if not sign_key:
        return None
    time_key = next((str(k) for k in body_template if re.search(r"timestamp|^time$|^ts$", str(k), re.I)), None)
    want = [sign_key] + ([time_key] if time_key else [])
    best = None
    for _name, txt in _page_script_sources(round_dir, meta):
        if not txt or len(txt) > 3_000_000:
            continue
        low = txt.lower()
        if not any(w.lower() in low for w in want):
            continue
        for fm in re.finditer(r"function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{", txt):
            fn = fm.group(1)
            i = fm.end() - 1
            depth, j = 0, i
            end_lim = min(len(txt), i + 30000)
            while j < end_lim:
                ch = txt[j]
                if ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        break
                j += 1
            body = txt[i:j + 1]
            for rm in re.finditer(r"return\s*\{([^{}]{0,1200})\}", body, re.S):
                inner = rm.group(1)
                keys = {km.group(1).lower() for km in re.finditer(r"""["']?([A-Za-z_$][\w$]*)["']?\s*:""", inner)}
                if not all(w.lower() in keys for w in want):
                    continue
                score = 0
                if re.search(r"json\.stringify|object\.keys|\.sort\s*\(", body, re.I):
                    score += 3
                if re.search(r"encrypt|cryptojs|aes|md5|sha|hmac", body, re.I):
                    score += 2
                if re.search(r"encrypt|cryptojs|aes|md5|sha|hmac", txt, re.I):
                    score += 1
                if fn.lower() in ("sign", "getsign", "getkeyval", "makesign", "signature"):
                    score += 2
                if re.search(r"timestamp", body, re.I):
                    score += 1
                if not best or score > best[0]:
                    best = (score, fn)
    if not best:
        return None
    fn = best[1]
    return {
        "fields": want, "fn": fn,
        "js": "function(url, path, params, time, secret) { return (typeof %s === 'function') ? %s(params) : null; }" % (fn, fn),
    }


_ENCRYPTED_FORM_MESSAGE = (
    "检测到表单加密接口，但导出件/页面脚本里找不到加解密配置（encryptData/decryptData 与 SM2/SM4 脚本），无法生成。"
)


class UnsupportedFormError(ValueError):
    """检测到表单加密但缺少必要的页面加解密脚本配置。"""


def _fetch_form_cipher_assets(round_dir: Path, info: dict):
    """表单加密接口：生成时现场取页面加解密脚本与接口所在业务脚本（只在遇到加密表单时联网）。
    返回 (extra_sources, cipher_cfg)；cipher_cfg 包含 dataField/keyField/pub/sm2Url/sm4Url/page 配置。"""
    import ssl as _ssl
    import requests as _requests
    meta = info.get("meta") if isinstance(info.get("meta"), dict) else {}
    fc = info.get("formCipher") if isinstance(info.get("formCipher"), dict) else {}
    df = str(fc.get("dataField") or "")
    kf = str(fc.get("keyField") or "")
    if not df or not kf:
        return [], None
    urls = _meta_script_urls(meta)
    api_path = str(info.get("apiPath") or "")
    api_tail = api_path.rsplit("/", 1)[-1]
    stem = api_tail.rsplit(".", 1)[0]
    words = [w.lower() for w in re.findall(r"[A-Z]?[a-z]+|\d+", stem) if len(w) >= 2]
    crypto_re = re.compile(r"(?:^|[/_.-])(sm2|sm3|sm4|smutils|smcrypto|encrypt|decrypt|cipher)(?:$|[/_.?&-])", re.I)
    crypto_cands = []
    body_scored = []
    for u in urls:
        sp = urlsplit(u)
        path = sp.path or ""
        if not path.lower().endswith((".js", ".mjs")):
            continue
        base = path.rsplit("/", 1)[-1].lower()
        if crypto_re.search(path):
            crypto_cands.append(u)
        sc = sum(1 for w in words if w in base)
        if api_tail and api_tail.lower() in u.lower():
            sc += 5
        if sc > 0:
            body_scored.append((sc, u))
    body_scored.sort(key=lambda x: -x[0])
    top_sc = body_scored[0][0] if body_scored else 0
    if top_sc >= 2:
        body_pick = [u for sc, u in body_scored if sc >= max(2, top_sc * 0.6)][:3]
    else:
        body_pick = [u for _sc, u in body_scored[:3]]
    cands = []
    for u in crypto_cands[:8] + body_pick:
        if u not in cands:
            cands.append(u)
    if not cands:
        return [], None
    ua = str(info.get("userAgent") or "") or "Mozilla/5.0"
    page_url = str(info.get("pageUrl") or meta.get("url") or "")
    sess = _requests.Session()
    sess.trust_env = False
    sess.verify = True
    try:
        ctx = _ssl.create_default_context()
        ctx.check_hostname = True
        ctx.verify_mode = _ssl.CERT_REQUIRED
        if hasattr(_ssl, "OP_LEGACY_SERVER_CONNECT"):
            ctx.options |= _ssl.OP_LEGACY_SERVER_CONNECT

        class _CompatAdapter(_requests.adapters.HTTPAdapter):
            def init_poolmanager(self, *a, **kw):
                kw["ssl_context"] = ctx
                return super().init_poolmanager(*a, **kw)

            def proxy_manager_for(self, proxy, **kw):
                kw["ssl_context"] = ctx
                return super().proxy_manager_for(proxy, **kw)

        sess.mount("https://", _CompatAdapter())
    except Exception:
        pass
    fetched = []
    try:
        for u in cands:
            try:
                r = sess.get(u, headers={"User-Agent": ua, "Accept": "*/*", "Referer": page_url}, timeout=15)
                if r.status_code != 200 or len(r.content) > 5 * 1024 * 1024:
                    continue
                fetched.append((u, r.text))
            except Exception:
                continue
    finally:
        try:
            sess.close()
        except Exception:
            pass
    if not fetched:
        return [], None
    # 找出定义 encryptData/decryptData 的脚本：选函数体里出现密文字段/密钥字段的外层包装函数
    def _pick_cipher_fns(txt):
        fns = []
        for fm in re.finditer(r"function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{", txt):
            i = fm.end() - 1
            depth = 0
            j = i
            while j < len(txt):
                ch = txt[j]
                if ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        break
                j += 1
            body = txt[i:j + 1]
            fns.append((fm.group(1), body))
        ein = [n for n, b in fns if "encrypt" in n.lower() and df in b and kf in b]
        din = [n for n, b in fns if "decrypt" in n.lower() and df in b]
        if not ein:
            ein = [n for n, _b in fns if "encrypt" in n.lower()]
        if not din:
            din = [n for n, _b in fns if "decrypt" in n.lower()]
        e = next((n for n in ein if n.lower() in ("encryptdata", "encrypt")), ein[0] if ein else "")
        d = next((n for n in din if n.lower() in ("decryptdata", "decrypt")), din[0] if din else "")
        return e, d

    enc_script_url, enc_text, enc_fn, dec_fn = "", "", "", ""
    for u, txt in fetched:
        e, d = _pick_cipher_fns(txt)
        if e and d:
            enc_script_url, enc_text = u, txt
            enc_fn, dec_fn = e, d
            break
    if not enc_text:
        # 本地导出的 JS 里可能已经有加解密脚本；找出对应 URL（若有）
        for jp in sorted(Path(round_dir).glob("*.js")):
            try:
                txt = _read_text_if_exists(jp)
            except Exception:
                continue
            e, d = _pick_cipher_fns(txt)
            if e and d:
                enc_fn, dec_fn, enc_text = e, d, txt
                st2 = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
                for x in (st2.get("scripts") or []) + (st2.get("dropped") or []) + (meta.get("observedRequests") or []):
                    if isinstance(x, dict):
                        fn = str(x.get("file") or "")
                        u = str(x.get("url") or "")
                        if fn == jp.name and u.startswith(("http://", "https://")):
                            enc_script_url = u
                            break
                        if not u and str(x.get("path") or "").endswith("/" + jp.name):
                            host = str(x.get("host") or "")
                            if host:
                                enc_script_url = f"{page_url.split('://')[0]}://{host}{x.get('path')}"
                                break
                if enc_script_url:
                    break
    if not enc_fn or not dec_fn:
        return fetched, None

    def _pick_sm(n):
        for u in urls:
            base = (urlsplit(u).path or "").rsplit("/", 1)[-1].lower()
            if re.search(r"(?:^|[._-])" + n + r"(?:[._-]|$)", base):
                return u
        return ""

    sm2_url, sm4_url = _pick_sm("sm2"), _pick_sm("sm4")
    pub = ""
    for _u, txt in fetched:
        m = re.search(r"(?:remoteConfigSignature|pub(?:lic)?[_A-Za-z]*key|pubkey|publicKey)\s*=\s*['\"]([0-9a-fA-F]{60,140})['\"]", txt, re.I)
        if m:
            pub = m.group(1)
            break
    scripts = []
    for u in (sm2_url, sm4_url, enc_script_url):
        if u and u not in scripts:
            scripts.append(u)
    if not scripts:
        return fetched, None
    cfg = {
        "dataField": df, "keyField": kf, "pub": pub,
        "sm4Url": sm4_url, "sm2Url": sm2_url,
        "page": {
            "scripts": scripts, "encryptFn": enc_fn, "decryptFn": dec_fn,
            "dataField": df, "keyField": kf,
        },
    }
    return fetched, cfg


def _page_sign_mode(export, api, has_ruishu):
    """接口带不带 sign 头、页面里有没有现成的签名函数。返回 (signMode, signerFound)。"""
    api_path, chosen, http_method, observed = api.path, api.chosen, api.method, api.observed
    # 2026-12-18：接口带 sign 头（页面 ajax.js 用 MD5+secret 自己算的，如药监）→ 需要走 signMode
    sign_mode = False
    hdr_src = chosen if isinstance(chosen, dict) and chosen.get("headerNames") else None
    if hdr_src is None:
        hdr_src = next((r for r in observed
                        if (r.get("path") or "") == api_path and (r.get("method") or "").upper() == http_method), None)
    if hdr_src:
        hnames = {str(h).lower() for h in (hdr_src.get("headerNames") or [])}
        sign_mode = bool(hnames & {"sign", "signature", "x-sign"})
    # 有 sign 头不等于页面有现成的签名函数：两个函数都在导出件里，采集时才算得出来
    signer_found = sign_mode and has_ruishu and _export_defines_signer(export.round_dir, export.meta)
    return sign_mode, signer_found


def _exported_analysis(api_path, http_method, sample, secret):
    """导出件带的分析结果；核对通过的解密函数先用上，后面认分页和总数要看明文。返回 (分析结果, 样例)。"""
    # 导出件带的分析结果（约定见 docs/插件对接需求.md）。解密函数先用上：下面认分页、总数要看明文响应
    analysis = secret.get("analysis") if isinstance(secret.get("analysis"), dict) else {}

    def _analysis_for_api(kind):
        items = analysis.get(kind) if isinstance(analysis.get(kind), list) else []
        here, elsewhere = [], []
        for entry in items:
            endpoint = entry.get("endpoint") if isinstance(entry, dict) else None
            if not isinstance(endpoint, dict):
                continue
            if str(endpoint.get("method") or "").upper() == http_method and endpoint.get("path") == api_path:
                here.append(entry)
            else:
                elsewhere.append(f"{endpoint.get('method')} {endpoint.get('path')}")
        return here, elsewhere

    export_decrypts, decrypt_problems = [], []
    for entry in _analysis_for_api("decrypts")[0]:
        reason = decrypt_check(entry)
        if reason:
            decrypt_problems.append(reason)
        else:
            export_decrypts.append(entry)
    if export_decrypts and sample and isinstance(sample.get("response"), str):
        try:
            sample = {**sample, "response": decrypt_apply(export_decrypts, http_method, api_path, sample["response"])}
        except Exception as exc:  # 函数来自导出件
            decrypt_problems.append(f"解不开样例响应：{str(exc)[:120]}")
            export_decrypts = []
    signers, other_signers = _analysis_for_api("signers")
    return ExportedAnalysis(signers=signers, other_signers=other_signers, decrypts=export_decrypts,
                            decrypt_problems=decrypt_problems), sample


def _request_signing(api, request, samples, exported, body_sign, extra_headers, signer_found):
    """导出件带的签名函数；认不出算法、只能带旧值的请求头。"""
    added, clicked, http_method = api.added, api.clicked, api.method
    body_kind, body_template = request.body_kind, request.template
    sample, pair = samples.sample, samples.pair
    # 导出件带的签名函数：接口对得上、自带对照全部算对才用
    export_signers, signer_problems, api_query = [], [], ""
    for entry in exported.signers:
        reason = signer_check(entry)
        if not reason and http_method != "GET" and entry.get("body") and entry["body"] != body_kind:
            reason = f"它按 {entry['body']} 请求体签名，接口是 {body_kind}"
        if reason:
            signer_problems.append(reason)
        else:
            export_signers.append(entry)
    signed_fields = [f for s in export_signers for f in s["fields"]]
    signed_headers = {str(f["name"]).lower() for f in signed_fields if f["at"] == "header"}
    heuristic_sign_js = (body_sign or {}).get("js") or ""
    if export_signers:
        body_sign = None  # 按页面猜的请求体签名让位给核对过的
        extra_headers = {k: v for k, v in extra_headers.items() if k.lower() not in signed_headers}
        signed_params = {f["name"] for f in signed_fields if f["at"] != "header"}
        sample_query = str((sample or {}).get("query") or "")
        if http_method == "GET" and isinstance(body_template, dict):
            # 很长的签名值会被当成动态参数滤掉：按样例里原来的位置把键放回去，采集时填现算的值
            order = list(query_fields(sample_query, added))
            missing = (signed_params & set(order)) - set(body_template)
            if missing:
                keys = [k for k in order if k in body_template or k in missing]
                keys += [k for k in body_template if k not in order]
                body_template = {k: body_template.get(k, "") for k in keys}
        elif http_method != "GET" and sample_query:
            api_query = urlencode([(k, v) for k, v in parse_qsl(sample_query, keep_blank_values=True)
                                   if k not in added and k not in signed_params and not looks_dynamic_token(v)])
    # 认不出算法的签名类请求头只能带导出那一刻的旧值（整组带上，别一半丢一半留），预判里要说清楚
    changed_headers, fixed_headers = set(), set()
    if pair is not None:
        _h1, _h2 = _header_values(sample), _header_values(pair)
        for _n in _h1.keys() & _h2.keys():
            (changed_headers if _h1[_n] != _h2[_n] else fixed_headers).add(_n)
    stale_sign_headers = []
    if not signer_found:
        _signish = [k for k in extra_headers if re.search(r"sign|nsssjss", k, re.I)]
        if changed_headers or fixed_headers:
            # 有两次请求的头可比：看实际在不在变，两次一样的不算过期值
            stale_sign_headers = [k for k in extra_headers if k.lower() in changed_headers
                                  or (k in _signish and k.lower() not in fixed_headers)]
        elif _signish:
            stale_sign_headers = _signish + [k for k in extra_headers if k.lower() in ("time", "timestamp", "nonce")]
    clicked_hdr_names = []
    if isinstance(clicked, dict):
        clicked_hdr_names = [str(x) for x in (clicked.get("headerNames") or [])]
    _covered_hdrs = {k.lower() for k in extra_headers} | signed_headers
    missing_auth_headers = [h for h in clicked_hdr_names
                            if re.search(r"authorization|auth-|token|encryptaeskey", h, re.I) and h.lower() not in _covered_hdrs]
    return Signing(api_query=api_query, body_sign=body_sign, template=body_template, extra_headers=extra_headers,
                   changed_headers=changed_headers, stale_headers=stale_sign_headers,
                   missing_headers=missing_auth_headers, export_signers=export_signers, signed_fields=signed_fields,
                   signer_problems=signer_problems, heuristic_js=heuristic_sign_js)


# 从行首开始的注释（整段停用的代码就是这种写法）；行中间的 // 可能是地址的一部分，不动
_JS_LINE_START_COMMENT = re.compile(r"(?m)^[ \t]*(?://[^\n]*|/\*[\s\S]*?\*/)")


def _detect_captcha(api_host, api_path, round_dir, url):
    """页面脚本里有没有图形验证码接口。"""
    # 2026-12-19：页面脚本里认出图形验证码接口（verify/getVerify + verify/checkVerify + verifyInput 之类）。
    # 生成的项目碰到接口要求验证码时用 ddddocr 自动识别提交；其它站点认不出就留空，不影响原流程。
    captcha = {}
    try:
        # 注释掉的代码不算：信用中国政策法规页的 checkVerify 只剩在注释里，页面并不会弹验证码
        js_all = _JS_LINE_START_COMMENT.sub("", _round_js_blob(round_dir))

        def _cap_path(raw, host_netloc):
            raw = html_lib.unescape(str(raw)).split("#")[0].strip()
            q = ""
            if "?" in raw:
                raw, q = raw.split("?", 1)
            if raw.startswith("http://") or raw.startswith("https://"):
                u = raw
            else:
                scheme = urlsplit(url).scheme or "https"
                origin = f"{scheme}://{host_netloc}"
                api_dir = api_path.rsplit("/", 1)[0] + "/" if "/" in api_path else "/"
                u = (origin + raw) if raw.startswith("/") else (origin + api_dir + raw.lstrip("/"))
            return u, q

        m_get = re.search(r"""['"]([^'"]*(?:getVerify|get_verify|verify/get|captchaImage|getCaptcha|captcha/get)[^'"]*)['"]""", js_all, re.I)
        m_check = re.search(r"""['"]([^'"]*(?:checkVerify|check_verify|verify/check|checkCaptcha|captcha/check)[^'"]*)['"]""", js_all, re.I)
        if m_get and m_check and api_host:
            get_url, get_q = _cap_path(m_get.group(1), api_host)
            check_url, _ = _cap_path(m_check.group(1), api_host)
            near_i = js_all.find(m_check.group(1))
            near = js_all[near_i:near_i + 900] if near_i >= 0 else ""
            field = ""
            fm = re.search(r"""['"]?([A-Za-z0-9_]*verify[A-Za-z0-9_]*input[A-Za-z0-9_]*)['"]?\s*:""", near, re.I) or \
                re.search(r"""['"]?([A-Za-z0-9_]*(?:verifyInput|captchaCode|imgCode|checkCode|code|answer))['"]?\s*:\s*(?:txt|code|val|input)\b""", near, re.I)
            if fm:
                field = fm.group(1)
            ok_field, ok_value = "", 0
            om = re.search(r"\.([A-Za-z_][A-Za-z0-9_]*)\s*===?\s*0\b", near)
            if om:
                ok_field, ok_value = om.group(1), 0
            ck_m = re.search(r"""setCookie[^(]*\(\s*['"]([A-Za-z0-9_]+)['"]\s*,\s*['"]([^'"]+)['"]""", near)
            cache_param = ""
            for kv in (get_q or "").split("&"):
                k = kv.split("=")[0].strip()
                if k:
                    cache_param = k
                    break
            scan_blob = js_all
            for hn in ("seed.html", "200.html", "412.html"):
                hp = round_dir / hn
                if hp.is_file():
                    try:
                        scan_blob += "\n" + _read_text_if_exists(hp)[:400000]
                    except Exception:
                        pass
            hm_m = re.search(r"hm\.baidu\.com/hm\.js\?([0-9A-Za-z_-]{8,})", scan_blob)
            yfx_m = re.search(r"""_yfx_website\s*=\s*["']([^"']+)["']""", scan_blob)
            captcha = {"getUrl": get_url, "checkUrl": check_url, "field": field or "verifyInput",
                       **({"okField": ok_field} if ok_field else {}), "okValue": ok_value,
                       **({"cacheParam": cache_param} if cache_param else {}),
                       **({"cookieName": ck_m.group(1), "cookieValue": ck_m.group(2)} if ck_m else {}),
                       **({"hmId": hm_m.group(1)} if hm_m else {}),
                       **({"yfxId": yfx_m.group(1)} if yfx_m else {})}
    except Exception:
        captcha = {}
    return captcha
