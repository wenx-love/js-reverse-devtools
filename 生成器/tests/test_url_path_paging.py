# -*- coding: utf-8 -*-
"""离线回归：页码在 URL 路径里的 HTML 列表（成都政务公开样本），不访问网络。"""
import sys
import tempfile
from pathlib import Path

from load_project import load_collector, Reply, run, saved
from collector_data.runtime.paging import page_url
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
SAMPLE = sample("www.chengdu.gov.cn")
info = g.analyze_round(SAMPLE)
assert info["paging"].get("urlPathTemplate") == "/gkml/jgjj/detail-list/column-index-{page}.shtml", info["paging"]
assert info.get("htmlTotal") == 39 and info.get("htmlPages") == 4, (info.get("htmlTotal"), info.get("htmlPages"))
spec = info.get("htmlSpec") or {}
assert spec.get("container") == {"tag": "li", "classes": ["myflex"]}, spec
assert spec.get("title") == {"tag": "div", "classes": ["cont"]}, spec
assert spec.get("date") == {"tag": "div", "classes": ["date"]}, spec
print("chengdu analyze: OK")


def make_page(n):
    per = 9 if n == 4 else 10
    start = (n - 1) * 10
    items = "".join(
        f'<li class="myflex" onclick="window.open(\'/gkml/jgjj/detail-{start + i}.shtml\',\'_blank\')">'
        f'<div class="cont">机构名称{start + i}</div><div class="unit">单位</div>'
        f'<div class="date">2026-01-{(i % 28) + 1:02d}</div></li>' for i in range(1, per + 1))
    return ('<html><body><div class="main_r"><ul class="list ">' + items + '</ul></div>'
            '<script>$("#page").paging({ total: 39, numberPage: 10, activePage: ' + str(n) + ' }, '
            'function (msg) { window.open(\'/gkml/jgjj/detail-list/column-index-\' + msg + '
            '\'.shtml?page=\' + msg, \'_self\') });</script></body></html>')


with tempfile.TemporaryDirectory(prefix="url-path-paging-") as td:
    out = Path(td) / "proj"
    g.generate(SAMPLE, out, start_page=1, end_page=0, info=info)
    collector = load_collector(out)
    base = "https://www.chengdu.gov.cn/gkml/jgjj/detail-list/column-index-"
    assert page_url(collector.config, 1, 10) == base + "1.shtml"
    assert page_url(collector.config, 4, 10) == base + "4.shtml"
    calls = []

    def fetch(body, url):
        calls.append((int(body["page"]), url))
        return Reply(make_page(int(body["page"])), url=url)

    rc, log = run(collector, fetch, href=base + "2.shtml?page=2")
    assert rc == 0, (rc, log[-1200:])
    assert [n for n, _ in calls] == [1, 2, 3, 4], calls
    assert all(f"column-index-{n}.shtml" in u for n, u in calls), calls
    result = saved(collector)
    assert len(result["rows"]) == 39 and result["endPage"] == 4, (len(result["rows"]), result["endPage"])
    assert result["totalCount"] == 39 and result["totalPages"] == 4, result
    assert result["pageCounts"] == [10, 10, 10, 9], result
    assert result["completed"] is True and result.get("runStatus") == "source_end", result
    assert result["rows"][0]["title"] == "机构名称1"
    assert result["rows"][-1]["url"].endswith("/gkml/jgjj/detail-39.shtml")
print("url path paging: OK")
