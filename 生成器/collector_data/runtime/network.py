"""发 HTTP 请求：严格校验证书、瞬时错误重试、遇到加速乐 521 先过挑战；以及会话 Cookie 的合并。"""
import random
import re
import ssl
import time
import urllib.parse

import requests

from .errors import CollectError
from .jiasule import is_challenge, Jiasule

_TRANSIENT = (requests.exceptions.SSLError, requests.exceptions.ConnectionError,
              requests.exceptions.Timeout, requests.exceptions.ChunkedEncodingError)


def _ssl_context():
    """证书和主机名校验不变，只允许旧服务器的初始握手：没实现 RFC 5746 的服务器会让 OpenSSL 3 报
    UNSAFE_LEGACY_RENEGOTIATION_DISABLED，浏览器和 curl 也允许这类初始连接。"""
    ctx = ssl.create_default_context()
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    ctx.options |= getattr(ssl, "OP_LEGACY_SERVER_CONNECT", 0x4)
    return ctx


class LegacyServerAdapter(requests.adapters.HTTPAdapter):
    """允许连接没有安全重协商扩展的旧服务器，不关闭证书和主机名校验。"""

    def init_poolmanager(self, *args, **kwargs):
        kwargs["ssl_context"] = _ssl_context()
        return super().init_poolmanager(*args, **kwargs)

    def proxy_manager_for(self, proxy, **kwargs):
        kwargs["ssl_context"] = _ssl_context()
        return super().proxy_manager_for(proxy, **kwargs)


class Network:
    def __init__(self, config):
        self.config = config
        self.jiasule = Jiasule(config, self)

    def session(self):
        """新会话：只用 config.json 里写的代理，不读环境变量。"""
        session = requests.Session()
        session.headers.update({
            "User-Agent": self.config.user_agent,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        })
        session.trust_env = False
        session.verify = True
        session.mount("https://", LegacyServerAdapter())
        session.proxies.clear()
        if self.config.proxy:
            session.proxies.update({"http": self.config.proxy, "https": self.config.proxy})
        return session

    def request(self, session, method, url, *, retries=4, **kwargs):
        """连接重置、超时这类瞬时错误自动重试；证书不对立刻停。没给 timeout 时用设置里的。"""
        kwargs.setdefault("timeout", self.config.request_timeout)
        for attempt in range(1, max(1, int(retries)) + 1):
            try:
                resp = session.request(method, url, **kwargs)
            except _TRANSIENT as exc:
                if isinstance(exc, requests.exceptions.SSLError):
                    _stop_on_policy(str(exc).upper())
                if attempt >= retries:
                    raise
                wait = 1.2 * 2 ** (attempt - 1) + random.uniform(0, 0.4)
                print("网络瞬时错误 %s，%.1f 秒后重试（%d/%d）…" % (type(exc).__name__, wait, attempt, retries))
                time.sleep(wait)
                continue
            if not self.jiasule.solving and is_challenge(resp):
                self.jiasule.solve(session, resp, str(url))
                resp = session.request(method, url, **kwargs)
            return resp

    def get(self, session, url, **kwargs):
        return self.request(session, "GET", url, **kwargs)

    def post(self, session, url, **kwargs):
        return self.request(session, "POST", url, **kwargs)

    # ── Cookie ──
    @property
    def page_host(self):
        return urllib.parse.urlparse(self.config.page_url).hostname or ""

    def fetch_site(self, url, page=""):
        """浏览器的 Sec-Fetch-Site：请求的地址和页面（不给就是 pageUrl）同一个地址、同一个站的另一个子域，还是别的站。"""
        page = page or self.config.page_url
        here, there = _place(page), _place(urllib.parse.urljoin(page, url))
        if here == there:
            return "same-origin"
        return "same-site" if (here[0], root_domain(here[1])) == (there[0], root_domain(there[1])) else "cross-site"

    def set_cookie(self, session, name, value, domain=None):
        """已有同名 Cookie 就改它的值，没有才新增：直接添加会和服务器发的同名 Cookie 变成两条。
        domain 是页面主机时只改这个主机（及父域 .xxx）的，不动别的子域的同名 Cookie（如 __jsluid_s）。"""
        hit = False
        for cookie in list(session.cookies):
            if cookie.name != name:
                continue
            owner = str(cookie.domain or "")
            if domain is None or not owner or owner == domain or (owner.startswith(".") and domain.endswith(owner.lstrip("."))):
                cookie.value = value
                hit = True
        if not hit:
            session.cookies.set(name, value, domain=domain or self.page_host, path="/")

    def take_cookies(self, session, cookie_text, domain=None):
        """把 a=1; b=2 这样的 document.cookie 文本并进会话。"""
        for name, value in cookie_pairs(cookie_text).items():
            self.set_cookie(session, name, value, domain=domain or self.page_host)

    def take_page_cookies(self, session, ctx):
        """页面脚本改写过的 Cookie（如瑞数的 T）并回会话。"""
        if ctx is None:
            return
        try:
            text = ctx.eval("document.cookie") or ""
        except Exception as exc:
            print("读取页面 Cookie 失败，沿用会话里的：", exc)
            return
        self.take_cookies(session, text)

    def add_export_cookies(self, session):
        """导出时点开的请求带的 Cookie。瑞数和加速乐自己的由现场挑战生成，旧值不能盖过新值。"""
        fresh = {self.config.o_name, self.config.p_name, self.config.enable_name} if self.config.has_ruishu else set()
        for name, value in (self.config.extra_cookies or {}).items():
            if name not in fresh and not str(name).lower().startswith("__jsl"):
                self.set_cookie(session, name, value, domain=self.page_host)


def _stop_on_policy(reason):
    if "UNSAFE_LEGACY_RENEGOTIATION_DISABLED" in reason:
        raise CollectError("tls_blocked", "TLS_POLICY_BLOCKED：对端未提供安全重协商，已停止连接。") from None
    if "CERTIFICATE_VERIFY_FAILED" in reason:
        raise CollectError("tls_blocked", "TLS_POLICY_BLOCKED：证书验证失败，已停止连接。") from None


def _place(url):
    """协议、主机、端口；没写端口就是协议默认的。"""
    parts = urllib.parse.urlsplit(url)
    return parts.scheme, parts.hostname, parts.port or {"http": 80, "https": 443}.get(parts.scheme)


def root_domain(host):
    """a.b.gov.cn → b.gov.cn；a.b.com → b.com"""
    parts = [x for x in (host or "").split(".") if x]
    if len(parts) >= 3 and parts[-2] in ("com", "net", "org", "gov", "edu", "co", "ac") and len(parts[-1]) == 2:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def client_hints(agent, url):
    """Chromium 请求 HTTPS 地址都带的 sec-ch-ua 三项，版本跟 User-Agent 一致；http 地址和别的浏览器没有。"""
    found = re.search(r"(?:Edg|Chrome)/(\d+)", agent)
    if not found or not url.lower().startswith("https:"):
        return {}
    version, brand = found.group(1), "Microsoft Edge" if "Edg/" in agent else "Google Chrome"
    return {"sec-ch-ua": '"%s";v="%s", "Not/A)Brand";v="8", "Chromium";v="%s"' % (brand, version, version),
            "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": '"Windows"'}


def cookie_pairs(text):
    """a=1; b=2 → {a: 1, b: 2}"""
    pairs = {}
    for part in (text or "").split(";"):
        name, eq, value = part.strip().partition("=")
        if eq and name:
            pairs[name] = value
    return pairs
