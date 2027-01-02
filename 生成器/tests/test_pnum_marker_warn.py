# -*- coding: utf-8 -*-
"""wwj.gansu.gov.cn（2026-12-23）两条误报回归（离线，不访问网络）：
1) 「到第 [2] 页」跳转框 <input id="pnum" value="2"> 不能被当成记录总数；
2) 正常业务页里带瑞数保护脚本标记（$_ts / r='m'）但已解析出列表时，不提示「可能是挑战页」；
   页面确实没有列表只有挑战标记时，仍要提示。
"""
import sys
import tempfile
from pathlib import Path

from load_project import load_collector, Reply, run, saved
from html_list import html_total_count
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# ── 1) 总数识别：pnum 跳页框不参与；真正的总数输入框/可见「共 N 条」照常识别 ──
pnum_html = (
    '<html><body><ul><li>列表</li></ul>'
    '<ul><li>共2页</li><li><span>到第</span><input id="pnum" class="textnum" type="text" size="1" value=2><span>页</span></li></ul>'
    '</body></html>'
)
assert html_total_count(pnum_html) is None, html_total_count(pnum_html)
assert html_total_count(pnum_html.replace("</body>", '<input type="hidden" id="totalCount" value="44"></body>')) == 44
assert html_total_count(pnum_html.replace("<ul><li>列表</li></ul>", "<p>共45条</p>")) == 45
# 其他带 num 的合法总数字段不受影响
for ident in ("totalnum", "recordnum", "itemnum", "num"):
    html = f'<html><body><input type="hidden" id="{ident}" value="66"></body></html>'
    assert html_total_count(html) == 66, (ident, html_total_count(html))
print("html_total_count pnum: OK")

# ── 2) 两页都带保护脚本的正常列表 ──
SAMPLE = sample("wwj.gansu.gov.cn")
FIRST = "https://wwj.gansu.gov.cn/wwj/c105482/news_list.shtml"
page1, page2 = ((SAMPLE / name).read_text(encoding="utf-8") for name in ("200.html", "page-2.html"))
assert "$_ts" in page1 and "$_ts" in page2


def collect(folder, first, second, end_page):
    out = Path(folder) / "proj"
    g.generate(SAMPLE, out, start_page=1, end_page=end_page)
    collector = load_collector(out, end_page=end_page)
    collector.network.get = lambda session, url, **_: Reply(second, url=url)
    code, log = run(collector, lambda body, url: Reply(first, url=FIRST), href=FIRST)
    return code, log, saved(collector)


with tempfile.TemporaryDirectory(prefix="pnum-marker-") as td:
    code, log, result = collect(td, page1, page2, 2)
    assert code == 0, (code, log[-1000:])
    assert len(result["rows"]) == 37, len(result["rows"])
    assert result["completed"] is True and result["runStatus"] == "source_end", result
    assert result.get("pageWarnings") in (None, []), result
    assert "小于本页条数" not in log and "瑞数挑战标记" not in log and "最大页数： 2" in log, log

# 真正的挑战页（有标记、没有列表数据）仍要提示
with tempfile.TemporaryDirectory(prefix="pnum-marker-") as td:
    challenge = '<html><head><script r="m">$_ts=window["$_ts"];</script></head><body>请稍候</body></html>'
    _code, log, _result = collect(td, challenge, challenge, 1)
    assert "瑞数挑战标记" in log and "本页条数" not in log, log
print("pnum / ruishu marker warnings: OK")
