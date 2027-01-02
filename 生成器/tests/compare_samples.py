# -*- coding: utf-8 -*-
"""改了识别规则后，用本机的全部真实导出件对比改动前后的分析结果。

固定样本只留了当前规则用得到的脚本片段，“本不该认的认了”这类问题要拿完整的导出件才看得出来。
用法：python tests/compare_samples.py <改动前的仓库副本>
逐份列出变了的项；请求头、Cookie、请求模板的值不打印。不访问网络，不写任何文件。
"""
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
HIDDEN = ("extraHeaders", "extraCookies", "bodyTemplate")
ANALYZE = r"""
import json, sys
sys.path.insert(0, sys.argv[1])
from pathlib import Path
from collector_analysis.analyze import analyze_round
from collector_analysis.preflight import preflight_lines
out = {}
for folder in json.loads(sys.stdin.read()):
    try:
        info = analyze_round(Path(folder))
        info.pop("meta")
        out[Path(folder).name] = {**info, "预判": preflight_lines(info)}
    except Exception as exc:
        out[Path(folder).name] = {"出错": f"{type(exc).__name__}: {exc}"}
print("@@" + json.dumps(out, ensure_ascii=False, default=str))
"""


def main(before: Path) -> int:
    from samples import REAL, real_samples
    folders = json.dumps([str(path) for path in real_samples()])
    if folders == "[]":
        print(f"没有真实导出件（{REAL}）")
        return 2
    runs = [subprocess.Popen([sys.executable, "-X", "utf8", "-c", ANALYZE, str(root)], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, text=True, encoding="utf-8") for root in (before, HERE.parent)]
    old, new = [json.loads(run.communicate(folders)[0].split("@@", 1)[1]) for run in runs]
    changed = 0
    for name in old:
        lines = []
        for key in sorted(set(old[name]) | set(new[name])):
            a, b = old[name].get(key), new[name].get(key)
            if a == b:
                continue
            if key in HIDDEN:
                lines.append(f"{key}：变了（值不显示）")
            elif key == "预判":
                lines += [f"- {line}" for line in a or [] if line not in (b or [])]
                lines += [f"+ {line}" for line in b or [] if line not in (a or [])]
            else:
                lines.append(f"{key}：{json.dumps(a, ensure_ascii=False)[:200]} → {json.dumps(b, ensure_ascii=False)[:200]}")
        if lines:
            changed += 1
            print(name, *lines, sep="\n    ")
    print(f"对比 {len(old)} 份，{changed} 份有变化")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.path.insert(0, str(HERE))
    if len(sys.argv) != 2 or not (Path(sys.argv[1]) / "collector_analysis").is_dir():
        raise SystemExit("用法：python tests/compare_samples.py <改动前的仓库副本>")
    raise SystemExit(main(Path(sys.argv[1]).resolve()))
