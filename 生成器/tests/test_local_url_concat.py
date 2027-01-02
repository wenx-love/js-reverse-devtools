# -*- coding: utf-8 -*-
"""保护脚本把查询串整个加密时，从页面脚本拼地址的写法还原参数；样例是 JSON 时网页响应算失败。合成数据，不联网。"""
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from load_project import load_collector, Reply, run, saved  # noqa: E402
import 生成采集器 as g  # noqa: E402

PATH = "/search/abc123"
PAGE_JS = """
function requestListData(channelId) {
    $.ajax({
        url: '/search/'+channelId+'?_isAgg=true&_isJson=true&_pageSize='+$("#pageSize").val()+'&_template=index&_channelName=&page='+$("#page").val(),
        type: 'GET'
    });
}
"""
PAGE_HTML = ('<html><body><input id="pageSize" type="hidden" value="15"/>'
             '<input id="page" type="hidden" value="2"/></body></html>')


def payload(page):
    rows = [{"title": f"记录 {page}-{i}", "url": f"/a/{page}-{i}"} for i in range(15)]
    return json.dumps({"data": {"page": page, "rows": 15, "total": 33, "results": rows}}, ensure_ascii=False)


class UrlConcatTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="local-url-concat-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def export(self, script=PAGE_JS, html=PAGE_HTML):
        folder = self.tmp / "round"
        folder.mkdir(exist_ok=True)
        request = {"method": "GET", "type": "XHR", "host": "x.test", "path": PATH,
                   "paramNames": ["Qz9"], "headerNames": []}
        sample = {"method": "GET", "path": PATH, "paramNames": ["Qz9"], "status": 200,
                  "responseContentType": "application/json", "response": payload(2)}
        (folder / "round.json").write_text(json.dumps(
            {"url": "https://x.test/list.html?tab=guide", "clickedRequest": request, "observedRequests": [request],
             "addedParams": ["Qz9"], "reproContract": 5, "stage2": {"html": "200.html"}}), encoding="utf-8")
        (folder / "round.secret.json").write_text(json.dumps({"observedSamples": [sample]}), encoding="utf-8")
        (folder / "200.html").write_text(html, encoding="utf-8")
        (folder / "001_list.js").write_text(script, encoding="utf-8")
        return folder

    def test_query_comes_from_the_script_not_from_the_page_address(self):
        info = g.analyze_round(self.export())
        self.assertEqual(list(info["bodyTemplate"].items()), [
            ("_isAgg", "true"), ("_isJson", "true"), ("_pageSize", 15), ("_template", "index"),
            ("_channelName", ""), ("page", 2)])
        self.assertEqual(info["paging"]["page"], ["page"])
        self.assertEqual(info["paging"]["size"], ["_pageSize"])
        self.assertEqual(info["evidence"]["请求参数"], "页面脚本里拼接的地址（推测）")
        self.assertTrue(info["expectJson"])

    def concat(self, script, api_path=PATH, html=PAGE_HTML):
        folder = self.export(script, html)
        return g.params_template_from_url_concat(folder, {"stage2": {"html": "200.html"}}, api_path)

    def test_other_ways_of_writing_the_address(self):
        self.assertEqual(self.concat("var kw = 'abc'; get(`/search/${id}?q=${encodeURIComponent(kw)}&page=${n}`)"),
                         {"q": "abc", "page": 1})
        self.assertEqual(self.concat("get(base + '/abc123?type=2&size=' + size)"), {"type": 2, "size": ""})
        self.assertEqual(self.concat("get('https://x.test/search/abc123?a=1')"), {"a": 1})
        self.assertEqual(self.concat("get(ctx + '/search/' + id + '?a=2')"), {"a": 2})
        self.assertEqual(self.concat("get(\"\" + base + 'search/abc123?a=3#top')"), {"a": 3})
        self.assertEqual(self.concat("var t = 'a+b'; get('/search/abc123?kw=%E4%B8%AD+1&t=' + t)"),
                         {"kw": "中 1", "t": "a+b"})

    def test_addresses_of_other_interfaces_are_ignored(self):
        for script in ("get('/getChannelList?channelCode=' + code)",
                       "get('/other/' + name + '/abc123?x=1')",
                       "get('/rearch/abc123?x=1')",
                       "get(url + '?page=' + n)",
                       "get('/search/' + id + '/detail?x=1')",
                       "get('/search/' + id)"):
            with self.subTest(script=script):
                self.assertIsNone(self.concat(script))

    def run_collector(self, fetch):
        out = self.tmp / "out"
        folder = self.export()
        g.generate(folder, out, info=g.analyze_round(folder))
        collector = load_collector(out, selftest=True, end_page=2)
        rc, _log = run(collector, lambda body, url: fetch(body))
        return rc, saved(collector).get("rows") or [], collector.report.get("dataFailure")

    def test_json_pages_are_collected(self):
        rc, rows, failure = self.run_collector(lambda body: Reply(json.loads(payload(body["page"]))))
        self.assertEqual((rc, len(rows), failure), (0, 30, None))

    def test_web_page_instead_of_json_is_a_failure(self):
        page = "<html><body><ul>" + "".join(
            f"<li><a href='/n/{i}.html'>默认网页里的标题 {i}</a><span>2026-01-{i + 1:02d}</span></li>"
            for i in range(20)) + "</ul></body></html>"
        rc, rows, failure = self.run_collector(lambda body: Reply(page))
        self.assertEqual((rc, rows, failure["dataCode"]), (7, [], "unexpected_html"))


if __name__ == "__main__":
    unittest.main()
