# -*- coding: utf-8 -*-
"""搜索词字段、页码起点、详情链接、SQLite 检索列、列表里的图片卡片。合成导出件，不访问网络。"""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from load_project import edit_config, load_collector, read_site  # noqa: E402
import 生成采集器 as g  # noqa: E402
from collector_data.runtime.paging import build_body  # noqa: E402
from collector_data.runtime.results import fill_links, fingerprint  # noqa: E402
from collector_analysis.paging import _paging_from_template, _zero_based_in_page  # noqa: E402
from collector_data.html_engine.records import extract_html_rows  # noqa: E402
from collector_data.writers.sqlite_file import sqlite_payloads  # noqa: E402

LIST_JS = """
$.ajax({url: base + '/getPage', success: function (resp) {
  for (i = 0; i < a.length; i++) {
    var fp = a[i].filePath || '';
    var fn = a[i].fileName || '';
    $("#list").append('<li><a href="third.html?href=files/' + fp + fn + '&system=' + system + '">' + a[i].title + '</a></li>');
  }
}});
"""
ROWS = [{"id": n, "title": f"公告{n}", "filePath": "html/x/", "fileName": f"f{n}.html",
         "noticeDate": f"2026-06-0{n}"} for n in range(1, 4)]
# Angular 编译产物的骨架：调接口的组件在前；后面跟一个列表字段同名、拼法不同的别的组件
NG_JS = r'''
var N=function(){function l(l){this.service=l}return l.prototype.getData=function(l){var n=this;this.service.doPost("/index/searchList",l).then(function(l){n.list=l.resultValue.rows})},l}();
function Ht(l){return e["\u0275vid"](0,[],function(l,n){l(n,1,0,l(n,2,0,"/doc/"+n.context.$implicit.doctype,n.context.$implicit.id+"_"+n.context.$implicit.menuId))},null)}
function Gt(l){return e["\u0275vid"](0,[(l()(),e["\u0275and"](16777216,null,null,1,null,Ht)),e["\u0275did"](3,802816,null,0,L.j,[e.ViewContainerRef,e.TemplateRef],{ngForOf:[0,"ngForOf"]},null)],function(l,n){l(n,3,0,n.component.list)},null)}
function jt(l){var u=l.component;return e["\u0275vid"](0,[(l()(),e["\u0275and"](16777216,null,null,1,null,Gt))],function(l,n){l(n,33,0,u.list)},null)}
var $t=e["\u0275ccf"]("app-searchlist",N,function(l){return e["\u0275vid"](0,[(l()(),e["\u0275eld"](0,0,null,null,1,"app-searchlist",[],null,null,null,jt,Lt)),e["\u0275did"](1,114688,null,0,N,[i.l],null,null)],null,null)},{},{},[]);
var A=function(){function l(l){this.service=l}return l.prototype.getData=function(l){var n=this;this.service.doPost("/index/newsList",l).then(function(l){n.list=l.resultValue.rows})},l}();
function Ot(l){return e["\u0275vid"](0,[],function(l,n){l(n,1,0,l(n,2,0,"/news",n.context.$implicit.id))},null)}
function Pt(l){return e["\u0275vid"](0,[(l()(),e["\u0275and"](16777216,null,null,1,null,Ot)),e["\u0275did"](1,802816,null,0,L.j,[e.ViewContainerRef],{ngForOf:[0,"ngForOf"]},null)],function(l,n){l(n,1,0,n.component.list)},null)}
var Qt=e["\u0275ccf"]("app-news",A,function(l){return e["\u0275vid"](0,[(l()(),e["\u0275eld"](0,0,null,null,1,"app-news",[],null,null,null,Pt,Lt)),e["\u0275did"](1,114688,null,0,A,[i.l],null,null)],null,null)},{},{},[]);
'''
NG_ROUTER = 'r["\\u0275mpd"](256,a.h,{useHash:!0},[])'


class SearchPagingLinkTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="local-search-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.count = 0

    def export(self, bodies, *, path="/api/getPage", rows=ROWS, scripts=()):
        """接口样例导出件：第一条是点开的请求。"""
        self.count += 1
        folder = self.tmp / f"round{self.count}"
        folder.mkdir()
        request = {"method": "POST", "type": "XHR", "host": "x.test", "path": path,
                   "contentType": "application/json", "bodyNames": list(bodies[0]), "paramNames": [], "headerNames": []}
        (folder / "round.json").write_text(json.dumps(
            {"url": "https://x.test/assets/list.html", "clickedRequest": request, "reproContract": 5}), encoding="utf-8")
        samples = [{"method": "POST", "path": path, "paramNames": [], "status": 200, "opened": not i,
                    "contentType": "application/json", "body": json.dumps(body, ensure_ascii=False),
                    "responseContentType": "application/json",
                    "response": json.dumps({"total": 30, "rows": rows}, ensure_ascii=False)}
                   for i, body in enumerate(bodies)]
        (folder / "round.secret.json").write_text(json.dumps({"observedSamples": samples}), encoding="utf-8")
        for index, text in enumerate(scripts, 1):
            (folder / f"{index:03d}_list.js").write_text(text, encoding="utf-8")
        return folder

    def load(self, out):
        return load_collector(out).config

    def config(self, out):
        return json.loads((out / "运行代码" / "config.json").read_text(encoding="utf-8"))

    def search_bodies(self, word):
        return ({"index": 2, "size": 20, "searchValue": "", "keyWord": word},
                {"index": "1", "size": 20, "searchValue": "", "keyWord": word})

    def test_filled_text_box_wins_over_empty_dropdown(self):
        folder = self.export(self.search_bodies("电缆"))
        info = g.analyze_round(folder)
        self.assertEqual(info["paging"]["search"], ["keyWord"])
        self.assertIn("导出时搜的是「电缆」", "\n".join(g.preflight_lines(info)))
        out = self.tmp / "out"
        g.generate(folder, out, info=info)
        self.assertEqual((self.config(out)["search"], read_site(out)["bodyTemplate"]["keyWord"]), ("电缆", ""))
        config = self.load(out)
        self.assertEqual(build_body(config, 1, 20)["keyWord"], "电缆")
        config.search = "变压器"
        body = build_body(config, 1, 20)
        self.assertEqual((body["keyWord"], body["searchValue"]), ("变压器", ""))

    def test_old_results_still_resume_after_the_word_moved(self):
        out = self.tmp / "out"
        g.generate(self.export(self.search_bodies("电缆")), out)
        config = self.load(out)
        new = fingerprint(config)
        word, config.search, config.export_search = config.search, "", ""  # 旧版项目：词在请求模板里
        config.body_template["keyWord"] = word
        self.assertEqual(fingerprint(config), new)
        config.body_template["keyWord"], config.search, config.export_search = "", "变压器", word
        self.assertNotEqual(fingerprint(config), new)

    def test_field_choice(self):
        for template, expected in (
                ({"searchValue": "", "keyWord": ""}, "keyWord"),
                ({"search": "电缆", "keyword": ""}, "search"),
                ({"key": "a1b2c3d4e5f6a7b8c9d0", "keyword": ""}, "keyword"),
                ({"searchValue": "全部", "keyWord": ""}, "keyWord"),
                ({"q": "泵"}, "q")):
            paging = _paging_from_template((), dict(template), "POST", None, None, {}).paging
            self.assertEqual(paging["search"], [expected], template)

    def test_regeneration_keeps_only_what_the_user_changed(self):
        out = self.tmp / "out"
        g.generate(self.export(self.search_bodies("电缆")), out)
        g.generate(self.export(self.search_bodies("开关")), out)
        self.assertEqual(self.config(out)["search"], "开关")  # 没改过：跟着新导出
        for mine in ("变压器", ""):
            edit_config(out, search=mine)
            g.generate(self.export(self.search_bodies("开关")), out)
            self.assertEqual(self.config(out)["search"], mine)
        old = self.config(out)  # 旧版生成的项目：search 是空串，也没有 fromExport
        old.pop("fromExport")
        (out / "运行代码" / "config.json").write_text(json.dumps(old, ensure_ascii=False), encoding="utf-8")
        g.generate(self.export(self.search_bodies("电缆")), out)
        self.assertEqual(self.config(out)["search"], "电缆")

    def test_word_that_cannot_be_sent_stops_before_touching_anything(self):
        sealed = ({"index": 2, "size": 20, "searchExp": "AES(8eoeOWKzVsJc%3D%3D)"},)
        out = self.tmp / "out"
        g.generate(self.export(sealed), out)
        result = out / "响应数据" / "result.json"
        result.parent.mkdir(exist_ok=True)
        result.write_text("old", encoding="utf-8")
        collector = load_collector(out, resume=False)
        config = collector.config
        self.assertEqual((config.search, config.paging.get("search")), ("", None))

        class Started(Exception):
            pass

        paging = config.paging
        with patch.object(collector.challenge, "open", side_effect=Started), patch("builtins.print") as said:
            with self.assertRaises(Started):  # 没填词：照常开始
                collector.run()
            config.search = "车牌识别"
            self.assertEqual(collector.run(), 2)
            self.assertIn("车牌识别", said.call_args.args[0])
            config.paging = {**paging, "search": ["searchExp"], "viaForm": True, "action": "/page"}
            self.assertEqual(collector.run(), 2)  # 表单翻页提交页面表单，也代不进去
            config.paging = {**paging, "search": ["searchExp"]}
            with self.assertRaises(Started):
                collector.run()
            config.paging, config.export_search = paging, "车牌识别"  # 就是导出时的词
            with self.assertRaises(Started):
                collector.run()
        self.assertEqual(result.read_text(encoding="utf-8"), "old")

        edit_config(out, search="车牌识别")  # 重新导出、重新生成后，代不进去的旧词不能再带过来
        g.generate(self.export(sealed), out)
        self.assertEqual(self.config(out)["search"], "")

    def test_page_script_says_pages_start_at_zero(self):
        both = ('var current_page = 1; if (pageNum != null) { current_page = Number(pageNum) + 1; }\n'
                'onPageChange: function (num) { $("#pageNum").val(num - 1); }')
        self.assertTrue(_zero_based_in_page([both], "pageNum"))
        for text in ("var currentPage = Number(pageNum) + 1;",          # 只有“下一页”
                     "pageNum = page - 1;",                             # 只有“上一页”
                     "current = pageNum + 1; pageNum = pageNum - 1;",
                     "currentPage = total + 1; $('#pageNum').val(num - 1)"):
            self.assertFalse(_zero_based_in_page([text], "pageNum"), text)

    def test_document_list_with_zero_based_script(self):
        folder = self.tmp / "gansu"
        folder.mkdir()
        request = {"method": "GET", "type": "Document", "host": "x.test", "path": "/s",
                   "paramNames": ["pageNum", "pageSize"], "headerNames": []}
        (folder / "round.json").write_text(json.dumps(
            {"url": "https://x.test/s?pageNum=2&pageSize=10", "clickedRequest": request,
             "observedRequests": [request]}), encoding="utf-8")
        (folder / "200.html").write_text(
            '<html><body><script>var pageNum = "2"; var current_page = Number(pageNum) + 1;\n'
            'pager({onPageChange: function (num) { $("#pageNum").val(num - 1); }});</script></body></html>',
            encoding="utf-8")
        info = g.analyze_round(folder)
        self.assertEqual((info["paging"]["page"], info["paging"]["zeroBased"]), (["pageNum"], True))
        self.assertIn("页码从 0 开始", "\n".join(g.preflight_lines(info)))

    def test_page_address_paging_without_captured_requests(self):
        """没认出任何请求时，页面地址自己带分页参数就当接口（以前凡是地址带 ? 的这种导出都直接报错）。"""
        folder = self.tmp / "bare"
        folder.mkdir()
        (folder / "round.json").write_text(json.dumps({"url": "https://x.test/list?page=2"}), encoding="utf-8")
        info = g.analyze_round(folder)
        self.assertEqual((info["apiFrom"], info["apiUrl"], info["paging"]["page"]),
                         ("page_url", "https://x.test/list", ["page"]))

    def test_link_from_list_script(self):
        body = {"system": "zx", "page": 2}
        folder = self.export((body,), scripts=(LIST_JS,))
        info = g.analyze_round(folder)
        expected = "https://x.test/assets/third.html?href=files/{filePath}{fileName}&system=zx"
        self.assertEqual(info["linkTemplate"], expected)
        out = self.tmp / "out"
        g.generate(folder, out, info=info)
        rows = [dict(ROWS[0]), {**ROWS[1], "url": "https://x.test/own"}, {**ROWS[2], "fileName": ""}]
        fill_links(rows, self.load(out).link_template)
        self.assertEqual(rows[0]["url"], "https://x.test/assets/third.html?href=files/html/x/f1.html&system=zx")
        self.assertEqual(rows[1]["url"], "https://x.test/own")
        self.assertNotIn("url", rows[2])

    def test_link_from_angular_row_template(self):
        rows = [{"id": n, "title": f"公告{n}", "doctype": "doc-com", "menuId": 7} for n in range(1, 4)]
        def export(scripts):
            return self.export(({"index": 2, "size": 20},), path="/index/searchList", rows=rows, scripts=scripts)
        folder = export((NG_JS, NG_ROUTER))
        info = g.analyze_round(folder)
        self.assertEqual(info["linkTemplate"], "https://x.test/assets/list.html#/doc/{doctype}/{id}_{menuId}")
        out = self.tmp / "out"
        g.generate(folder, out, info=info)
        row = dict(rows[0])
        fill_links([row], self.load(out).link_template)
        self.assertEqual(row["url"], "https://x.test/assets/list.html#/doc/doc-com/1_7")
        # 不是 # 路由就拼不出完整地址；拼接里有组件自己的变量也不猜
        self.assertEqual(g.analyze_round(export((NG_JS,)))["linkTemplate"], "")
        unknown = NG_JS.replace('n.context.$implicit.menuId', 'n.component.params.menuId')
        self.assertEqual(g.analyze_round(export((unknown, NG_ROUTER)))["linkTemplate"], "")

    def test_link_is_not_guessed(self):
        body = {"system": "zx", "page": 2}
        other = LIST_JS.replace("third.html", "other.html")
        for label, kwargs in (
                ("脚本调的是别的接口", {"scripts": (LIST_JS.replace("/getPage", "/getNews"),)}),
                ("两种拼法分不清", {"scripts": (LIST_JS, other)}),
                ("记录自带链接", {"scripts": (LIST_JS,), "rows": [{**r, "noticeUrl": f"/n/{r['id']}"} for r in ROWS]}),
                ("拼接里有不认识的变量", {"scripts": (LIST_JS.replace("+ system +", "+ siteRoot +"),)})):
            self.assertEqual(g.analyze_round(self.export((body,), **kwargs))["linkTemplate"], "", label)

    def test_sqlite_columns_accept_site_field_names(self):
        rows = [{"messageTitle": "甲", "messageTime": "2026-09-23 00:00:00"},
                {"title": "", "newsTitle": "乙", "createDate": "1792684800000", "noticeDetailUrl": "/d/1"},
                {"name": "丙", "beginTime": "2026-01-01", "updateTime": "2026-01-02", "liveUrl": "/v/1", "link": 1},
                {"subTitle": "副", "noticeDate": "2026-06-01", "createDate": "2026-05-01"}]
        cols = [tuple(cells.get(k) for k in ("title", "url", "date")) for cells, _ in sqlite_payloads(rows)]
        self.assertEqual(cols[0], ("甲", None, "2026-09-23 00:00:00"))
        self.assertEqual(cols[1][:2], ("乙", "/d/1"))
        self.assertRegex(cols[1][2], r"^2026-10-2\d \d\d:\d\d:\d\d$")
        self.assertEqual(cols[2], (None, None, None))  # name 本身就是一列，不再抄进 title
        self.assertEqual(cols[3], (None, None, "2026-06-01"))

    def test_picture_card_is_not_a_record(self):
        spec = {"container": {"tag": "div", "classes": ["item"]}, "title": {"tag": "a", "classes": ["t"]}}
        item = '<div class="item"><a class="t" href="/a/1.html">第一条政府信息公开年报</a></div>'
        card = '<div class="item"><span>信息公开年报</span><img src="a.jpg"><span>图片</span></div>'
        dated = '<div class="item"><span>关于系统维护的通知 2026-12-01</span></div>'
        self.assertEqual(len(extract_html_rows(item + card + dated, spec)), 2)
        self.assertEqual(len(extract_html_rows(card, spec)), 1)  # 整页没有正经条目时不过滤


if __name__ == "__main__":
    unittest.main()
