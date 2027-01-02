# -*- coding: utf-8 -*-
"""学信网保送生名单（gaokao.chsi.com.cn）：瑞数加密 query → 页面 Vue data 还原参数；
start 偏移翻页 + 图片型 JSON（每页名单图片 + ID 字符串数组）下载与 result.json 记录。离线 mock。"""
import json
import py_compile
import sys
import tempfile
from pathlib import Path

from load_project import load_collector, Reply, run, saved
from collector_analysis.preflight import _template_page_size
from collector_data.runtime.picking import pick_has_next, pick_total_found, pick_total_pages
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
SAMPLE = sample("gaokao.chsi.com.cn")
info = g.analyze_round(SAMPLE)
print("bodyTemplate:", json.dumps(info.get("bodyTemplate"), ensure_ascii=False))
print("paging:", json.dumps(info.get("paging"), ensure_ascii=False))
print("pageSize:", info.get("pageSize"), "imageSpec:", json.dumps(info.get("imageSpec"), ensure_ascii=False))
assert info["bodyTemplate"] == {"prizeId": "7625206688", "ssdm": "", "start": 0}
assert info["bodyFields"] == ["prizeId", "ssdm", "start"]
assert info.get("paramsFrom") == "js"
assert info["paging"]["page"] == ["start"] and info["paging"]["mode"] == "offset" and info["paging"]["zeroBased"] is True
assert _template_page_size(info) == 10
assert info["imageSpec"]["urlPath"] == ["msg", "imageUrl"]
assert info["imageSpec"]["itemsPath"] == ["msg", "page", "list"]
assert info["imageSpec"]["itemField"] == "id"
assert info["imageTotal"] == 32 and info["imageItemCount"] == 10
pre = g.preflight_lines(info)
print("\n".join(pre))
assert any("已从页面脚本还原请求参数" in x and "prizeId" in x for x in pre)
assert any("分页字段 start" in x and "每页 10 条" in x and "offset" in x for x in pre)
assert any("图片型数据" in x and "images/" in x for x in pre)
assert any("总条数 32" in x and "最大页数 4" in x for x in pre)

with tempfile.TemporaryDirectory(prefix="chsi-gen-") as td:
    out = Path(td) / "proj"
    g.generate(SAMPLE, out, info=info)
    py_compile.compile(str(out / "运行代码" / "翻页获取数据.py"), doraise=True)
    m = load_collector(out)
    assert m.config.page_size == 10
    assert m.config.paging["page"] == ["start"] and m.config.paging["mode"] == "offset"
    assert m.config.image_spec["kind"] == "image" and m.config.image_spec["urlPath"] == ["msg", "imageUrl"]

    calls = []

    def fake_fetch(body, url):
        calls.append(dict(body))
        start = int(body.get("start", 0))
        page = start // 10 + 1
        n = 10 if page < 4 else 2
        payload = {"msg": {
            "imageUrl": f"https://t2.chei.com.cn/fake/page-{page}.jpg",
            "page": {"totalCount": 32, "pageCount": 10, "curPage": page,
                     "list": [str(1000 + start + i) for i in range(n)], "totalPage": 4,
                     "nextPageAvailable": page < 4, "previousPageAvailable": page > 1,
                     "startOfNextPage": page * 10, "startOfPreviousPage": start - 10,
                     "startOfLastPage": 30, "size": 10},
        }, "flag": True}
        assert "msg" in payload and payload["flag"] is True
        return Reply(payload)

    def fake_get(session, url, **kw):
        assert "fake/page-" in str(url)
        return Reply(b"\x89PNG\r\n\x1a\nFAKEIMG" + str(url).encode("utf-8"), content_type="image/png")

    m.network.get = fake_get
    rc, log = run(m, fake_fetch, href="https://gaokao.chsi.com.cn/zsgs/bsszgmd.do")
    print(log)
    assert rc == 0
    assert calls == [
        {"prizeId": "7625206688", "ssdm": "", "start": 0},
        {"prizeId": "7625206688", "ssdm": "", "start": 10},
        {"prizeId": "7625206688", "ssdm": "", "start": 20},
        {"prizeId": "7625206688", "ssdm": "", "start": 30},
    ], calls
    assert "最大页数： 4" in log and "图片已保存" in log
    data = saved(m)
    assert data["totalCount"] == 32 and data["endPage"] == 4 and data["completed"] is True
    assert len(data["rows"]) == 32
    assert data["rows"][0] == {"id": "1000", "page": 1, "imageUrl": "https://t2.chei.com.cn/fake/page-1.jpg",
                               "imageFile": "images/page-1.png"}
    assert data["rows"][-1]["id"] == "1031" and data["rows"][-1]["page"] == 4
    assert len(m.config.export_paths["jsonl"].read_text(encoding="utf-8").splitlines()) == 32
    for p in range(1, 5):
        img = m.config.output_dir / "images" / f"page-{p}.png"
        assert img.is_file() and img.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"), img

    # 响应字段识别：totalPage 优先于 pageCount；nextPageAvailable 作为 hasNext
    sample_payload = {"msg": {"page": {"totalCount": 32, "pageCount": 10, "totalPage": 4,
                                       "nextPageAvailable": False}}}
    assert pick_total_pages(sample_payload) == 4
    assert pick_has_next(sample_payload) is False
    assert pick_total_found(sample_payload) == 32

# 合成页面：普通 jQuery params 对象 + var 默认值也能还原；与文档地址不同的 GET 接口不再误用页面 query
with tempfile.TemporaryDirectory(prefix="chsi-synth-") as td:
    rd = Path(td) / "round"
    rd.mkdir()
    meta = {"url": "https://example.test/list.do?method=list&id=9", "seedCookies": [], "observedRequests": [],
            "clickedRequest": {"method": "GET", "path": "/api/rows", "host": "example.test", "paramNames": ["dynToken"]},
            "stage2": {}}
    secret = {"observedSamples": [{
        "method": "GET", "path": "/api/rows", "query": "dynToken=" + "A" * 60 + "1",
        "status": 200, "responseContentType": "application/json",
        "response": json.dumps({"msg": {"imageUrl": "https://cdn.example.test/a.jpg",
                                        "page": {"totalCount": 5, "totalPage": 1, "pageCount": 5,
                                                 "list": ["u1", "u2"], "nextPageAvailable": False, "size": 5}}})}]}
    (rd / "round.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    (rd / "round.secret.json").write_text(json.dumps(secret, ensure_ascii=False), encoding="utf-8")
    (rd / "200.html").write_text("""<script>
      var keyword = 'abc';
      function load() {
        $.ajax({ url: '/api/rows', type: 'GET', data: { keyword: keyword, pageNo: 1, pageSize: 5 }, success: function(){} });
      }
    </script>""", encoding="utf-8")
    i2 = g.analyze_round(rd)
    print("synthetic:", i2["bodyTemplate"], i2["paging"], i2["pageSize"], i2["imageSpec"])
    assert i2["bodyTemplate"] == {"keyword": "abc", "pageNo": 1, "pageSize": 5}
    assert i2["paging"]["page"] == ["pageNo"] and i2["paging"]["mode"] == "index"
    assert i2["imageSpec"]["itemField"] == "list"  # 非纯数字 ID 保留原字段名
    assert i2["imageTotal"] == 5

print("CHSI PARAMS/IMAGE TESTS PASSED")
