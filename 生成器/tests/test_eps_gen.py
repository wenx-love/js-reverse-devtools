# -*- coding: utf-8 -*-
"""太平保险：请求体、响应体是瑞数加密信封，请求模板从页面脚本反推。"""
import json
import pathlib
import py_compile
import sys
import tempfile

from load_project import load_collector
from collector_analysis.preflight import _template_page_size
from samples import all_samples, sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
d = sample("eps.cntaiping.com")
info = g.analyze_round(d)
print("apiUrl:", info["apiUrl"])
print("wrappedXhr:", info.get("wrappedXhr"))
print("bodyFields:", info.get("bodyFields"))
print("paging:", json.dumps(info.get("paging"), ensure_ascii=False))
print("bodyTemplate:", json.dumps(info.get("bodyTemplate"), ensure_ascii=False))
assert info.get("wrappedXhr") is True
assert info["paging"]["page"] == ["pageNo"] and info["paging"]["size"] == ["pageSize"]
assert info["paging"]["mode"] == "index" and info["paging"]["zeroBased"] is False
tpl = info["bodyTemplate"]
assert tpl["pageNo"] == 1 and tpl["pageSize"] == 10
assert tpl["dto"]["siteId"] == "725" and tpl["dto"]["categoryId"] == "229,230,231,232,233"
assert _template_page_size(info) == 10

_tmpdir = tempfile.TemporaryDirectory(prefix="eps-gen-")
out = pathlib.Path(_tmpdir.name) / "proj"
r = g.generate(d, out, start_page=1, end_page=0)
print("\ngenerated:", r["outDir"], "missing:", r["missing"])
config = load_collector(out).config
assert config.wrapped_xhr is True
assert config.page_size == 10
assert config.paging["page"] == ["pageNo"] and config.paging["size"] == ["pageSize"]
py_compile.compile(str(out / "运行代码" / "翻页获取数据.py"), doraise=True)
print("generated files compile OK")

# 别的样本不受影响：只有 eps 和文献检索这类真用信封的站是 wrappedXhr
wrapped = {name for name, path in all_samples().items() if g.analyze_round(path)["wrappedXhr"]}
print("wrapped:", wrapped)
assert wrapped == {"eps.cntaiping.com"}, wrapped
_tmpdir.cleanup()
print("OK")
