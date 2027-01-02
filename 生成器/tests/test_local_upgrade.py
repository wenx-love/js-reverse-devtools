# -*- coding: utf-8 -*-
"""--upgrade：只换运行代码，站点信息、设置、凭据和结果都不动。合成项目，不访问网络。"""
import contextlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]
from load_project import generate_small_project, load_collector  # noqa: E402
from collector_data.components import library_files, library_version  # noqa: E402
import collector_project.generate as generate_module  # noqa: E402
from collector_project.generate import upgrade_runtime  # noqa: E402
from project_files import ProjectError  # noqa: E402
import 生成采集器 as g  # noqa: E402

KEPT = ("site.json", "config.json", "登录凭据.json", "一键运行.cmd")


class UpgradeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="local-upgrade-")
        self.addCleanup(tmp.cleanup)
        self.project = generate_small_project(tmp.name)
        self.code = self.project / "运行代码"
        self.library = self.code / "collector_lib"
        (self.project / "响应数据" / "result.json").write_text('{"rows": [1]}', "utf-8")
        self.kept = self.keep()

    def keep(self):
        return {name: (self.code / name).read_bytes() for name in KEPT} | {
            "result.json": (self.project / "响应数据" / "result.json").read_bytes()}

    def scripts(self):
        return {p.relative_to(self.code).as_posix(): p.read_text("utf-8") for p in self.code.rglob("*.py")}

    def assert_current(self):
        found = self.scripts()
        self.assertIn("from collector_lib.runtime.collect import main", found.pop("翻页获取数据.py"))
        self.assertEqual(found, {f"collector_lib/{name}": text for name, text in library_files().items()})
        self.assertEqual(self.keep(), self.kept)
        self.assertEqual(load_collector(self.project).config.api_url, "https://x.test/api/list")

    def test_older_library_is_replaced_and_leftovers_removed(self):
        init = self.library / "__init__.py"
        init.write_text(init.read_text("utf-8").replace(library_version(), "2-0000"), "utf-8")
        (self.library / "runtime" / "fetch.py").write_text("old = 1\n", "utf-8")
        (self.library / "runtime" / "dropped.py").write_text("old = 1\n", "utf-8")
        self.assertEqual(upgrade_runtime(self.project), ("2-0000", library_version()))
        self.assert_current()
        self.assertEqual(upgrade_runtime(self.project), (library_version(), library_version()))   # 已是最新：再跑一遍也没事

    def test_two_script_project_is_converted(self):
        # site.json 已经分出来、但运行代码还是 common.py + 翻页获取数据.py 两个文件的那一批
        for path in self.library.rglob("*.py"):
            path.unlink()
        (self.code / "common.py").write_text("SITE = _read_project_json('site.json')\n", "utf-8")
        (self.code / "翻页获取数据.py").write_text("from common import SITE\n", "utf-8")
        self.assertEqual(upgrade_runtime(self.project), ("单文件版", library_version()))
        self.assert_current()

    def test_projects_that_cannot_be_upgraded_are_left_alone(self):
        (self.code / "common.py").write_text("API_URL = 'https://x.test'\n", "utf-8")
        (self.code / "翻页获取数据.py").write_text("from common import API_URL\n", "utf-8")
        before = self.scripts()
        with self.assertRaisesRegex(ProjectError, "重新生成"):
            upgrade_runtime(self.project)
        self.assertEqual(self.scripts(), before)
        with self.assertRaisesRegex(ProjectError, "不是生成的项目"):
            upgrade_runtime(self.project / "响应数据")

    def test_failed_write_restores_everything(self):
        (self.library / "runtime" / "fetch.py").write_text("old = 1\n", "utf-8")
        (self.library / "runtime" / "dropped.py").write_text("old = 1\n", "utf-8")
        (self.library / "runtime" / "xhr.py").write_text("old = 2\n", "utf-8")
        before, write = self.scripts(), generate_module._write_text_atomic

        def failing(path, text):
            if Path(path).name == "xhr.py":
                raise PermissionError("占用")
            write(path, text)

        with patch.object(generate_module, "_write_text_atomic", failing), self.assertRaises(ProjectError):
            upgrade_runtime(self.project)
        self.assertEqual(self.scripts(), before)

    def test_command_line(self):
        log = io.StringIO()
        missing = self.project / "没有这个"
        with contextlib.redirect_stdout(log):
            self.assertEqual(g._cli(["--upgrade", str(self.project)]), 0)
            self.assertEqual(g._cli(["--upgrade", str(missing), str(self.project)]), 1)
        self.assertIn(library_version(), log.getvalue())
        self.assertIn("不是生成的项目", log.getvalue())
        self.assertFalse(json.loads((self.code / "config.json").read_text("utf-8")).get("common"))


if __name__ == "__main__":
    unittest.main()
