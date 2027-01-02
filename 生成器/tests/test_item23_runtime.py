# -*- coding: utf-8 -*-
"""采集时的停止依据和续采：总条数、总页数 / hasNext、总数前后不一致、游标翻页。"""
import json
import sys
import tempfile
from pathlib import Path

from load_project import load_collector, Reply, run, saved
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
_tmpdir = tempfile.TemporaryDirectory(prefix="item23-runtime-")
proj = Path(_tmpdir.name) / "proj"
g.generate(sample("www.ouyeel.com"), proj, start_page=1, end_page=0)
# 下面的假响应按「页码从 0 开始、每页 10 条」写，固定住，不跟着样本点开的接口变
m = load_collector(proj, page_size=10)
m.config.paging = {**m.config.paging, "zeroBased": True}


def run_main(calls, fake_fetch):
    return run(m, lambda body, url: fake_fetch(body, calls), href="https://x.test/page")


def clear():
    for path in (m.config.result_file, *m.config.export_paths.values()):
        path.unlink(missing_ok=True)


def page_of(body):
    cj = body.get("criteriaJson")
    if isinstance(cj, str):
        cj = json.loads(cj)
    return cj.get("pageIndex")

# 1) totalCount stop + resume
def fetch_norm(body, calls):
    p = page_of(body)
    calls.append(p)
    n = 5 if p == 3 else 10
    rows = [{"id": p * 10 + i, "name": f"item-{p}-{i}"} for i in range(n)]
    return Reply({"totalCount": 35, "data": rows})

clear()
calls = []
rc, log = run_main(calls, fetch_norm)
print("=== fresh run ==="); print(log[-700:])
assert rc == 0 and calls == [0, 1, 2, 3], calls
data = saved(m)
assert data["totalCount"] == 35 and data["endPage"] == 4 and len(data["rows"]) == 35
assert len(m.config.export_paths["jsonl"].read_text(encoding="utf-8").splitlines()) == 35

# resume: 保留前 2 页(20 条)，删掉后面，endPage=2
data["rows"] = data["rows"][:20]; data["endPage"] = 2
m.config.result_file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
calls = []
rc, log = run_main(calls, fetch_norm)
print("=== resume run ==="); print(log[-700:])
assert rc == 0 and calls == [2, 3], calls
data = saved(m)
print("resumed rows:", len(data["rows"]), "endPage:", data["endPage"], "total:", data["totalCount"])
assert len(data["rows"]) == 35 and data["endPage"] == 4
assert len(m.config.export_paths["jsonl"].read_text(encoding="utf-8").splitlines()) == 35
assert "从第 3 页继续" in log

# 2) totalPages / hasNext
def fetch_pages_meta(body, calls):
    p = page_of(body)
    calls.append(p)
    rows = [{"id": p * 10 + i} for i in range(10)]
    return Reply({"data": rows, "totalPages": 3, "hasNext": p < 2})

clear()
calls = []
rc, log = run_main(calls, fetch_pages_meta)
print("=== totalPages/hasNext run ==="); print(log[-600:])
assert rc == 0 and calls == [0, 1, 2], calls
assert "最大页数： 3" in log and "hasNext" in log
data = saved(m)
assert len(data["rows"]) == 30 and data["endPage"] == 3

# 3) 总数不一致提醒（保持第 1 页总数）
def fetch_unstable(body, calls):
    p = page_of(body)
    calls.append(p)
    return Reply({"totalCount": 35 if p == 0 else 999, "data": [{"id": p * 10 + i} for i in range(10)]})
clear()
calls = []
rc, log = run_main(calls, fetch_unstable)
print("=== unstable total run ==="); print(log[-700:])
assert rc == 0 and calls == [0, 1, 2, 3], calls
assert "不一致" in log and "仍按 35 计算" in log
data = saved(m)
assert data["totalCount"] == 35

# 4) cursor pagination runtime
m.config.paging = {"cursor": ["nextCursor"], "mode": "cursor", "page": None, "size": None, "search": None}
m.config.body_template = {"nextCursor": "", "size": 10}
m.config.json_fields = []
cursor_calls = []
def fetch_cursor(body, calls):
    cur = body.get("nextCursor") or ""
    cursor_calls.append(cur)
    if cur == "": return Reply({"data": [{"id": 1}, {"id": 2}], "nextCursor": "c2"})
    if cur == "c2": return Reply({"data": [{"id": 3}, {"id": 4}], "nextCursor": "c3"})
    return Reply({"data": [{"id": 5}], "nextCursor": ""})
clear()
calls = []
rc, log = run_main(calls, fetch_cursor)
print("=== cursor run ==="); print(log[-700:])
print("cursor_calls:", cursor_calls)
assert rc == 0 and cursor_calls == ["", "c2", "c3"], cursor_calls
assert "没有返回下一页游标" in log
data = saved(m)
assert len(data["rows"]) == 5
_tmpdir.cleanup()
print("ITEM 2/3 RUNTIME TESTS PASSED")
