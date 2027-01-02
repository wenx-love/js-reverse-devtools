"""加速乐 521：把响应页的脚本放进 iv8 跑，收下它写的 Cookie 再请求。"""
import re
import urllib.parse

from . import browser
from .errors import CollectError


def is_challenge(resp):
    """状态 521，响应头带 X-Via-JSL，或正文是写 cookie 的脚本。"""
    if resp is None or getattr(resp, "status_code", 0) != 521:
        return False
    text = resp.text or ""
    return bool(resp.headers.get("X-Via-JSL") or resp.headers.get("X-Via-Jsl")
                or "document.cookie" in text or "__jsl" in text)


def _run_page(config, html, base_url, headers):
    """跑完一页 521 的脚本，返回页面写出的 document.cookie。
    第二层的 go(...) 会按 wt 延时写 __jsl_clearance_*（实测 1500ms），这里按 wt 多等一会儿。"""
    wait_ms = 3000
    found = re.search(r'"wt"\s*:\s*"?(\d+)', html or "")
    if found:
        wait_ms = min(max(int(found.group(1)) + 800, 800), 6000)
    elif "go(" not in (html or ""):
        wait_ms = 400
    with browser.new_context(config, base_url) as ctx:
        browser.open_page(ctx, html, [[k, v] for k, v in (headers or {}).items()], base_url)
        ctx.eval("window.__iv8__.eventLoop.drainMicrotasks()")
        browser.sleep(ctx, wait_ms)
        ctx.eval("window.__iv8__.eventLoop.drain()")
        return ctx.eval("document.cookie") or ""


class Jiasule:
    def __init__(self, config, network):
        self.config, self.network = config, network
        self.solving = False   # 过挑战时自己发的请求再遇到 521，不要套着再过一遍

    def solve(self, session, resp, url, max_rounds=6):
        """一轮轮过，直到不再是挑战页；过不去就抛错。"""
        before, self.solving = self.solving, True
        try:
            for _ in range(max_rounds):
                if not is_challenge(resp):
                    return resp
                cookies = _run_page(self.config, resp.text, url, resp.headers)
                self.network.take_cookies(session, cookies, domain=urllib.parse.urlparse(url).hostname)
                resp = self.network.get(session, url, allow_redirects=False)
            if is_challenge(resp):
                raise CollectError("challenge_failed", "加速乐挑战未通过（试了 %d 轮）：%s" % (max_rounds, url))
            return resp
        finally:
            self.solving = before
