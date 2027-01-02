# -*- coding: utf-8 -*-
"""被网站防火墙拦下时：说清楚原因，该等的等，等也没用的不去反复撞。假服务器，不访问网络。"""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import patch
import urllib.parse

import requests

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from collector_data.runtime.errors import CollectError  # noqa: E402
from collector_data.runtime.fetch import is_waf_block  # noqa: E402
from collector_data.runtime.responses import block_notice, error_words  # noqa: E402
from fake_site import firewall_page, reply, titles  # noqa: E402
from load_project import edit_config, generate_small_project, load_collector, Reply, saved  # noqa: E402
import 生成采集器 as g  # noqa: E402

PAC = "创宇盾提示您：当前访问已被云防御精准访问控制拦截。"
CAPTCHA = {"getUrl": "https://x.test/verify/get", "checkUrl": "https://x.test/verify/check", "field": "verifyInput",
           "okField": "code", "okValue": 0, "cookieName": "vcode", "hmId": "abc", "yfxId": "10019513"}


def behind_jiasule(body, status=403):
    response = Reply(body, status)
    response.headers["X-Via-JSL"] = "0a1b2c3,-"   # 加速乐后面的站，正常响应也带它
    return response


class NoticeTests(unittest.TestCase):
    def test_reason_comes_from_the_script_data(self):
        self.assertEqual(block_notice(firewall_page()), ("pac", PAC))
        self.assertEqual(block_notice(firewall_page("frequency_high", "您的请求过于频繁")), ("frequency_high", "您的请求过于频繁"))
        self.assertEqual(block_notice(firewall_page("", "")), ("", "疑似黑客攻击"))   # 数据里留空，页面用自带的那句

    def test_other_pages_give_their_visible_words(self):
        page = "<html><head><title>403 Forbidden</title><style>h1{color:red}</style></head><body><!-- 内部 --><h1>拒绝&amp;访问</h1><script>var a=1</script></body></html>"
        self.assertEqual(block_notice(page), ("", "403 Forbidden 拒绝&访问"))
        self.assertEqual(block_notice('<html>"error_403": "坏\\x转义"</html>')[0], "")

    def test_error_words_leave_other_answers_alone(self):
        self.assertEqual(error_words('{"status":500,"message":"<b>boom</b>"}'), '{"status":500,"message":"<b>boom</b>"}')
        self.assertEqual(error_words("没有权限"), "没有权限")
        blank = "<html><script>$_ts={}</script></html>"   # 挑战页上没有字，照原样给，看得出是什么页
        self.assertEqual(error_words(blank), blank)

    def test_denied_or_captcha_from_the_api_itself_is_not_a_block(self):
        for words in ("没有权限", "请先登录", "Access Denied"):
            for body in (json.dumps({"code": 403, "message": words}, ensure_ascii=False), json.dumps({"code": 403, "message": words})):
                self.assertFalse(is_waf_block(behind_jiasule(body)), body)
                self.assertTrue(is_waf_block(behind_jiasule(body), allowed=True), body)   # 前几页都给了，不会是没有权限
        for body in ('{"code":403,"msg":"请输入验证码"}', '{"status":40001,"message":"请刷新后重试！"}'):
            self.assertFalse(is_waf_block(behind_jiasule(body), allowed=True), body)
        for body in ("<html><body>blocked</body></html>", "", "403", '"forbidden"'):
            self.assertTrue(is_waf_block(behind_jiasule(body)), body)
        self.assertTrue(is_waf_block(Reply(firewall_page(), 403)))
        self.assertTrue(is_waf_block(behind_jiasule('{"code":1}', 429)))

    def test_any_other_refusal_counts_as_a_block(self):
        # 嫌太快的说法列不全，不去猜
        for words in ("访问频率过高", "请求次数过多，请等待", "系统繁忙", "当前访问人数过多", "操作过于频繁", "IP 访问受限", "Request limit exceeded", ""):
            body = json.dumps({"code": 403, "msg": words}, ensure_ascii=False)
            self.assertTrue(is_waf_block(behind_jiasule(body)), body)
            self.assertFalse(is_waf_block(Reply(body, 403)), body)   # 不在加速乐后面的，一直不算

    def test_page_full_of_unclosed_tags_is_read_quickly(self):
        for mark in ("<script src=a ", "<!-- a ", "< "):
            started = time.perf_counter()
            error_words("<html>开头" + mark * 20000 + "x" * 100_000)
            self.assertLess(time.perf_counter() - started, 1, mark)

    def test_blocked_captcha_image_and_challenge_page_give_the_reason_too(self):
        with tempfile.TemporaryDirectory(prefix="local-firewall-") as tmp:
            collector = load_collector(generate_small_project(tmp), captcha=CAPTCHA, has_ruishu=True)
            collector.network.get = lambda *args, **options: reply(403, firewall_page(), "text/html")
            log = io.StringIO()
            with contextlib.redirect_stdout(log):
                self.assertIsNone(collector.captcha._image(None, CAPTCHA))
            self.assertEqual(log.getvalue().strip(), "取验证码图片失败：HTTP 403 " + PAC)
            with self.assertRaisesRegex(CollectError, PAC):
                collector.challenge.first_page()


class RetryTests(unittest.TestCase):
    def collect(self, block):
        """block(第几次请求, 页码) 返回拦截页的类型或整个响应，不拦返回空。返回（退出码, 依次请求的页, 各等几秒, 存下几条, 采集器, 日志）。"""
        with tempfile.TemporaryDirectory(prefix="local-firewall-") as tmp:
            collector = load_collector(generate_small_project(tmp), page_size=3, page_delay=0)
            asked, waits, log = [], [], io.StringIO()

            def fetch_once(session, ctx, body, *args):
                page = json.loads(body)["pageNo"] if isinstance(body, str) else body["pageNo"]
                asked.append(page)
                kind = block(len(asked), page)
                if kind:
                    return Reply(firewall_page(kind), 403) if isinstance(kind, str) else kind
                return reply(200, json.dumps({"total": 9, "rows": [{"id": f"{page}{i}", "title": t} for i, t in enumerate(titles(page))]}))

            @contextlib.contextmanager
            def opened():
                yield types.SimpleNamespace(session=object(), ctx=None, href="https://x.test/list.html", html="", failed_scripts=[])

            collector.fetcher.fetch_once, collector.challenge.open = fetch_once, opened
            with contextlib.redirect_stdout(log), patch("time.sleep", waits.append):
                code = collector.run()
            rows = len(saved(collector).get("rows") or [])
        return code, asked, [w for w in waits if w >= 3], rows, collector, log.getvalue()

    def test_refused_before_any_page_is_not_hammered(self):
        code, asked, waits, rows, collector, log = self.collect(lambda n, page: "pac")
        self.assertEqual((code, asked, waits, rows), (4, [1], [], 0), log)
        self.assertEqual((collector.report["httpStatus"], collector.report["refused"]), (403, True))
        self.assertIn(PAC, log)
        self.assertIn("先停半小时以上", log)
        self.assertNotIn("background", log)

    def test_blocked_halfway_waits_slows_down_and_goes_on(self):
        code, asked, waits, rows, collector, log = self.collect(lambda n, page: "pac" if n in (3, 4) else "")
        self.assertEqual((code, asked, waits, rows), (0, [1, 2, 3, 3, 3], [8, 16], 9), log)
        self.assertGreater(collector.fetcher.pacer.delay, 0)

    def test_blocked_halfway_for_good_keeps_the_saved_pages(self):
        code, asked, waits, rows, collector, log = self.collect(lambda n, page: "pac" if page == 2 else "")
        self.assertEqual((code, asked, waits, rows), (4, [1, 2, 2, 2, 2], [8, 16, 30], 3), log)
        self.assertNotIn("refused", collector.report)
        self.assertIn(PAC, log)

    def test_api_refusing_halfway_is_waited_out(self):
        for words in ("当前访问人数过多", "没有权限"):
            busy = behind_jiasule(json.dumps({"code": 403, "msg": words}, ensure_ascii=False))
            with self.subTest(words=words):
                code, asked, waits, rows, _collector, log = self.collect(lambda n, page: busy if n in (3, 4) else "")
                self.assertEqual((code, asked, waits, rows), (0, [1, 2, 3, 3, 3], [8, 16], 9), log)

    def test_api_denying_the_first_page_stops_at_once(self):
        code, asked, waits, rows, collector, log = self.collect(lambda n, page: behind_jiasule('{"code":403,"msg":"没有权限"}'))
        self.assertEqual((code, asked, waits, rows), (4, [1], [], 0), log)
        self.assertNotIn("refused", collector.report)

    def test_limit_that_turns_into_a_refusal_stops_the_waiting(self):
        code, asked, waits, rows, collector, log = self.collect(lambda n, page: "frequency_high" if n == 1 else "pac")
        self.assertEqual((code, asked, waits, rows), (4, [1, 1], [8], 0), log)
        self.assertTrue(collector.report["refused"])
        self.assertNotIn("pageDelayMax", log)   # 不给两种相反的建议

    def test_too_frequent_is_waited_out_even_on_the_first_page(self):
        code, asked, waits, rows, _collector, log = self.collect(lambda n, page: "frequency_high" if n == 1 else "")
        self.assertEqual((code, asked, waits, rows), (0, [1, 1, 2, 3], [8], 9), log)


class SelftestTipTests(unittest.TestCase):
    """2027-01-02 信用中国：验证码过了，接口却被防火墙拦下。"""

    def selftest(self, after):
        """接口先要验证码，过了以后返回 after()。返回（自检结果, 依次发了什么, 发给取图地址的 Cookie）。"""
        sent, cookies = [], []

        class DdddOcr:
            def __init__(self, **options): pass
            def classification(self, *args, **options): return {"text": "xkse", "confidence": 1.0}

        def request(session, method, url, **kwargs):
            path = urllib.parse.urlsplit(url).path
            if path == "/verify/get":
                cookies.append({c.name: c.value for c in session.cookies})
                image = reply(200, "")
                image._content, image.headers["Content-Type"] = b"\x89PNG", "image/png"
                return image
            if path == "/verify/check":
                sent.append("提交验证码")
                return reply(200, '{"msg": "验证成功", "code": 0}')
            if path != "/api/list":
                return reply(200, "<html><body>列表页</body></html>", "text/html")
            sent.append("接口")
            return after() if "提交验证码" in sent else reply(500, '{"status": 40001, "message": "请刷新后重试！"}')

        with tempfile.TemporaryDirectory(prefix="local-firewall-") as tmp:
            project = generate_small_project(tmp)
            edit_config(project, captcha=CAPTCHA)
            with (patch.object(requests.Session, "request", request), patch("time.sleep"),
                  patch.dict(sys.modules, {"ddddocr": types.SimpleNamespace(DdddOcr=DdddOcr), "rapidocr_onnxruntime": None})):
                return g.selftest_with_variants(project), sent, cookies

    def test_block_after_the_captcha_is_not_blamed_on_the_captcha(self):
        st, sent, _cookies = self.selftest(lambda: reply(403, firewall_page(), "text/html"))
        self.assertEqual((st["ok"], st["httpStatus"], st.get("captcha"), sent), (False, 403, None, ["接口", "提交验证码", "接口"]), st)
        self.assertEqual(st["detail"], "验证码通过，重新请求这一页；接口状态码： 403；" + PAC.rstrip("。"))
        self.assertIn("精准访问控制", g.selftest_failure_tip(st))

    def test_other_failures_after_the_captcha_are_not_blamed_on_it_either(self):
        for status, body in ((404, '{"msg":"not found"}'), (500, '{"status":500,"message":"系统错误"}'), (502, "<html><body>Bad Gateway</body></html>")):
            with self.subTest(status=status):
                st, _sent, _cookies = self.selftest(lambda: reply(status, body))
                self.assertEqual((st["ok"], st["httpStatus"], st.get("captcha")), (False, status, None), st)
                self.assertNotIn("验证码", g.selftest_failure_tip(st))

    def test_captcha_asked_again_is_still_the_captcha(self):
        st, sent, _cookies = self.selftest(lambda: reply(500, '{"status": 40001, "message": "请刷新后重试！"}'))
        self.assertEqual((st["ok"], st["captcha"]), (False, True), st)
        self.assertIn("可能需要图形验证码", st["detail"])
        self.assertIn("图形验证码", g.selftest_failure_tip(st))

    def test_statistics_cookie_is_escaped_like_the_page_script_does(self):
        _st, _sent, cookies = self.selftest(lambda: reply(403, firewall_page(), "text/html"))
        value = cookies[-1]["_yfx_session_10019513"]   # 第一次只是预请求，还没补 Cookie
        self.assertEqual(len(value), 329)   # 真实 Edge 里量到的长度
        self.assertNotRegex(value, r'["{},:]')
        visit = json.loads(urllib.parse.unquote(value))
        self.assertTrue(visit["_yfx_cookie"].startswith(time.strftime("%Y%m%d")))
        self.assertRegex(visit["_yfx_cookie"], r"^\d{32}$")


if __name__ == "__main__":
    unittest.main()
