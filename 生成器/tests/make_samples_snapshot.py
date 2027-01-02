# -*- coding: utf-8 -*-
"""给 fixtures/rounds 下的固定样本生成 analyze_round/preflight 快照（samples_expected.json）。

用法：python tests/make_samples_snapshot.py
新增样本、或有意改了识别规则后重新生成，并核对差异。固定样本里的请求头、Cookie 已是假值，仍只记名字。
"""
import json
import sys
from pathlib import Path

from load_project import REPO
from collector_analysis.analyze import analyze_round
from collector_analysis.preflight import preflight_lines
from samples import all_samples

EXPECTED = Path(__file__).resolve().parent / "samples_expected.json"
# 请求怎么发、怎么翻页、返回什么：改识别规则时会动到的结果
KEYS = ("apiPath", "apiUrl", "apiMatch", "httpMethod", "apiFrom", "oName", "pName", "enableName", "pageUrl", "challengeKind",
        "bodyKind", "contentType", "bodyFields", "bodyTemplate", "jsonFields", "paging", "pageSize", "signMode",
        "signBodyFields", "wrappedXhr", "wrappedRequest", "wrappedResponse", "hasSamples", "expectJson", "htmlSpec", "htmlTotal",
        "htmlPages", "imageSpec", "imageTotal", "rowsPath", "rowLists", "linkTemplate", "captcha", "missingAuthHeaders",
        "changedHeaders", "staleSignHeaders")


def snapshot(folder: Path) -> dict:
    info = analyze_round(folder)
    return json.loads(json.dumps({
        **{key: info.get(key) for key in KEYS},
        "extraHeaderNames": sorted(info["extraHeaders"]), "extraCookieNames": sorted(info["extraCookies"]),
        "preflight": preflight_lines(info)}, ensure_ascii=False))


def main() -> None:
    out = {name: snapshot(path) for name, path in all_samples().items()}
    EXPECTED.write_text(json.dumps(out, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
    print(f"wrote {EXPECTED.relative_to(REPO)} ({len(out)} samples)")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
