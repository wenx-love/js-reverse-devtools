# -*- coding: utf-8 -*-
"""运行 tests/ 下全部 test_*.py：每个脚本单独一个进程，几个同时跑；失败、超时、跳过分别汇总。

用法：python tests/run_all.py [--local-only | --skip-live] [--jobs N]
  --local-only：在一个进程里用 unittest 跑 test_local*.py（数据层、运行库、界面），不开子进程。
  --skip-live：跳过要联网的测试（test_item23.py 与 test_gs_html.py --selftest）。
  --jobs N：同时跑几个，默认是 CPU 核数的一半、最多 4 个。
"""
from concurrent.futures import as_completed, ThreadPoolExecutor
import os
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
TEST_TIMEOUT = 240
LIVE = {"test_item23.py": [], "test_gs_html.py": ["--selftest"]}   # 要联网的：脚本和它的参数
LIVE_ONLY = {"test_item23.py"}                                     # 没有离线部分
# 量界面卡不卡、按钮多久变化的，和别的测试抢 CPU 会误报，最后单独跑
ALONE = {"test_generate_responsive.py", "test_selftest_stream_skip_cancel.py", "test_ui_review_fixes.py"}


def run_one(name: str, *args: str) -> tuple[str, str, float, str]:
    """返回（名字, passed/failed/timed_out/skipped, 秒数, 输出）。"""
    started = time.monotonic()
    try:
        done = subprocess.run([sys.executable, "-X", "utf8", str(HERE / name), *args], stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", timeout=TEST_TIMEOUT)
        output = done.stdout or ""
        skipped = done.returncode == 0 and any(line.startswith("SKIP:") for line in output.splitlines())
        status = "skipped" if skipped else "passed" if done.returncode == 0 else "failed"
    except subprocess.TimeoutExpired as exc:
        partial = exc.stdout or b""
        status, output = "timed_out", partial.decode("utf-8", "replace") if isinstance(partial, bytes) else partial
    return " ".join([name, *args]), status, time.monotonic() - started, output


def local_only() -> int:
    import unittest
    sys.path.insert(0, str(HERE))
    suite = unittest.defaultTestLoader.discover(str(HERE), pattern="test_local*.py")
    if not suite.countTestCases():
        print("没有找到本地数据回归测试。", file=sys.stderr)
        return 2
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() and result.testsRun > len(result.skipped) else 1


def main(argv: list[str]) -> int:
    if "--local-only" in argv:
        return local_only()
    jobs = int(argv[argv.index("--jobs") + 1]) if "--jobs" in argv else min(4, max(1, (os.cpu_count() or 2) // 2))
    names = sorted(path.name for path in HERE.glob("test_*.py"))
    together = [name for name in names if name not in ALONE | LIVE_ONLY]
    results, started = [], time.monotonic()

    def report(result):
        name, status, seconds, output = result
        results.append(result)
        print(f"{status.upper():9s} {name} ({seconds:.1f}s)", flush=True)
        if status in ("failed", "timed_out"):
            print(output[-3000:], flush=True)

    with ThreadPoolExecutor(jobs) as pool:
        for future in as_completed([pool.submit(run_one, name) for name in together]):
            report(future.result())
    for name in sorted(ALONE & set(names)):
        report(run_one(name))
    for name, args in LIVE.items():
        if "--skip-live" in argv:
            report((" ".join([name, *args]), "skipped", 0.0, ""))
        else:
            report(run_one(name, *args))
    counts = {status: [name for name, got, *_ in results if got == status] for status in ("passed", "failed", "timed_out", "skipped")}
    print("\n" + "，".join(f"{len(found)} {status}" for status, found in counts.items()) + f"，{time.monotonic() - started:.1f}s")
    for status in ("failed", "timed_out", "skipped"):
        if counts[status]:
            print(f"{status}: {'、'.join(counts[status])}")
    return 1 if counts["failed"] or counts["timed_out"] else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    raise SystemExit(main(sys.argv[1:]))
