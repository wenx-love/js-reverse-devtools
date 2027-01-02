# -*- coding: utf-8 -*-
"""测试用的导出件。

固定样本在 tests/fixtures/rounds/<名字>/：用 freeze_sample.py 从真实导出件脱敏、精简而来，跟着仓库走，
不随桌面上的导出件变化。www.acftu.org、www.lanzhou.gov.cn、wwj.gansu.gov.cn 三份没有原件了，是照页面结构手写的。

真实导出件只给联网测试和改动前后对比（compare_samples.py）用，默认在仓库旁边的 瑞数测试/，
可用环境变量 RUISHU_SAMPLES 改；没有也不影响离线测试。
"""
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

ROUNDS = Path(__file__).resolve().parent / "fixtures" / "rounds"
REAL = Path(os.environ.get("RUISHU_SAMPLES") or Path(__file__).resolve().parents[2] / "瑞数测试")


def sample(name: str) -> Path:
    path = ROUNDS / name
    if not (path / "round.json").is_file():
        raise FileNotFoundError(f"没有固定样本 {name}（应在 {path}）")
    return path


def all_samples() -> dict[str, Path]:
    return {path.name: path for path in sorted(ROUNDS.iterdir()) if (path / "round.json").is_file()}


def real_samples() -> list[Path]:
    """本机的全部真实导出件；没有就是空列表。"""
    return sorted(path for path in REAL.iterdir() if (path / "round.json").is_file()) if REAL.is_dir() else []


def real_sample(host: str) -> Path | None:
    """某个域名最新的真实导出件：按 round.json 里的网址认，目录叫什么名字都行。"""
    found = []
    for path in real_samples():
        try:
            meta = json.loads((path / "round.json").read_text(encoding="utf-8-sig"))
            if urlsplit(str(meta.get("url") or "")).hostname == host:
                found.append((str(meta.get("capturedAt") or ""), path.name, path))
        except (OSError, ValueError, AttributeError):
            continue
    return max(found)[2] if found else None
