"""给接口请求算签名。

来源按顺序：config.json 里手配的（algo 内置模板 > js 自定义函数）> 导出件带的、核对过的函数 > 页面自己的 getSign/jsonMD5ToStr。
"""
from dataclasses import dataclass
import hashlib
import hmac
import json
import re
import time
import urllib.parse

from ..export_analysis import signer_apply, signer_match
from .browser import js_error

SIGN_NAMES = ("sign", "signature", "x-sign")


@dataclass
class Signed:
    """签完名的请求。"""
    headers: dict        # 要加的请求头
    params: object       # 参数或请求体，签名字段已写回
    url: str
    query: str = ""      # GET 要拼到地址上的整串
    body: str | None = None   # 签名函数指定了请求体写法时的原文


class Signer:
    def __init__(self, config):
        self.config = config

    def sign(self, ctx, params, method, url):
        """ctx 是 iv8 页面环境，没有就是 None（只能用不依赖页面的算法）。"""
        signed = self._exported(ctx, params, method, url)
        if signed:
            return signed
        headers, params = self._into_body(ctx, params, method, url)
        query = urllib.parse.urlencode(params, doseq=True) if method == "GET" and isinstance(params, dict) else ""
        return Signed(headers, params, url, query)

    # ── 导出件带的函数 ──
    def _exported(self, ctx, params, method, url):
        """导出件带的签名函数管这个接口时返回签好的结果，否则 None。"""
        options = self.config.sign
        if options.algo or (options.js or "").strip() or not isinstance(params, dict):
            return None
        full_url = urllib.parse.urljoin(self.config.page_url, url)
        signers = signer_match(self.config.export_signers, method, full_url)
        if not signers:
            return None
        try:
            out = signer_apply(signers, method, full_url, params, self.config.body_kind)
        except Exception as exc:   # 函数来自导出件，任何出错都改用别的来源
            print("签名计算失败：", js_error(exc))
            return None
        headers = out["headers"]
        if self.config.sign_mode and not any(f["name"].lower() in SIGN_NAMES for s in signers for f in s["fields"]):
            # 导出的函数没管 sign 头：页面自己的签名函数照旧算
            page_headers, _ = self._into_body(ctx, dict(out["params"]), method, full_url)
            headers = {**page_headers, **headers}
        return Signed(headers, out["params"], out["url"], out["query"], out["body"])

    # ── 手配的算法和页面函数 ──
    def _into_body(self, ctx, params, method, url):
        """算签名；属于请求体的签名字段写回 params（保留类型），其余作为请求头返回。"""
        if not isinstance(params, dict):
            return {}, params
        in_body = list(self.config.sign_body_fields or [])
        headers = {}
        for name, value in self.page_sign(ctx, {k: v for k, v in params.items() if k not in in_body}, url, method).items():
            if name not in in_body:
                headers[name] = value
                continue
            if isinstance(value, float) and value.is_integer():
                value = int(value)   # JS 的数字转过来可能是 1798008595367.0，写回 JSON 保持整数
            params[name] = value
        return headers, params

    def page_sign(self, ctx, params, url=None, method=None):
        """返回 {名字: 值}；没配算法、页面也没有签名函数时是空的。"""
        url = url or self.config.api_url
        try:
            for source in (lambda: self.builtin(params, url), lambda: self._custom(ctx, params, url, method)):
                out = source()
                if out is not None:
                    return out
            return self._page_function(ctx, params)
        except Exception as exc:
            print("签名计算失败：", js_error(exc))
            return {}

    def builtin(self, params, url):
        """内置签名模板，纯 Python，不依赖页面。没配或不认识的算法返回 None。"""
        options = self.config.sign
        algo = (options.algo or "").strip().lower()
        path = urllib.parse.urlparse(url).path or "/"
        now = str(int(time.time() * 1000))
        secret = options.secret or ""
        stamped = "%s_%s_%s" % (now, path, secret)
        query = _sorted_params(params)
        if algo == "md5_time_path":
            value = _md5(stamped)
        elif algo == "sha1_md5_time_path":
            value = _md5(hashlib.sha1(stamped.encode("utf-8")).hexdigest())
        elif algo == "md5_params_secret":
            value = _md5(secret + query + secret)
        elif algo == "hmac_sha256_params":
            value = hmac.new(secret.encode("utf-8"), (query or "%s_%s" % (now, path)).encode("utf-8"),
                             hashlib.sha256).hexdigest()
        else:
            return None
        out = {options.header or "sign": value}
        if options.time_header:
            out[options.time_header] = now
        if options.path_header:
            out[options.path_header] = path
        out.update({str(k): str(v) for k, v in (options.extra_headers or {}).items()})
        return out

    def _custom(self, ctx, params, url, method):
        """执行手配的 JS 函数。在页面环境里跑，可以调用页面自己的签名函数和 CryptoJS。"""
        source = (self.config.sign.js or "").strip()
        if ctx is None or not source:
            return None
        if re.match(r"^(?:async\s+)?function\b", source) or "=>" in source or (source.startswith("(") and source.endswith(")")):
            function = "(%s)" % source
        else:   # 允许直接写函数体，如 return {sign: hex_md5(...)};
            function = "(new Function('url','path','params','time','secret', %s))" % json.dumps(source)
        ctx.expose({"url": url, "path": urllib.parse.urlparse(url).path or "/",
                    "params": params if isinstance(params, dict) else {},
                    "time": str(int(time.time() * 1000)), "secret": self.config.sign.secret or ""}, "signInput")
        out = ctx.eval("""
            (function () {
                var inp = window.__iv8__.data.signInput;
                var fn = %s;
                if (typeof fn !== 'function') return null;
                var out = fn(inp.url, inp.path, inp.params, inp.time, inp.secret, %s);
                if (out && typeof out.then === 'function') return null;
                return out;
            })()
        """ % (function, json.dumps(method or self.config.http_method)), to_py=True)
        if isinstance(out, dict):
            return {str(k): v for k, v in out.items() if v is not None}   # 保留类型，如数字时间戳
        return {self.config.sign.header or "sign": out} if isinstance(out, str) and out else None

    def _page_function(self, ctx, params):
        """有些站（药监这类）的接口要页面 ajax.js 的 getSign/jsonMD5ToStr 算出来的 sign + timestamp。"""
        if not self.config.sign_mode or ctx is None or not isinstance(params, dict):
            return {}
        ctx.expose({"p": params}, "signInput")
        out = ctx.eval("""
            (function () {
                var p = window.__iv8__.data.signInput.p;
                if (typeof getSign !== 'function' || typeof jsonMD5ToStr !== 'function') return null;
                return { sign: jsonMD5ToStr(getSign(p)), timestamp: p.timestamp };
            })()
        """, to_py=True)
        if not out or not out.get("sign"):
            return {}
        signed = {"sign": str(out["sign"])}
        stamp = out.get("timestamp")
        if stamp is not None:
            try:
                signed["timestamp"] = str(int(float(stamp)))
            except (TypeError, ValueError):
                signed["timestamp"] = str(stamp)
        return signed


def _md5(text):
    return hashlib.md5(text.encode("utf-8")).hexdigest()


def _sorted_params(params):
    """请求参数摊平后按名字排序，拼成 k=v&k2=v2。"""
    flat = {}

    def walk(prefix, value):
        if isinstance(value, dict):
            for key in value:
                walk("%s.%s" % (prefix, key) if prefix else str(key), value[key])
        elif isinstance(value, (list, tuple)):
            for i, item in enumerate(value):
                walk("%s.%d" % (prefix, i), item)
        elif value is None:
            flat[prefix] = "null"
        else:
            flat[prefix] = str(value).lower() if isinstance(value, bool) else str(value)

    if isinstance(params, dict):
        walk("", params)
    return "&".join("%s=%s" % (key, flat[key]) for key in sorted(flat))
