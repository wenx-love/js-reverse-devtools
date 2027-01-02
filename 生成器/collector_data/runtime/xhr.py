"""在 iv8 页面里发接口请求：保护脚本会改写地址、请求头和正文，改写后的样子从 netLog 里取出来，再由 requests 真正发出。"""
from dataclasses import dataclass, field
import json
import urllib.parse

from .browser import js_error, sleep
from .errors import CollectError

JSON_TYPE = "application/json"
FORM_TYPE = "application/x-www-form-urlencoded"

_SEND = """
(function () {
    var inp = window.__iv8__.data.xhrInput;
    var xhr = new XMLHttpRequest();
    if (inp.id) {
        window.__iv8_xhrs = window.__iv8_xhrs || {};
        window.__iv8_xhrs[inp.id] = {xhr: xhr, done: false, status: 0, text: ""};
        xhr.onreadystatechange = function () {
            if (xhr.readyState === 4) {
                var rec = window.__iv8_xhrs[inp.id];
                rec.done = true;
                rec.status = xhr.status;
                try { rec.text = xhr.responseText; } catch (e) { rec.error = String(e); }
            }
        };
    }
    xhr.open(inp.method, inp.url, true);
    xhr.setRequestHeader('Accept', 'application/json, text/plain, */*');
    if (inp.type) xhr.setRequestHeader('Content-Type', inp.type);
    if (inp.mark) xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    for (var i = 0; i < inp.extra.length; i++) xhr.setRequestHeader(inp.extra[i][0], inp.extra[i][1]);
    if (inp.method === 'GET') xhr.send(); else xhr.send(inp.body);
})()
"""


@dataclass
class PageRequest:
    """页面脚本改写后的一次请求。"""
    url: str
    method: str = "GET"
    headers: object = field(default_factory=dict)   # {名字: 值} 或 [[名字, 值]]
    cookies: str = ""        # 页面看得到的 Cookie
    body: object = ""        # 要发出去的正文
    params: object = None    # 正文对应的参数对象，multipart 用
    referer: str = ""
    page: str = ""           # 发请求的页面地址；翻页时可能是另外打开的结果页
    signed_headers: dict = field(default_factory=dict)


class PageResponse:
    """页面脚本解密后的响应，用法和 requests.Response 一样。"""

    def __init__(self, status_code, text, headers=None, encoding="utf-8"):
        self.status_code = int(status_code or 0)
        self.text = text if isinstance(text, str) else str(text or "")
        self.headers = headers or {}
        self.encoding = encoding or "utf-8"

    def json(self):
        return json.loads(self.text)


def find_request(ctx, after, match):
    """netLog 里第 after 条之后、地址含 match 的最近一条请求。"""
    return ctx.eval("""
        (function () {
            var entries = window.__iv8__.netLog.entries || [];
            for (var i = entries.length - 1; i >= %d; i--) {
                if (String(entries[i].url).indexOf(%s) !== -1) return entries[i];
            }
            return null;
        })()
    """ % (int(after), json.dumps(match)), to_py=True)


def wait_request(ctx, after, match, max_ms=900, step_ms=80):
    """小步推进页面的事件循环，直到等到目标请求或到上限。"""
    waited = 0
    while True:
        entry = find_request(ctx, after, match)
        if entry or waited >= max_ms:
            return entry
        step = min(step_ms, max_ms - waited)
        sleep(ctx, step)
        waited += step


def parse_body(body):
    """请求体 → 参数对象；不是 JSON 的文本返回空字典。"""
    if isinstance(body, dict):
        return dict(body)
    try:
        return json.loads(body if isinstance(body, str) else json.dumps(body))
    except ValueError:
        return {}


class PageXhr:
    def __init__(self, config, network, signer):
        self.config, self.network, self.signer = config, network, signer
        self._last_id = 0

    def _send(self, ctx, body, api_url, form, method, tracked):
        """签名，然后在页面里发出去。返回（发之前 netLog 的长度, 还没填改写结果的请求）。"""
        params = parse_body(body)
        text = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
        signed = self.signer.sign(ctx, params, method, api_url)
        if isinstance(signed.params, dict):
            text = json.dumps(signed.params, ensure_ascii=False, separators=(",", ":"))
        url = add_query(signed.url, signed.query)
        page = str(ctx.eval("location.href") or "")
        page = page if page.startswith("http") else self.config.page_url
        before = ctx.eval("window.__iv8__.netLog.entries.length")
        data = {"url": url, "method": "GET", "body": "", "type": "", "mark": self.network.fetch_site(url, page) == "same-origin",
                "extra": [[str(k), str(v)] for k, v in signed.headers.items()], "id": tracked}
        if method != "GET":
            as_form = self.config.body_kind == "form" or form
            if as_form:
                text = urllib.parse.urlencode(signed.params or {}, doseq=True)
            if signed.body is not None:
                text = signed.body
            data.update(url=signed.url, method="POST", body=text, type=FORM_TYPE if as_form else JSON_TYPE)
        ctx.expose(data, "xhrInput")
        ctx.eval(_SEND)
        return before, PageRequest(url=url, method=method, body=text, params=signed.params, page=page, signed_headers=signed.headers)

    def _fill(self, request, entry, referer):
        if not entry:
            raise CollectError("xhr_not_captured", "iv8 没有捕获到接口 XHR（页面没改写它？看 site.json 的 apiMatch 对不对）")
        request.url = entry.get("url") or request.url
        request.method = (entry.get("method") or request.method).upper()
        request.headers = entry.get("headers") or {}
        request.cookies = entry.get("cookieHeader") or ""
        request.referer = referer or self.config.page_url
        return request

    def capture(self, ctx, body, referer="", *, api_url="", api_match="", form=False, method=""):
        """发一次请求，返回页面脚本改写后的样子。body 可以是 dict 或 str；form 强制按表单编码发。
        api_url / api_match 可换：翻页接口和搜索提交常不是同一个地址；相对地址按当前页面解析。"""
        before, request = self._send(ctx, body, api_url or self.config.api_url, form,
                                     (method or self.config.http_method).upper(), 0)
        entry = wait_request(ctx, before, api_match or self.config.api_match)
        return self._fill(request, entry, referer)

    def start(self, ctx, body, referer="", *, api_url="", api_match="", form=False, method=""):
        """同 capture，但不推进事件循环，正文取页面脚本加密后的：真实响应回来后再交给 finish，
        让页面脚本在同一个 XHR 上把它解密。返回（请求, XHR 编号）。"""
        self._last_id += 1
        before, request = self._send(ctx, body, api_url or self.config.api_url, form,
                                     (method or self.config.http_method).upper(), self._last_id)
        entry = find_request(ctx, before, api_match or self.config.api_match)
        self._fill(request, entry, referer)
        if isinstance(entry.get("body"), str) and entry["body"]:
            request.body = entry["body"]
        return request, self._last_id

    def finish(self, ctx, xhr_id, request, resp):
        """把真实响应交还给页面里的同一个 XHR，返回页面脚本解密后的响应；没解出明文就原样返回。"""
        record = None
        read = """
            (function () {
                var r = (window.__iv8_xhrs || {})[%d];
                return r ? {done: r.done, status: r.status, text: r.text, error: r.error} : null;
            })()
        """ % int(xhr_id)
        try:
            ctx.add_resource(url=request.url, body=resp.text, status=resp.status_code, headers=dict(resp.headers))
            ctx.eval("window.__iv8__.eventLoop.drain()")
            record = ctx.eval(read, to_py=True)
            for _ in range(6):   # 页面脚本写回明文要一点时间，最多等 300ms
                if _has_text(record):
                    break
                sleep(ctx, 50)
                record = ctx.eval(read, to_py=True)
            ctx.eval("(function () { try { delete window.__iv8_xhrs[%d]; } catch (e) {} })()" % int(xhr_id))
        except Exception as exc:
            print("页面脚本处理响应时出错，按原样处理：", js_error(exc))
        if not _has_text(record):
            return resp
        return PageResponse(int(record.get("status") or 0) or resp.status_code, record["text"], resp.headers,
                            getattr(resp, "encoding", None))


def _has_text(record):
    return isinstance(record, dict) and record.get("done") and isinstance(record.get("text"), str) and record["text"] != ""


def add_query(url, query):
    return url + (("&" if "?" in url else "?") + query if query else "")
