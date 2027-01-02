# -*- coding: utf-8 -*-
"""www.fangdi.com.cn：瑞数第二段页面请求必须带 Referer（浏览器刷新同址导航），不带会被 302 到 /index.html。离线。"""
import sys
import tempfile
from pathlib import Path

from load_project import load_collector, Reply
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
SAMPLE = sample("www.fangdi.com.cn")
info = g.analyze_round(SAMPLE)
print("bodyTemplate:", info.get("bodyTemplate"), "paging:", info.get("paging"))
assert info["apiUrl"] == "https://www.fangdi.com.cn/service/getNewsList.action"
assert info["httpMethod"] == "POST" and info["bodyKind"] == "form"
assert info["bodyTemplate"]["currentPage"] == "2"
assert info["paging"]["page"] == ["currentPage"] and info["paging"]["mode"] == "index"

with tempfile.TemporaryDirectory(prefix="fangdi-ref-") as td:
    out = Path(td) / "proj"
    g.generate(SAMPLE, out, info=info)
    parts = load_collector(out)
    page_url = parts.config.page_url
    calls = []

    def get(session, url, *, headers=None, **_):
        calls.append((url, headers or {}))
        if url == page_url:
            if not (headers or {}).get("Referer"):   # 模拟站点行为：缺 Referer 就 302 到首页
                return Reply("", 302)
            return Reply('<html><head><script r="m" src="/rs.js"></script></head><body>ok</body></html>')
        return Reply("/* rs */") if url.endswith("/rs.js") else Reply("", 404)

    parts.network.get = get
    with parts.network.session() as session:
        page = parts.challenge.second_page(session, "P-VALUE", {parts.config.o_name: "O-VALUE"}, page_url)
        jar = {c.name: c.value for c in session.cookies}
    assert page.status == 200 and "ok" in page.html and any(u.endswith("/rs.js") for u in page.scripts)
    assert jar == {parts.config.p_name: "P-VALUE", parts.config.o_name: "O-VALUE"}, jar
    sent = next(h for u, h in calls if u == page_url)
    print("stage2 headers:", sent)
    assert sent.get("Referer") == page_url
    assert sent.get("Sec-Fetch-Dest") == "document" and sent.get("Sec-Fetch-Mode") == "navigate"

print("STAGE2 REFERER TEST PASSED")
