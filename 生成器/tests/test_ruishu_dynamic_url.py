# -*- coding: utf-8 -*-
"""www.acftu.org（静态 HTML 列表 + 瑞数动态地址参数）：离线回归。
- 页面地址带 ?JBO7hFaq=<长串>（没有 addedParams）：要从挑战/页面地址和接口字段里去掉；
- 第一段要等配对 Cookie 稳定（过渡值 → 最终值），第二段按保护脚本 netLog 里重新打开的地址请求；
- 页面脚本解开后是字面量分页变量（pageCount/pageIndex/_sPageName/_sPageExt），要能推出第 1 页和下一页。"""
import sys
import tempfile
from pathlib import Path

from load_project import load_collector, Reply
from collector_data.runtime.challenge import Page
from html_list import html_pagination_links, html_pagination_pages
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
SAMPLE = sample("www.acftu.org")
CLEAN = "https://www.acftu.org/gsgg/gsggtzgg/index_1.html"
assert "JBO7hFaq=" in (SAMPLE / "round.json").read_text(encoding="utf-8")
info = g.analyze_round(SAMPLE)
assert (info["pageUrl"], info["challengeUrl"], info["apiUrl"]) == (CLEAN, CLEAN, CLEAN), info["pageUrl"]
assert info["bodyFields"] == []
pre = g.preflight_lines(info)
print("\n".join(pre))
assert not any("JBO7hFaq" in x for x in pre)
assert not any("GET 接口没有可用参数模板" in x for x in pre), pre
assert any("HTML 列表页" in x for x in pre)

with tempfile.TemporaryDirectory(prefix="acftu-dyn-") as td:
    out = Path(td) / "proj"
    g.generate(SAMPLE, out, info=info)
    parts = load_collector(out)
    config = parts.config
    assert (config.page_url, config.challenge_url) == (CLEAN, CLEAN)

    # 1) 文档里的配对 Cookie 还是过渡值，netLog 跳转带的已是最终值：要等稳定后返回最终值
    class FakeCtx:
        def __init__(self, states):
            self.states, self.reads, self.sleeps = states, 0, 0

        def expose(self, obj, name):
            pass

        def eval(self, code, to_py=False):
            if "eventLoop.sleep" in code:
                self.sleeps += 1
            elif "netLog" in code:
                self.reads += 1
                return self.states[min(self.reads - 1, len(self.states) - 1)]

    short = f"{config.p_name}=" + "0" * 40
    final = f"{config.p_name}=" + "F" * 60
    early = {"cookie": short, "href": CLEAN + "?OLD=1", "entries": [{"url": CLEAN + "?OLD=1", "cookieHeader": ""}]}
    late = {"cookie": short, "href": CLEAN + "?OLD=1", "entries": [{"url": CLEAN, "cookieHeader": final}]}
    ctx = FakeCtx([early, late])
    value, _cookies, state = parts.challenge.solve_first(ctx, Page(412, "", [], CLEAN, CLEAN))
    print("solve_first:", len(value), "sleeps:", ctx.sleeps)
    assert value == "F" * 60 and ctx.sleeps >= 2
    assert parts.challenge.reopened_url(state) == CLEAN
    assert parts.challenge.reopened_url({"entries": []}) == config.page_url

    # 2) 第二段按那个地址请求，不带旧动态参数
    calls = []

    def get(session, url, *, headers=None, **_):
        calls.append((url, headers or {}))
        if url == CLEAN:
            return Reply('<html><head><script r="m" src="/rs.js"></script></head><body>ok</body></html>', url=CLEAN)
        return Reply("/* rs */", url=url) if url.endswith("/rs.js") else Reply("", 404)

    parts.network.get = get
    page = parts.challenge.second_page(parts.network.session(), "P-VAL", {config.o_name: "O-VAL"}, CLEAN)
    assert page.status == 200 and "ok" in page.html and page.final_url == CLEAN
    assert all(u == CLEAN or u.endswith("/rs.js") for u, _ in calls), calls
    assert calls[0][1].get("Referer") == config.page_url

# 3) 页面脚本解开后的字面量分页变量
base = "https://www.acftu.org/gsgg/gsggtzgg/"
pager = '<script>var pageCount =  15\n var pageIndex =  1\n var _sPageName = "index"\n var _sPageExt = "html"</script>'
assert html_pagination_links(pager, base + "index_1.html") == {"first": base + "index.html", "next": base + "index_2.html"}
assert html_pagination_pages(pager, base + "index_1.html") == 15
first = pager.replace("pageIndex =  1", "pageIndex =  0")
assert html_pagination_links(first, base + "index.html") == {"first": base + "index.html", "next": base + "index_1.html"}
last = pager.replace("pageIndex =  1", "pageIndex =  14")
assert html_pagination_links(last, base + "index_14.html")["next"] == ""
assert html_pagination_pages(last, base + "index_14.html") == 15
# 页面地址带动态参数时按路径文件名判断当前页
assert html_pagination_links(pager, base + "index_1.html?0Iojuqea=abc")["next"] == base + "index_2.html"
print("RUISHU DYNAMIC URL TEST PASSED")
