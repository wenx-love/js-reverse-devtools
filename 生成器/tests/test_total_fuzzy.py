# -*- coding: utf-8 -*-
"""从响应里认总条数：精确名字优先，其次打分，小于本页条数的不算。"""
import json
import sys

import load_project  # noqa: F401
from collector_data.runtime.picking import find_rows, pick_total_found
from samples import sample

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
cases = [
    ({"totalCount": 100, "shopCount": 56}, 10, 100),
    ({"shopCount": 56, "items": [1]*10}, 10, 56),
    ({"goodsCount": 25}, 10, 25),
    ({"pageCount": 5, "totalPage": 5, "pageSize": 10, "rows": [1]*10}, 10, None),
    ({"shopCount": 3, "rows": [1]*10}, 10, None),
    ({"data": {"resultCount": 33}}, 10, 33),
]
for obj, rl, exp in cases:
    got = pick_total_found(obj, rows_len=rl)
    print(obj, "->", got, "exp", exp)
    assert got == exp
# 真实站点的样例
rd = sample("www.ouyeel.com")
sec = json.loads((rd / "round.secret.json").read_text(encoding="utf-8"))
clicked = json.loads((rd / "round.json").read_text(encoding="utf-8"))["clickedRequest"]["path"]
s = next(x for x in sec["observedSamples"] if x["path"] == clicked)
payload = json.loads(s["response"])
# 期望值按点开的接口取：queryShop 是店铺数，queryCommodityResult 的总数在 count
expected_total = 56 if clicked.endswith("/queryShop") else int(payload["count"])
rows = find_rows(payload)[1]
print("ouyeel actual rows:", len(rows), "total:", pick_total_found(payload, rows_len=len(rows)))
assert pick_total_found(payload, rows_len=len(rows)) == expected_total
print("PICK TOTAL FUZZY TESTS PASSED")
