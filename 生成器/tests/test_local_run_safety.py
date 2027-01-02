# -*- coding: utf-8 -*-
"""采集途中出状况时不丢数据、不抓错：旧结果先备份，记录列表认定后不换，会话失效重新过挑战，服务器出错等一等再要。
合成导出件和假服务器，不访问网络。"""
import json
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from load_project import edit_config, generate_small_project, read_site  # noqa: E402
from collector_analysis.analyze import analyze_round  # noqa: E402
from collector_analysis.preflight import preflight_lines  # noqa: E402
from collector_data.writers.history import HISTORY_NAME, keep_previous  # noqa: E402
from collector_data.writers.json_file import save_json_result  # noqa: E402
from fake_site import CASES, FakeSite, reply, titles  # noqa: E402

BODY = "页码在请求体里"
CHALLENGE = "<html><script r='m'>$_ts={};</script></html>"


class SafetyCase(unittest.TestCase):
    def project(self, **options):
        tmp = tempfile.TemporaryDirectory(prefix="local-safety-")
        self.addCleanup(tmp.cleanup)
        return generate_small_project(tmp.name, **options)

    def once(self, page, answer):
        """respond：第一次要 page 这一页时给 answer，之后放行。"""
        pending = [page]
        return lambda asked: answer() if asked in pending and not pending.remove(asked) else None


class OldResultTests(SafetyCase):
    NAMES = ("result.json", "result.jsonl", "result.csv", "result.db")

    def history(self, run):
        root = run.folder / HISTORY_NAME
        return sorted(root.iterdir()) if root.is_dir() else []

    def test_failed_rerun_keeps_the_finished_result(self):
        project = self.project()
        first = FakeSite(BODY).collect(project)
        self.assertEqual((first.rc, first.titles, self.history(first)), (0, titles(1, 2, 3), []))
        before = {name: (first.folder / name).read_bytes() for name in self.NAMES}

        again = FakeSite(BODY, lambda page: reply(404, "gone") if page == 2 else None).collect(project)
        self.assertEqual((again.rc, again.titles), (4, titles(1)))
        backup, = self.history(again)
        self.assertEqual({p.name: p.read_bytes() for p in backup.iterdir()}, before)
        self.assertIn(str(backup), again.log)

        resumed = FakeSite(BODY).collect(project)   # 接着抓，不算从头来，不再备份
        self.assertEqual((resumed.rc, resumed.asked, resumed.titles), (0, [2, 3], titles(1, 2, 3)))
        self.assertEqual(self.history(resumed), [backup])

    def test_nothing_is_copied_until_something_would_be_replaced(self):
        project = self.project()
        first = FakeSite(BODY).collect(project)
        before = (first.folder / "result.json").read_bytes()
        again = FakeSite(BODY, lambda page: reply(404, "gone")).collect(project, resume=False)
        self.assertEqual((again.rc, self.history(again)), (4, []))
        self.assertEqual((again.folder / "result.json").read_bytes(), before)

    def test_backup_also_covers_runs_told_not_to_resume(self):
        project = self.project()
        FakeSite(BODY).collect(project)
        again = FakeSite(BODY).collect(project, resume=False)
        self.assertEqual((again.rc, len(self.history(again))), (0, 1))

    def test_run_stops_when_the_old_result_cannot_be_copied(self):
        project = self.project()
        first = FakeSite(BODY).collect(project)
        before = {name: (first.folder / name).read_bytes() for name in self.NAMES}
        with patch("shutil.copy2", side_effect=PermissionError("磁盘只读")):
            again = FakeSite(BODY).collect(project)
        self.assertEqual((again.rc, again.asked, self.history(again)), (6, [1], []))
        self.assertEqual({name: (again.folder / name).read_bytes() for name in self.NAMES}, before)
        self.assertTrue(again.report["writeErrors"])

    def refuse(self, method, name, times):
        """别的程序开着文件：头 times 次改名或替换被 Windows 拒绝。"""
        real, left = getattr(Path, method), [1] * times

        def held(path, target):
            if name(Path(target)) and left:
                left.pop()
                raise PermissionError(13, "另一个程序正在使用此文件")
            return real(path, target)

        return patch.object(Path, method, held)

    def test_scanner_opening_the_fresh_copy_does_not_stop_the_run(self):
        for times in (3, 99):   # 99：一直改不了名。内容已经复制完整，就留着临时的名字
            with self.subTest(times=times):
                project = self.project()
                before = (FakeSite(BODY).collect(project).folder / "result.json").read_bytes()
                with self.refuse("rename", lambda target: target.parent.name == HISTORY_NAME, times):
                    run = FakeSite(BODY).collect(project)
                self.assertEqual((run.rc, run.titles), (0, titles(1, 2, 3)), run.log)
                backup, = self.history(run)
                self.assertEqual(((backup / "result.json").read_bytes(), backup.name.startswith(".")), (before, times == 99))
                self.assertIn(str(backup), run.log)

    def test_result_opened_by_another_program(self):
        target = lambda path: path.name == "result.json"  # noqa: E731
        with self.refuse("replace", target, 4):
            run = FakeSite(BODY).collect(self.project())
        self.assertEqual((run.rc, run.titles), (0, titles(1, 2, 3)), run.log)
        with self.refuse("replace", target, 99):    # 一直占着才停，提示写不进主结果
            run = FakeSite(BODY).collect(self.project())
        self.assertEqual((run.rc, run.asked), (6, [1]), run.log)

    def test_waiting_for_a_real_handle_to_close(self):
        folder = Path(tempfile.mkdtemp(prefix="local-held-"))
        self.addCleanup(shutil.rmtree, folder)
        path = folder / "result.json"
        save_json_result(path, {"rows": [1]})
        reader = path.open("rb")
        threading.Timer(0.3, reader.close).start()
        save_json_result(path, {"rows": [1, 2]})
        self.assertTrue(reader.closed)
        self.assertEqual(json.loads(path.read_text("utf-8")), {"rows": [1, 2]})
        self.assertEqual([p.name for p in folder.iterdir()], ["result.json"])

    def test_locked_exports_do_not_block_the_backup(self):
        folder = Path(tempfile.mkdtemp(prefix="local-history-"))
        self.addCleanup(shutil.rmtree, folder)
        (folder / "result.json").write_text('{"rows": [1]}', encoding="utf-8")
        (folder / "result.csv").write_text("id\n1\n", encoding="utf-8")
        copy = shutil.copy2

        def locked(source, target):
            if Path(source).suffix == ".csv":
                raise PermissionError("Excel 占用")
            return copy(source, target)

        with patch("shutil.copy2", locked):
            first = keep_previous(folder / "result.json", [folder / "result.csv", folder / "result.db"])
        second = keep_previous(folder / "result.json", [folder / "result.csv"])   # 同一份结果再备份一次，不覆盖前一份
        self.assertEqual(sorted(p.name for p in first.iterdir()), ["result.json"])
        self.assertEqual(sorted(p.name for p in second.iterdir()), ["result.csv", "result.json"])
        self.assertNotEqual(first, second)
        self.assertEqual(sorted((folder / HISTORY_NAME).iterdir()), sorted([first, second]))
        self.assertIsNone(keep_previous(folder / "missing.json"))


def mail_page(n, count=10, side=4):
    """中国邮政那样的响应：正经列表 allList 之外，每页都带一个 4 条的 fourList。"""
    return {"value": {"total": 22, "fourList": [{"id": f"side-{i}", "title": "推荐"} for i in range(side)],
                      "allList": [{"id": f"{n}-{i}", "title": f"第 {n} 页第 {i} 条"} for i in range(count)]}}


class RowListTests(SafetyCase):
    COUNTS = {1: 10, 2: 10, 3: 2}

    def collect(self, project, pages=None, **values):
        pages = pages or {n: mail_page(n, count) for n, count in self.COUNTS.items()}
        site = FakeSite(BODY, lambda page: reply(200, json.dumps(pages[page])))
        return site.collect(project, page_size=10, **values)

    def assert_whole(self, run):
        self.assertEqual((run.rc, run.saved["pageCounts"], run.saved["runStatus"]), (0, [10, 10, 2], "source_end"), run.log)
        self.assertEqual([r["id"] for r in run.saved["rows"][-2:]], ["3-0", "3-1"])
        self.assertFalse([r for r in run.saved["rows"] if r["title"] == "推荐"])

    def test_short_last_page_keeps_reading_the_same_list(self):
        for sample in (json.dumps(mail_page(1)), ""):   # 导出件有样例：位置写在 site.json；没有：按第 1 页认
            with self.subTest(sample=bool(sample)):
                project = self.project(response=sample)
                self.assertEqual(read_site(project)["rowsPath"], ["value", "allList"] if sample else [])
                run = self.collect(project)
                self.assert_whole(run)
                self.assertEqual(run.saved["rowsPath"], ["value", "allList"])

    def test_empty_page_is_not_filled_from_another_list(self):
        pages = {1: mail_page(1), 2: mail_page(2, 0)}
        for page in pages.values():
            del page["value"]["total"]
        run = self.collect(self.project(response=json.dumps(mail_page(1))), pages)
        self.assertEqual((run.rc, run.saved["pageCounts"], run.saved["stopReason"]), (0, [10], "empty_page"), run.log)

    def test_resume_on_the_last_page_uses_the_saved_position(self):
        project = self.project(response="")
        pages = {1: mail_page(1), 2: mail_page(2)}
        site = FakeSite(BODY, lambda page: reply(200, json.dumps(pages[page])) if page in pages else reply(404, ""))
        self.assertEqual(site.collect(project, page_size=10).rc, 4)
        run = self.collect(project)
        self.assertEqual(run.asked, [3])
        self.assert_whole(run)

    def test_hand_written_path_wins_and_restarts_an_old_run(self):
        project = self.project(response=json.dumps(mail_page(1)))
        stopped = FakeSite(BODY, lambda page: reply(200, json.dumps(mail_page(1))) if page == 1 else reply(404, ""))
        self.assertEqual(stopped.collect(project, page_size=10).rc, 4)
        edit_config(project, rowsPath="value.fourList")
        pages = {n: mail_page(n, side=10 if n == 1 else 3) for n in (1, 2)}
        for n, page in pages.items():
            page["value"]["total"] = 13
            for i, row in enumerate(page["value"]["fourList"]):
                row["id"] = f"side-{n}-{i}"
        run = self.collect(project, pages)
        self.assertEqual((run.rc, run.asked, run.saved["pageCounts"]), (0, [1, 2], [10, 3]), run.log)
        self.assertEqual({r["title"] for r in run.saved["rows"]}, {"推荐"})
        self.assertIn("rowsPath", run.log)

    def test_wrong_hand_written_path_stops_without_guessing(self):
        project = self.project(response=json.dumps(mail_page(1)))
        edit_config(project, rowsPath="value.nothing")
        run = self.collect(project)
        self.assertEqual((run.rc, run.asked, run.saved), (5, [1], {}), run.log)
        self.assertIn("config.json 的 rowsPath", run.log)

    def test_position_from_the_sample_is_rechecked_on_first_use(self):
        project = self.project(response=json.dumps({"data": {"rows": [{"id": i} for i in range(10)]}}))
        self.assertEqual(read_site(project)["rowsPath"], ["data", "rows"])
        run = self.collect(project)
        self.assert_whole(run)
        self.assertIn("重新识别", run.log)

    def analyze(self, response):
        project = self.project(response=json.dumps(response))
        info = analyze_round(project.parent / "round")
        return info["rowsPath"], [line for line in preflight_lines(info) if "个列表" in line]

    def test_analysis_settles_only_when_one_list_fills_the_page(self):
        path, (hint,) = self.analyze(mail_page(1))
        self.assertEqual(path, ["value", "allList"])
        self.assertIn("value.allList（10 条），不取 value.fourList（4 条）", hint)
        path, (hint,) = self.analyze(mail_page(3, 2))      # 导出时停在末页：推荐列表反而更长
        self.assertEqual(path, [])
        self.assertIn("采集时再按第 1 页最长的列表定", hint)
        path, (hint,) = self.analyze(mail_page(1, side=10))  # 两个都装满一页
        self.assertEqual(path, [])
        self.assertEqual(self.analyze({"data": {"list": [{"id": 1}]}}), (["data", "list"], []))


class SessionTests(SafetyCase):
    def test_every_paging_style_continues_after_a_new_challenge(self):
        for case in CASES:
            for status, body in ((412, CHALLENGE), (202, ""), (521, "")):
                with self.subTest(case=case, status=status):
                    site = FakeSite(case, self.once(2, lambda: reply(status, body, "text/html")))
                    run = site.collect(self.project())
                    # 表单翻页的结果页跟着旧会话作废了，要重新提交一次表单（第 1 页）再翻过去
                    asked = [1, 2, 1, 2, 3] if case == "页面表单翻页" else [1, 2, 2, 3]
                    self.assertEqual((run.rc, run.asked, site.rounds), (0, asked, 2), run.log)
                    self.assertEqual((run.titles, run.saved["runStatus"]), (titles(1, 2, 3), "source_end"))

    def test_form_result_page_lost_when_submitting_fails_again(self):
        broken = {"rounds": 0}

        def respond(page):
            if page == 2 and not broken["rounds"]:
                broken["rounds"] = 1
                return reply(412, CHALLENGE, "text/html")
            if page == 1 and broken["rounds"]:
                raise ConnectionError("断网")
            return None

        run = FakeSite("页面表单翻页", respond).collect(self.project())
        self.assertEqual((run.rc, run.asked, run.titles), (4, [1, 2, 1], titles(1)), run.log)

    def resubmit(self, answer, times=99, **changes):
        """第 2 页时会话失效；之后头 times 次重新提交表单得到 answer()，它返回 None 就给正常的结果页。"""
        state = {"lost": False, "submits": 0}

        def respond(page):
            if page == 2 and not state["lost"]:
                state["lost"] = True
                return reply(412, CHALLENGE, "text/html")
            if page == 1 and state["lost"] and state["submits"] < times:
                state["submits"] += 1
                return answer()
            return None

        site = FakeSite("页面表单翻页", respond)
        return site, site.collect(self.project(), **changes)

    def test_resubmitting_the_form_waits_out_server_errors(self):
        # 提交搜索的地址不认页码：出错时退到按它翻页，要第 3 页给的是第 1 页，后面的页就全丢了
        for errors, waits in ((1, [3]), (2, [3, 10])):
            with self.subTest(errors=errors):
                site, run = self.resubmit(lambda: reply(503, "busy", "text/html"), times=errors)
                self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 2, *[1] * errors, 1, 2, 3], titles(1, 2, 3)), run.log)
                self.assertEqual(([w for w in site.waits if w in (3, 10)], run.saved["runStatus"]), (waits, "source_end"))

    def test_form_that_cannot_be_reopened_ends_the_run_as_failed(self):
        for name, answer, status in (("一直 503", lambda: reply(503, "busy", "text/html"), 503),
                                     ("不是完整页面", lambda: reply(200, "<div>系统繁忙</div>", "text/html"), 412)):
            with self.subTest(name):
                _site, run = self.resubmit(answer)
                self.assertEqual((run.rc, run.titles, run.saved["runStatus"]), (4, titles(1), "in_progress"), run.log)
                self.assertEqual(run.report["httpStatus"], status)

    def test_captcha_while_resubmitting_the_form(self):
        passed = []
        _site, run = self.resubmit(lambda: None if passed else reply(200, '{"status": 40001, "message": "请输入验证码"}'),
                                   solve=lambda *a, **k: passed.append(1) or True, captcha={"getUrl": "/get", "checkUrl": "/check"})
        self.assertEqual((run.rc, run.titles, passed), (0, titles(1, 2, 3), [1]), run.log)

    def test_first_form_submission_waits_before_switching_to_xhr(self):
        for errors, switched in ((1, 0), (2, 0), (3, 1)):
            with self.subTest(errors=errors):
                left = [1] * errors
                site = FakeSite("页面表单翻页", lambda page: reply(503, "busy", "text/html") if page == 1 and left and left.pop() else None)
                run = site.collect(self.project())
                self.assertEqual((run.rc, run.titles), (0, titles(1, 2, 3)), run.log)
                self.assertEqual(run.log.count("改用 iv8 XHR 提交"), switched, run.log)

    def test_challenge_page_in_place_of_json(self):
        site = FakeSite(BODY, self.once(2, lambda: reply(200, CHALLENGE, "text/html")))
        run = site.collect(self.project(), expect_json=True)
        self.assertEqual((run.rc, run.asked, site.rounds, run.titles), (0, [1, 2, 2, 3], 2, titles(1, 2, 3)), run.log)
        self.assertFalse((run.folder / "page-2.html").exists())

    def test_challenge_page_in_place_of_a_list_page(self):
        site = FakeSite("跟着页面链接翻", self.once(2, lambda: reply(200, CHALLENGE, "text/html")))
        run = site.collect(self.project())
        self.assertEqual((run.rc, run.asked, site.rounds, run.titles), (0, [1, 2, 2, 3], 2, titles(1, 2, 3)), run.log)
        self.assertIn("第 2 页", (run.folder / "page-2.html").read_text("utf-8"))

    def test_session_may_expire_again_on_later_pages(self):
        pending = [2, 3]
        site = FakeSite(BODY, lambda page: reply(412, "") if page in pending and not pending.remove(page) else None)
        run = site.collect(self.project())
        self.assertEqual((run.rc, run.asked, site.rounds), (0, [1, 2, 2, 3, 3], 3), run.log)

    def test_same_page_is_given_up_after_one_new_challenge(self):
        project = self.project()
        site = FakeSite(BODY, lambda page: reply(412, "") if page == 2 else None)
        run = site.collect(project)
        self.assertEqual((run.rc, run.asked, site.rounds, run.titles), (4, [1, 2, 2], 2, titles(1)), run.log)
        later = FakeSite(BODY).collect(project)
        self.assertEqual((later.rc, later.asked, later.titles), (0, [2, 3], titles(1, 2, 3)))

    def test_bare_400_counts_only_after_pages_came_through(self):
        for blocked, body, ruishu, rounds in ((2, "", True, 2), (1, "", True, 1), (2, '{"msg": "页码超限"}', True, 1),
                                              (2, "", False, 1)):
            with self.subTest(blocked=blocked, body=body, ruishu=ruishu):
                site = FakeSite(BODY, self.once(blocked, lambda: reply(400, body)))
                run = site.collect(self.project(), has_ruishu=ruishu)
                self.assertEqual((run.rc, site.rounds), (0 if rounds == 2 else 4, rounds), run.log)

    def test_failed_new_challenge_ends_the_run_with_its_reason(self):
        site = FakeSite(BODY, lambda page: reply(412, "") if page == 2 else None)
        real = site.open

        def once_only():
            if site.rounds:
                raise ConnectionError("挑战页连不上")
            return real()

        run = site.collect(self.project(), open=once_only)
        self.assertEqual((run.rc, run.asked, run.titles, run.report["reason"]), (4, [1, 2], titles(1), "network"), run.log)

    def test_first_challenge_failure_still_surfaces(self):
        def broken():
            raise ConnectionError("挑战页连不上")

        with self.assertRaises(ConnectionError):
            FakeSite(BODY).collect(self.project(), open=broken)

    def test_selftest_leaves_it_to_its_own_rerun(self):
        site = FakeSite(BODY, lambda page: reply(412, "") if page == 2 else None)
        run = site.collect(self.project(), selftest=True, end_page=2)
        self.assertEqual((run.rc, run.asked, site.rounds), (4, [1, 2], 1), run.log)


class ServerErrorTests(SafetyCase):
    def test_server_error_is_waited_out(self):
        for case in CASES:
            with self.subTest(case=case):
                left = [1, 2]
                site = FakeSite(case, lambda page: reply(503, "busy") if page == 2 and left and left.pop() else None)
                run = site.collect(self.project())
                self.assertEqual((run.rc, run.asked, run.titles), (0, [1, 2, 2, 2, 3], titles(1, 2, 3)), run.log)
                self.assertEqual([w for w in site.waits if w in (3, 10)], [3, 10])

    def test_lasting_server_error_stops_with_saved_pages(self):
        run = FakeSite(BODY, lambda page: reply(500, "boom") if page == 2 else None).collect(self.project())
        self.assertEqual((run.rc, run.asked, run.titles, run.report["httpStatus"]), (4, [1, 2, 2, 2], titles(1), 500))

    def test_selftest_does_not_wait(self):
        site = FakeSite(BODY, lambda page: reply(500, "boom") if page == 2 else None)
        self.assertEqual((site.collect(self.project(), selftest=True, end_page=2).rc, site.asked), (4, [1, 2]))


if __name__ == "__main__":
    unittest.main()
