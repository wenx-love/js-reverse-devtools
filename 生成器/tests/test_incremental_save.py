# -*- coding: utf-8 -*-
"""每抓到一页就原子更新 result.json：中途停止、出错都保留已完成页；没有列表的网页不写 result.json。"""
import json
import sys
import tempfile
from pathlib import Path

from load_project import load_collector, Reply, run, saved
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
_tmp = tempfile.TemporaryDirectory(prefix="incremental-save-")
PAGES = {1: [{"id": "p1-1"}, {"id": "p1-2"}], 2: [{"id": "p2-1"}, {"id": "p2-2"}], 3: [{"id": "p3-1"}]}


def project(tag, source="www.creditchina.gov.cn", **settings):
    out = Path(_tmp.name) / tag
    g.generate(sample(source), out, start_page=1, end_page=0)
    return load_collector(out, **settings)


def page(n):
    return Reply({"data": {"list": PAGES[n], "total": 25}})


# ── 场景 A：正常翻 3 页，在第 3 页请求发出前检查 result.json 已有前 2 页 ──
col = project("normal", end_page=3)
seen = []


def fetch(body, url):
    n = len(seen) + 1
    seen.append(saved(col))
    return page(n)


rc, log = run(col, fetch)
before3, final = seen[2], saved(col)
assert rc == 0, log
assert before3["endPage"] == 2 and [r["id"] for r in before3["rows"]] == ["p1-1", "p1-2", "p2-1", "p2-2"], before3
assert final["endPage"] == 3 and len(final["rows"]) == 5 and final["totalCount"] == 25, final
assert log.count("已保存第") == 3, log
print("A 每页都更新: OK")

# ── 场景 B：第 3 页请求时被停止（异常退出），前 2 页仍保留，没有残留的临时文件 ──
col = project("stopped")


class Stopped(BaseException):
    pass


def fetch_until_stopped(body, url, count=[0]):
    count[0] += 1
    if count[0] == 3:
        raise Stopped
    return page(count[0])


try:
    run(col, fetch_until_stopped)
    raise AssertionError("应当在第 3 页停下")
except Stopped:
    pass
final = saved(col)
assert final["endPage"] == 2 and [r["id"] for r in final["rows"]] == ["p1-1", "p1-2", "p2-1", "p2-2"], final
assert not list(col.config.output_dir.glob(".*.tmp")), list(col.config.output_dir.iterdir())
print("B 中途停止保留已完成页: OK")

# ── 场景 C：第 3 页一直返回 500，退出码 4，前 2 页仍保留 ──
col = project("http500")
asked = []


def fetch_500(body, url):
    asked.append(1)
    return page(len(asked)) if len(asked) < 3 else Reply({"error": "boom"}, 500)


rc, log = run(col, fetch_500)
final = saved(col)
assert rc == 4 and final["endPage"] == 2 and len(final["rows"]) == 4, (rc, final)
assert len(asked) == 5, asked   # 第 3 页等两次、各再要一次
print("C 服务器出错保留已完成页: OK")

# ── 场景 D：返回的网页没有列表时不写 result.json，只存原始页 ──
col = project("html", "www.creditchina.gov.cn-政策法规", end_page=1)
rc, log = run(col, lambda body, url: Reply("<html><body>" + "内容" * 500 + "</body></html>"))
assert rc == 0 and not col.config.result_file.exists() and (col.config.output_dir / "page-1.html").is_file(), log
print("D 没有列表不写 result.json: OK")

# ── 场景 E：接口本该返回 JSON 却给了网页，不冒充成功 ──
col = project("unexpected", end_page=1)
rc, log = run(col, lambda body, url: Reply("<html><body>" + "内容" * 500 + "</body></html>"))
assert rc == 5 and not col.config.result_file.exists() and "实际返回了网页" in log, (rc, log)
print("E 该给 JSON 却给网页: OK")
_tmp.cleanup()
print("ALL INCREMENTAL SAVE TESTS PASSED")
