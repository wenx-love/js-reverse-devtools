# -*- coding: utf-8 -*-
"""离线的假瑞数站：挑战页、保护脚本、接口都在本进程里，页面脚本由真的 iv8 执行，不访问网络。

挂在 requests 的最底层（HTTPAdapter.send），所以会话 Cookie、重定向、请求头都按真实情况走：
没有配对 Cookie 的页面请求返回 412 挑战页 → 第一段脚本写配对 Cookie → 200 页面 → 第二段脚本改写 XHR（加动态参数，
可选加密正文）→ 接口核对动态参数和 Cookie 后才给数据。
"""
import contextlib
from email.message import Message
import io
import json
import re
from types import SimpleNamespace
from unittest.mock import patch
import urllib.parse

import requests
from urllib3.response import HTTPResponse

HOST = "https://rs.test"
PAGE = HOST + "/list.html"
API = HOST + "/api/list"
AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"

# 第一段脚本：先写一个过渡值，过一会儿换成最终值，再重新打开页面
FIRST_JS = """
document.cookie = 'TestP=early%(n)d; path=/';
setTimeout(function () { document.cookie = 'TestP=pair%(n)d; path=/'; location.replace('%(page)s'); }, 130);
"""
# 第二段脚本：给页面发的每个 XHR 加动态参数；wrapped 时加密请求体、解密响应体
SECOND_JS = """
(function () {
  var count = 0, open = XMLHttpRequest.prototype.open, send = XMLHttpRequest.prototype.send;
  var flip = function (s) { return s.split('').reverse().join(''); };
  document.cookie = 'TestT=t%(n)d; path=/';
  XMLHttpRequest.prototype.open = function (method, url) {
    arguments[1] = url + (url.indexOf('?') < 0 ? '?' : '&') + 'MmEw=token%(n)d.' + (++count);
    return open.apply(this, arguments);
  };
  if (!%(wrapped)s) return;
  XMLHttpRequest.prototype.send = function (body) { return send.call(this, body ? '1xMn=0' + flip(body) : body); };
  var text = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
  Object.defineProperty(XMLHttpRequest.prototype, 'responseText', {configurable: true, get: function () {
    var raw = text.get.call(this);
    return raw && raw.indexOf('1xMn=0') === 0 ? flip(raw.slice(6)) : raw;
  }});
})();
"""


def answer(request, status=200, body="", content_type="application/json; charset=utf-8", cookies=(), headers=None):
    """拼一个 requests 认得的响应，Set-Cookie 会进会话。"""
    data = body if isinstance(body, bytes) else (
        body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)).encode("utf-8")
    message = Message()
    for name, value in {"Content-Type": content_type, **(headers or {})}.items():
        message[name] = value
    for cookie in cookies:
        message["Set-Cookie"] = cookie
    raw = HTTPResponse(body=io.BytesIO(data), headers=list(message.items()), status=status, preload_content=False,
                       original_response=SimpleNamespace(msg=message, isclosed=lambda: True, close=lambda: None))
    return requests.adapters.HTTPAdapter().build_response(request, raw)


class ProtectedSite:
    """api(请求, 参数) 返回响应内容（对象、文本或 answer(...) 的结果）；参数已经解开加密和编码。"""

    def __init__(self, api, *, page="<html><body>列表页</body></html>", scripts=None, wrapped=False, protected=True,
                 expire_after=0, routes=None):
        self.api, self.page, self.scripts, self.wrapped = api, page, scripts or {}, wrapped
        self.protected = protected          # False：没有瑞数的站
        self.expire_after = expire_after    # 一次会话给几页数据后失效，0 = 不失效
        self.routes = routes or {}          # 别的地址：{路径: 函数(请求) -> 响应}
        self.rounds = self.served = 0
        self.requests = []                  # 每个请求：方法、地址、请求头、正文
        self.waits = []

    # ── 服务器 ──
    def handle(self, request):
        url = urllib.parse.urlsplit(request.url)
        body = request.body.decode("utf-8", "replace") if isinstance(request.body, bytes) else request.body or ""
        self.requests.append({"method": request.method, "url": request.url, "headers": dict(request.headers), "body": body})
        cookies = dict(part.strip().split("=", 1) for part in (request.headers.get("Cookie") or "").split(";") if "=" in part)
        if url.path in self.routes:
            return self.routes[url.path](request)
        if url.path in self.scripts:
            return answer(request, body=self.scripts[url.path], content_type="application/javascript")
        if url.path.startswith("/rs"):
            code = FIRST_JS if url.path == "/rs1.js" else SECOND_JS
            return answer(request, content_type="application/javascript", body=code % {
                "n": self.rounds, "page": PAGE, "wrapped": "true" if self.wrapped else "false"})
        fresh = not self.protected or cookies.get("TestP") == f"pair{self.rounds}" and cookies.get("TestO") == f"seed{self.rounds}"
        if url.path == urllib.parse.urlsplit(PAGE).path:
            if not fresh:
                self.rounds, self.served = self.rounds + 1, 0
                return self.challenge(request)
            return answer(request, body=self.with_scripts(self.page), content_type="text/html; charset=utf-8")
        query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
        if self.protected:
            token = (query.pop("MmEw", [""]) or [""])[0]
            # 带动态参数的是页面里发的 XHR，没带的是直接打开（表单提交、列表链接）：都要有这一轮的 Cookie
            if not fresh or token and not token.startswith(f"token{self.rounds}.") or (
                    self.expire_after and self.served >= self.expire_after):
                return answer(request, 412, "", "text/html")
        self.served += 1
        if body.startswith("1xMn=0"):
            body = body[6:][::-1]
        params = {k: v[0] if len(v) == 1 else v for k, v in query.items()}
        kind = request.headers.get("Content-Type") or ""
        if "json" in kind and body:
            sent = json.loads(body)
            params = {**params, **sent} if isinstance(sent, dict) else sent
        elif "x-www-form-urlencoded" in kind and body:
            params.update({k: v[0] if len(v) == 1 else v for k, v in urllib.parse.parse_qs(body, keep_blank_values=True).items()})
        elif "multipart" in kind:
            params.update(re.findall(r'name="([^"]+)"\r\n\r\n(.*?)\r\n', body, re.S))
        out = self.api(request, params)
        if isinstance(out, requests.Response):
            return out
        if self.wrapped and token:
            out = "1xMn=0" + (out if isinstance(out, str) else json.dumps(out, ensure_ascii=False))[::-1]
        html = isinstance(out, str) and out.lstrip().startswith("<")
        return answer(request, body=out, content_type="text/html; charset=utf-8" if html else "application/json; charset=utf-8")

    def challenge(self, request):
        return answer(request, 412, "<html><head><meta content=\"x\" r='m'><script src=\"/rs1.js\" r='m'></script></head></html>",
                      "text/html", cookies=[f"TestO=seed{self.rounds}; path=/; HttpOnly"])

    def with_scripts(self, page):
        """页面带上保护脚本和自己的脚本。"""
        tags = "".join(f'<script src="{path}"></script>' for path in self.scripts)
        return page.replace("<body>", ("<head><script src=\"/rs2.js\" r='m'></script>" if self.protected else "<head>")
                            + tags + "</head><body>", 1)

    @contextlib.contextmanager
    def online(self):
        """这段时间里，本进程的 requests 都发给这个站；等待只记下来，不真等。"""
        with (patch.object(requests.adapters.HTTPAdapter, "send", lambda adapter, request, **_: self.handle(request)),
              patch("time.sleep", self.waits.append)):
            yield self


def site_info(**changes):
    """这个站的分析结果，直接交给 generate(info=...)。"""
    return {**dict(
        files=[], userAgent=AGENT, apiUrl=API, apiMatch="/api/list", apiPath="/api/list", challengeUrl=PAGE, pageUrl=PAGE,
        oName="TestO", pName="TestP", enableName="", hasRuishu=True, httpMethod="POST", bodyKind="json",
        bodyFields=["pageNo", "pageSize", "kw"], bodyTemplate={"pageNo": 1, "pageSize": 3, "kw": "示例 词&1"},
        paging={"page": ["pageNo"], "size": ["pageSize"], "search": ["kw"], "mode": "index", "zeroBased": False}), **changes}


def rows(page, count=3):
    return [{"id": page * 10 + i, "title": f"第 {page} 页第 {i} 条"} for i in range(count)]


def json_api(pages=3, **extra):
    """普通 JSON 列表接口：每页 3 条。"""
    return lambda request, params: {"total": pages * 3, "rows": rows(int(params["pageNo"])), **extra}
