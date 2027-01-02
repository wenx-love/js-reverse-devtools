"""发出一页的请求。三条路：页面里发 XHR 再把改写后的请求发出去、请求和响应都加密的 XHR 往返、没有页面环境时直接发。
被网站防火墙（WAF）按频率拦下时等一等再试，并把翻页间隔调大。"""
import json
import random
import time
import urllib.parse

from ..export_analysis import decrypt_apply, signer_match
from .browser import js_error
from .captcha import needs_captcha
from .network import client_hints
from .responses import block_notice, body_text
from .signing import SIGN_NAMES
from .xhr import add_query, FORM_TYPE, JSON_TYPE, PageResponse, parse_body

_WAF_MARKS = ("创宇盾", "云防御", "精准访问控制", "访问被拦截", "error_403", "加速乐", "request blocked", "too many requests")
_DENIED_WORDS = ("权限", "登录", "登陆", "授权", "unauthorized", "forbidden", "denied", "permission")


def is_waf_block(resp, *, allowed=False):
    """被 WAF（如创宇盾）拦下了，等一等可能放行。加速乐后面的站，403 多半是嫌访问太快，说法五花八门，一般都算；
    接口明说要验证码的、没有权限或没登录的不算，等也没用。allowed：这次已经抓成过页，不会是没有权限。"""
    if resp is None or resp.status_code not in (403, 429):
        return False
    text = (resp.text or "").lower()
    if resp.status_code == 429 or any(mark in text for mark in _WAF_MARKS):
        return True
    if not resp.headers.get("X-Via-JSL"):
        return False
    try:
        answer = resp.json()
    except ValueError:
        answer = None
    if not isinstance(answer, (dict, list)):   # 网页、一两个词的文本
        return True
    if needs_captcha(resp, plainly=True):
        return False
    answer = json.dumps(answer, ensure_ascii=False).lower()   # 中文可能写成 \u 转义，解开再看
    return allowed or not any(word in answer for word in _DENIED_WORDS)


class Pacer:
    """翻页间隔。被限流时按阶梯上调，后面的页沿用新的间隔。"""

    def __init__(self, config):
        self.config = config
        self.delay = max(0.0, float(config.page_delay))

    def slow_down(self):
        """调到下一级，返回（原来的间隔, 新的间隔）；已到上限时两个一样。"""
        before = self.delay
        limit = max(float(self.config.page_delay_max), before)
        following = next((float(s) for s in self.config.page_delay_steps if float(s) > before + 1e-6), before * 2)
        self.delay = max(before, min(following, limit))
        return before, self.delay

    def sleep(self):
        if self.delay > 0:
            time.sleep(self.delay + random.uniform(0, 0.5))


class Fetcher:
    def __init__(self, config, network, signer, xhr, cipher):
        self.config, self.network, self.signer, self.xhr, self.cipher = config, network, signer, xhr, cipher
        self.pacer = Pacer(config)
        self.got_page = False   # 这次运行已经顺利处理过一页

    def refused(self, resp):
        """一页都没拿到，就被创宇盾的「精准访问控制」拦下。不是翻页太快，等几十秒再要还是一样
        （2026-12-24 信用中国：等了 8/16/30 秒、换了会话都没用，真浏览器也被拦），不去反复撞它。
        抓成过几页才遇到的，多半是翻得太快，照常等一等再试。"""
        return not self.got_page and is_waf_block(resp) and block_notice(body_text(resp))[0] == "pac"

    # ── 请求头 ──
    def api_headers(self, referer="", url="", method="POST", page=""):
        """页面里发的 XHR 带的请求头。url 是接口地址，不给就当和页面在同一个地址下；page 是发请求的那个页面，不给就是 pageUrl。"""
        origin = _origin(self.config.page_url)
        headers = {
            "User-Agent": self.config.user_agent, "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8", "Cache-Control": "no-cache", "Pragma": "no-cache",
            "Content-Type": JSON_TYPE, "Origin": origin, "Referer": referer or self.config.page_url,
            "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": "same-origin",
            "X-Requested-With": "XMLHttpRequest",
        }
        page = page or self.config.page_url
        site = self.network.fetch_site(url, page)
        if site != "same-origin":
            # 接口在别的子域（2027-01-02 信用中国：www 的页面请求 public 的接口）：浏览器只报来源域名，
            # jQuery、axios 跨域都不加 X-Requested-With；GET 没有正文，也就没有 Content-Type
            headers.update({"Origin": _origin(page), "Referer": _origin(page) + "/", "Sec-Fetch-Site": site,
                            **client_hints(self.config.user_agent, urllib.parse.urljoin(page, url))})
            del headers["X-Requested-With"]
            if method == "GET":
                del headers["Content-Type"]
        return headers

    def document_headers(self, referer):
        """页面跳转的样子（浏览器提交 <form>、点链接）：要 HTML，不带 X-Requested-With。"""
        page = urllib.parse.urlparse(referer)
        return {
            "User-Agent": self.config.user_agent,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8", "Content-Type": FORM_TYPE,
            "Origin": f"{page.scheme}://{page.netloc}", "Referer": referer, "Upgrade-Insecure-Requests": "1",
            "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-User": "?1",
            **(self.config.extra_headers or {}),
        }

    # ── 一页 ──
    def fetch(self, session, ctx, body, referer, *, paging_action="", request_url="", api_match=""):
        """请求一页。paging_action 是表单翻页的接口；request_url 是页码在地址里时这一页的地址。"""
        args = (session, ctx, body, referer, paging_action, request_url, api_match)
        resp = self.fetch_once(*args)
        if not is_waf_block(resp, allowed=self.got_page) or self.refused(resp):
            return resp
        for wait in self.config.waf_retry_waits:
            before, after = self.pacer.slow_down()
            change = f"自动测试更大翻页间隔：{before:g} 秒 → {after:g} 秒" if after > before else f"翻页间隔已是上限 {before:g} 秒"
            print(f"检测到 WAF 限流/拦截（HTTP {resp.status_code}），{change}")
            print(f"等待 {wait} 秒后重试…")
            time.sleep(wait)
            try:
                resp = self.fetch_once(*args)
            except Exception as exc:
                print("WAF 重试请求失败：", exc)
                break
            if not is_waf_block(resp, allowed=self.got_page):
                print(f"重试成功，后续翻页间隔使用 {self.pacer.delay:g} 秒")
                return resp
            if self.refused(resp):   # 等的工夫里从限流变成了拒绝
                return resp
        print("重试多次后仍被 WAF 拦截，建议稍后再跑或把 config.json 的 pageDelayMax 调大")
        return resp

    def fetch_once(self, session, ctx, body, referer, paging_action="", request_url="", api_match=""):
        """发一次。导出件带解密函数时，返回的响应已经解密。"""
        url = paging_action or request_url or self.config.api_url
        if paging_action:   # 从结果页的环境里发，来源写打开的那个页面
            where = {"api_url": url, "api_match": paging_action}
        else:
            where = {"api_url": url, "referer": referer,
                     "api_match": api_match or urllib.parse.urlsplit(url).path or self.config.api_match}
        if self.cipher.enabled:
            body, key = self.cipher.encrypt(body, ctx)
            if ctx is None:
                resp = self.direct(session, body, referer, url)
            else:
                resp = self.send(session, self.xhr.start(ctx, body, **where)[0])
            resp = self.cipher.decrypt(resp, key, ctx)
        elif ctx is None:
            resp = self.direct(session, body, referer, url)
        elif self.config.wrapped_xhr:
            request, xhr_id = self.xhr.start(ctx, body, **where)
            resp = self.xhr.finish(ctx, xhr_id, request, self.send(session, request))
        else:
            resp = self.send(session, self.xhr.capture(ctx, body, **where))
        return self._decrypted(resp, url)

    def _decrypted(self, resp, url):
        """导出件带的解密函数管这个接口时解密，否则原样返回。"""
        full_url = urllib.parse.urljoin(self.config.page_url, url)
        method, items = self.config.http_method, self.config.export_decrypts
        if not signer_match(items, method, full_url) or int(resp.status_code or 0) >= 400:
            return resp
        try:
            return PageResponse(resp.status_code, decrypt_apply(items, method, full_url, resp.text), resp.headers)
        except Exception as exc:   # 函数来自导出件
            print("响应解密失败，按原样处理：", js_error(exc))
            return resp

    # ── 把请求发出去 ──
    def captured_headers(self, session, request):
        """页面改写后的请求要带的请求头；Cookie 并回会话，不用 Cookie 头整体覆盖：
        页面只看得到 document.cookie，拿不到服务器 HttpOnly 的种子。"""
        headers = self.api_headers(request.referer, request.url, request.method, request.page)

        def put(name, value):
            for old in [k for k in headers if k.lower() == str(name).lower()]:
                del headers[old]
            headers[str(name)] = value

        pairs = list(request.headers.items()) if isinstance(request.headers, dict) else [tuple(x) for x in request.headers or []]
        for name, value in pairs:
            put(name, value)
        if request.cookies:
            self.network.take_cookies(session, request.cookies)
            for name in [k for k in headers if k.lower() == "cookie"]:
                del headers[name]
        for name, value in request.signed_headers.items():
            put(name, str(value))
        # 导出时的请求头最后合并，盖过页面默认的；但这次现算的签名头，不能被导出里的旧值盖掉
        fresh = {str(k).lower() for k in request.signed_headers}
        fresh |= {str(k).lower() for k, v in pairs if str(k).lower() in (*SIGN_NAMES, "timestamp") and v}
        for name, value in (self.config.extra_headers or {}).items():
            if str(name).lower() not in fresh:
                put(name, value)
        self.network.add_export_cookies(session)
        return headers

    def send(self, session, request, url=""):
        """把页面改写后的请求真正发出去。"""
        url = url or request.url
        headers = self.captured_headers(session, request)
        if request.method == "GET":
            return self.network.get(session, url, headers=headers)
        if self.config.body_kind == "multipart":
            return self._multipart(session, url, request.params, headers)
        if self.config.body_kind == "form":
            headers = {**_without_type(headers), "Content-Type": FORM_TYPE}
        text = request.body if isinstance(request.body, str) else json.dumps(request.body)
        return self.network.post(session, url, data=text.encode("utf-8"), headers=headers)

    def _multipart(self, session, url, params, headers):
        files = {k: (None, v if isinstance(v, str) else json.dumps(v, ensure_ascii=False))
                 for k, v in (params.items() if isinstance(params, dict) else ())}
        return self.network.post(session, url, files=files, headers=_without_type(headers))

    def direct(self, session, body, referer="", url="", method=""):
        """没有页面环境（纯加速乐站点）时按模板直接发。"""
        method = (method or self.config.http_method).upper()
        url = url or self.config.api_url
        if "://" not in url:
            url = urllib.parse.urljoin(self.config.page_url, url)
        headers = {**self.api_headers(referer, url, method, referer), **(self.config.extra_headers or {})}
        self.network.add_export_cookies(session)
        params = parse_body(body)
        unsigned = dict(params) if isinstance(params, dict) else params
        signed = self.signer.sign(None, params, method, url)
        headers.update({str(k): str(v) for k, v in signed.headers.items()})
        if method == "GET":
            return self.network.get(session, add_query(signed.url, signed.query), headers=headers)
        kind = self.config.body_kind
        if kind == "multipart":
            return self._multipart(session, signed.url, signed.params, headers)
        headers["Content-Type"] = FORM_TYPE if kind == "form" else JSON_TYPE
        if signed.body is not None:
            text = signed.body
        elif kind == "form":
            text = urllib.parse.urlencode(signed.params or {}, doseq=True)
        elif isinstance(body, str) and signed.params == unsigned:
            text = body   # 签名没往请求体里写东西：原样发
        else:
            text = json.dumps(signed.params, ensure_ascii=False, separators=(",", ":"))
        return self.network.post(session, signed.url, data=text.encode("utf-8"), headers=headers)


def _origin(url):
    parts = urllib.parse.urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def _without_type(headers):
    return {k: v for k, v in headers.items() if k.lower() != "content-type"}
