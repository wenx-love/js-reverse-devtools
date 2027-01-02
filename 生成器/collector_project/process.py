"""界面用：把分析生成和自检放到子进程里跑，日志实时传回。"""
from __future__ import annotations

import codecs
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from selftest_temp import selftest_workspace


ENTRY_SCRIPT = Path(__file__).resolve().parents[1] / "生成采集器.py"


def _child_command() -> list[str]:
    """子进程怎么启动：打包版直接调自己，源码版跑入口脚本。"""
    if getattr(sys, "frozen", False):
        return [sys.executable]
    return [sys.executable, "-X", "utf8", str(ENTRY_SCRIPT)]


def _kill_proc(proc) -> None:
    if proc is None:
        return
    try:
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=2)
            except Exception:
                proc.kill()
                try:
                    proc.wait(timeout=2)
                except Exception:
                    pass
        else:
            try:
                proc.wait(timeout=0)
            except Exception:
                pass
    except Exception:
        try:
            proc.kill()
            try:
                proc.wait(timeout=2)
            except Exception:
                pass
        except Exception:
            pass


class _LogTailReader:
    """按位置增量读取子进程日志文件；增量 UTF-8 解码，跨分块的中文字符不会变乱码。"""

    def __init__(self, path: Path, on_output=None):
        self.path = Path(path)
        self.on_output = on_output
        self.pos = 0
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.finalized = False

    def _emit(self, text: str) -> None:
        if text and self.on_output:
            try:
                self.on_output(text)
            except Exception:
                pass

    def drain(self, final: bool = False) -> None:
        try:
            if self.path.is_file():
                with open(self.path, "rb") as fh:
                    fh.seek(self.pos)
                    data = fh.read()
                if data:
                    self.pos += len(data)
                    self._emit(self.decoder.decode(data, final=False))
            if final and not self.finalized:
                self.finalized = True
                self._emit(self.decoder.decode(b"", final=True))
        except Exception:
            pass


def _run_prepare_subprocess(round_dir: Path, out_dir: Path, start_page: int, end_page: int,
                            on_output=None, cancel_event=None, timeout=120, on_proc=None) -> dict:
    """分析导出目录 + 生成采集项目放到子进程（--prepare）里跑；日志增量流转给界面。
    on_proc(proc)：启动后通知调用方活动进程句柄（窗口关闭/取消时可同步终止）；结束时回调 None。"""
    td = Path(tempfile.mkdtemp(prefix="collector-prepare-"))
    result_f = td / "result.json"
    log_f = td / "prepare.log"
    cmd = _child_command()
    cmd += ["--prepare", str(round_dir), str(out_dir), str(int(start_page)), str(int(end_page)),
            str(result_f), str(log_f)]
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    proc = None

    def _report(p):
        if on_proc is not None:
            try:
                on_proc(p)
            except Exception:
                pass

    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=creationflags)
        _report(proc)
        reader = _LogTailReader(log_f, on_output)
        t0 = time.monotonic()
        while True:
            if cancel_event is not None and cancel_event.is_set():
                _kill_proc(proc)
                reader.drain(final=True)
                return {"ok": False, "error": "已取消生成", "tb": "", "cancelled": True}
            if timeout and time.monotonic() - t0 > timeout:
                _kill_proc(proc)
                reader.drain(final=True)
                return {"ok": False, "error": f"分析/生成超过 {int(timeout)} 秒，已终止", "tb": ""}
            reader.drain()
            rc = proc.poll()
            if rc is not None:
                reader.drain(final=True)
                break
            time.sleep(0.06)
        payload = None
        if result_f.is_file():
            try:
                payload = json.loads(result_f.read_text(encoding="utf-8"))
            except Exception:
                payload = None
        if isinstance(payload, dict):
            if rc != 0 and payload.get("ok"):
                return {"ok": False, "error": f"分析/生成子进程退出码 {rc} 但结果标记成功，按失败处理", "tb": ""}
            return payload
        return {"ok": False, "error": f"分析/生成子进程异常退出（退出码 {rc}）", "tb": ""}
    except Exception as exc:  # noqa: BLE001
        if proc is not None:
            _kill_proc(proc)
        return {"ok": False, "error": f"启动分析/生成子进程失败：{exc}", "tb": ""}
    finally:
        _report(None)
        try:
            shutil.rmtree(td, ignore_errors=True)
        except Exception:
            pass


def _run_selftest_subprocess(project_dir: Path, on_output=None, cancel_event=None, timeout=None, on_proc=None) -> dict:
    """自检放到子进程（--selftest）里跑：日志增量读取实时转给界面，取消/超时可终止子进程。"""
    with selftest_workspace() as td:
        return _run_selftest_worker(project_dir, td, on_output, cancel_event, timeout, on_proc)


def _run_selftest_worker(project_dir: Path, td: Path, on_output, cancel_event, timeout, on_proc) -> dict:
    result_f = td / "result.json"
    log_f = td / "selftest.log"
    cmd = _child_command()
    cmd += ["--selftest", str(project_dir), str(result_f), str(log_f), "--managed-temp"]
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    proc = None

    def _report(p):
        if on_proc is not None:
            try:
                on_proc(p)
            except Exception:
                pass

    def _fail(detail):
        return {"ok": False, "how": "fail", "detail": detail, "log": "", "tried": []}

    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=creationflags)
        _report(proc)
        reader = _LogTailReader(log_f, on_output)
        t0 = time.monotonic()
        while True:
            if cancel_event is not None and cancel_event.is_set():
                _kill_proc(proc)
                reader.drain(final=True)
                return _fail("已取消自检")
            if timeout and time.monotonic() - t0 > timeout:
                _kill_proc(proc)
                reader.drain(final=True)
                return _fail(f"自检超过 {int(timeout)} 秒，已终止")
            reader.drain()
            rc = proc.poll()
            if rc is not None:
                reader.drain(final=True)
                break
            time.sleep(0.08)
        payload = None
        if result_f.is_file():
            try:
                payload = json.loads(result_f.read_text(encoding="utf-8"))
            except Exception:
                payload = None
        if isinstance(payload, dict):
            if rc != 0 and payload.get("ok"):
                return _fail(f"自检子进程退出码 {rc} 但结果标记成功，按失败处理")
            return payload
        return _fail(f"自检子进程异常退出（退出码 {rc}）")
    except Exception as exc:  # noqa: BLE001
        if proc is not None:
            _kill_proc(proc)
        return _fail(f"启动自检子进程失败：{exc}")
    finally:
        _report(None)
