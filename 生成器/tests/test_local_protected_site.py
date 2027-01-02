# -*- coding: utf-8 -*-
"""端到端：生成的项目在离线假瑞数站上独立跑完。过挑战、改写请求、加解密都由真的 iv8 执行，不访问网络。

跑的是项目自己带的那份运行库（run_script 用单独的模块空间载入），不是仓库里的。"""
import contextlib
import io
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
import requests  # noqa: E402

from collector_data.runtime import browser  # noqa: E402
from load_project import edit_config, load_collector  # noqa: E402
from protected_site import answer, API, HOST, json_api, PAGE, ProtectedSite, rows, site_info  # noqa: E402
import 生成采集器 as g  # noqa: E402

LIBRARY = "collector_lib"


def run_script(project):
    """像双击运行那样执行项目的入口脚本，返回（退出码, 日志）。"""
    def forget():
        for name in [n for n in sys.modules if n.split(".")[0] == LIBRARY]:
            del sys.modules[name]

    code_dir, path, log = project / "运行代码", list(sys.path), io.StringIO()
    forget()
    sys.path[:] = [str(code_dir), *(p for p in path if Path(p) != ROOT)]   # 看不到仓库，才证明项目能独立跑
    try:
        with contextlib.redirect_stdout(log):
            runpy.run_path(str(code_dir / "翻页获取数据.py"), run_name="__main__")
    except SystemExit as exc:
        return exc.code, log.getvalue()
    finally:
        sys.path[:] = path
        forget()
    raise AssertionError("入口脚本没有返回退出码")


class ProtectedSiteTests(unittest.TestCase):
    def project(self, config=None, **info):
        tmp = tempfile.TemporaryDirectory(prefix="local-protected-")
        self.addCleanup(tmp.cleanup)
        out = Path(tmp.name) / "proj"
        (Path(tmp.name) / "round").mkdir()
        g.generate(Path(tmp.name) / "round", out, info=site_info(**info))
        if config:
            edit_config(out, **config)
        return out

    def collect(self, site, project):
        with site.online():
            code, log = run_script(project)
        path = project / "响应数据" / "result.json"
        return code, log, json.loads(path.read_text("utf-8")) if path.is_file() else {}

    def assert_all_rows(self, outcome, pages=3):
        code, log, result = outcome
        self.assertEqual((code, [r["id"] for r in result.get("rows", [])]), (0, [r["id"] for n in range(1, pages + 1) for r in rows(n)]), log)
        self.assertEqual(result["runStatus"], "source_end")

    def test_challenge_then_rewritten_requests(self):
        for kind in ("json", "form", "multipart"):
            with self.subTest(kind=kind):
                site = ProtectedSite(json_api())
                self.assert_all_rows(self.collect(site, self.project(bodyKind=kind)))
                self.assertEqual(site.rounds, 1)
                calls = [r for r in site.requests if r["url"].startswith(API)]
                self.assertEqual(len(calls), 3)
                for number, call in enumerate(calls, 1):
                    self.assertIn(f"MmEw=token1.{number}", call["url"])        # 页面脚本现加的动态参数
                    self.assertIn("TestO=seed1", call["headers"]["Cookie"])    # 服务器发的 HttpOnly 种子没丢
                    self.assertIn("TestP=pair1", call["headers"]["Cookie"])    # 等到了最终值，不是过渡值
        get = ProtectedSite(json_api())
        self.assert_all_rows(self.collect(get, self.project(httpMethod="GET")))

    def test_second_page_request_looks_like_a_browser_reload(self):
        site = ProtectedSite(json_api())
        self.collect(site, self.project())
        first, second = [r for r in site.requests if r["url"] == PAGE]
        self.assertNotIn("Referer", first["headers"])
        self.assertEqual((second["headers"]["Referer"], second["headers"]["Sec-Fetch-Mode"]), (PAGE, "navigate"))

    def test_api_on_another_subdomain_is_called_the_way_a_browser_does(self):
        # 信用中国：www 的页面请求 public 的接口。来源只报域名，不带 X-Requested-With，GET 没有 Content-Type
        sent = {}

        def api(request):
            sent[request.method] = {k.lower(): v for k, v in request.headers.items()}
            return answer(request, body={"total": 3, "rows": rows(1)})

        for method in ("GET", "POST"):
            with self.subTest(method=method):
                project = self.project(apiUrl="https://data.rs.test/api/list", httpMethod=method)
                code, log, result = self.collect(ProtectedSite(None, routes={"/api/list": api}), project)
                self.assertEqual((code, len(result.get("rows") or [])), (0, 3), log)
                headers = sent[method]
                self.assertEqual((headers["sec-fetch-site"], headers["referer"], headers["origin"]),
                                 ("same-site", HOST + "/", HOST))
                self.assertIn('"Google Chrome";v="143"', headers["sec-ch-ua"])
                self.assertNotIn("x-requested-with", headers)
                self.assertEqual(headers.get("content-type"), None if method == "GET" else "application/json")

    def test_result_page_on_another_host_calls_its_own_host(self):
        # 来源要看请求是从哪个页面发的，不是看 pageUrl
        collector, page = load_collector(self.project()), "https://search.rs.test/result.html"
        with browser.new_context(collector.config, page) as ctx:
            browser.open_page(ctx, "<html><body></body></html>", [], page)
            sent = {url: collector.fetcher.captured_headers(requests.Session(), collector.xhr.capture(
                ctx, {"pageNo": 2}, api_url=url, api_match="/api/page")) for url in ("/api/page", "https://data.rs.test/api/page")}
        own, other = ({k.lower(): v for k, v in headers.items()} for headers in sent.values())
        self.assertEqual((own["sec-fetch-site"], own.get("x-requested-with")), ("same-origin", "XMLHttpRequest"))
        self.assertEqual((other["sec-fetch-site"], other.get("x-requested-with"), other["origin"], other["referer"]),
                         ("same-site", None, "https://search.rs.test", "https://search.rs.test/"))

    def test_which_address_counts_as_the_same_place(self):
        parts = load_collector(self.project())
        for url, site in (("/api", "same-origin"), ("https://rs.test:443/api", "same-origin"), ("https://rs.test:8443/api", "same-site"),
                          ("https://data.rs.test/api", "same-site"), ("http://rs.test/api", "cross-site"), ("https://rs.example/api", "cross-site")):
            self.assertEqual(parts.network.fetch_site(url), site, url)
        self.assertIn("sec-ch-ua", parts.fetcher.api_headers(url="https://data.rs.test/api"))
        self.assertNotIn("sec-ch-ua", parts.fetcher.api_headers(url="http://data.rs.test/api"))   # Chromium 只给 https 带
        parts.config.user_agent = "Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0"
        self.assertNotIn("sec-ch-ua", parts.fetcher.api_headers(url="https://data.rs.test/api"))

    def test_headers_for_an_api_on_the_page_host(self):
        # 大多数站都是这种，已经跑通的不能变
        site = ProtectedSite(json_api())
        self.collect(site, self.project())
        headers = {k.lower(): v for k, v in next(r for r in site.requests if "/api/list" in r["url"])["headers"].items()}
        self.assertEqual({k: headers.get(k) for k in ("sec-fetch-site", "referer", "x-requested-with", "content-type", "sec-ch-ua")},
                         {"sec-fetch-site": "same-origin", "referer": PAGE, "x-requested-with": "XMLHttpRequest",
                          "content-type": "application/json", "sec-ch-ua": None})

    def test_encrypted_request_and_response(self):
        site = ProtectedSite(json_api(), wrapped=True)
        self.assert_all_rows(self.collect(site, self.project(wrappedXhr=True)))
        call = next(r for r in site.requests if r["url"].startswith(API))
        self.assertTrue(call["body"].startswith("1xMn=0"), call["body"][:20])   # 发出去的是页面脚本加密后的正文

    def test_expired_session_passes_the_challenge_again(self):
        """会话中途失效：关掉旧的页面环境、重新过挑战，从同一页接着抓，不丢不重。"""
        for name, info in (("普通", {}), ("加密信封", {"wrappedXhr": True})):
            with self.subTest(name):
                site = ProtectedSite(json_api(5), expire_after=2, wrapped=bool(info))
                outcome = self.collect(site, self.project(**info))
                self.assert_all_rows(outcome, pages=5)
                self.assertEqual(site.rounds, 3)
                self.assertEqual(outcome[1].count("会话失效，重新过挑战"), 2)

    def test_page_signature_function(self):
        scripts = {"/app.js": "function getSign(p){ p.timestamp = 1700000000123; return p; }"
                              "function jsonMD5ToStr(p){ return 'S' + p.pageNo; }"}
        site = ProtectedSite(json_api(), scripts=scripts)
        project = self.project(signMode=True, extraHeaders={"sign": "导出时的旧值", "Authorization": "Bearer x"})
        self.assert_all_rows(self.collect(site, project))
        sent = [(r["headers"]["sign"], r["headers"]["timestamp"], r["headers"]["Authorization"])
                for r in site.requests if r["url"].startswith(API)]
        self.assertEqual(sent, [(f"S{n}", "1700000000123", "Bearer x") for n in (1, 2, 3)])

    def test_exported_cookies_do_not_replace_fresh_ones(self):
        site = ProtectedSite(json_api())
        project = self.project(extraCookies={"SSO": "login", "TestO": "旧", "TestP": "旧"})
        self.assert_all_rows(self.collect(site, project))
        cookie = [r for r in site.requests if r["url"].startswith(API)][-1]["headers"]["Cookie"]
        self.assertIn("SSO=login", cookie)
        self.assertNotIn("旧", cookie)

    def test_array_body_without_a_page_context(self):
        seen = []

        def api(request, params):
            seen.append(params)
            return {"total": 9, "rows": rows(int(params[0]["pageNo"]))}

        project = self.project(hasRuishu=False, bodyTemplate=[{"pageNo": 1, "pageSize": 3}],
                               paging={"page": [0, "pageNo"], "size": [0, "pageSize"], "mode": "index"})
        self.assert_all_rows(self.collect(ProtectedSite(api, protected=False), project))
        self.assertEqual(seen, [[{"pageNo": n, "pageSize": 3}] for n in (1, 2, 3)])

    def test_scripts_that_failed_are_named_when_nothing_is_captured(self):
        broken = {"/app.js": "XMLHttpRequest.prototype.send = function () {}; missingLibrary.start();"}
        code, log, _ = self.collect(ProtectedSite(json_api(), scripts=broken), self.project())
        self.assertEqual(code, 4)
        self.assertIn("app.js（ReferenceError: missingLibrary is not defined", log)

    def test_form_paging_reopens_the_result_page_after_expiry(self):
        item = '<li><a href="/news/%d%d.html">第 %d 页第 %d 条公告标题</a><span>2026-09-0%d</span></li>'

        def result_page(number):
            listed = "".join(item % (number, i, number, i, i) for i in (1, 2, 3))
            return (f"<html><body><form action='/query' method='post'><input name='pageNo' value='{number}'>"
                    f"<input type='hidden' name='tk' value='tk{number}'></form><ul>{listed}</ul><p>共 9 条</p></body></html>")

        for busy in (0, 1):   # 重新提交表单时服务器正好出一次错，也要接得上
            with self.subTest(busy=busy):
                site = ProtectedSite(None, expire_after=2, page="<html><body><form action='/search' method='post'>"
                                                                "<input name='kw' value=''></form></body></html>")
                errors = [503] * busy

                def api(request, params):
                    search = "/search" in request.url
                    if search and site.rounds == 2 and errors:
                        site.served -= 1
                        return answer(request, errors.pop(), "busy", "text/html")
                    return site.with_scripts(result_page(1 if search else int(params["pageNo"])))

                site.api = api
                project = self.project(bodyKind="form", apiUrl=HOST + "/search", apiMatch="/search", bodyTemplate={"kw": "词"},
                                       pageSize=3, paging={"viaForm": True, "action": "/query", "page": ["pageNo"], "mode": "index",
                                                           "size": None, "search": None, "formFields": {"pageNo": "1"}})
                code, log, result = self.collect(site, project)
                self.assertEqual((code, len(result["rows"]), site.rounds), (0, 9, 2), log)
                self.assertEqual([r["title"][2] for r in result["rows"]], list("111222333"))

    def test_jiasule_page_is_solved_first(self):
        def page(request):
            if "__jsl_clearance=ok" in (request.headers.get("Cookie") or ""):
                return answer(request, 200, "<html><body>页面</body></html>", "text/html; charset=utf-8")
            return answer(request, 521, "<html><script>document.cookie='__jsl_clearance=ok; path=/';</script></html>",
                          "text/html", headers={"X-Via-JSL": "1"}, cookies=["__jsluid_s=u; path=/"])

        site = ProtectedSite(json_api(), protected=False, routes={"/list.html": page})
        self.assert_all_rows(self.collect(site, self.project(hasRuishu=False, extraCookies={"__jsl_clearance": "旧"})))

    def test_selftest_runs_the_projects_own_library(self):
        site = ProtectedSite(json_api())
        with site.online():
            st = g.selftest_with_variants(self.project())
        self.assertEqual((st["ok"], st["maxPages"], st["httpStatus"], site.rounds), (True, 3, 200, 1), st)
        self.assertFalse([name for name in sys.modules if name.split(".")[0] == LIBRARY])


if __name__ == "__main__":
    unittest.main()
