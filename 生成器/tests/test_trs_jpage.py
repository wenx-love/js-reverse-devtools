# -*- coding: utf-8 -*-
"""TRS jpage dataproxy.jsp（XML 记录集 + URL 区间翻页，www.lanzhou.gov.cn）：没有样例请求，
靠页面里的 param_77162 和 text/xml 初始记录推断；采集时一次取一组页，按当前页切片。离线。"""
import sys
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from load_project import load_collector, read_site, Reply, run, saved
from collector_data.runtime.paging import page_url
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
SAMPLE = sample("www.lanzhou.gov.cn")
info = g.analyze_round(SAMPLE)
assert info["bodyKind"] == "form"
assert info["bodyTemplate"] == {
    "col": 1, "appid": "1", "webid": 1, "path": "/", "columnid": 15367,
    "sourceContentType": 1, "unitid": "77162", "webname": "兰州市人民政府", "permissiontype": 0,
}, info["bodyTemplate"]
pg = info["paging"]
assert pg["mode"] == "record_range" and pg["perPage"] == 20 and pg["groupSize"] == 3, pg
assert pg["recordRange"] == {"start": "startrecord", "end": "endrecord", "per": "perpage"}, pg
assert pg["totalRecord"] == 115 and pg["totalPages"] == 6, pg
assert info["pageSize"] == 20 and info["htmlTotal"] == 115 and info["htmlPages"] == 6, info
assert info["htmlSpec"] and info["htmlSpec"]["container"]["tag"] == "li", info["htmlSpec"]
lines = "\n".join(g.preflight_lines(info))
assert "XML 记录集" in lines and "startrecord/endrecord/perpage" in lines, lines
assert "每页 20 条" in lines and "共 115 条 / 6 页" in lines, lines
print("TRS jpage analyze: OK")

with tempfile.TemporaryDirectory(prefix="trs-jpage-test-") as td:
    out = Path(td) / "proj"
    g.generate(SAMPLE, out, start_page=1, end_page=0, info=info)
    assert read_site(out)["paging"]["mode"] == "record_range"
    collector = load_collector(out)
    assert collector.config.page_size == 20
    for page, total, expected in ((1, None, "startrecord=1&endrecord=60"), (2, 115, "startrecord=1&endrecord=60"),
                                  (4, 115, "startrecord=61&endrecord=115"), (6, 115, "startrecord=61&endrecord=115")):
        url = page_url(collector.config, page, 20, total)
        assert expected + "&perpage=20" in url, (page, url)

    def answer(body, url):
        """服务器按起止条数给一组记录。"""
        query = parse_qs(urlsplit(url).query)
        first, last = int(query["startrecord"][0]), min(int(query["endrecord"][0]), 115)
        records = "".join(f"<record><![CDATA[<li><a href='/art/{n}.html'>示例政务公告标题第{n}条</a><span>2026-12-01</span></li>]]></record>"
                          for n in range(first, last + 1))
        return Reply(f"<datastore><totalrecord>115</totalrecord><totalpage>6</totalpage><recordset>{records}</recordset></datastore>",
                     content_type="text/xml; charset=utf-8")

    code, log = run(collector, answer)
    result = saved(collector)
    assert code == 0 and "响应是 XML 记录集" in log, (code, log[-800:])
    assert result["pageCounts"] == [20, 20, 20, 20, 20, 15] and result["runStatus"] == "source_end", result["pageCounts"]
    assert [row["url"].rsplit("/", 1)[1] for row in result["rows"]] == [f"{n}.html" for n in range(1, 116)]
    assert (collector.config.output_dir / "page-6.xml").is_file()
print("TRS jpage XML recordset: OK")
