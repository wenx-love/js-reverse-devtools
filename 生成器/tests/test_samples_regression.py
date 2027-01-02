# -*- coding: utf-8 -*-
"""固定样本回归：analyze_round + preflight_lines 的结果与 samples_expected.json 一致；自检失败提示的分类。离线。
有意改了识别规则时：python tests/make_samples_snapshot.py 重新生成，并核对差异。"""
import json
import sys

from make_samples_snapshot import EXPECTED, snapshot
from samples import all_samples
from collector_project.selftest import selftest_failure_tip

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
expected = json.loads(EXPECTED.read_text(encoding="utf-8"))
samples = all_samples()
assert set(samples) == set(expected), f"样本和快照对不上：{sorted(set(samples) ^ set(expected))}"
changed = 0
for name, path in samples.items():
    got, want = snapshot(path), expected[name]
    for key in sorted(set(got) | set(want)):
        if got.get(key) != want.get(key):
            changed += 1
            print(f"变了 {name} {key}\n    现在: {json.dumps(got.get(key), ensure_ascii=False)[:600]}"
                  f"\n    快照: {json.dumps(want.get(key), ensure_ascii=False)[:600]}")
assert not changed, f"{changed} 处和快照不一致"
print(f"SAMPLES REGRESSION PASSED（{len(samples)} 份）")

# 自检失败提示的分类文案
tips = [
    ({"detail": "接口状态码：401 跳转 https://sso.x/oauth"}, "登录态"),
    ({"log": "接口状态码：403 创宇盾拦截"}, "WAF/限流"),
    ({"detail": "RuntimeError: 页面上没有找到 r='m' 的外链脚本"}, "r='m'"),
    ({"log": "接口状态码：400"}, "HTTP 400"),
    ({"log": "网络瞬时错误 SSLError"}, "网络连接"),
    ({"detail": "unknown"}, "操作日志"),
]
for st, needle in tips:
    assert needle in selftest_failure_tip(st), (needle, selftest_failure_tip(st))
print("FAILURE TIPS PASSED")
