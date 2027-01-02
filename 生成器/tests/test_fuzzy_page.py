# -*- coding: utf-8 -*-
"""分页字段识别：精确名字、名字里带 page 的兜底、每页条数和总页数不算页码；各站点样本的页码字段。"""
import atexit
import json
import sys
import tempfile
from pathlib import Path

import load_project  # noqa: F401
from collector_analysis.preflight import _template_page_size
from samples import all_samples
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
_tmp = tempfile.TemporaryDirectory(prefix="fuzzy-page-")
atexit.register(_tmp.cleanup)
base = Path(_tmp.name) / "fuzzy-rounds"
base.mkdir(parents=True)

def mk(name, query):
    d = base / name
    d.mkdir()
    meta = {"url": "https://x.test/api/list", "userAgent": "UA", "reproContract": 4,
            "seedCookies": [{"name": "abcdS"}],
            "clickedRequest": {"method": "GET", "type": "XHR", "host": "x.test", "path": "/api/list",
                               "paramNames": [k.split("=")[0] for k in query.split("&")]},
            "observedRequests": [], "stage2": {"state": "missing"}}
    (d / "round.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    sec = {"seedCookies": [{"name": "abcdS", "value": "v"}],
           "observedSamples": [{"method": "GET", "path": "/api/list", "query": query,
                                "responseContentType": "application/json", "response": '{"rows":[]}'}]}
    (d / "round.secret.json").write_text(json.dumps(sec, ensure_ascii=False), encoding="utf-8")
    (d / "seed.html").write_text("<html></html>", encoding="utf-8")
    return d

cases = [
    ("foopage", "fooPageCur=2&pageSize=10", ["fooPageCur"], 10, False),
    ("camel", "currentPageNo=1&pageSize=20", ["currentPageNo"], 20, False),
    ("only_size_total", "pageSize=10&totalPage=5&pageCount=3", None, None, None),
    ("ambig_index", "index=2&size=20&pageTotal=9", ["index"], None, None),
    ("exact", "pageNo=1&pageSize=20", ["pageNo"], 20, False),
]
for name, q, page, size, zb in cases:
    d = mk(name, q)
    info = g.analyze_round(d)
    pg = info["paging"]
    print(name, "-> page=", pg["page"], "size=", pg["size"], "mode=", pg["mode"], "zero=", pg["zeroBased"])
    assert pg["page"] == page, (name, pg)
    if size is not None: assert _template_page_size(info) == size, (name, pg)
    if zb is not None: assert pg["zeroBased"] == zb, (name, pg)
print("synthetic fuzzy paging tests OK")

# 各站点样本的页码字段；None 是按页面链接、记录区间翻页的，不该编出接口页码字段
expected = {
    "ec.chng.com.cn": ["start"], "ecp.sgcc.com.cn": ["index"], "eps.cntaiping.com": ["pageNo"],
    "gaokao.chsi.com.cn": ["start"], "ggzyjy.gansu.gov.cn": ["pageNum"], "pbank.psbc.com": None,
    "pss-system.cponline.cnipa.gov.cn": ["pagination", "page"], "pss-system.cponline.cnipa.gov.cn-查看结果": ["pagination", "page"],
    "pss-system.cponline.cnipa.gov.cn-国家代码": ["pagination", "page"],
    "qikan.cqvip.com": ["searchParamModel", "PageNum"], "www.chengdu.gov.cn": ["page"],
    "www.creditchina.gov.cn": ["page"], "www.creditchina.gov.cn-验证码": ["page"], "www.ems.com.cn": ["page", "pageNo"],
    "www.fangdi.com.cn": ["currentPage"], "www.nhc.gov.cn": ["page"],
    # 样例请求体里 page=1 恒定、searchRequestVo.pageNum=2 是当时所在页
    "www.obei.com.cn": ["searchRequestVo", "pageNum"], "www.ouyeel.com": ["criteriaJson", "pageIndex"],
    "www.singlewindow.cn": ["Data", "pageNo"], "zfcg.jxf.gov.cn": ["currPage"],
    "fyy.sdfyy.cn": None, "www.acftu.org": None, "www.cebbank.com": None, "www.chinadegrees.cn": None,
    "www.creditchina.gov.cn-政策法规": None, "www.lanzhou.gov.cn": None, "wwj.gansu.gov.cn": None, "zbzx.lzjtu.edu.cn": None,
}
found = {name: g.analyze_round(path)["paging"].get("page") for name, path in all_samples().items()}
wrong = {name: (page, expected.get(name, "没写预期")) for name, page in found.items() if page != expected.get(name, "没写预期")}
assert not wrong, wrong
print(f"sample paging fields OK（{len(found)} 份）")
