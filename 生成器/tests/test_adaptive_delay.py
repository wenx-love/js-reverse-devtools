# -*- coding: utf-8 -*-
"""被 WAF 限流时：等一等再试，并把翻页间隔逐级调大，后面的页沿用。"""
import contextlib
import io
import sys
import tempfile
from unittest.mock import patch

from load_project import load_collector, Reply
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
_tmpdir = tempfile.TemporaryDirectory(prefix="adaptive-delay-")
out = _tmpdir.name + "/proj"
g.generate(sample("www.creditchina.gov.cn"), out, start_page=1, end_page=0)


def run_case(label, answers):
    fetcher = load_collector(out).fetcher
    answers, calls, waits = list(answers), [], []

    def fetch_once(*args):
        resp = answers.pop(0)
        calls.append(resp.status_code)
        return resp

    fetcher.fetch_once = fetch_once
    log = io.StringIO()
    with patch("time.sleep", waits.append), patch("random.uniform", return_value=0), contextlib.redirect_stdout(log):
        resp = fetcher.fetch(None, None, {}, "http://x")
        fetcher.pacer.sleep()   # 翻页时用的是调过的间隔
    print(f"\n[{label}] 状态 {resp.status_code} 请求 {calls} 等待 {waits}")
    print(log.getvalue().strip())
    return resp.status_code, calls, waits[:-1], waits[-1]


blocked = Reply("创宇盾提示您：当前访问已被云防御精准访问控制拦截。", 403)
status, calls, waits, delay = run_case("拦一次", [blocked, Reply("{}")])
assert (status, calls, waits, delay) == (200, [403, 200], [8], 1.0), (status, calls, waits, delay)
status, calls, waits, delay = run_case("拦两次", [blocked, Reply("", 429), Reply("{}")])
assert (status, calls, waits, delay) == (200, [403, 429, 200], [8, 16], 2.0), (status, calls, waits, delay)
status, calls, waits, delay = run_case("一直拦", [blocked] * 4)
assert (status, calls, waits, delay) == (403, [403] * 4, [8, 16, 30], 4.0), (status, calls, waits, delay)
status, calls, waits, delay = run_case("普通 403 不算限流", [Reply("没有权限", 403)])
assert (status, calls, waits, delay) == (403, [403], [], 0.5), (status, calls, waits, delay)
_tmpdir.cleanup()
print("ADAPTIVE DELAY TESTS PASSED")
