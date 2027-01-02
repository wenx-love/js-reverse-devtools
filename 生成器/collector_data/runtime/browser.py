"""iv8 页面环境：浏览器参数、找页面脚本、载入页面。iv8 的环境只能后进先出，后开的要先关。"""
import re
import urllib.parse

from .errors import CollectError

# iv8 加载这些大 UI 库会原生崩溃（实测 jQuery → 0xC0000005），签名和瑞数参数不靠它们，跳过
_SKIP_NAME = re.compile(r"(jquery|vue|element[-_.]?ui|polyfill|react|angular|lodash|moment|echarts|zepto|underscore|bootstrap)", re.I)
# 网站可能给库改名（zbzx.lzjtu.edu.cn 把 jQuery 2.2.3 叫 j.min.js），按内容里的库签名再认一遍
_SKIP_CONTENT = re.compile(
    r"(jQuery requires a window|jQuery JavaScript Library|jquery\.org/license|Vue\.js v\d|@license React|"
    r"react(?:-dom)?\.production\.min|lodash\.com|momentjs\.com|ECharts|Element\s*UI|element-ui|Zepto\.js|underscore\.js|AngularJS v)",
    re.I)
_MAX_SCRIPTS = 30
_MAX_SCRIPT_CHARS = 30 * 1024 * 1024


def skip_script(url, code=""):
    """不要在 iv8 里执行的脚本：名字命中的大 UI 库，或内容头 20KB 里有库签名。"""
    return bool(_SKIP_NAME.search(url or "") or _SKIP_CONTENT.search((code or "")[:20000]))


def new_context(config, page_url):
    """开一个浏览器环境。用完要 close()，或放在 with 里。"""
    import iv8
    url = urllib.parse.urlparse(page_url)
    environment = {
        "location": {
            "ancestorOrigins": {}, "href": page_url, "origin": f"{url.scheme}://{url.netloc}",
            "protocol": f"{url.scheme}:", "host": url.netloc, "hostname": url.hostname or "", "port": str(url.port or ""),
            "pathname": url.path or "/", "search": f"?{url.query}" if url.query else "",
            "hash": f"#{url.fragment}" if url.fragment else "",
        },
        "navigator": {"userAgent": config.user_agent, "platform": "Win32", "language": "zh-CN",
                      "languages": ["zh-CN", "zh", "en"], "webdriver": False},
        "screen": {"width": 1920, "height": 1080, "availWidth": 1920, "availHeight": 1040},
    }
    return iv8.JSContext(environment=environment, config={"timezone": "Asia/Shanghai"})


def js_error(exc):
    """页面脚本的报错只留第一行的原因：iv8 会把整段执行的代码附在后面，里面可能有大段密文。"""
    lines = str(exc).strip().splitlines()
    return lines[0].split("  ->")[0].strip()[:160] if lines else type(exc).__name__


def sleep(ctx, ms):
    """推进页面的事件循环。"""
    ctx.eval("window.__iv8__.eventLoop.sleep(%d)" % ms)


def open_page(ctx, html, headers, base_url, resources=None):
    """在环境里打开一个页面；resources 是随页面一起给的脚本 {地址: 内容}。"""
    ctx.expose({"baseURL": base_url, "html": html, "headers": headers, "resources": resources or {}, "protocol": "h2"},
               "pageSnapshot")
    ctx.eval("window.__iv8__.page.load(window.__iv8__.data.pageSnapshot)")


def protect_script(html, base_url):
    """页面上瑞数保护脚本（r='m' 的外链脚本）的地址；没有就抛错。"""
    for pattern in (r"<script[^>]+src=[\"']([^\"']+\.js[^\"']*)[\"'][^>]*\br=[\"']m[\"']",
                    r"<script[^>]+\br=[\"']m[\"'][^>]+src=[\"']([^\"']+\.js[^\"']*)[\"']"):
        found = re.search(pattern, html, re.I)
        if found:
            return urllib.parse.urljoin(base_url, found.group(1))
    raise CollectError("no_challenge_script", "页面上没有找到 r='m' 的外链脚本")


def _script_urls(html, base_url):
    """页面里的外链脚本，保护脚本排最前：签名逻辑不一定只在它里面，别的也要带上。"""
    urls = [urllib.parse.urljoin(base_url, src)
            for src in re.findall(r"""<script[^>]+src=["']([^"']+)["']""", html, re.I)]
    try:
        urls.insert(0, protect_script(html, base_url))
    except CollectError:
        pass
    return list(dict.fromkeys(urls))


def download_scripts(network, session, html, page_url, *, retries):
    """下载页面脚本，返回 {地址: 内容}。第一个（保护脚本）照常重试；
    其余只给短超时、不重试：第三方统计脚本挂起时（www.nhc.gov.cn）不能拖住整轮准备。"""
    scripts, total = {}, 0
    for number, url in enumerate(_script_urls(html, page_url)[:_MAX_SCRIPTS]):
        if skip_script(url):
            continue
        limits = {"retries": retries} if number == 0 else {"retries": 1, "timeout": min(network.config.request_timeout, 5)}
        try:
            resp = network.get(session, url, headers={"Accept": "*/*", "Referer": page_url}, **limits)
        except Exception:   # 少一个附带脚本不影响过挑战；真缺了保护脚本，后面发请求时会报出来
            continue
        if resp.status_code != 200 or skip_script(url, resp.text):
            continue
        if total + len(resp.text) > _MAX_SCRIPT_CHARS:
            break
        scripts[url] = resp.text
        total += len(resp.text)
    return scripts


def run_page(ctx, html, headers, base_url, scripts):
    """先打开页面，再逐个执行脚本：一个脚本抛错（比如依赖被跳过的库）不影响后面的。
    返回没跑起来的脚本 [(文件名, 原因)]，接口请求没被改写时拿来排查。"""
    open_page(ctx, html, headers, base_url)
    failed = []
    for url, code in scripts.items():
        try:
            ctx.eval(code)
        except Exception as exc:
            failed.append((urllib.parse.urlsplit(url).path.rsplit("/", 1)[-1], js_error(exc)))
    sleep(ctx, 600)
    return failed
