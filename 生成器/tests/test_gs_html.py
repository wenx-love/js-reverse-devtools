# -*- coding: utf-8 -*-
"""甘肃公共资源：数据就在网页里的列表。加 --selftest 时联网自检（用真实导出件）。"""
import json
import py_compile
import sys
import tempfile
from pathlib import Path

from load_project import load_collector
from samples import real_sample, sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
rd = sample("ggzyjy.gansu.gov.cn")
if "--selftest" in sys.argv:
    rd = real_sample("ggzyjy.gansu.gov.cn")
    if rd is None:
        print("SKIP: 没有 ggzyjy.gansu.gov.cn 的真实导出件，未联网自检")
        raise SystemExit(0)
info = g.analyze_round(rd)
for k in ("apiPath", "apiUrl", "apiMatch", "httpMethod", "apiFrom", "bodyFields", "bodyKind", "bodyTemplate",
          "paging", "htmlSpec", "htmlTotal", "hasSamples", "wrappedXhr", "captcha"):
    print(k, "=", json.dumps(info.get(k), ensure_ascii=False, default=str)[:900])
assert info.get("httpMethod") == "GET" and info.get("htmlSpec") and info.get("htmlTotal")
assert "--selftest" in sys.argv or info["htmlTotal"] == 1244, info["htmlTotal"]
print("PREFLIGHT:")
for line in g.preflight_lines(info):
    print("  ", line)

tmpdir = tempfile.TemporaryDirectory(prefix="gs-html-test-")
out = Path(tmpdir.name) / "proj"
r = g.generate(rd, out, start_page=1, end_page=0, info=info)
print("generated:", r["outDir"], "missing:", r["missing"])
config = load_collector(out).config
assert config.html_spec and "pageNum" in json.dumps([config.paging, config.body_template], ensure_ascii=False)
assert (out / "运行代码" / "config.json").is_file()
py_compile.compile(str(out / "运行代码" / "翻页获取数据.py"), doraise=True)
print("compile OK")

if "--selftest" in sys.argv:
    print("running live selftest...")
    st = g.selftest(out)
    print(json.dumps({k: v for k, v in st.items() if k != "log"}, ensure_ascii=False))
    print(st.get("log", "")[:2500])
    assert st.get("ok") is True, st
    assert int(st.get("maxPages") or 0) == -(-info["htmlTotal"] // 10), st
    formal = out / "响应数据"
    assert not (formal / "result.json").exists(), "自检不应写正式 result.json"
    assert not list(formal.glob("page-*")), "自检不应在正式目录留分页文件"
    # 自检日志里能看到解析行数与总数
    log = st.get("log") or ""
    assert "totalCount：" in log and str(info["htmlTotal"]) in log and "本页条数：" in log, log[-800:]
tmpdir.cleanup()
print("GS HTML TEST PASSED")
