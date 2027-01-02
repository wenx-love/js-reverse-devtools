# -*- coding: utf-8 -*-
"""验证码通过后，采集要重新请求被拦下的那一页。合成导出件和假服务器，不访问网络。"""
import contextlib
import io
from pathlib import Path
import sys
import tempfile
import unittest

import requests

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from collector_data.runtime.captcha import Recognizer, vote  # noqa: E402
from fake_site import CASES, FakeSite, reply, titles  # noqa: E402
from load_project import generate_small_project  # noqa: E402


class CaptchaRetryTests(unittest.TestCase):
    def collect(self, case, blocked, *, solved=True, retry_error=None):
        """服务器在验证码通过前一直拦着 blocked 这一页。"""
        tmp = tempfile.TemporaryDirectory(prefix="local-captcha-")
        self.addCleanup(tmp.cleanup)
        server = {"open": False}

        def respond(page):
            if page != blocked:
                return None
            if not server["open"]:
                return reply(200, '{"status": 40001, "message": "请输入验证码"}')
            if retry_error:
                raise retry_error
            return None

        def solve(*args, **kwargs):
            server["open"] = solved
            return solved

        return FakeSite(case, respond).collect(generate_small_project(tmp.name), solve=solve,
                                               captcha={"getUrl": "/get", "checkUrl": "/check"})

    def test_blocked_page_is_requested_again(self):
        for case in CASES:
            with self.subTest(case=case):
                run = self.collect(case, blocked=2)
                self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 2, 2, 3], titles(1, 2, 3)))
                self.assertFalse(run.report["captcha"])   # 已经过了，后面再失败不能怪验证码

    def test_first_form_page_is_submitted_again(self):
        # 表单提交被拦时先退到 XHR 提交，也被拦；通过后重新提交表单，才拿得到带翻页表单的结果页
        run = self.collect("页面表单翻页", blocked=1)
        self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 1, 1, 2, 3], titles(1, 2, 3)))

    def test_unsolved_captcha_is_not_retried(self):
        for case in CASES:
            with self.subTest(case=case):
                run = self.collect(case, blocked=2, solved=False)
                self.assertEqual((run.asked, run.titles), ([1, 2], titles(1)))

    def test_captcha_asked_with_a_server_error_status(self):
        # 信用中国用 HTTP 500 回「请刷新后重试」来要验证码：马上去过，不当成服务器出错等几秒再要
        for case in CASES:
            with self.subTest(case=case):
                with tempfile.TemporaryDirectory(prefix="local-captcha-") as tmp:
                    solved = []
                    site = FakeSite(case, lambda page: None if page != 2 or solved else
                                    reply(500, '{"status":40001,"message":"请刷新后重试！","data":null}'))
                    run = site.collect(generate_small_project(tmp), solve=lambda *a, **k: solved.append(1) or True,
                                       captcha={"getUrl": "/get", "checkUrl": "/check"})
                    self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 2, 2, 3], titles(1, 2, 3)), run.log)
                    self.assertFalse([w for w in site.waits if w >= 3], site.waits)

    def run_page_two(self, *answers):
        """第 2 页依次返回 answers，之后正常；项目配了验证码。返回（结果, 识别了几次验证码, 各等几秒）。"""
        left, solved = list(answers), []
        with tempfile.TemporaryDirectory(prefix="local-captcha-") as tmp:
            site = FakeSite("页码在请求体里", lambda page: reply(*left.pop(0)) if page == 2 and left else None)
            run = site.collect(generate_small_project(tmp), solve=lambda *a, **k: solved.append(1) or True,
                               captcha={"getUrl": "/get", "checkUrl": "/check"})
        return run, len(solved), [w for w in site.waits if w >= 3]

    def test_busy_server_that_says_refresh_is_waited_out(self):
        # 服务器忙的时候也说「请刷新后重试」：先等，不去过验证码
        busy = (503, '{"code":503,"message":"系统繁忙，请刷新后重试"}')
        run, solved, waits = self.run_page_two(busy, busy)
        self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 2, 2, 2, 3], titles(1, 2, 3)), run.log)
        self.assertEqual((solved, waits), (0, [3, 10]))

    def test_server_error_after_the_captcha_is_waited_out(self):
        asks, busy = (500, '{"status":40001,"message":"请刷新后重试！"}'), (502, "Bad Gateway")
        for second in (busy, asks):   # 刚过验证码，服务器那边还没认下来，也等一等
            with self.subTest(second=second):
                run, solved, waits = self.run_page_two(asks, second)
                self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 2, 2, 2, 3], titles(1, 2, 3)), run.log)
                self.assertEqual((solved, waits), (1, [3]))

    def test_captcha_that_expires_later_is_solved_again_at_once(self):
        # 信用中国的验证码五分钟过期，抓得久了后面的页还会再要
        asks, solved = [2, 3], []
        with tempfile.TemporaryDirectory(prefix="local-captcha-") as tmp:
            site = FakeSite("页码在请求体里", lambda page: reply(500, '{"status":40001,"message":"请刷新后重试！"}')
                            if page in asks and not asks.remove(page) else None)
            run = site.collect(generate_small_project(tmp), solve=lambda *a, **k: solved.append(1) or True,
                               captcha={"getUrl": "/get", "checkUrl": "/check"})
        self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 2, 2, 3, 3], titles(1, 2, 3)), run.log)
        self.assertEqual((len(solved), [w for w in site.waits if w >= 3]), (2, []))

    def test_same_answer_is_a_server_error_when_there_is_no_captcha(self):
        with tempfile.TemporaryDirectory(prefix="local-captcha-") as tmp:
            left = [1]
            site = FakeSite("页码在请求体里", lambda page: reply(500, '{"message":"系统繁忙，请刷新后重试"}')
                            if page == 2 and left and left.pop() else None)
            run = site.collect(generate_small_project(tmp))
            self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 2, 2, 3], titles(1, 2, 3)), run.log)

    def test_failed_retry_stops_with_its_own_reason(self):
        for case in CASES:
            with self.subTest(case=case):
                run = self.collect(case, blocked=2, retry_error=requests.exceptions.ReadTimeout("slow"))
                self.assertEqual((run.rc, run.asked, run.titles, run.report["reason"]),
                                 (4, [1, 2, 2], titles(1), "network"))


class RecognizerTests(unittest.TestCase):
    def test_full_width_digits_count_as_the_same_answer(self):
        # RapidOCR 把 4827 认成全角的：要和别的引擎算同一个答案，提交出去的也得是半角
        recognizer = Recognizer(None)
        recognizer._dddd = lambda image, model: ("4827", 0.4) if model == "old" else ("48Z7", 0.3) if model == "beta" else ("", 0.0)
        recognizer._rapidocr = lambda image: iter([("４８２７", 0.9, "RapidOCR", 0.8)])
        with contextlib.redirect_stdout(io.StringIO()):
            found = recognizer.candidates(b"")
        self.assertEqual([text for text, *_ in found], ["4827", "48Z7", "4827"])
        self.assertEqual(vote(found), "4827")


if __name__ == "__main__":
    unittest.main()
