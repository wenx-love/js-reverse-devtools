# -*- coding: utf-8 -*-
"""运行库（collector_data/runtime 和它依赖的几处）：整包复制、静态检查、失败状态怎么传到自检。不访问网络。"""
import ast
import builtins
import contextlib
import dis
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import requests

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from load_project import generate_small_project  # noqa: E402
import 生成采集器 as g  # noqa: E402
from collector_data.components import library_files, library_version, MODULES  # noqa: E402
from collector_data.runtime import picking  # noqa: E402
from collector_data.runtime.browser import protect_script  # noqa: E402
from collector_data.runtime.config import Config, SignOptions  # noqa: E402
from collector_data.runtime.errors import CollectError, error_code  # noqa: E402
import collector_project.selftest as selftest_module  # noqa: E402
from fake_site import reply  # noqa: E402


class PickingTests(unittest.TestCase):
    def test_rows_prefer_known_keys_even_inside_json_strings(self):
        payload = {"errors": [{"x": 1}] * 3, "extra": [{"a": 1}] * 3, "data": '{"list": [{"id": 1}]}'}
        self.assertEqual(picking.find_rows(payload)[1], [{"id": 1}])

    def test_totals_pages_and_next_flags(self):
        payload = {"count": 5, "data": {"totalCount": "1,200", "pageCount": 10, "totalPage": 7, "isLast": "false",
                                        "rows": [{"total": 9}]}}
        self.assertEqual(picking.pick_total_found(payload), 1200)
        self.assertEqual(picking.pick_total_pages(payload), 7)
        self.assertIs(picking.pick_has_next(payload), True)
        self.assertIsNone(picking.pick_total_found({"rows": [{"total": 9}]}))

    def test_cursor_and_protocol_errors(self):
        self.assertEqual(picking.pick_cursor_value({"cursor": "c", "data": {"nextCursor": "n"}}), "n")
        self.assertEqual(picking.pick_protocol_error({"errors": [{"message": "bad"}], "data": None}), "bad")
        self.assertEqual(picking.pick_protocol_error({"data": {"rows": []}}), "")


def _codes(code):
    yield code
    for const in code.co_consts:
        if hasattr(const, "co_code"):
            yield from _codes(const)


def undefined_names(source, filename):
    """引用了、模块级却没赋值或导入过的全局名字。这类错误只在走到那条分支时才抛 NameError。"""
    module = compile(source, filename, "exec")
    every = list(_codes(module))
    defined = set(dir(builtins)) | {"__file__", "__spec__", "__loader__", "__annotations__"}
    defined |= {i.argval for i in dis.get_instructions(module) if i.opname == "STORE_NAME"}
    defined |= {i.argval for c in every for i in dis.get_instructions(c) if i.opname == "STORE_GLOBAL"}
    missing = set()
    for code in every:
        own = {i.argval for i in dis.get_instructions(code) if i.opname == "STORE_NAME"}
        missing |= {i.argval for i in dis.get_instructions(code)
                    if i.opname in ("LOAD_GLOBAL", "LOAD_NAME") and i.argval not in defined | own}
    return missing


# 运行库能用的第三方库。requests 之外的都要用到时才导入：没装 iv8、识别库也能跑不需要它们的站
THIRD_PARTY = {"requests", "urllib3"}
LAZY_ONLY = {"iv8", "ddddocr", "rapidocr_onnxruntime", "numpy", "PIL", "cv2"}


class LibraryTests(unittest.TestCase):
    def test_project_gets_an_exact_copy(self):
        with tempfile.TemporaryDirectory(prefix="local-runtime-") as tmp:
            code = generate_small_project(tmp) / "运行代码"
            self.assertEqual(sorted(p.name for p in code.glob("*.py")), ["翻页获取数据.py"])
            library = code / "collector_lib"
            copied = {p.relative_to(library).as_posix(): p.read_text("utf-8") for p in library.rglob("*.py")}
            self.assertEqual(copied, library_files())
            for name, text in copied.items():
                if name != "__init__.py":
                    self.assertEqual(text, (ROOT / "collector_data" / name).read_text("utf-8"), name)
            self.assertIn(library_version(), copied["__init__.py"])
            entry = (code / "翻页获取数据.py").read_text("utf-8")
            self.assertEqual(undefined_names(entry, "entry"), set())

    def test_every_source_file_is_listed(self):
        # 新加了模块忘了列进 components.MODULES，生成出来的项目会缺文件
        for folder in ("html_engine", "writers", "runtime"):
            self.assertEqual(sorted(p.stem for p in (ROOT / "collector_data" / folder).glob("*.py")), sorted(MODULES[folder]))

    def test_modules_have_no_undefined_names(self):
        for name, source in library_files().items():
            self.assertEqual(undefined_names(source, name), set(), name)

    def test_check_catches_a_missing_import(self):
        broken = "import re\ndef f(url):\n    return url or API_MATCH\n"
        self.assertEqual(undefined_names(broken, "broken.py"), {"API_MATCH"})

    def test_library_imports_only_what_it_may(self):
        """包内只用相对导入，不越出复制过去的范围；重的、可能没装的库只在用到时导入。"""
        inside = {name.removesuffix(".py").removesuffix("/__init__").replace("/", ".") for name in library_files()}
        for name, source in library_files().items():
            tree = ast.parse(source)
            package = name.split("/")[:-1]
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom) and node.level:
                    base = package[:len(package) - node.level + 1] + (node.module or "").split(".")
                    targets = [".".join(x for x in base if x)]
                    if not node.module:   # from . import browser
                        targets = [".".join([*(x for x in base if x), alias.name]) for alias in node.names]
                    self.assertLessEqual(set(targets), inside, (name, targets))
                elif isinstance(node, (ast.Import, ast.ImportFrom)):
                    roots = {a.name.split(".")[0] for a in node.names} if isinstance(node, ast.Import) else {node.module.split(".")[0]}
                    outside = roots - set(sys.stdlib_module_names) - THIRD_PARTY
                    self.assertLessEqual(outside, LAZY_ONLY, name)
                    self.assertFalse(outside and node in tree.body, (name, outside))

    def test_settings_used_in_code_exist(self):
        """config.xxx 写错名字只有走到那一行才报错，这里提前查。"""
        known = {*dir(Config), *dir(SignOptions)}
        for name, source in library_files().items():
            for node in ast.walk(ast.parse(source)):
                if isinstance(node, ast.Attribute) and ast.unparse(node.value) in ("config", "self.config", "self.config.sign"):
                    self.assertIn(node.attr, known, f"{name}:{node.lineno}")

    def test_failure_codes(self):
        self.assertEqual(error_code(CollectError("xhr_not_captured", "x")), "xhr_not_captured")
        self.assertEqual(error_code(requests.exceptions.ReadTimeout()), "network")
        self.assertEqual(error_code(requests.exceptions.SSLError()), "tls")
        self.assertEqual(error_code(ValueError("x")), "")
        with self.assertRaises(CollectError) as caught:
            protect_script("<html></html>", "https://x.test/")
        self.assertEqual(caught.exception.code, "no_challenge_script")


class SelftestEndToEndTests(unittest.TestCase):
    """生成出的项目接假服务器跑自检：状态从运行代码一路传到结果和提示。"""

    def selftest(self, api):
        calls = []

        def request(session, method, url, **kwargs):
            if not url.endswith("/api/list"):
                return reply(200, "<html><body>列表页</body></html>", "text/html")
            calls.append(method)
            return api(json.loads(kwargs["data"]))

        with tempfile.TemporaryDirectory(prefix="local-e2e-") as tmp:
            project = generate_small_project(tmp)
            with patch.object(requests.Session, "request", request), patch("time.sleep"):
                return g.selftest_with_variants(project), len(calls)

    def test_two_pages_pass_and_report_max_pages(self):
        def api(body):
            page = int(body["pageNo"])
            rows = [{"id": page * 100 + i, "title": f"第 {page} 页第 {i} 条"} for i in range(10)]
            return reply(200, json.dumps({"total": 30, "rows": rows}))

        st, calls = self.selftest(api)
        self.assertEqual((st["ok"], st.get("maxPages"), st.get("structured"), calls), (True, 3, True, 2), st)

    def test_http_400_stops_at_once(self):
        st, calls = self.selftest(lambda body: reply(400, "bad"))
        self.assertEqual((st["ok"], st.get("httpStatus"), st.get("tried"), calls), (False, 400, [], 1), st)
        self.assertIn("HTTP 400", g.selftest_failure_tip(st))

    def test_http_403_and_429_stop_at_once_as_rate_limit(self):
        # 每重试一次都要重新过挑战、再打同一个接口，被拦的时候只会越拦越久
        for status in (403, 429):
            with self.subTest(status=status):
                st, calls = self.selftest(lambda body: reply(status, "forbidden"))
                blocked_waits = 4 if status == 429 else 1   # 429 一定是限流，运行代码自己等了三次再请求
                self.assertEqual((st["ok"], st.get("httpStatus"), st.get("tried"), calls),
                                 (False, status, [], blocked_waits), st)
                self.assertIn("限流", g.selftest_failure_tip(st))

    def test_challenge_status_is_retried_once_but_not_with_other_body_kinds(self):
        st, calls = self.selftest(lambda body: reply(412, "<html></html>"))
        self.assertEqual((st["ok"], st.get("httpStatus"), st.get("tried"), calls), (False, 412, [], 2), st)

    def test_timeout_is_reported_as_network(self):
        def api(body):
            raise requests.exceptions.ReadTimeout("read timed out")

        st, _calls = self.selftest(api)
        self.assertEqual((st["ok"], st.get("reason")), (False, "network"), st)
        self.assertIn("超时", g.selftest_failure_tip(st))

    def body_kinds(self, accepts, save=None):
        """接口只收 accepts 这种请求体。返回（自检结果, 每次请求时 config.json 里的 bodyKind, 最后的 bodyKind）。"""
        during = []

        def kind(config):
            return json.loads(config.read_text("utf-8")).get("bodyKind")

        with tempfile.TemporaryDirectory(prefix="local-kinds-") as tmp:
            project = generate_small_project(tmp)
            config = project / "运行代码" / "config.json"

            def request(session, method, url, **kwargs):
                if not url.endswith("/api/list"):
                    return reply(200, "<html><body>列表页</body></html>", "text/html")
                during.append(kind(config))
                sent = kwargs["data"].decode() if isinstance(kwargs["data"], bytes) else kwargs["data"]
                if ("form" if sent.startswith("pageNo=") else "json") != accepts:
                    return reply(500, "bad body")
                page = int(sent.split("pageNo=")[1].split("&")[0])
                rows = [{"id": page * 100 + i, "title": f"第 {page} 页第 {i} 条"} for i in range(10)]
                return reply(200, json.dumps({"total": 30, "rows": rows}))

            write = patch.object(selftest_module, "_write_text_atomic", save or selftest_module._write_text_atomic)
            with patch.object(requests.Session, "request", request), patch("time.sleep"), write:
                return g.selftest_with_variants(project), during, kind(config)

    def test_body_kind_is_saved_only_after_it_passed(self):
        # 取消、超时是直接结束自检进程的，试的时候写进 config.json 就会一直留在那里
        st, during, final = self.body_kinds("form")
        self.assertEqual((st["ok"], st["changed"], final), (True, "form", "form"), st)
        self.assertEqual(set(during), {None}, "试的时候不能改 config.json")
        st, during, final = self.body_kinds("都不收")
        self.assertEqual((st["ok"], [t["kind"] for t in st["tried"]], final), (False, ["form", "multipart"], None), st)

    def test_passing_body_kind_that_cannot_be_saved_is_a_failure(self):
        def denied(path, text):
            raise PermissionError("占用")

        st, _during, final = self.body_kinds("form", save=denied)
        self.assertEqual((st["ok"], final), (False, None))
        self.assertIn("写不进 config.json", st["detail"])


class SelftestStatusTests(unittest.TestCase):
    """自检按运行代码给的状态决定要不要重试、给什么提示，日志里写什么字都不影响。"""

    def run_selftest(self, main_body):
        tmp = tempfile.TemporaryDirectory(prefix="local-status-")
        self.addCleanup(tmp.cleanup)
        code = Path(tmp.name) / "运行代码"
        code.mkdir()
        script = code / "翻页获取数据.py"
        script.write_text(
            "import json, pathlib\nSTART_PAGE = 1\nPAGING = {}\nBODY_KIND = 'json'\nHTTP_METHOD = 'POST'\n"
            "RUN_REPORT = {}\ndef error_code(exc):\n    return getattr(exc, 'code', '')\n"
            "def main():\n    here = pathlib.Path(__file__).parent\n"
            "    with open(here / 'seen.txt', 'a') as seen:\n"
            "        seen.write(BODY_KIND + ' ')\n"
            "    assert json.loads((here / 'config.json').read_text())['bodyKind'] == 'json', '试的时候改了项目设置'\n"
            + main_body, encoding="utf-8")
        config = code / "config.json"
        config.write_text(json.dumps({"bodyKind": "json", "paging": {}}), encoding="utf-8")
        before = script.read_bytes(), config.read_bytes()
        st = g.selftest_with_variants(Path(tmp.name))
        self.assertEqual((script.read_bytes(), config.read_bytes()), before, "自检失败后项目文件要原样")
        return st, (code / "seen.txt").read_text().split()

    def test_final_status_is_not_retried(self):
        st, seen = self.run_selftest("    RUN_REPORT['httpStatus'] = 400\n    return 4\n")
        self.assertEqual(seen, ["json"])
        self.assertIn("HTTP 400", g.selftest_failure_tip(st))

    def test_coded_exception_picks_the_tip_even_if_the_text_mentions_rate_limit(self):
        st, seen = self.run_selftest("    e = RuntimeError('没找到脚本；可能被限流')\n"
                                     "    e.code = 'no_challenge_script'\n    raise e\n")
        self.assertEqual((seen, st["reason"]), (["json"], "no_challenge_script"))
        self.assertIn("保护脚本", g.selftest_failure_tip(st))

    def test_transient_failure_tries_other_body_kinds_without_touching_settings(self):
        st, seen = self.run_selftest("    print('接口状态码： 400')\n"
                                     "    RUN_REPORT['reason'] = 'network'\n    return 4\n")
        self.assertEqual(seen, ["json", "json", "form", "multipart"])
        self.assertEqual([t["kind"] for t in st["tried"]], ["form", "multipart"])
        self.assertIn("超时", g.selftest_failure_tip(st))

    def test_save_errors_and_empty_list_come_from_the_report(self):
        for body, code in (("    RUN_REPORT['writeErrors'] = ['result.json 写入失败：x']\n    return 6\n", "save_failed"),
                           ("    RUN_REPORT['emptyList'] = True\n    return 5\n", "empty_list"),
                           ("    print('列表结构有效，包含 0 条记录。')\n    return 5\n", "no_list")):
            with self.subTest(code=code):
                st, seen = self.run_selftest(body)
                self.assertEqual((st["dataCode"], seen), (code, ["json"]))


if __name__ == "__main__":
    unittest.main()
