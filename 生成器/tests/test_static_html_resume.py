# -*- coding: utf-8 -*-
"""静态 HTML 链接翻页续采回归（离线 mock，不访问网络）。

覆盖：
1) 续采时从上一页保存的 nextPageUrl 直接抓下一页（不再从第 1 页重抓导致重复并停止）；
2) 旧 result.json 没有 nextPageUrl 时，从上一页保存的 page-N.html 里找「下一页」链接续采。
"""
import json
import sys
import tempfile
from pathlib import Path

from load_project import edit_config, load_collector, Reply, run, saved as read_saved
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
SAMPLE = sample("www.cebbank.com")
BASE = "https://www.cebbank.com/site/ceb/gddt/xnxw52/093f0b2a-"
def page_html(n, total=4):
    rows = []
    for i in range(1, 3):
        rows.append(
            f'<li><span class="sp1 fl"></span><div class="gg_nr fl">'
            f'<a href="/news/{n}-{i}.html" target="_blank" title="中国光大银行测试新闻标题第{n}页第{i}条" istitle="true">'
            f'中国光大银行测试新闻标题第{n}页第{i}条</a>'
            f'</div><span class="sp2 fr">2026-09-0{i}</span><div class="clear"></div></li>'
        )
    prev = f'<a tagname="[PREVIOUSPAGE]" class="">上一页</a>' if n > 1 else ""
    nxt = (f'<a onclick="go(this,\'/site/ceb/gddt/xnxw52/093f0b2a-{n + 1}.html\')" '
           f'tagname="/site/ceb/gddt/xnxw52/093f0b2a-{n + 1}.html" class="pagingNormal">下一页</a>'
           if n < total else "")
    return (
        '<!DOCTYPE html><html><head><meta charset="utf-8"><title>列表</title></head><body>'
        '<div class="module_con"><ul class="gg_right_ul" opentype="page">'
        + "".join(rows) +
        '</ul></div><div id="ceb_fy">' + prev + f'<font>{n} / {total}</font>' + nxt +
        f'</div><input type="hidden" name="article_paging_list_hidden" totalpage="{total}">'
        '</body></html>'
    )


def run_main(out, end_page):
    """从第 end_page 页为止抓一次，返回（退出码, 日志, 依次请求了什么, 结果）。"""
    collector = load_collector(out, end_page=end_page)
    collector.config.api_url = collector.config.page_url = BASE + "1.html"   # 本测试按「从第 1 页导出」写，不跟着样本停在第几页变
    fetched = []

    def get(session, url, **_):
        fetched.append(url)
        return Reply(page_html(int(url.rsplit("-", 1)[1].split(".")[0])))

    def fetch(body, url):
        fetched.append("first")
        return Reply(page_html(1))

    collector.network.get = get
    rc, log = run(collector, fetch, href=BASE + "1.html")
    return rc, log, fetched, collector


def main():
    td = tempfile.TemporaryDirectory(prefix="static-html-resume-")
    try:
        out = Path(td.name) / "proj"
        info = g.analyze_round(SAMPLE)
        assert info.get("htmlSpec"), "样本应识别出 HTML_SPEC"
        g.generate(SAMPLE, out, start_page=1, end_page=0, info=info)
        edit_config(out, startPage=1, endPage=2, resume=True, maxPages=200)

        # 第一轮：抓 1-2 页
        rc, log, fetched, collector = run_main(out, 2)
        assert rc == 0, log
        saved = read_saved(collector)
        assert saved["endPage"] == 2 and len(saved["rows"]) == 4, saved
        assert saved.get("nextPageUrl") == BASE + "3.html", saved
        assert fetched == ["first", BASE + "2.html"], fetched
        assert "页面链接" in log, log

        # 第二轮：续采 3-4 页，应从第 3 页开始，不能重抓第 1、2 页
        rc, log, fetched, collector = run_main(out, 4)
        assert rc == 0, log
        assert fetched == [BASE + "3.html", BASE + "4.html"], fetched
        saved = read_saved(collector)
        assert saved["endPage"] == 4 and len(saved["rows"]) == 8, saved
        assert saved["completed"] is True, saved
        assert len({r["url"] for r in saved["rows"]}) == 8, saved
        assert "从第 3 页继续" in log, log

        # 旧格式 result.json（没有 nextPageUrl / pageUrl）：改回 2 页结果后测从 page-2.html 找下一页
        saved.pop("nextPageUrl", None)
        saved.pop("pageUrl", None)
        saved.update({"endPage": 2, "rows": saved["rows"][:4], "completed": False})
        collector.config.result_file.write_text(json.dumps(saved, ensure_ascii=False, indent=2), encoding="utf-8")
        rc, log, fetched, collector = run_main(out, 4)
        assert rc == 0, log
        assert fetched == [BASE + "3.html", BASE + "4.html"], fetched
        saved = read_saved(collector)
        assert saved["endPage"] == 4 and len(saved["rows"]) == 8, saved
        assert "按上一页保存的下一页链接续采" in log, log
    finally:
        td.cleanup()
    print("static HTML resume: OK")


if __name__ == "__main__":
    main()
