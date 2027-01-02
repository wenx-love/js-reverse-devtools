"""主窗口的行为：扫描、生成、运行、停止。"""
from __future__ import annotations

import os
import re
import stat
import sys
import threading
import time
import tkinter as tk
import traceback
import webbrowser
from pathlib import Path
from queue import Empty, Queue
from tkinter import filedialog

from collector_analysis.analyze import analyze_round
from collector_analysis.files import file_overview, find_round_dir
from collector_analysis.preflight import preflight_lines
from collector_data.diagnostics import data_warnings
from collector_project.generate import _project_safety_error, set_project_end_page, set_project_pages
from collector_project.process import _kill_proc, _run_prepare_subprocess, _run_selftest_subprocess
from collector_project.selftest import selftest_failure_tip
from collector_ui import Window
from collector_ui.task import ScriptTask


def _saved_outputs(folder: Path) -> dict[Path, tuple[int, int, int]]:
    """只记录正式数据文件的版本，排除自检、上次运行留下的旧结果和临时文件。"""
    files = {}
    try:
        for path in folder.iterdir():
            if path.name != 'result.json' and not re.fullmatch(r'page-\d+\.(html|txt|bin)', path.name):
                continue
            try:
                info = path.stat(follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISREG(info.st_mode):
                files[path] = (info.st_mtime_ns, info.st_ino, info.st_size)
    except OSError:
        pass
    return files


class App:
    _SELECT_EXPORT = "还没有选择导出目录。请点击「选择目录」或「扫描」。"
    _MISSING_EXPORT = "未找到完整的导出文件。请确认目录中有 round.json，以及 412.html 或 seed.html。"
    _INVALID_START = "起始页格式不对。请填写大于或等于 1 的整数。"
    _INVALID_END = "结束页格式不对。请填写正整数，留空或填 0 则自动确定结束页。"

    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.round_var = tk.StringVar()
        self.out_var = tk.StringVar()
        self._selected_export_dir = ''
        self._showing_scan_path = False
        self.start_var = tk.StringVar(value="1")
        self.end_var = tk.StringVar(value="")
        self.generated: Path | None = None
        self._scan_stop: threading.Event | None = None
        self._task: ScriptTask | None = None
        self._task_poll: str | None = None
        self._gen_busy = False
        self._gen_thread: threading.Thread | None = None
        self._gen_queue: Queue | None = None
        self._gen_poll: str | None = None
        self._gen_started = 0.0
        self._gen_cancel: threading.Event | None = None
        self._gen_token = 0
        self._gen_cancelling = False
        self._gen_cancel_started = 0.0
        self._gen_timeout_noted = False
        self._gen_snapshot: dict | None = None
        self._generated_start = 1
        self._generated_end = 0
        self._active_proc = None
        self._proc_lock = threading.Lock()
        self._closing = False
        # 分析生成和自检各在一个子进程里跑；测试换掉这两项来代替子进程
        self.run_prepare = _run_prepare_subprocess
        self.run_selftest = _run_selftest_subprocess
        self.view = Window(self)
        self.text = self.view.text
        self.round_var.trace_add('write', self._export_dir_changed)
        self.root.bind('<Destroy>', self._on_destroy, add='+')

    def _set_active_proc(self, proc) -> None:
        """记录当前生成/自检子进程；窗口已关闭时新发现的子进程立刻终止。"""
        if self._closing and proc is not None:
            _kill_proc(proc)
            return
        with self._proc_lock:
            self._active_proc = proc
        if self._closing and proc is not None:
            with self._proc_lock:
                if self._active_proc is proc:
                    self._active_proc = None
            _kill_proc(proc)

    def _kill_active_proc(self) -> None:
        with self._proc_lock:
            proc = self._active_proc
            self._active_proc = None
        if proc is not None:
            _kill_proc(proc)

    def _on_destroy(self, event) -> None:
        if event.widget is not self.root:
            return
        self._closing = True
        self._cancel_scan()
        if self._task_poll is not None:
            self.root.after_cancel(self._task_poll)
            self._task_poll = None
        if self._gen_poll is not None:
            self.root.after_cancel(self._gen_poll)
            self._gen_poll = None
        if self._gen_cancel is not None:
            self._gen_cancel.set()
            self._gen_cancel = None
        self._kill_active_proc()
        # 关窗后主线程即将退出，给后台线程时间回收已终止子进程的临时文件。
        if self._gen_thread is not None and self._gen_thread.is_alive():
            self._gen_thread.join(timeout=0.5)
        self._gen_queue = None
        self._gen_busy = False
        if self._task is not None:
            self._task.close()
            self._task = None

    def log(self, s: str, tag: str = '') -> None:
        self.view.append_log(s.rstrip('\r\n') + '\n', tag=tag)

    def _export_dir_changed(self, *_) -> None:
        if self._showing_scan_path:
            return
        self._cancel_scan()
        folder = self.round_var.get().strip().strip('"')
        output = self.out_var.get().strip().strip('"')
        # 只更新默认值，保留用户另选的输出目录。
        if not output or output == self._selected_export_dir:
            self.out_var.set(folder)
        if folder != self._selected_export_dir:
            # 换了导出目录：结束页清空，等自检出新的最大页数后自动填入；旧项目的运行资格作废
            self.end_var.set("")
            self.generated = None
            self.view.set_runnable(False)
            if self._gen_busy and not self._gen_cancelling and not self._closing:
                self._cancel_generate("导出目录已变更，正在取消旧任务…")
        self._selected_export_dir = folder

    def _show_scan_path(self, match: Path | None) -> None:
        # 只回显子目录；手选的根目录仍用于重新扫描和确定默认输出位置。
        shown = self._selected_export_dir
        if match is not None and match != Path(shown):
            shown = match.as_posix() if '/' in shown else str(match)
        if self.round_var.get() != shown:
            self._showing_scan_path = True
            try:
                self.round_var.set(shown)
            finally:
                self._showing_scan_path = False
        self.view.export_entry.icursor('end')
        self.view.export_entry.xview_moveto(1.0)

    def _cancel_scan(self, *_):
        if self._scan_stop is not None:
            self._scan_stop.set()

    def on_scan(self) -> None:
        if self._scan_stop is not None:
            self._cancel_scan()
            return
        raw = self._selected_export_dir
        if not raw:
            raw = filedialog.askdirectory(title='选择要扫描的目录（包含子目录）', mustexist=True)
            if not raw:
                return
            self.round_var.set(raw)
        folder = Path(raw)
        stop = self._scan_stop = threading.Event()
        result = Queue()
        self.view.scan_button.configure(text='停止')
        self.text.delete('1.0', 'end')
        self.log(f'正在扫描：{folder}', 'section')

        def collect():
            try:
                lines = file_overview(folder, stop)
                match = None if stop.is_set() else find_round_dir(folder, stop_event=stop)
                pf = []
                if match is not None and not stop.is_set():
                    try:
                        pf = preflight_lines(analyze_round(match))
                    except Exception:
                        pf = []
                result.put((lines, match, pf))
            except (OSError, ValueError):
                result.put((['无法读取所选目录，请检查路径和访问权限。'], None, []))

        def finish():
            try:
                lines, match, pf = result.get_nowait()
            except Empty:
                self.root.after(60, finish)
                return
            self._scan_stop = None
            self.view.scan_button.configure(text='扫描')
            if stop.is_set():
                self.log('扫描已停止。', 'warning')
            else:
                self._show_scan_path(match)
                self.text.delete('1.0', 'end')
                self.log('扫描结果', 'section')
                self.view.append_log('\n'.join(pf + lines) + '\n')
                self.text.yview_moveto(0)

        threading.Thread(target=collect, daemon=True).start()
        self.root.after(60, finish)

    def on_pick(self) -> None:
        d = filedialog.askdirectory(title="选择导出目录（扫描时包含子目录）", mustexist=True)
        if d:
            self.round_var.set(d)

    def on_pick_out(self) -> None:
        d = filedialog.askdirectory(title="选输出目录（生成的采集项目放这里）")
        if d:
            self.out_var.set(d)

    def _round(self) -> Path | None:
        raw = self._selected_export_dir
        if not raw or not Path(raw).is_dir():
            self.log(self._SELECT_EXPORT, 'warning')
            return None
        rd = find_round_dir(Path(raw))
        if rd is None:
            self.log(self._MISSING_EXPORT, 'error')
            return None
        if rd != Path(raw):
            self._show_scan_path(rd)
            self.log(f"在所选目录下找到导出的这一轮：{rd.name}", 'detail')
        return rd


    def on_generate(self) -> None:
        if self._task is not None or self._gen_busy or self._closing:
            return
        self.generated = None
        self.view.set_runnable(False)
        raw_dir = self._selected_export_dir
        if not raw_dir or not Path(raw_dir).is_dir():
            self.log(self._SELECT_EXPORT, 'warning')
            return
        raw_path = Path(raw_dir)
        out_raw = self.out_var.get().strip().strip('"')
        end_raw = self.end_var.get().strip()
        requested_end = 0
        if end_raw and end_raw not in ("0", "自动"):
            try:
                requested_end = int(end_raw)
            except ValueError:
                self.log(self._INVALID_END, 'warning')
                return
            if requested_end < 1:
                requested_end = 0
        try:
            start_page = int(self.start_var.get())
        except ValueError:
            start_page = 1
        if start_page < 1:
            self.log(self._INVALID_START, 'warning')
            return

        self._gen_token += 1
        token = self._gen_token
        snapshot = {"token": token, "round": str(raw_path), "out": out_raw,
                    "ui_round": self.round_var.get().strip().strip('"') or str(raw_path),
                    "start": start_page, "end": requested_end}
        msg_q: Queue = Queue()
        cancel = threading.Event()
        self._gen_queue = msg_q
        self._gen_cancel = cancel
        self._gen_busy = True
        self._gen_cancelling = False
        self._gen_cancel_started = 0.0
        self._gen_timeout_noted = False
        self._gen_snapshot = snapshot
        self._gen_started = time.monotonic()
        self.view.set_generating(True)
        self.log('生成采集代码', 'section')

        def stream_selftest(text: str) -> None:
            msg_q.put(("selftest_log", text))

        def stream_prepare(text: str) -> None:
            msg_q.put(("prepare_log", text))

        def cancelled():
            return cancel.is_set() or self._closing

        def post_cancelled():
            msg_q.put(("cancelled", {"token": token}))

        def worker() -> None:
            try:
                if cancelled():
                    post_cancelled()
                    return
                # 2026-12-20：目录定位也放到后台线程（大目录遍历不占 UI 主线程），并可随取消中止。
                rd = find_round_dir(raw_path, stop_event=cancel)
                if cancelled():
                    post_cancelled()
                    return
                if rd is None:
                    msg_q.put(("fail", {"token": token,
                                        "msg": self._MISSING_EXPORT,
                                        "tb": ""}))
                    return
                out_path = Path(out_raw) if out_raw else rd
                msg_q.put(("resolved", {"token": token, "round": str(rd), "out": str(out_path),
                                        "need_show": rd != raw_path, "need_set_out": not out_raw}))
                if cancelled():
                    post_cancelled()
                    return
                prep = self.run_prepare(rd, out_path, start_page, requested_end,
                                        on_output=stream_prepare, cancel_event=cancel, timeout=120,
                                        on_proc=self._set_active_proc)
                if cancelled():
                    post_cancelled()
                    return
                if not prep.get("ok"):
                    msg_q.put(("fail", {"token": token, "msg": prep.get("error") or "生成失败",
                                        "tb": prep.get("tb") or prep.get("error") or ""}))
                    return
                payload = dict(prep.get("generated") or {})
                payload["token"] = token
                payload["startPage"] = start_page
                payload["requestedEnd"] = requested_end
                payload["outDir"] = payload.get("outDir") or str(out_path)
                msg_q.put(("generated", payload))
                if cancelled():
                    post_cancelled()
                    return
                try:
                    st = self.run_selftest(out_path, on_output=stream_selftest, cancel_event=cancel,
                                           on_proc=self._set_active_proc)
                except Exception:
                    st = {"ok": False, "detail": traceback.format_exc(limit=2)}
                if cancelled():
                    post_cancelled()
                    return
                msg_q.put(("done", {"token": token, "st": st, "out": str(out_path),
                                    "requested_end": requested_end, "start_page": start_page}))
            except Exception as exc:  # noqa: BLE001
                if cancelled():
                    post_cancelled()
                else:
                    msg_q.put(("fail", {"token": token, "msg": str(exc),
                                        "tb": traceback.format_exc(limit=3).rstrip()}))

        self._gen_thread = threading.Thread(target=worker, daemon=True)
        self._gen_thread.start()
        self._gen_poll = self.root.after(60, self._poll_generate)

    def _poll_generate(self) -> None:
        self._gen_poll = None
        q = self._gen_queue
        if q is None or not self._gen_busy:
            return
        try:
            while True:
                kind, payload = q.get_nowait()
                if kind in ("prepare_log", "selftest_log"):
                    self.view.append_log(payload)
                elif kind == "resolved":
                    if payload.get("token") != self._gen_token:
                        continue
                    if self._gen_snapshot is not None:
                        self._gen_snapshot["round"] = payload["round"]
                        self._gen_snapshot["out"] = payload["out"]
                    if payload.get("need_show"):
                        self._show_scan_path(Path(payload["round"]))
                        self.log(f"在所选目录下找到导出的这一轮：{Path(payload['round']).name}", 'detail')
                        if self._gen_snapshot is not None:
                            self._gen_snapshot["ui_round"] = self.round_var.get().strip().strip('"')
                    if payload.get("need_set_out") and not self.out_var.get().strip():
                        self.out_var.set(payload["out"])
                elif kind == "generated":
                    if payload.get("token") != self._gen_token:
                        continue
                    self.log(f"输出目录：{payload['outDir']}")
                    self.log(f"采集接口：{payload['method']} {payload['apiUrl']}", 'detail')
                    self.log("翻页配置：运行代码/config.json", 'detail')
                    self.log("站点信息：运行代码/site.json（要改就在 config.json 里写同名项）", 'detail')
                    for note in payload.get("notes") or []:
                        self.log(note, 'warning')
                    if payload["missing"]:
                        names = {"apiPath": "apiUrl", "bodyFields": "bodyTemplate"}
                        self.log("缺少配置：" + "、".join(names.get(x, x) for x in payload["missing"])
                                 + "。可在 运行代码/config.json 里补上。", 'warning')
                    self.log("自检（第 1 页）：运行中…（最多核对两页）", 'section')
                elif kind == "done":
                    if payload.get("token") != self._gen_token:
                        continue
                    self._finish_generate(payload)
                    return
                elif kind == "cancelled":
                    if payload.get("token") != self._gen_token:
                        continue
                    self._finish_generate(None, cancelled=True)
                    return
                elif kind == "fail":
                    if payload.get("token") != self._gen_token:
                        continue
                    self.log(f"生成失败：{payload['msg']}", 'error')
                    if payload.get("tb") and payload["tb"] != payload["msg"]:
                        self.log(payload["tb"], 'detail')
                    self._finish_generate(None)
                    return
        except Empty:
            pass
        now = time.monotonic()
        if not self._gen_cancelling and now - self._gen_started > 180.0:
            self._gen_timeout_noted = True
            self._cancel_generate("自检运行超过 180 秒仍未结束，正在请求停止…")
        elif self._gen_cancelling and now - self._gen_cancel_started > 5.0:
            self._kill_active_proc()
            self.log("后台任务未在 5 秒内退出。已终止子进程，界面不再等待。", 'warning')
            self._finish_generate(None, cancelled=True, already_logged=True)
            return
        self._gen_poll = self.root.after(60, self._poll_generate)

    def _cancel_generate(self, reason: str | None = None) -> None:
        """请求取消：保持生成中状态并禁用按钮，等后台线程/子进程真正退出后再解锁，避免新旧任务重叠。"""
        if not self._gen_busy or self._gen_cancelling:
            return
        self._gen_cancelling = True
        self._gen_cancel_started = time.monotonic()
        if self._gen_cancel is not None:
            self._gen_cancel.set()
        self.view.set_generating_cancelling(True)
        if self._gen_poll is None:
            self._gen_poll = self.root.after(60, self._poll_generate)
        self.log(reason or "正在取消生成/自检…", 'warning')

    def _finish_generate(self, payload: dict | None, cancelled: bool = False, already_logged: bool = False) -> None:
        self._gen_queue = None
        self._gen_cancel = None
        self._gen_busy = False
        self._gen_cancelling = False
        self._gen_cancel_started = 0.0
        snap = self._gen_snapshot
        self._gen_snapshot = None
        self.view.set_generating(False)
        if cancelled:
            self.generated = None
            self.view.set_runnable(False)
            if not already_logged:
                self.log("已取消生成/自检。", 'warning')
            return
        if not payload:
            self.view.set_runnable(False)
            return
        if snap:
            if payload.get("token") != snap.get("token"):
                self.log("任务编号已变更，已忽略旧任务结果。", 'warning')
                self.generated = None
                self.view.set_runnable(False)
                return
            cur_round = self.round_var.get().strip().strip('"')
            cur_out = self.out_var.get().strip().strip('"')
            if cur_round and snap.get("ui_round") and Path(cur_round) != Path(snap["ui_round"]):
                self.log("导出目录已变更，已忽略旧任务结果。", 'warning')
                self.generated = None
                self.view.set_runnable(False)
                return
            if cur_out and Path(cur_out) != Path(snap["out"]):
                self.log("输出目录已变更，已忽略旧任务结果。", 'warning')
                self.generated = None
                self.view.set_runnable(False)
                return
        st = payload.get("st") or {}
        out = payload["out"]
        requested_end = int(payload.get("requested_end") or 0)
        start_page = int(payload.get("start_page") or (snap or {}).get("start") or 1)
        sync_failed = False
        for message in data_warnings(st):
            self.log("自检提醒：" + message, 'warning')
        if st.get("ok"):
            self.log(f"自检通过（{st.get('how')}）：{st.get('detail')}（仅验证样本，未核验全量完整性）", 'success')
            if st.get("changed"):
                self.log(f"请求格式已切换：bodyKind = {st['changed']}", 'detail')
            max_pages = int(st.get("maxPages") or 0)
            if max_pages > 0:
                if requested_end == 0:
                    if set_project_end_page(Path(out), max_pages):
                        self.end_var.set(str(max_pages))
                        self.log(f"结束页：{max_pages}（已按最大页数填写，可修改）", 'value')
                    else:
                        sync_failed = True
                        self.log(f"结束页同步失败：无法将最大页数 {max_pages} 写入 config.json 或脚本。", 'error')
                elif requested_end > max_pages:
                    self.log(f"提醒：结束页 {requested_end} 超过最大页数 {max_pages}。采集将在最后一页自动停止。", 'warning')
                else:
                    self.log(f"结束页：{requested_end}（最大页数 {max_pages}）", 'value')
            else:
                if requested_end == 0:
                    self.log("未能确定最大页数，结束页已设为自动。", 'warning')
                else:
                    self.log(f"结束页：{requested_end}（总页数未知，遇到空页会提前停止）", 'value')
            self._generated_start = start_page
            self._generated_end = (max_pages if (requested_end == 0 and max_pages > 0 and not sync_failed)
                                   else (requested_end if requested_end else 0))
        else:
            detail = str(st.get('detail') or '未返回自检结果。').rstrip()
            if detail.startswith('Traceback (') and '\n' in detail:
                trace, _, detail = detail.rpartition('\n')
                self.log(trace, 'detail')
            self.log(f"自检失败：{detail}", 'error')
            if st.get("tried"):
                self.log("试过：" + "、".join(f"{t['kind']}(\u2713)" if t["ok"] else f"{t['kind']}(\u2717)" for t in st["tried"]), 'detail')
            self.log("提示：" + selftest_failure_tip(st).removeprefix("自检失败："))
        if st.get("ok") and not sync_failed:
            self.generated = Path(out)
            self.view.set_runnable(True)
            self.log("生成完成，可以点击「运行采集」。", 'success')
        elif st.get("ok") and sync_failed:
            self.generated = None
            self.view.set_runnable(False)
            self.log("「运行采集」已禁用。请检查文件写入权限后重新生成。", 'error')
        else:
            self.view.set_runnable(False)
            self.log("自检未通过，「运行采集」已禁用。请按提示调整后重新生成。", 'error')

    def on_run(self) -> None:
        if self._task is not None:
            return
        if not self.generated or not self.view.runnable:
            self.log("自检未通过，不能运行采集。请先重新生成并通过自检。", 'warning')
            return
        code_dir = self.generated / "运行代码"
        script = code_dir / "翻页获取数据.py"
        if not script.exists():
            self.generated = None
            self.view.set_runnable(False)
            self.log(f"找不到采集脚本，请重新生成。\n脚本路径：{script}", 'error')
            return
        blocked = _project_safety_error(code_dir)
        if blocked:
            self.generated = None
            self.view.set_runnable(False)
            self.log(blocked, 'error')
            return
        # 运行前按界面输入统一校验并同步起始页/结束页（生成后改过输入框也生效）
        try:
            start_page = int(self.start_var.get() or 1)
        except ValueError:
            self.log(self._INVALID_START, 'warning')
            return
        end_raw = self.end_var.get().strip()
        end_page = 0
        if end_raw and end_raw not in ("0", "自动"):
            try:
                end_page = int(end_raw)
            except ValueError:
                self.log(self._INVALID_END, 'warning')
                return
            if end_page < 0:
                end_page = 0
        if start_page < 1 or (end_page and end_page < start_page):
            self.log(self._INVALID_START if start_page < 1 else
                     f"页码范围不对。结束页 {end_page} 不能小于起始页 {start_page}。", 'warning')
            return
        if start_page != self._generated_start or end_page != self._generated_end:
            if not set_project_pages(self.generated, start_page, end_page):
                self.log("页码同步失败，未启动采集。请检查 config.json 和脚本的写入权限。", 'error')
                return
            self._generated_start = start_page
            self._generated_end = end_page
            self.log(f"已按界面输入同步页码：起始页 {start_page}，结束页 {end_page or '自动'}。", 'detail')
        self._cancel_scan()
        self._result_dir = script.resolve().parent.parent / '响应数据'
        self._previous_outputs = _saved_outputs(self._result_dir)
        try:
            self._task = ScriptTask(script)
        except Exception as exc:
            self.log(f"采集启动失败：{exc}", 'error')
            return
        self.view.set_running(True)
        # 有旧结果时，等脚本校验断点后再显示本次实际起始页。
        first = '' if (self._result_dir / 'result.json') in self._previous_outputs else f'起始页：{start_page}    '
        self.log(f"开始运行采集    {first}结束页：{end_page or '自动'}", 'section')
        self._task_poll = self.root.after(80, self._poll_task)

    def on_stop(self) -> None:
        if self._gen_busy:
            self._cancel_generate()
            return
        task = self._task
        if task is None or task.stopping:
            return
        try:
            if task.stop():
                self.view.set_running(True, stopping=True)
                self.log("正在停止采集…", 'warning')
        except OSError as exc:
            self.log(f"停止采集失败：{exc}", 'error')

    def _poll_task(self) -> None:
        self._task_poll = None
        task = self._task
        if task is None:
            return
        text, code = task.poll()
        if text:
            self.view.append_log(text)
        if code is None:
            self._task_poll = self.root.after(80, self._poll_task)
            return
        try:
            task.close()
        finally:
            self._task = None
            self.view.set_running(False)
        if task.stopping:
            self.log("采集已停止。已完成的页面会保留，当前未完成的页面不会保存。", 'warning')
        elif code == 0:
            self.log("采集结束（退出码 0）。", 'success')
        elif code == 7:
            self.log("数据核对未通过（退出码 7）。请查看上方页码和停止原因。", 'error')
        else:
            self.log(f"采集结束（退出码 {code}）。任务异常退出，请查看上方错误信息。", 'error')
        outputs = _saved_outputs(self._result_dir)
        changed = [p for p, version in outputs.items() if self._previous_outputs.get(p) != version]
        if changed:
            # 优先打开汇总文件；只有分页面文件时，打开最后保存的一页。
            path = max(changed, key=lambda p: (p.name == 'result.json', outputs[p][0]))
            self.view.show_result(path, lambda: self._open_result(path))

    def _open_result(self, path: Path) -> None:
        try:
            if not path.is_file() or path.is_symlink():
                self.view.hide_result()
                self.log(f'找不到保存的文件：{path}', 'error')
                return
            if sys.platform == 'win32':
                os.startfile(str(path))
            else:
                webbrowser.open(path.as_uri())
        except OSError as exc:
            self.log(f'打开文件失败：{exc}', 'error')
