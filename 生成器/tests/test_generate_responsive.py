# -*- coding: utf-8 -*-
"""验证：生成+自检在后台线程跑，界面轮询保持响应；成功/失败/超时/重复点击。"""
import atexit
import shutil
import sys
import tempfile
import time
from pathlib import Path

import load_project  # noqa: F401
from samples import sample
from ui_loop import Loop
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
gs = sample("ggzyjy.gansu.gov.cn")
root = g.create_root()
errors = []
root.report_callback_exception = lambda *exc: errors.append(exc)
app = g.App(root)
root.withdraw()
root.update()   # 先把窗口第一次排版画完：真窗口在用户点按钮前早就画好了，不算生成时的卡顿

loop = Loop(root)

# 1) 慢自检：界面响应够次数才结束；要是自检占着界面线程，就等到超时、按失败返回
orig = app.run_selftest
def slow_ok(project, **_):
    if not loop.wait_ticks(60):
        return {"ok": False, "how": "fail", "detail": "自检期间界面没有响应", "log": ""}
    return {"ok": True, "how": "json", "detail": "14 条", "maxPages": 125}
app.run_selftest = slow_ok
_tmp = tempfile.TemporaryDirectory(prefix="gen-async-")
atexit.register(_tmp.cleanup)
out = Path(_tmp.name) / "out"
app.round_var.set(str(gs))
app.out_var.set(str(out))
app.end_var.set("")
t0 = time.monotonic()
app.on_generate()
call_dt = time.monotonic() - t0
print("on_generate returned in %.3fs; busy=%s generating=%s" % (call_dt, app._gen_busy, app.view._generating))
assert call_dt < 0.5, "on_generate 不应阻塞主线程"
assert app._gen_busy and app.view._generating
assert app.view.generate_button.instate(['disabled']) and app.view.run_button.instate(['disabled'])
# 生成中再点一次不应重入
app.on_generate()
assert app._gen_busy
maxgap = loop.until(lambda: not app._gen_busy)
print("generate + slow selftest: longest pause %.3fs, %d ticks" % (maxgap, loop.ticks))
assert maxgap < 0.8, f"UI 卡顿 {maxgap:.3f}s"
lg = app.text.get("1.0", "end-1c")
print("log tail:", " | ".join(lg.strip().splitlines()[-4:]))
assert "自检通过" in lg and "生成完成，可以点击「运行采集」" in lg
assert app.end_var.get() == "125", app.end_var.get()
assert app.view.runnable is True and app.generated == out
assert app.view.generate_button.instate(['!disabled']) and app.view.run_button.instate(['!disabled'])
assert app.view.stop_button.instate(['disabled'])
assert not errors, errors

# 2) 失败路径
def slow_fail(project, **_):
    loop.wait_ticks(20)
    return {"ok": False, "how": "fail", "detail": "没拿到数据", "log": ""}
app.run_selftest = slow_fail
shutil.rmtree(out)
app.end_var.set("")
app.on_generate()
maxgap = loop.until(lambda: not app._gen_busy)
lg = app.text.get("1.0", "end-1c")
print("fail path maxgap %.3fs; runnable=%s; tail=%s" % (maxgap, app.view.runnable, lg.strip().splitlines()[-1]))
assert maxgap < 0.8
assert "自检失败：没拿到数据" in lg
assert app.view.runnable is False and app.generated is None
assert app.view.generate_button.instate(['!disabled'])
assert app.view.run_button.instate(['disabled'])
assert not errors, errors

# 3) 超时路径（模拟已过 180 秒）
app.run_selftest = slow_ok
app.end_var.set("")
app.on_generate()
app._gen_started = time.monotonic() - 181.0
loop.until(lambda: not app._gen_busy, timeout=5)
lg = app.text.get("1.0", "end-1c")
print("timeout path busy=%s generating=%s tail=%s" % (app._gen_busy, app.view._generating, lg.strip().splitlines()[-1]))
assert "自检运行超过 180 秒仍未结束" in lg
assert app.view.runnable is False
assert app.view.generate_button.instate(['!disabled']) and app.view.scan_button.instate(['!disabled'])
assert not errors, errors

app.run_selftest = orig
try:
    root.destroy()
except Exception:
    pass
print("GENERATE ASYNC RESPONSIVE TEST PASSED")

