# -*- coding: utf-8 -*-
"""审查 P1-07/08/09/10 界面回归：结束页写失败、运行前页码同步、生成中换目录、关窗终止子进程。"""
import json
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from load_project import load_collector
import collector_ui.app as app_module
from collector_project.generate import prepare_project
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def make_gql_export(root: Path) -> Path:
    rd = root / "gql-round"
    rd.mkdir(parents=True, exist_ok=True)
    body = {"operationName": "Search", "query": "query Q($page:Int!,$size:Int!){items{id}}",
            "variables": {"page": 1, "size": 10}}
    meta = {"url": "https://api.example.test/graphql", "userAgent": "Mozilla/5.0 test", "status": 200,
            "seedCookies": [], "observedRequests": [], "stage2": {},
            "clickedRequest": {"method": "POST", "path": "/graphql", "host": "api.example.test",
                               "paramNames": [], "bodyNames": ["operationName", "query", "variables"],
                               "headerNames": ["Content-Type"], "contentType": "application/json"}}
    secret = {"observedSamples": [{"method": "POST", "path": "/graphql", "contentType": "application/json",
                                   "body": json.dumps(body), "status": 200,
                                   "responseContentType": "application/json",
                                   "response": json.dumps({"data": {"items": [{"id": 1}], "total": 3}})}]}
    (rd / "round.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    (rd / "round.secret.json").write_text(json.dumps(secret, ensure_ascii=False), encoding="utf-8")
    (rd / "seed.html").write_text("<html><body>seed</body></html>", encoding="utf-8")
    return rd


# 界面测试里在本进程分析+生成，省掉启动子进程
def in_process_prepare(round_dir, out_dir, start_page, end_page, on_output, **_):
    generated = prepare_project(round_dir, out_dir, start_page, end_page, lambda line: on_output(line + "\n"))
    return {"ok": True, "generated": generated}


orig_task_cls = app_module.ScriptTask

root = g.create_root()
errors = []
root.report_callback_exception = lambda *exc: errors.append(exc)
app = g.App(root)
root.withdraw()
app.run_prepare = in_process_prepare
orig_sv = app.run_selftest


def pump(until, timeout=15.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        root.update()
        if until():
            break
        time.sleep(0.01)
    root.update()


def wait_generate():
    pump(lambda: not app._gen_busy, timeout=15)
    assert not app._gen_busy, "generate did not finish"


with tempfile.TemporaryDirectory(prefix="ui-review-") as td:
    tdp = Path(td)
    rd = make_gql_export(tdp)
    out = tdp / "proj"

    # ── 1) P1-08 生成后改界面页码，运行前必须同步到项目设置（config.json） ──
    def fake_ok(project, **_):
        return {"ok": True, "how": "json", "detail": "2 条", "maxPages": 3}

    class FakeTask:
        def __init__(self, script):
            self.script = script
            self.stopping = False
            self.closed = False

        def poll(self):
            return ("", None)

        def stop(self):
            return True

        def close(self):
            self.closed = True

    app.run_selftest = fake_ok
    app_module.ScriptTask = FakeTask
    try:
        app.round_var.set(str(rd))
        app.out_var.set(str(out))
        app.end_var.set("")
        app.start_var.set("1")
        app.text.delete("1.0", "end")
        app.on_generate()
        wait_generate()
        if not (app.generated == out and app.view.runnable is True):
            print("DEBUG LOG:\n", app.text.get("1.0", "end-1c"))
            print("DEBUG STATE:", app.generated, app.view.runnable, app._gen_busy, app._gen_cancelling)
        assert app.generated == out and app.view.runnable is True
        cfg_path = out / "运行代码" / "config.json"
        script_p = out / "运行代码" / "翻页获取数据.py"
        assert json.loads(cfg_path.read_text(encoding="utf-8"))["endPage"] == 0   # 算出来的页数只显示在界面上
        assert app.end_var.get() == "3"
        script_before = script_p.read_bytes()
        # 用户生成后改了输入框再点运行
        app.start_var.set("2")
        app.end_var.set("4")
        app.on_run()
        assert isinstance(app._task, FakeTask), app._task
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert cfg["startPage"] == 2 and cfg["endPage"] == 4, cfg
        synced = load_collector(out).config
        assert (synced.start_page, synced.end_page) == (2, 4)
        assert script_p.read_bytes() == script_before  # 页码只写进 config.json，脚本不改
        # 清理任务轮询
        if app._task_poll is not None:
            root.after_cancel(app._task_poll)
            app._task_poll = None
        app._task.close()
        app._task = None
        app.view.set_running(False)
        assert "已按界面输入同步页码" in app.text.get("1.0", "end-1c")
        print("P1-08 run sync pages: OK")

        # ── 2) P1-07 结束页写入失败：不得显示成功/启用运行 ──
        out2 = tdp / "proj-fail"
        orig_set_pages = app_module.set_project_pages
        app_module.set_project_pages = lambda *args, **options: False
        try:
            app.round_var.set(str(rd))
            app.out_var.set(str(out2))
            app.end_var.set("")
            app.start_var.set("1")
            app.text.delete("1.0", "end")
            app.on_generate()
            wait_generate()
        finally:
            app_module.set_project_pages = orig_set_pages
        lg = app.text.get("1.0", "end-1c")
        assert "结束页同步失败" in lg and app.generated is None and app.view.runnable is False, lg[-800:]
        assert app.view.run_button.instate(["disabled"])
        assert json.loads((out2 / "运行代码" / "config.json").read_text(encoding="utf-8"))["endPage"] == 0
        print("P1-07 end page write failure UI: OK")

        # ── 3) P1-09 生成期间切换导出目录：旧任务取消，不得启用旧项目 ──
        out3 = tdp / "proj-switch"

        def slow_ok_ignore_cancel(project, on_output=None, cancel_event=None, **_):
            time.sleep(0.35)
            return {"ok": True, "how": "json", "detail": "2 条", "maxPages": 3}

        app.run_selftest = slow_ok_ignore_cancel
        app.round_var.set(str(rd))
        app.out_var.set(str(out3))
        app.end_var.set("")
        app.start_var.set("1")
        app.text.delete("1.0", "end")
        app.on_generate()
        pump(lambda: app._gen_busy, timeout=5)
        time.sleep(0.05)
        root.update()
        app.round_var.set(str(tdp))  # 切换导出目录触发取消
        wait_generate()
        lg = app.text.get("1.0", "end-1c")
        assert app.generated is None and app.view.runnable is False, (app.generated, app.view.runnable)
        assert app.view.run_button.instate(["disabled"])
        assert "导出目录已变更" in lg and ("已取消生成/自检" in lg), lg[-1000:]
        assert "生成完成，可以点击「运行采集」" not in lg
        print("P1-09 directory switch cancels stale task: OK")

        # ── 4) P2-06 目录定位很慢时 on_generate 仍立即返回；选父目录也能正确定位并完成 ──
        out4 = tdp / "proj-slow-find"
        orig_find = app_module.find_round_dir
        slow_calls = []

        def slow_find(folder, stop_event=None):
            time.sleep(0.35)
            slow_calls.append(folder)
            return orig_find(folder, stop_event=stop_event)

        app.run_selftest = fake_ok
        app_module.find_round_dir = slow_find
        try:
            app.round_var.set(str(tdp))  # 父目录（下面有 gql-round 子目录）
            app.out_var.set(str(out4))
            app.end_var.set("")
            app.start_var.set("1")
            app.text.delete("1.0", "end")
            t0 = time.monotonic()
            app.on_generate()
            call_dt = time.monotonic() - t0
            assert call_dt < 0.25, f"on_generate 仍被目录遍历阻塞 {call_dt:.3f}s"
            assert app._gen_busy is True
            wait_generate()
        finally:
            app_module.find_round_dir = orig_find
        lg = app.text.get("1.0", "end-1c")
        assert app.generated == out4 and app.view.runnable is True, (app.generated, lg[-800:])
        assert slow_calls, "慢目录定位的替身没有被调用"
        assert app.round_var.get() == str(rd), app.round_var.get()
        assert "在所选目录下找到导出的这一轮" in lg and "自检通过" in lg
        print("P2-06 async round lookup (+ parent dir): OK")

        # ── 5) 抓完了但有文件没写成（退出码 6）：说清楚是文件的问题，不说成任务异常 ──
        class UnsavedTask(FakeTask):
            def poll(self):
                return ("", 6)

        app_module.ScriptTask = UnsavedTask
        app.text.delete("1.0", "end")
        app.on_run()
        pump(lambda: app._task is None)
        lg = app.text.get("1.0", "end-1c")
        assert "有文件没写成（退出码 6）" in lg and "任务异常退出" not in lg, lg
        print("exit code 6 wording: OK")
    finally:
        app.run_selftest = orig_sv
        app_module.ScriptTask = orig_task_cls

try:
    root.destroy()
except Exception:
    pass
assert not errors, errors

# ── 4) P1-10 关窗同步终止活动子进程 ──
root2 = g.create_root()
root2.withdraw()
app2 = g.App(root2)
proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(10)"])
app2._set_active_proc(proc)


class _DestroyEvent:
    widget = root2


t0 = time.monotonic()
app2._on_destroy(_DestroyEvent())
dt = time.monotonic() - t0
assert app2._closing is True
assert proc.poll() is not None, "关闭窗口后子进程仍在运行"
assert dt < 3.0, dt
try:
    root2.destroy()
except Exception:
    pass
print("P1-10 window close kills child: OK")

assert not errors, errors
print("UI REVIEW FIX TESTS PASSED")
