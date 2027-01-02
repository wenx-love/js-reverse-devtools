# -*- coding: utf-8 -*-
"""直接导入当前生产代码验证 JS 请求模板解析（不再复制一份解析函数做自测）。"""
import json
import sys

import load_project  # noqa: F401
from collector_analysis.jsvalues import _parse_js_object_literal, _html_input_defaults
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

# 1) 生产代码 _parse_js_object_literal
src = 'data: JSON.stringify({a:1,b:"x",c:{d:true}}), complete: true'
brace = src.index("{")
shape, end = _parse_js_object_literal(src, brace)
assert isinstance(shape, dict) and shape.get("a") == 1, shape
assert shape.get("b") == ("lit", "x") and shape["c"]["d"] == ("lit", True), shape
assert isinstance(end, int) and end > brace

# 2) 生产代码 body_template_from_js 对 eps 导出件的解析
d = sample("eps.cntaiping.com")
meta = json.loads((d / "round.json").read_text(encoding="utf-8"))
tpl = g.body_template_from_js(d, meta, "/cms/api/dynamicData/queryContentPage")
print("tpl:", json.dumps(tpl, ensure_ascii=False)[:300])
assert isinstance(tpl, dict), tpl
assert tpl.get("pageNo") == 1 and tpl.get("pageSize") == 10, tpl
assert isinstance(tpl.get("dto"), dict) and tpl["dto"].get("siteId") == "725", tpl
assert _html_input_defaults(d, meta) == {} or isinstance(_html_input_defaults(d, meta), dict)

# 3) analyze_round 端到端使用同一结果
info = g.analyze_round(d)
assert info["bodyTemplate"]["pageNo"] == 1 and info["bodyTemplate"]["pageSize"] == 10
assert info["bodyTemplate"]["dto"]["siteId"] == "725"
assert info["paging"]["page"] == ["pageNo"] and info["paging"]["size"] == ["pageSize"]
print("JS TPL EXTRACT TESTS PASSED")
