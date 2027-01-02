"""现场过挑战，得到一个能请求接口的会话。

瑞数：GET 挑战页（412）→ iv8 跑第一段脚本，拿到配对 Cookie → 带着它再请求（200）→ 载入页面和第二段脚本，
页面环境一直开着，接口请求从里面发。途中遇到加速乐 521 由 network 先过掉。
没有瑞数的站：打开页面拿到会话就行，没有页面环境（ctx 是 None）。
"""
import contextlib
from dataclasses import dataclass, field
import urllib.parse

from . import browser
from .errors import CollectError
from .network import cookie_pairs
from .responses import body_text, error_words
from .xhr import find_request


@dataclass
class Round:
    """过完挑战的一个会话。"""
    session: object
    ctx: object = None        # iv8 页面环境
    href: str = ""            # 页面最后停在哪个地址，当第一次请求的来源
    html: str = ""            # 页面源码，表单翻页从里面取表单
    failed_scripts: list = field(default_factory=list)   # 没跑起来的页面脚本 [(文件名, 原因)]


@dataclass
class Page:
    """下载回来的一个页面。"""
    status: int
    html: str
    headers: list
    url: str
    final_url: str
    scripts: dict = field(default_factory=dict)


class Challenge:
    def __init__(self, config, network):
        self.config, self.network = config, network

    @contextlib.contextmanager
    def open(self):
        """过一次挑战，交出会话；离开时关掉页面环境。过不去就抛 CollectError。"""
        config, network = self.config, self.network
        if not config.has_ruishu:
            session = network.session()
            network.add_export_cookies(session)
            resp = network.get(session, config.page_url)
            if resp.status_code != 200:
                raise CollectError("challenge_page", "纯加速乐模式：打开页面返回 %s（%s）" % (resp.status_code, config.page_url))
            network.add_export_cookies(session)
            yield Round(session, href=resp.url or config.page_url, html=resp.text)
            return
        session, first = self.first_page()
        with browser.new_context(config, config.page_url) as ctx:
            pair, cookies, state = self.solve_first(ctx, first)
            if not pair:
                raise CollectError("no_pair_cookie", "iv8 没有生成配对 cookie（%s）" % config.p_name)
            target = self.reopened_url(state)
            page = self.second_page(session, pair, cookies, target)
            if page.status != 200 and target != config.page_url:
                page = self.second_page(session, pair, cookies, config.page_url)   # 脚本记的地址没成功，退回原地址
            if page.status != 200:
                raise CollectError("challenge_page", "带 P 请求仍返回 %s（这一轮没过或网站变了）" % page.status)
            failed = browser.run_page(ctx, page.html, page.headers, page.url, page.scripts)
            self._settle(ctx)
            network.add_export_cookies(session)
            yield Round(session, ctx, page.final_url, page.html, failed)

    # ── 第一段 ──
    def first_page(self):
        """挑战页和它的脚本。返回（会话, 页面）。"""
        url = self.config.challenge_url
        session = self.network.session()
        resp = self.network.get(session, url, allow_redirects=False)
        try:
            script = browser.protect_script(resp.text, url)
        except CollectError as exc:
            # 常见是 400 空页面（被限流/封禁），或 challengeUrl 不对：把状态和响应开头写出来
            raise CollectError(exc.code, "%s（挑战页 %s 返回 HTTP %s，响应 %d 字节：%r；可能被限流/封禁或地址不是挑战页）"
                               % (exc, url, resp.status_code, len(resp.text), error_words(body_text(resp))[:80])) from None
        code = self.network.get(session, script, headers={"Accept": "*/*", "Referer": url}).text
        return session, Page(resp.status_code, resp.text, _header_list(resp), url, url, {script: code})

    def solve_first(self, ctx, page):
        """跑第一段脚本，返回（配对 Cookie 的值, 页面上的全部 Cookie, 页面状态）。

        脚本可能先写一个过渡值，过一会儿才换成最终值（www.acftu.org）：看到后再等它连续两次不变。
        脚本准备重新打开页面时，netLog 里那次跳转带的 Cookie 最准，优先用它。"""
        browser.open_page(ctx, page.html, page.headers, self.config.page_url, page.scripts)
        last, steady = "", 0
        for waited in range(0, 1201, 60):
            if waited:
                browser.sleep(ctx, 60)
            state = ctx.eval("""
                (function () {
                    var entries = window.__iv8__.netLog.entries || [];
                    return { cookie: document.cookie || '',
                             href: location.href,
                             entries: entries.map(function (e) { return { url: e.url, cookieHeader: e.cookieHeader || '' }; }) };
                })()
            """, to_py=True)
            cookies = cookie_pairs(state.get("cookie"))
            sent = [cookie_pairs(e.get("cookieHeader")).get(self.config.p_name) for e in state.get("entries", [])]
            value = next((v for v in reversed(sent) if v), "") or cookies.get(self.config.p_name, "")
            if value:
                steady = steady + 1 if value == last else 0
                last = value
                if steady >= 2:
                    break
        return value, cookies, state

    def reopened_url(self, state):
        """第二段请求哪个地址：保护脚本会自己重新打开页面，并去掉或换掉地址上旧的动态参数
        （www.acftu.org 的 ?JBO7hFaq=<长串>）。没有记录就用 pageUrl。"""
        host = self.network.page_host.lower()
        for entry in (state or {}).get("entries", []):
            url = str(entry.get("url") or "")
            if (url.startswith(("http://", "https://")) and (urllib.parse.urlparse(url).hostname or "").lower() == host
                    and cookie_pairs(entry.get("cookieHeader")).get(self.config.p_name)):
                return url
        return self.config.page_url

    # ── 第二段 ──
    def second_page(self, session, pair, cookies, url):
        """带着配对 Cookie 请求真正的页面，把页面脚本也下载下来。"""
        config = self.config
        if config.p_name:
            self.network.set_cookie(session, config.p_name, pair, domain=self.network.page_host)
        for name in (config.o_name, config.enable_name):
            if name and name in cookies:
                self.network.set_cookie(session, name, cookies[name], domain=self.network.page_host)
        # 浏览器刷新、跳转都会带来源地址；不带的话有的站（www.fangdi.com.cn）会 302 到首页
        resp = self.network.get(session, url, allow_redirects=False, headers={
            "Referer": config.page_url,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
            "Upgrade-Insecure-Requests": "1", "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "same-origin", "Sec-Fetch-User": "?1"})
        scripts = browser.download_scripts(self.network, session, resp.text, url, retries=3)
        return Page(resp.status_code, resp.text, _header_list(resp), url, str(resp.url or url), scripts)

    def _settle(self, ctx):
        """等页面自己先发一次接口请求，出现后再等 300ms；没有这种请求的页面等满 1 秒。"""
        seen_at = None
        for waited in range(100, 1001, 100):
            browser.sleep(ctx, 100)
            if seen_at is None and find_request(ctx, 0, self.config.api_match):
                seen_at = waited
            if seen_at is not None and waited - seen_at >= 300:
                break


def open_result_page(config, network, session, html, page_url):
    """接口返回完整网页（如搜索提交后的结果页）时，把它载进新的页面环境，后续翻页从那里发。
    返回（环境, 没跑起来的脚本）；环境由调用方关。"""
    scripts = browser.download_scripts(network, session, html, page_url, retries=2)
    headers = [["Content-Type", "text/html; charset=utf-8"]]
    headers += [["Set-Cookie", "%s=%s; path=/" % pair] for pair in session.cookies.get_dict().items()]
    ctx = browser.new_context(config, page_url)
    try:
        return ctx, browser.run_page(ctx, html, headers, page_url, scripts)
    except BaseException:
        ctx.close()
        raise


def _header_list(resp):
    return [[k, v] for k, v in resp.headers.items()]
