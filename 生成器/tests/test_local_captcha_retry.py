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
                self.assertTrue(run.report["captcha"])

    def test_first_form_page_is_submitted_again(self):
        # 表单提交被拦时先退到 XHR 提交，也被拦；通过后重新提交表单，才拿得到带翻页表单的结果页
        run = self.collect("页面表单翻页", blocked=1)
        self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 1, 1, 2, 3], titles(1, 2, 3)))

    def test_unsolved_captcha_is_not_retried(self):
        for case in CASES:
            with self.subTest(case=case):
                run = self.collect(case, blocked=2, solved=False)
                self.assertEqual((run.asked, run.titles), ([1, 2], titles(1)))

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
