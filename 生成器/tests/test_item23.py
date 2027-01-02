# -*- coding: utf-8 -*-
"""联网测试：用欧冶的真实导出件生成项目，在子进程里自检。run_all.py 加 --skip-live 时不跑。"""
import sys
import tempfile
import time
from pathlib import Path

import load_project  # noqa: F401
from collector_project.process import _run_selftest_subprocess
from samples import real_sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
rd = real_sample("www.ouyeel.com")
if rd is None:
    print("SKIP: 没有 www.ouyeel.com 的真实导出件，未联网自检")
    raise SystemExit(0)
with tempfile.TemporaryDirectory(prefix="item23-live-") as td:
    out = Path(td) / "proj"
    g.generate(rd, out)
    # 1) 自检在独立临时目录跑，不写正式 响应数据
    chunks, started = [], time.monotonic()
    st = _run_selftest_subprocess(out, on_output=chunks.append)
    print("subprocess selftest %.1fs ok=%s how=%s detail=%s maxPages=%s streamed=%d" % (
        time.monotonic() - started, st.get("ok"), st.get("how"), str(st.get("detail"))[:80], st.get("maxPages"), sum(map(len, chunks))))
    assert st.get("ok") and st.get("maxPages") and "".join(chunks), st
    assert not list((out / "响应数据").iterdir()), "自检不应写正式响应数据目录"
    # 2) 超时路径
    st2 = _run_selftest_subprocess(out, timeout=0.01)
    assert not st2.get("ok") and "超过" in str(st2.get("detail")), st2
print("SELFTEST SUBPROCESS TESTS PASSED")
