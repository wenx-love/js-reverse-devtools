# -*- coding: utf-8 -*-
"""离线验证 ecp.sgcc.com.cn：count 被当总数、index 当页码、最大页数 55 能算出并写入输入框占位文案已改。"""
import json
import pathlib
import re
import sys
import tempfile

from load_project import load_collector, Reply, run, saved
from collector_data.runtime.paging import build_body
from collector_data.runtime.picking import pick_total_found
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
repo = pathlib.Path(__file__).resolve().parents[1]
export = sample("ecp.sgcc.com.cn")
_tmpdir = tempfile.TemporaryDirectory(prefix="ecp-maxpages-")
out = pathlib.Path(_tmpdir.name) / "proj"
g.generate(export, out, start_page=1, end_page=0)
col = load_collector(out)
assert col.config.paging["page"] == ["index"] and col.config.paging["size"] == ["size"], "PAGING 未识别 index 页码"
assert col.config.end_page == 0

secret = json.loads((export / "round.secret.json").read_text(encoding="utf-8"))
sample0 = json.loads(secret["observedSamples"][0]["response"])
print("pick_total_found(sample0) =", pick_total_found(sample0))
assert pick_total_found(sample0) == sample0["resultValue"]["count"]
assert build_body(col.config, 1, 20)["index"] == 1
assert build_body(col.config, 2, 20)["index"] == 2
assert build_body(col.config, 2, 20)["size"] == 20
print("build_body page1 index =", build_body(col.config, 1, 20)["index"], "page2 index =", build_body(col.config, 2, 20)["index"])


rows = sample0["resultValue"]["searchList"]
col = load_collector(out, max_pages=2)  # 离线只跑 2 页验证日志/保存
seen_index = []


def fake_fetch(body, url):
    seen_index.append(body.get("index"))
    return Reply({"successful": True, "resultValue": {"searchList": rows, "count": 1083}})


rc, log = run(col, fake_fetch)
print("main rc =", rc, "seen index =", seen_index)
for line in log.splitlines():
    if any(t in line for t in ("totalCount", "最大页数", "本页条数", "已保存第", "已抓取条数")):
        print("  LOG:", line)
m = re.search(r"最大页数：\s*(\d+)", log)
assert m and int(m.group(1)) == 55, log
assert seen_index == [1, 2], seen_index
res = saved(col)
assert res["totalCount"] == 1083 and res["endPage"] == 2 and len(res["rows"]) == 40, (res.get("totalCount"), res.get("endPage"), len(res.get("rows") or []))
# 确认原样返回 count 的响应也能被 pick_total_found 命中
assert pick_total_found({"resultValue": {"count": 1083}}) == 1083
_tmpdir.cleanup()
print("maxPages parsed by selftest regex =", int(m.group(1)), "OK")

# 占位文案检查（UI 源码 + 实例化窗口）
ui_src = (repo / "collector_ui" / "__init__.py").read_text(encoding="utf-8")
assert "默认最大页数，可改" not in ui_src
assert "'默认最大页数' if col == 1" in ui_src
import tkinter as tk
root = g.create_root()
root.withdraw()
app = g.App(root)


def walk(w):
    yield w
    for c in w.winfo_children():
        yield from walk(c)


texts = []
for w in walk(root):
    try:
        t = w.cget("text")
        if "默认最大页数" in str(t):
            texts.append(str(t))
    except Exception:
        pass
print("placeholder labels:", texts)
assert texts == ["默认最大页数"], texts
root.destroy()
print("ALL ECP MAXPAGES / PLACEHOLDER TESTS PASSED")
