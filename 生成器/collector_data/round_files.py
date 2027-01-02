"""导出目录里各个文件叫什么名字。生成器和 main.py 共用。"""
from __future__ import annotations

from pathlib import Path

# 一轮的目录里，同一份东西有三套名字（导出的命名改过两次）。三套都认，按顺序取第一个存在的：
#   ① 2026-12-09 夜（两段导出）：412.html / 412.headers.txt / 200.html / 001_*.js / round.json / round.secret.json
#   ② 2026-12-09 白天：412返回的HTML.html / 412返回头.txt / 挑战JS.js / 这一轮的说明.json / 种子Cookie值-含凭据.json
#   ③ 最早（自己抓的、头几批导出）：seed.html / seed.header / challenge.js / round.json / round.secret.json
# 对应关系只在这里写一次；值是文件名模板，带 * 的按数字前缀排序取第一个。
ROUND_FILE_ALIASES: dict[str, tuple[str, ...]] = {
    "html": ("412.html", "412返回的HTML.html", "seed.html", "521.html"),
    "header": ("412.headers.txt", "412返回头.txt", "seed.header", "seed.headers.txt"),
    "bundle": ("001_*.js", "挑战JS.js", "challenge.js"),
    "bundle_any": ("*.js", "挑战JS.js", "challenge.js"),
    "meta": ("round.json", "这一轮的说明.json"),
    "secret": ("round.secret.json", "种子Cookie值-含凭据.json"),
    "html2": ("200.html",),
}


def round_file(round_dir: Path, key: str) -> Path:
    """轮次目录里 key 对应的文件：按别名顺序找第一个存在的，支持 001_*.js 这种数字前缀通配。

    都找不到时返回第一个别名的路径（后面读取时按「文件不存在」报错），保持报错可读。
    """
    round_dir = Path(round_dir)
    for pattern in ROUND_FILE_ALIASES[key]:
        if "*" in pattern:
            hits = sorted(p for p in round_dir.glob(pattern) if p.is_file())
            if hits:
                return hits[0]
            continue
        path = round_dir / pattern
        if path.exists():
            return path
    first = ROUND_FILE_ALIASES[key][0]
    return round_dir / first.replace("*", "001_")
