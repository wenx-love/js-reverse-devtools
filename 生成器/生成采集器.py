# -*- coding: utf-8 -*-
"""生成采集器 —— 看「导出这一轮」的文件（瑞数 / 加速乐），生成一份能直接翻页拿数据的 Python 项目。

用法（图形界面，双击 启动生成器.cmd）：
    选导出目录 → 看它认出了什么 → 生成 → 得到一个「运行代码/翻页获取数据.py」

生成的是一套独立项目，运行时不依赖插件，也不依赖导出目录（导出那一轮 6 分钟就过期）：
    运行代码/翻页获取数据.py   入口：翻页取数，存 响应数据/result.json
    运行代码/collector_lib/      运行库，每个项目都一样：现场过挑战（瑞数 412 或加速乐 521）→ iv8 铸 cookie → 200 → 载入第 2 段 JS
                                 → 从页面里发 XHR，拿被改写的请求；以及签名、翻页、解析、写结果
    运行代码/site.json           按导出件认出来的站点信息（重新生成会覆盖）
    运行代码/config.json         用户的设置；写了和 site.json 同名的项，以它为准
    运行代码/一键运行.cmd        双击跑
    源码文件/                    从导出件复制的 412/200/两段 JS（给人看）
    响应数据/                    结果

这个文件是入口（界面和命令行）。代码分在：
    collector_analysis/   看导出件：接口、请求模板、翻页方式
    collector_project/    按分析结果写项目、自检
    collector_ui/         界面
    collector_data/       生成项目里带的解析、写盘和运行代码
"""
from __future__ import annotations

if __name__ == '__main__':
    # 打包版的子进程先进入任务入口，避免再次启动 GUI 或解析窗口命令行。
    import multiprocessing
    multiprocessing.freeze_support()

import json
import os
import sys
import threading
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
if not getattr(sys, "frozen", False) and str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from collector_analysis.security import UnsupportedFormError
from collector_data.diagnostics import data_warnings
from collector_project.generate import _project_safety_error, generate, prepare_project, SCRIPT_NAME, upgrade_runtime
from collector_project.selftest import selftest_with_variants
from collector_ui import create_root
from collector_ui.app import App
from project_files import ProjectError
from selftest_temp import cleanup_stale_selftests

# 下面这些入口自己用不到，留着是让测试和别的脚本照原来的名字取。
# 要替换成测试替身时，改用它的那个模块里的名字才生效。
from collector_analysis.analyze import analyze_round
from collector_analysis.files import CREDENTIALS_NAME, file_overview, find_round_dir
from collector_analysis.preflight import SUPPORTED_CONTRACT, preflight_lines
from collector_analysis.request_template import body_template_from_js, params_template_from_url_concat
from collector_data.export_analysis import signer_check
from collector_project.generate import run_cmd_text, set_project_end_page, set_project_pages
from collector_project.selftest import selftest, selftest_failure_tip
from collector_ui.task import ScriptTask
from selftest_temp import selftest_workspace


def main() -> None:
    threading.Thread(target=cleanup_stale_selftests, daemon=True).start()
    root = create_root()
    App(root)
    root.mainloop()


def _ensure_console() -> None:
    """打包版（窗口程序）和 pythonw 没有标准输出：从 一键运行.cmd 启动时接到那个控制台上，采集日志才看得见。"""
    if os.name != "nt" or (sys.stdout is not None and sys.stderr is not None):
        return
    import ctypes
    kernel32 = ctypes.windll.kernel32
    if not kernel32.AttachConsole(-1):      # -1：父进程的控制台
        kernel32.AllocConsole()
    kernel32.SetConsoleOutputCP(65001)
    try:
        sys.stdout = sys.stderr = open("CONOUT$", "w", encoding="utf-8", errors="replace", buffering=1)
    except OSError:
        pass


def _cli(argv: list[str]) -> int | None:
    """命令行（不带参数就是开界面）：--gen <导出目录> <输出目录>；--run <项目目录>；--upgrade <项目目录>..."""
    if not argv:
        return None
    if argv[0] == "--prepare" and len(argv) >= 7:
        # 子进程分析+生成入口：--prepare <导出目录> <输出目录> <起始页> <结束页> <结果JSON> <日志文件>
        rd, out_dir = Path(argv[1]), Path(argv[2])
        try:
            start_page = int(argv[3] or 1)
        except ValueError:
            start_page = 1
        try:
            end_page = int(argv[4] or 0)
        except ValueError:
            end_page = 0
        result_path, log_path = Path(argv[5]), Path(argv[6])
        log_fp = None
        try:
            log_fp = open(log_path, "w", encoding="utf-8")
        except Exception:
            log_fp = None

        def _emit(line):
            if log_fp is not None:
                try:
                    log_fp.write(line + "\n")
                    log_fp.flush()
                except Exception:
                    pass

        try:
            _emit("")
            payload = {"ok": True, "generated": prepare_project(rd, out_dir, start_page, end_page, _emit)}
        except UnsupportedFormError as exc:
            payload = {"ok": False, "blocked": True, "error": str(exc)}
        except Exception as exc:  # noqa: BLE001
            payload = {"ok": False, "error": str(exc), "tb": traceback.format_exc(limit=3).rstrip()}
        write_ok = True
        try:
            result_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        except Exception as exc:
            write_ok = False
            if log_fp is not None:
                try:
                    log_fp.write(f"\n写结果文件失败：{exc}\n")
                    log_fp.flush()
                except Exception:
                    pass
        finally:
            if log_fp is not None:
                try:
                    log_fp.close()
                except Exception:
                    pass
        return 0 if (payload.get("ok") and write_ok) else 1
    if argv[0] == "--gen" and len(argv) >= 3:
        cleanup_stale_selftests()
        try:
            r = generate(Path(argv[1]), Path(argv[2]), start_page=1, end_page=0)
        except UnsupportedFormError as exc:
            print(str(exc))
            return 2
        print("gen ok ->", r["outDir"])
        print("api:", r["info"].get("httpMethod"), r["info"].get("apiUrl"))
        _pg = r["info"].get("paging") or {}
        print("paging:", {k: v for k, v in _pg.items() if k != "formFields"})
        print("missing:", r["missing"])
        for note in r.get("notes") or []:
            print("提示：" + note)
        st = selftest_with_variants(Path(argv[2]))
        print("selftest:", "ok" if st.get("ok") else "fail", "|", st.get("detail"))
        for message in data_warnings(st):
            print("自检提醒：" + message)
        if st.get("changed"):
            print("  请求格式已切换：bodyKind =", st["changed"])
        return 0 if st.get("ok") else 1
    if argv[0] == "--selftest" and len(argv) >= 3:
        # 仅主进程显式指定托管时，才把自检临时输出放进其工作区。
        project_dir = Path(argv[1])
        result_path = Path(argv[2])
        temp_parent = result_path.parent if argv[4:] == ['--managed-temp'] else None
        if temp_parent is None:
            cleanup_stale_selftests()
        log_fp = None
        if len(argv) >= 4:
            try:
                log_fp = open(argv[3], "w", encoding="utf-8")
            except Exception:
                log_fp = None

        def _emit(text):
            if log_fp is not None:
                try:
                    log_fp.write(text)
                    log_fp.flush()
                except Exception:
                    pass

        try:
            st = selftest_with_variants(project_dir, on_output=_emit, temp_parent=temp_parent)
        except Exception:
            st = {"ok": False, "how": "fail", "detail": traceback.format_exc(limit=3), "log": ""}
        write_ok = True
        try:
            result_path.write_text(json.dumps(st, ensure_ascii=False), encoding="utf-8")
        except Exception as exc:
            write_ok = False
            if log_fp is not None:
                try:
                    log_fp.write(f"\n写结果文件失败：{exc}\n")
                    log_fp.flush()
                except Exception:
                    pass
        finally:
            if log_fp is not None:
                try:
                    log_fp.close()
                except Exception:
                    pass
        if not write_ok:
            return 2
        return 0 if st.get("ok") else 1
    if argv[0] == "--upgrade" and len(argv) >= 2:
        _ensure_console()
        failed = 0
        for name in argv[1:]:
            try:
                before, now = upgrade_runtime(Path(name))
                print(f"{name}：" + (f"已是最新（{now}）" if before == now else f"运行代码 {before} → {now}，站点信息和设置没动"))
            except ProjectError as exc:
                failed += 1
                print(f"{name}：没有升级。{exc}")
        return 1 if failed else 0
    if argv[0] == "--run" and len(argv) >= 2:
        _ensure_console()
        code_dir = Path(argv[1]) / "运行代码"
        blocked = _project_safety_error(code_dir)
        if blocked:
            print(blocked)
            return 2
        old = list(sys.path)
        sys.path.insert(0, str(code_dir))
        try:
            import runpy
            runpy.run_path(str(code_dir / SCRIPT_NAME), run_name="__main__")
        finally:
            sys.path[:] = old
        return 0
    print("用法: --gen <导出目录> <输出目录> | --prepare <导出目录> <输出目录> <起始页> <结束页> <结果JSON> <日志文件> | --selftest <项目目录> <结果JSON> [日志文件] | --run <项目目录> | --upgrade <项目目录>...")
    return 2


if __name__ == "__main__":
    _rc = _cli(sys.argv[1:])
    if _rc is None:
        main()
    else:
        raise SystemExit(_rc)
