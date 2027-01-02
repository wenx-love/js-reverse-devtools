# -*- coding: utf-8 -*-
"""页码：点生成、点运行时，界面上填的就是实际用的；程序填进去的最大页数不写死，网站变多也抓得全。
窗口是真的，自检和采集用替身，不联网。"""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from load_project import edit_config, generate_small_project
import collector_project.generate as generate_module
import collector_ui.app as app_module
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def pages_in(project):
    """项目设置里的（起始页, 结束页, 安全上限）。"""
    values = json.loads((Path(project) / "运行代码" / "config.json").read_text("utf-8"))
    return values["startPage"], values["endPage"], values["maxPages"]


class PageRangeCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="page-range-")
        self.addCleanup(tmp.cleanup)
        self.project = generate_small_project(tmp.name)
        self.round = Path(tmp.name) / "round"
        (self.round / "seed.html").write_text("<html></html>", encoding="utf-8")


class WindowTests(PageRangeCase):
    @classmethod
    def setUpClass(cls):
        cls.root = g.create_root()   # 开一个窗口要一两秒，整组共用；换导出目录时界面会自己清掉上一个项目的状态
        cls.addClassCleanup(cls.root.destroy)
        cls.app = g.App(cls.root)
        cls.root.withdraw()

    def setUp(self):
        super().setUp()
        self.site_pages = 57     # 自检得到的最大页数，0 = 没得到
        self.tested = []         # 每次自检时项目里的页码
        self.started = []        # 每次开始采集时项目里的页码
        case = self

        class Task:
            stopping = False

            def __init__(self, script):
                case.started.append(pages_in(case.project))

            def poll(self):
                return "", 0

            def close(self):
                pass

        def prepare(round_dir, out_dir, start_page, end_page, **_):
            return {"ok": True, "generated": generate_module.prepare_project(round_dir, out_dir, start_page, end_page, lambda line: None)}

        def selftest(project, **_):
            self.tested.append(pages_in(project))
            return {"ok": True, "how": "json", "detail": "20 条", "maxPages": self.site_pages}

        fake = patch.object(app_module, "ScriptTask", Task)
        fake.start()
        self.addCleanup(fake.stop)
        self.app.text.delete("1.0", "end")
        self.app.run_prepare, self.app.run_selftest = prepare, selftest
        self.app.round_var.set(str(self.round))
        self.app.out_var.set(str(self.project))

    def wait(self, done):
        end = time.monotonic() + 20
        while not done():
            self.assertLess(time.monotonic(), end, self.log())
            self.root.update()
            time.sleep(0.01)

    def log(self):
        return self.app.text.get("1.0", "end-1c")

    def generate(self, start="1", end=""):
        """填好页码点「生成采集代码」，返回生成后项目里的页码。"""
        self.app.start_var.set(start)
        self.app.end_var.set(end)
        self.app.on_generate()
        self.wait(lambda: not self.app._gen_busy)
        self.assertTrue(self.app.view.runnable, self.log())
        return pages_in(self.project)

    def run_once(self):
        """点「运行采集」，返回脚本启动那一刻项目里的页码；没启动返回 None。"""
        before = len(self.started)
        self.app.on_run()
        self.wait(lambda: self.app._task is None)
        return self.started[-1] if len(self.started) > before else None

    def test_regenerating_uses_the_pages_on_screen(self):
        self.generate()
        self.assertEqual(self.generate("2", "3")[:2], (2, 3))
        self.assertEqual(self.tested[-1][:2], (2, 3), "自检也要从填的起始页开始")
        self.assertEqual(self.run_once()[:2], (2, 3))
        self.assertIn("起始页：2    结束页：3", self.log())

    def test_blank_end_page_replaces_an_earlier_limit(self):
        edit_config(self.project, endPage=3)
        self.site_pages = 0
        self.assertEqual(self.generate()[:2], (1, 0))
        self.assertIn("结束页已设为自动", self.log())
        self.assertEqual(self.run_once()[:2], (1, 0))

    def test_page_count_filled_in_by_the_program_stays_automatic(self):
        self.assertEqual(self.generate(), (1, 0, 200))
        self.assertEqual(self.app.end_var.get(), "57")
        self.assertEqual(self.run_once(), (1, 0, 200))
        self.assertIn("结束页：自动（现在 57 页）", self.log())
        self.site_pages = 60                       # 网站变多后再生成：框里还是上次填的 57，没动过
        self.assertEqual(self.generate(end=self.app.end_var.get())[:2], (1, 0))
        self.assertEqual(self.app.end_var.get(), "60")

    def test_typed_end_page_is_kept_unless_it_is_the_last_page(self):
        for typed, kept in (("5", 5), ("57", 0), ("99", 99)):
            with self.subTest(typed=typed):
                self.assertEqual(self.generate(end=typed)[1], kept)
                self.assertEqual(self.app.end_var.get(), typed)
                self.assertEqual(self.run_once()[1], kept)

    def test_large_site_is_not_cut_by_the_safety_cap(self):
        self.site_pages = 250
        self.assertEqual(self.generate(), (1, 0, 500))
        self.app.start_var.set("101")
        self.assertEqual(self.run_once(), (101, 0, 500), "上限只放宽，不收紧")

    def test_safety_cap_edited_by_hand_is_respected(self):
        self.generate()
        edit_config(self.project, maxPages=20)
        self.assertEqual(self.run_once(), (1, 0, 20))
        self.site_pages = 315                      # 先限定 3 页生成，再清空结束页运行：上限要跟着放够
        self.generate(end="3")
        self.app.end_var.set("")
        self.assertEqual(self.run_once(), (1, 0, 630))

    def test_page_count_of_one_site_does_not_leak_to_the_next(self):
        self.generate()
        self.app.round_var.set(str(self.round.parent))   # 换了导出目录
        self.assertEqual(self.app.end_var.get(), "")
        self.site_pages = 0
        self.assertEqual(self.generate(end="57")[1], 57)

    def test_screen_wins_over_edits_made_after_generating(self):
        self.generate(end="5")
        edit_config(self.project, startPage=7, endPage=9)
        self.assertEqual(self.run_once()[:2], (1, 5))

    def test_unchanged_pages_are_not_written_again(self):
        self.generate(end="5")
        with patch.object(generate_module, "_write_text_atomic", side_effect=PermissionError("config.json 被占用")):
            self.assertEqual(self.run_once()[:2], (1, 5))
            self.app.end_var.set("6")
            self.assertIsNone(self.run_once(), "写不进去就不能带着旧页码开跑")
        self.assertIn("页码同步失败", self.log())

    def test_bad_pages_stop_both_buttons(self):
        bad = (("0", "", "起始页格式不对"), ("x", "", "起始页格式不对"), ("1", "x", "结束页格式不对"),
               ("5", "3", "结束页 3 不能小于起始页 5"))
        self.generate()
        for start, end, words in bad:
            with self.subTest(button="运行采集", start=start, end=end):
                self.app.text.delete("1.0", "end")
                self.app.start_var.set(start)
                self.app.end_var.set(end)
                self.assertIsNone(self.run_once())
                self.assertIn(words, self.log())
        before = pages_in(self.project)
        for start, end, words in bad:
            with self.subTest(button="生成采集代码", start=start, end=end):
                self.app.text.delete("1.0", "end")
                self.app.start_var.set(start)
                self.app.end_var.set(end)
                self.app.on_generate()
                self.assertFalse(self.app._gen_busy)
                self.assertIn(words, self.log())
                self.assertEqual(pages_in(self.project), before)


class CommandLineTests(PageRangeCase):
    def test_generating_without_pages_keeps_the_projects_own(self):
        edit_config(self.project, startPage=4, endPage=9)
        with patch.object(g, "selftest_with_variants", return_value={"ok": True}), patch("builtins.print"):
            self.assertEqual(g._cli(["--gen", str(self.round), str(self.project)]), 0)
        self.assertEqual(pages_in(self.project)[:2], (4, 9))


if __name__ == "__main__":
    unittest.main()
