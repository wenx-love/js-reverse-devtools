# -*- coding: utf-8 -*-
"""载入、试跑生成出来的项目。

项目里的运行库和仓库里的逐字节一样（test_local_runtime 保证），所以直接用仓库里的，只从项目读设置；
项目自己那份能不能独立跑起来，由自检和 test_local_protected_site 去跑。
"""
import contextlib
import io
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[1]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))
from collector_data.runtime.collect import Collector  # noqa: E402
from collector_data.runtime.config import Config  # noqa: E402


def load_collector(project, **changes):
    """按项目的设置建一个采集器；changes 是这次要改的设置（Config 的字段名，写错会报错）。"""
    config = Config.load(Path(project) / "运行代码")
    for name, value in changes.items():
        setattr(config, name, value)
    return Collector(config)


def run(collector, fetch=None, *, href="https://example.test/list.html", html="", opened=None):
    """不过挑战、不真的等待，跑一次采集，返回（退出码, 日志）。
    fetch(请求体, 这一页的地址) 给出每页的响应；opened 可换成自己的会话。"""
    if fetch is not None:
        collector.fetcher.fetch = lambda session, ctx, body, referer, *, paging_action="", request_url="", api_match="": fetch(
            body, paging_action or request_url or collector.config.api_url)

    @contextlib.contextmanager
    def round_():
        yield SimpleNamespace(session=object(), ctx=None, href=href, html=html, failed_scripts=[])

    collector.challenge.open = opened or round_
    log = io.StringIO()
    with contextlib.redirect_stdout(log), patch("time.sleep"):
        code = collector.run()
    return code, log.getvalue()


def saved(collector):
    """写出来的 result.json；没有就是空的。"""
    path = collector.config.result_file
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}


def edit_config(project, **changes):
    """改项目的 config.json。"""
    path = Path(project) / "运行代码" / "config.json"
    values = json.loads(path.read_text(encoding="utf-8"))
    path.write_text(json.dumps({**values, **changes}, ensure_ascii=False, indent=2), encoding="utf-8")


def read_site(project):
    return json.loads((Path(project) / "运行代码" / "site.json").read_text(encoding="utf-8"))


def generate_small_project(tmp, response='{"total": 30, "rows": [{"id": 1}]}'):
    """用一份最小的导出件生成项目，返回项目目录。response 是导出时那条样例请求的返回。"""
    folder = Path(tmp) / "round"
    folder.mkdir()
    request = {"method": "POST", "type": "XHR", "host": "x.test", "path": "/api/list",
               "contentType": "application/json"}
    sample = {"method": "POST", "path": "/api/list", "body": '{"pageNo": 1, "pageSize": 10}', "response": response}
    (folder / "round.json").write_text(json.dumps(
        {"url": "https://x.test/list.html", "clickedRequest": request}), encoding="utf-8")
    (folder / "round.secret.json").write_text(json.dumps({"observedSamples": [sample]}), encoding="utf-8")
    from collector_project.generate import generate
    out = Path(tmp) / "out"
    with contextlib.redirect_stdout(io.StringIO()):
        generate(folder, out)
    return out


class Reply:
    """假响应：给对象就是 JSON，给文本就是网页，给字节就按原样。"""

    def __init__(self, content, status=200, content_type="", encoding="utf-8", url=""):
        self.status_code, self.encoding, self.url = status, encoding, url
        if isinstance(content, bytes):
            self.content, self.text = content, content.decode(encoding or "utf-8", "replace")
        else:
            self.text = content if isinstance(content, str) else json.dumps(content, ensure_ascii=False)
            self.content = self.text.encode("utf-8")
        default = "application/json" if not isinstance(content, (str, bytes)) else "text/html; charset=utf-8"
        self.headers = {"content-type": content_type or default}

    def json(self):
        return json.loads(self.text)


def generator_source() -> str:
    """生成器自己的全部源码（入口和三个包），给查源码的测试用。"""
    folders = ("collector_analysis", "collector_project", "collector_ui")
    paths = [REPO / "生成采集器.py", *(p for folder in folders for p in sorted((REPO / folder).glob("*.py")))]
    return "\n".join(p.read_text(encoding="utf-8-sig") for p in paths)
