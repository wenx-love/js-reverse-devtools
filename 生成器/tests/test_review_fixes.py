# -*- coding: utf-8 -*-
"""第二轮独立审查问题的回归测试（P0/P1 关键场景）。全部在临时目录运行，不删除固定目录。"""
import json
import sqlite3
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

from load_project import edit_config, load_collector, Reply, run, saved
import collector_project.generate as generate_module
import collector_project.selftest as selftest_module
from collector_analysis.preflight import _template_page_size
from collector_data.runtime.errors import CollectError
from collector_data.runtime.paging import build_body
from collector_data.runtime.picking import find_rows, pick_protocol_error, pick_total_found
from collector_data.runtime.results import fingerprint, ResultFiles
from collector_data.runtime.xhr import wait_request
from collector_data.writers.csv_file import clean_cell, flatten_row
from collector_project.process import _LogTailReader
from html_list import (
    extract_html_rows as extract_html, html_find_date, html_total_count as html_total, infer_html_list_spec as infer_html,
)
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def make_gql_export(root: Path):
    rd = root / "gql-round"
    rd.mkdir(parents=True, exist_ok=True)
    body = {
        "operationName": "Search",
        "query": "query Search($page:Int!,$size:Int!,$kw:String){items(id title){id title}}",
        "variables": {"page": 1, "size": 10, "keyword": "abc"},
    }
    meta = {
        "url": "https://api.example.test/graphql",
        "userAgent": "Mozilla/5.0 test", "status": 200, "seedCookies": [],
        "observedRequests": [], "stage2": {},
        "clickedRequest": {"method": "POST", "path": "/graphql", "host": "api.example.test",
                           "paramNames": [], "bodyNames": ["operationName", "query", "variables"],
                           "headerNames": ["Content-Type"], "contentType": "application/json"},
    }
    secret = {"observedSamples": [{
        "method": "POST", "path": "/graphql", "contentType": "application/json",
        "body": json.dumps(body, ensure_ascii=False), "status": 200,
        "responseContentType": "application/json",
        "response": json.dumps({"data": {"items": [{"id": "g1"}], "total": 3}}, ensure_ascii=False),
    }]}
    (rd / "round.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    (rd / "round.secret.json").write_text(json.dumps(secret, ensure_ascii=False), encoding="utf-8")
    return rd


def fresh_project(root: Path, config_updates=None, **settings):
    """合成的 GraphQL 项目。config_updates 改 config.json，settings 只改这次运行。"""
    rd = make_gql_export(root)
    info = g.analyze_round(rd)
    out = root / "proj"
    g.generate(rd, out, start_page=1, end_page=0, info=info)
    if config_updates:
        edit_config(out, **config_updates)
    return out, load_collector(out, **settings), info


def seed_result(col, rows, end_page, total=3, next_cursor=None, start_page=1, completed=False, config_hash="auto"):
    """放一份旧结果。"""
    path = col.config.result_file
    path.parent.mkdir(parents=True, exist_ok=True)
    data = {"totalCount": total, "startPage": start_page, "endPage": end_page, "pageSize": col.config.page_size,
            "search": "", "rows": rows, "nextCursor": next_cursor, "completed": completed}
    if config_hash is not None:
        data["configHash"] = fingerprint(col.config) if config_hash == "auto" else config_hash
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def by_page(calls, responder):
    """按请求体里的页码给响应，并记下要了哪几页。"""
    def fetch(body, url):
        calls.append(body["variables"]["page"])
        return responder(calls[-1])
    return fetch


def items(*ids, **extra):
    return Reply({"data": {"items": [{"id": i} for i in ids]}, **extra})


# ==================== P0-01 / P0-02：自检隔离 ====================
def make_fake_project(root: Path, mode: str):
    code = root / "运行代码"
    data = root / "响应数据"
    code.mkdir(parents=True, exist_ok=True)
    data.mkdir(parents=True, exist_ok=True)
    script = f'''# -*- coding: utf-8 -*-
from pathlib import Path
START_PAGE = 1
END_PAGE = 0
RESUME = True
PAGING = {{}}
OUTPUT_DIR = Path(__file__).resolve().parent.parent / "响应数据"
OUTPUT_FILE = OUTPUT_DIR / "result.json"
OUTPUT_JSONL = OUTPUT_DIR / "result.jsonl"
def main():
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    if {mode!r} == "fail":
        return 4
    if {mode!r} == "bin":
        (OUTPUT_DIR / "page-1.bin").write_bytes(b"x" * 600)
        (OUTPUT_DIR / "result.json").write_text('{{"rows": []}}', encoding="utf-8")
        return 0
    (OUTPUT_DIR / "result.json").write_text('{{"rows": [{{"id": 1}}]}}', encoding="utf-8")
    (OUTPUT_DIR / "page-1.html").write_text("<html><body>" + "x" * 300 + "</body></html>", encoding="utf-8")
    return 0
'''
    (code / "翻页获取数据.py").write_text(script, encoding="utf-8")
    files = {
        data / "result.json": b'{"rows":[{"id":"formal-old"}],"endPage":2}',
        data / "result.jsonl": b'{"id":"formal-old"}\n',
        data / "page-1.html": b"<html>formal page</html>",
        data / "page-notes.txt": "不要删我".encode("utf-8"),
    }
    for p, b in files.items():
        p.write_bytes(b)
    return files


with tempfile.TemporaryDirectory(prefix="review-selftest-") as td:
    root = Path(td)
    for mode in ("fail", "ok", "bin"):
        proj = root / f"proj-{mode}"
        formal = make_fake_project(proj, mode)
        st = g.selftest(proj)
        if mode == "ok":
            assert st.get("ok") is True, st
        else:
            assert st.get("ok") is False, (mode, st)
        for p, old in formal.items():
            assert p.is_file() and p.read_bytes() == old, (mode, p, "正式文件被自检改动/删除")
        assert sorted(x.name for x in (proj / "响应数据").iterdir()) == sorted(p.name for p in formal)
print("P0-01/02 selftest isolation: OK")

# ==================== HTML 引擎 P1-14/15 / P2-11 ====================
def html_rows_count(name, html):
    spec = infer_html(spec_html := html)
    assert spec, (name, "未推断出 HTML_SPEC")
    return extract_html(spec_html, spec)


assert len(html_rows_count("h3", "<html><body><ul>" + "".join(
    f"<li><h3>重要通知标题第{i}条</h3><span>2026-11-0{i}</span></li>" for i in range(1, 5)) + "</ul></body></html>")) == 4
assert len(html_rows_count("text", "<html><body><ul>" + "".join(
    f"<li>关于纯文本政府采购公告第{i}号 2026-11-0{i}</li>" for i in range(1, 5)) + "</ul></body></html>")) == 4
assert len(html_rows_count("empty-href", "<html><body><ul>" + "".join(
    f"<li><a href=''>空链接公告标题第{i}条</a><span>2026-11-0{i}</span></li>" for i in range(1, 5)) + "</ul></body></html>")) == 4
rows_th = html_rows_count("th", "<html><body><table><thead><tr><th>Document title</th><th>Date</th><th>Type</th></tr></thead><tbody>" + "".join(
    f"<tr><td>表格公告标题第{i}条</td><td>2026-11-0{i}</td><td>公告</td></tr>" for i in range(1, 5)) + "</tbody></table></body></html>")
assert len(rows_th) == 4 and all("document title" not in r["title"].lower() for r in rows_th)
nav_html = ("<html><body><div class='content'><ul>" + "".join(
    f"<li><a href='/detail/{i}'>内容记录标题第{i}条</a><span>2026-11-0{i}</span></li>" for i in range(1, 6)) +
    "</ul></div><nav><ul>" + "".join(f"<li><a href='/nav/{i}'>导航菜单{i}</a></li>" for i in range(1, 3)) + "</ul></nav></body></html>")
assert len(html_rows_count("nav", nav_html)) == 5
plain_nav_html = ("<html><body><ul>" + "".join(
    f"<li><a href='/detail/{i}'>内容记录标题第{i}条</a><span>2026-11-0{i}</span></li>" for i in range(1, 6)) +
    "</ul><ul>" + "".join(f"<li><a href='/nav/{i}'>{t}</a></li>" for i, t in enumerate(["Home", "关于我们"], 1)) +
    "</ul></body></html>")
assert len(html_rows_count("nav-plain", plain_nav_html)) == 5
same_title_html = "<html><body><ul class='records'>" + "".join(
    f"<li class='rec'><span class='title'>同名记录标题</span><span class='date'>2026-11-0{i}</span></li>" for i in range(1, 5)) + "</ul></body></html>"
assert len(html_rows_count("same-title", same_title_html)) == 4
rel_html = "<html><body><ul class='records'>" + "".join(
    f"<li class='rec'><a href='/detail/{i}'>短标题第{i}条</a><a href='/other/{i}'>非常长的其他链接文字说明{i}</a>"
    f"<span class='date'>2026-11-0{i}</span></li>" for i in range(1, 5)) + "</ul></body></html>"
rel_rows = html_rows_count("link-rel", rel_html)
assert rel_rows[0]["url"] == "/detail/1", rel_rows[0]
assert html_total("<html><body><input name='pageNum' value='1'><input id='totalCount' value='123'></body></html>") == 123
assert html_total("<html><body><input id='pageCount' value='12'></body></html>") is None
assert html_total("<html><body><p>共 12 页</p></body></html>") is None
assert html_total("<html><body><p>共 12 条</p></body></html>") == 12
assert html_find_date("2026-45-95") == "" and html_find_date("2026-12-12345") == ""
assert html_find_date("2026-02-29") == "" and html_find_date("2024-02-29") == "2024-02-29"
print("P1-14/15 + P2-11 HTML engine: OK")

# ==================== P0-03：指纹与旧结果不合并 ====================
with tempfile.TemporaryDirectory(prefix="review-fp-") as td:
    out, col, info = fresh_project(Path(td), {"pageSize": 2, "endPage": 2})
    # 指纹字段覆盖：等价模板初始页码不变，defaults / pageZeroBased / dedupeKey 会变
    cfg = col.config
    fp0 = fingerprint(cfg)
    old_tpl_page = cfg.body_template["variables"]["page"]
    cfg.body_template["variables"]["page"] = 9
    assert fingerprint(cfg) == fp0, "被 build_body 覆盖的初始页码不应改变指纹"
    cfg.body_template["variables"]["page"] = old_tpl_page
    cfg.defaults["region"] = "N"
    assert fingerprint(cfg) != fp0, "defaults 必须进入指纹"
    cfg.defaults.pop("region")
    cfg.page_zero_based = True
    assert fingerprint(cfg) != fp0, "pageZeroBased 必须进入指纹"
    cfg.page_zero_based = None
    cfg.dedupe_key = "id"
    assert fingerprint(cfg) != fp0, "dedupeKey 必须进入指纹"
    cfg.dedupe_key = ""
    assert fingerprint(cfg) == fp0
    seed_result(col, [{"id": "A-1"}], 1, total=2, config_hash=None)
    calls = []
    rc, log = run(col, by_page(calls, lambda p: items(f"B-{p}", total=4)))
    assert rc == 0 and "缺少配置指纹" in log and calls == [1, 2], (rc, calls, log[-800:])
    assert [r["id"] for r in saved(col)["rows"]] == ["B-1", "B-2"], saved(col)

    # 起始页不同（即使原指纹匹配）：不合并旧行
    col = load_collector(out, start_page=2, page_size=1, end_page=3)
    seed_result(col, [{"id": "old-1"}, {"id": "old-2"}], 2, total=3, start_page=1)
    calls = []
    rc, log = run(col, by_page(calls, lambda p: items(f"P-{p}", total=3)))
    assert rc == 0 and calls == [2, 3] and "起始页与上次不同" in log, (rc, calls, log[-800:])
    res = saved(col)
    assert res["startPage"] == 2 and [r["id"] for r in res["rows"]] == ["P-2", "P-3"], res
print("P0-03 fingerprint/resume isolation: OK")

# ==================== P0-04：游标断点保存 nextCursor ====================
with tempfile.TemporaryDirectory(prefix="review-cursor-") as td:
    out, col, info = fresh_project(
        Path(td), max_pages=10, page_size=1, end_page=1, json_fields=[], body_template={"nextCursor": "", "size": 1},
        paging={"cursor": ["nextCursor"], "mode": "cursor", "page": None, "size": None, "search": None})
    responses = {
        "": {"rows": [{"id": 1}], "nextCursor": "c2", "totalCount": 3, "hasNext": True},
        "c2": {"rows": [{"id": 2}], "nextCursor": "c3", "totalCount": 3, "hasNext": True},
        "c3": {"rows": [{"id": 3}], "nextCursor": "", "totalCount": 3, "hasNext": False},
    }
    seen_cursors = []

    def fetch_cursor(body, url):
        seen_cursors.append(body.get("nextCursor") or "")
        return Reply(responses[seen_cursors[-1]])

    rc, log = run(col, fetch_cursor)
    assert rc == 0 and seen_cursors == [""], (rc, seen_cursors, log[-600:])
    assert saved(col)["nextCursor"] == "c2" and saved(col)["endPage"] == 1, saved(col)
    # 重启并扩大 endPage 到 3：必须带 c2 从第 2 页继续
    col.config.end_page = 3
    seen_cursors.clear()
    rc, log = run(col, fetch_cursor)
    assert rc == 0 and seen_cursors == ["c2", "c3"], (rc, seen_cursors, log[-900:])
    res = saved(col)
    assert [r["id"] for r in res["rows"]] == [1, 2, 3] and res["endPage"] == 3, res
    assert "从第 2 页继续" in log
print("P0-04 cursor resume: OK")

# ==================== P0-05 / P0-06 / P0-07 ====================
with tempfile.TemporaryDirectory(prefix="review-range-") as td:
    out, col, info = fresh_project(Path(td), {"pageSize": 2, "endPage": 3, "resume": False})
    jsonl = col.config.export_paths["jsonl"]
    seed_result(col, [{"id": "keep-1"}, {"id": "keep-2"}, {"id": "keep-3"}], 1, config_hash=None)
    jsonl.write_bytes(b'{"id":"keep-1"}\n{"id":"keep-2"}\n{"id":"keep-3"}\n')
    before = col.config.result_file.read_bytes(), jsonl.read_bytes()
    col.config.start_page, col.config.end_page = 4, 2
    calls = []
    rc, log = run(col, by_page(calls, lambda p: items()))
    assert rc == 2 and calls == [] and (col.config.result_file.read_bytes(), jsonl.read_bytes()) == before, (rc, calls)
    # 空首页：保留旧结果，不写虚假结束页
    col.config.start_page, col.config.end_page = 1, 99
    rc, log = run(col, by_page(calls, lambda p: items()))
    assert rc == 5 and calls == [1] and (col.config.result_file.read_bytes(), jsonl.read_bytes()) == before, (rc, calls, log[-600:])
    # maxPages=0：按默认安全上限；重复 JSON 无翻页依据应自行停止
    edit_config(out, maxPages=0)
    col = load_collector(out, end_page=0)
    assert col.config.max_pages == 200
    col.config.result_file.unlink()
    jsonl.unlink()
    calls = []
    rc, log = run(col, by_page(calls, lambda p: items("same")))
    assert rc == 0 and calls == [1, 2] and "连续两页响应相同" in log, (rc, calls, log[-800:])
print("P0-05/07 invalid range + empty page + repeat stop: OK")

with tempfile.TemporaryDirectory(prefix="review-sqlite-") as td:
    out, col, info = fresh_project(Path(td), output_formats=["json", "sqlite"])
    files, db = ResultFiles(col.config), col.config.export_paths["sqlite"]
    assert files.rebuild([{"id": "old"}]) == [] and db.is_file()

    def ids():
        con = sqlite3.connect(str(db))
        try:
            return [json.loads(x[0])["id"] for x in con.execute("SELECT data FROM records")]
        finally:
            con.close()

    replace = Path.replace

    def blocked(self, target):
        if Path(target).name == "result.db":
            raise PermissionError("replace blocked")
        return replace(self, target)

    with patch.object(Path, "replace", blocked):
        errs = files.rebuild([{"id": "new"}])
    assert errs and any("SQLite" in e for e in errs), errs
    assert ids() == ["old"], "替换失败后旧数据库必须保留"
    assert not [p for p in db.parent.iterdir() if p.suffix == ".tmp"]
print("P0-06 SQLite replace keeps old DB: OK")

# ==================== P1-01 / P1-02 / P1-03 / P1-04 ====================
with tempfile.TemporaryDirectory(prefix="review-dedupe-") as td:
    out, col, info = fresh_project(Path(td), page_size=1, end_page=3, dedupe_key="id", resume=False)
    calls = []
    rc, log = run(col, by_page(calls, lambda p: items({1: 1, 2: 1, 3: 3}[p], totalCount=3, hasNext=p < 3)))
    assert rc == 0 and calls == [1, 2, 3], (rc, calls, log[-900:])
    res = saved(col)
    assert [r["id"] for r in res["rows"]] == [1, 3] and res["endPage"] == 3, res
print("P1-01 full duplicate page continues: OK")

# 正式采集的中间整页重复仍继续；保留去重行数边界并标注未确认完整性。
with tempfile.TemporaryDirectory(prefix="review-repeat-middle-") as td:
    out, col, info = fresh_project(Path(td), page_size=2, end_page=0, dedupe_key="id", resume=False)
    calls = []
    rc, log = run(col, by_page(calls, lambda p: items(*{1: (1, 2), 2: (1, 2), 3: (3,)}[p], totalCount=3, hasNext=p < 3)))
    result = saved(col)
    assert rc == 0 and calls == [1, 2, 3], (rc, calls, log[-700:])
    assert [r["id"] for r in result["rows"]] == [1, 2, 3], result
    assert result["pageCounts"] == [2, 0, 1] and result["pageWarnings"][0]["page"] == 2, result
    assert result["runStatus"] == "incomplete" and result["completed"] is False, result
print("P1-18 repeated middle page: continue, retain page ledger, mark incomplete: OK")

with tempfile.TemporaryDirectory(prefix="review-total-") as td:
    assert pick_total_found({"count": 2, "totalCount": 8, "items": [{"id": 1}, {"id": 2}]}) == 8
    assert pick_total_found({"totalCount": 8, "count": 2, "items": [{"id": 1}, {"id": 2}]}) == 8
    out, col, info = fresh_project(Path(td), page_size=1, end_page=3, resume=False)

    def fail_on_page_2(page):
        if page == 2:
            raise RuntimeError("page2 fail")
        return items(page, hasNext=True)

    calls = []
    rc, log = run(col, by_page(calls, fail_on_page_2))
    assert rc == 4 and calls == [1, 2], (rc, calls)
    assert saved(col)["totalCount"] is None and saved(col)["endPage"] == 1, saved(col)
    col.config.resume = True
    calls = []
    rc, log = run(col, by_page(calls, lambda p: items(p, hasNext=p < 3)))
    assert rc == 0 and calls == [2, 3] and "从第 2 页继续" in log, (rc, calls, log[-900:])
    assert saved(col)["totalCount"] is None and [r["id"] for r in saved(col)["rows"]] == [1, 2, 3], saved(col)
    # P1-04 非字典行：首次保存就过滤，不出现恢复时静默丢失
    col = load_collector(out, page_size=1, end_page=1, resume=False)
    rc, log = run(col, lambda body, url: Reply({"rows": [{"id": 1}, 3], "total": 1, "hasNext": False}))
    assert saved(col)["rows"] == [{"id": 1}] and "非对象记录" in log, (saved(col), log[-500:])
print("P1-02/03/04 unknown total + priority + non-dict: OK")

# ==================== P1-06/07 配置一致性 & 回滚 & 写入失败 ====================
with tempfile.TemporaryDirectory(prefix="review-config-") as td:
    root = Path(td)
    out, col, info = fresh_project(root)
    # 非法字段整份拒绝：不能先应用 startPage=3 再用默认 endPage
    cfg_path = out / "运行代码" / "config.json"
    good_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    bad_cfg = dict(good_cfg); bad_cfg.update({"startPage": 3, "endPage": "bad", "resume": False, "bodyKind": "form"})
    cfg_path.write_text(json.dumps(bad_cfg, ensure_ascii=False), encoding="utf-8")
    try:
        load_collector(out)
    except CollectError as exc:
        assert exc.code == "bad_settings" and "endPage" in str(exc), exc
    else:
        raise AssertionError("config.json 非法时不能带着一部分设置或默认值开跑")
    # 合法的整份生效
    ok_cfg = dict(good_cfg); ok_cfg.update({"bodyKind": "form", "requestTimeout": 12})
    cfg_path.write_text(json.dumps(ok_cfg, ensure_ascii=False), encoding="utf-8")
    config = load_collector(out).config
    assert config.body_kind == "form" and config.request_timeout == 12
    # config.json 的 bodyKind=form 和 site.json 的 json 不一样时，自检变体失败必须精确恢复原文件
    before = {p: p.read_bytes() for p in (out / "运行代码").rglob("*") if p.is_file() and p.suffix != ".pyc"}
    orig_st = selftest_module.selftest
    def always_fail(project_dir, **_):
        return {"ok": False, "how": "fail", "detail": "mock fail", "log": ""}
    selftest_module.selftest = always_fail
    try:
        st = g.selftest_with_variants(out)
    finally:
        selftest_module.selftest = orig_st
    assert st.get("ok") is False and st.get("tried") and st.get("detail") == "mock fail", st
    for p, b in before.items():
        assert p.read_bytes() == b, p
    print("P1-06 config atomic + rollback: OK")

    # P1-07 重新生成保留运行参数，指定了页码就用指定的；配置写入失败必须抛错；set_project_pages 写失败返回 False
    cfg_now = json.loads(cfg_path.read_text(encoding="utf-8"))
    cfg_now.update({"startPage": 6, "resume": False, "dedupeKey": "id", "bodyKind": "json"})
    cfg_path.write_text(json.dumps(cfg_now, ensure_ascii=False), encoding="utf-8")
    rd2 = make_gql_export(root / "regen")
    info2 = g.analyze_round(rd2)
    for pages, want in (({}, (6, 0)), ({"start_page": 1, "end_page": 4}, (1, 4)), ({"end_page": 0}, (1, 0))):
        g.generate(rd2, out, info=info2, **pages)
        kept = json.loads(cfg_path.read_text(encoding="utf-8"))
        assert (kept["startPage"], kept["endPage"]) == want, (pages, kept)
        assert kept["resume"] is False and kept["dedupeKey"] == "id", kept
    assert g.set_project_pages(out, None, 7) is True
    assert json.loads(cfg_path.read_text(encoding="utf-8"))["endPage"] == 7
    assert load_collector(out).config.end_page == 7

with tempfile.TemporaryDirectory(prefix="review-endfail-") as td:
    out, col, info = fresh_project(Path(td))
    orig_replace = Path.replace
    def block_cfg(self, target):
        if Path(target).name == "config.json":
            raise PermissionError("readonly config")
        return orig_replace(self, target)
    Path.replace = block_cfg
    try:
        assert g.set_project_pages(out, None, 7) is False
    finally:
        Path.replace = orig_replace
    cfg = json.loads((out / "运行代码" / "config.json").read_text(encoding="utf-8"))
    assert cfg["endPage"] == 0
    # 生成时写 config 失败必须报错（不能静默成功）
    rd2 = make_gql_export(Path(td) / "regen2")
    info2 = g.analyze_round(rd2)
    orig_write_atomic = generate_module._write_text_atomic
    def bad_write(path, text):
        if Path(path).name == "config.json":
            raise PermissionError("config readonly")
        return orig_write_atomic(path, text)
    generate_module._write_text_atomic = bad_write
    try:
        try:
            g.generate(rd2, out, start_page=1, end_page=0, info=info2)
            raise AssertionError("generate 应抛 config 写失败")
        except RuntimeError as exc:
            assert "config.json" in str(exc)
    finally:
        generate_module._write_text_atomic = orig_write_atomic
print("P1-07 preserve config + write failure: OK")

# ==================== P1-12/13 GraphQL 搜索词与协议错误 ====================
with tempfile.TemporaryDirectory(prefix="review-gql-") as td:
    out, col, info = fresh_project(Path(td), {"search": "new-keyword"})
    assert info["paging"]["search"] == ["variables", "keyword"], info["paging"]
    b = build_body(col.config, 2, 5)
    assert b["query"].startswith("query Search(") and b["variables"]["keyword"] == "new-keyword", b
    assert b["variables"]["page"] == 2 and b["variables"]["size"] == 5, b
    # 协议错误对象不能当正常行/成功
    bad_query = {"data": None, "errors": [{"message": "bad query"}]}
    assert pick_protocol_error(bad_query) == "bad query" and find_rows(bad_query)[1] == []
    rpc_err = {"jsonrpc": "2.0", "error": {"code": 1, "data": [{"detail": "bad"}]}}
    assert pick_protocol_error(rpc_err) and find_rows(rpc_err)[1] == []
    for answer in (bad_query, rpc_err):
        rc, log = run(load_collector(out, resume=False, end_page=1), lambda body, url: Reply(answer))
        assert rc == 4 and "协议错误" in log and not col.config.result_file.exists(), (rc, log[-500:])
print("P1-12/13 GraphQL search + protocol errors: OK")

# ==================== P1-16 二进制分类 / 旧进度不被污染 ====================
with tempfile.TemporaryDirectory(prefix="review-bin-") as td:
    out, col, info = fresh_project(Path(td), page_size=2, end_page=0, resume=False)
    raw = b"[\x00\xff\x01\x02"
    calls = []
    fetch_bin = by_page(calls, lambda p: Reply(raw, content_type="application/octet-stream", encoding="latin-1"))
    rc, log = run(col, fetch_bin)
    assert rc == 0 and calls == [1] and "二进制" in log, (rc, calls, log[-600:])
    assert (col.config.output_dir / "page-1.bin").read_bytes() == raw
    assert not col.config.result_file.exists(), "纯二进制不应写/覆盖 result.json"
    # 已有 JSON 断点，下一页返回二进制：不能把旧 JSON 标记成新页码/并吞掉
    seed_result(col, [{"id": 1}], 1)
    old_bytes = col.config.result_file.read_bytes()
    col.config.resume, col.config.end_page = True, 3
    rc, log = run(col, fetch_bin)
    assert rc == 0 and col.config.result_file.read_bytes() == old_bytes and "不并入 JSON 进度" in log, (rc, calls, log[-700:])
print("P1-16 binary response/progress: OK")

# ==================== P1-17 表单自检两页校验 ====================
with tempfile.TemporaryDirectory(prefix="review-formst-") as td:
    root = Path(td)
    code = root / "运行代码"; data = root / "响应数据"
    code.mkdir(parents=True); data.mkdir(parents=True)
    script = '''# -*- coding: utf-8 -*-
import json
from pathlib import Path
START_PAGE = 1
END_PAGE = 0
RESUME = True
PAGING = {"viaForm": True, "action": "/page", "page": ["page"]}
OUTPUT_DIR = Path(__file__).resolve().parent.parent / "响应数据"
OUTPUT_FILE = OUTPUT_DIR / "result.json"
OUTPUT_JSONL = OUTPUT_DIR / "result.jsonl"
def main():
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    (OUTPUT_DIR / "result.json").write_text(json.dumps({"rows": [{"id": 1}], "endPage": 1}), encoding="utf-8")
    return 0
'''
    (code / "翻页获取数据.py").write_text(script, encoding="utf-8")
    st = g.selftest(root)
    assert st.get("ok") is False and "没跑完两页" in st.get("detail", ""), st
print("P1-17 form selftest requires 2 pages: OK")

# ==================== P1-05 / P2-10 / P2-15 / P2-03 补充 ====================
with tempfile.TemporaryDirectory(prefix="review-extra-") as td:
    root = Path(td)
    out, col, info = fresh_project(root, {"outputFormats": []}, page_size=1, end_page=1, resume=False)
    rc, log = run(col, lambda body, url: items(1, total=1))
    assert rc == 0 and col.config.result_file.is_file(), (rc, log[-500:])
    assert not any(path.exists() for path in col.config.export_paths.values())
    # P2-10 扁平化同名键不覆盖，HTML 清洗只处理真标签
    flat = flatten_row({"a.b": "first", "a": {"b": "second"}})
    assert flat.get("a\\.b") == "first" and flat.get("a.b") == "second", flat
    assert clean_cell("1 < 2 and 3 > 0") == "1 < 2 and 3 > 0"
    assert clean_cell("<b>标题</b>") == "标题"

    # P2-15 JSON-RPC params 是位置参数数组：[{"pageNo":1,"pageSize":2}]
    rd = root / "rpc-list"
    rd.mkdir(parents=True, exist_ok=True)
    rpc_body = {"jsonrpc": "2.0", "id": 1, "method": "search", "params": [{"pageNo": 1, "pageSize": 2}]}
    meta = {"url": "https://api.example.test/rpc", "userAgent": "UA", "status": 200,
            "seedCookies": [], "observedRequests": [], "stage2": {},
            "clickedRequest": {"method": "POST", "path": "/rpc", "host": "api.example.test",
                               "paramNames": [], "bodyNames": ["jsonrpc", "id", "method", "params"],
                               "headerNames": ["Content-Type"], "contentType": "application/json"}}
    secret = {"observedSamples": [{"method": "POST", "path": "/rpc", "contentType": "application/json",
                                   "body": json.dumps(rpc_body), "status": 200,
                                   "responseContentType": "application/json",
                                   "response": json.dumps({"jsonrpc": "2.0", "result": {"items": [{"id": 1}], "total": 2}})}]}
    (rd / "round.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    (rd / "round.secret.json").write_text(json.dumps(secret, ensure_ascii=False), encoding="utf-8")
    rinfo = g.analyze_round(rd)
    assert rinfo["paging"]["page"] == ["params", 0, "pageNo"], rinfo["paging"]
    assert rinfo["paging"]["size"] == ["params", 0, "pageSize"], rinfo["paging"]
    assert _template_page_size(rinfo) == 2, rinfo["paging"]
    rout = root / "rpc-out"
    g.generate(rd, rout, start_page=1, end_page=0, info=rinfo)
    rb = build_body(load_collector(rout).config, 3, 5)
    assert rb["params"][0]["pageNo"] == 3 and rb["params"][0]["pageSize"] == 5, rb
    assert rb["method"] == "search" and rb["params"][0]["pageNo"] == 3

    # P2-03 子进程日志分块解码：UTF-8 中文字符被拆到两块也不能乱码
    logf = root / "split.log"
    got = []
    raw_text = "abc中文".encode("utf-8")
    logf.write_bytes(raw_text[:-1])
    reader = _LogTailReader(logf, got.append)
    reader.drain()
    with open(logf, "ab") as fh:
        fh.write(raw_text[-1:])
    reader.drain(final=True)
    assert "".join(got) == "abc中文", got
    assert "\ufffd" not in "".join(got), got
print("P1-05 / P2-10 / P2-15 / P2-03 extras: OK")

# P2-16 增量派生输出：第 2 页出现新字段时自动全量重建，列和行都完整；普通追加不重复
with tempfile.TemporaryDirectory(prefix="review-incremental-out-") as td:
    out, col, info = fresh_project(Path(td), page_size=1, end_page=2, resume=False)
    calls = []
    pages = {1: {"id": 1, "title": "a"}, 2: {"id": 2, "title": "b", "newcol": "x"}}
    rc, log = run(col, by_page(calls, lambda p: Reply({"data": {"items": [pages[p]], "total": 2}})))
    assert rc == 0 and calls == [1, 2], (rc, calls, log[-600:])
    paths = col.config.export_paths
    csv_text = paths["csv"].read_text(encoding="utf-8-sig")
    assert "newcol" in csv_text and "a" in csv_text and "b" in csv_text, csv_text
    lines = [json.loads(x) for x in paths["jsonl"].read_text(encoding="utf-8").splitlines() if x.strip()]
    assert lines == [pages[1], pages[2]], lines
    con = sqlite3.connect(str(paths["sqlite"]))
    try:
        rows = [json.loads(x[0]) for x in con.execute("SELECT data FROM records ORDER BY id").fetchall()]
    finally:
        con.close()
    assert rows == lines, rows
    print("P2-16 incremental derived outputs: OK")

# P2-04/Windows 真实文件占用：result.db 被 SQLite 连接占用时替换失败，旧库保留且 tmp 清理
with tempfile.TemporaryDirectory(prefix="review-dblock-") as td:
    out, col, info = fresh_project(Path(td), output_formats=["sqlite"])
    files, db = ResultFiles(col.config), col.config.export_paths["sqlite"]
    files.rebuild([{"id": "old"}])
    holder = sqlite3.connect(str(db))
    try:
        errs = files.rebuild([{"id": "new"}])
    finally:
        holder.close()
    assert errs and any("SQLite" in e for e in errs), errs
    con = sqlite3.connect(str(db))
    try:
        vals = [json.loads(x[0])["id"] for x in con.execute("SELECT data FROM records").fetchall()]
    finally:
        con.close()
    assert vals == ["old"], vals
    assert not [p for p in db.parent.iterdir() if p.suffix == ".tmp"]
    print("P0-06 real Windows SQLite lock: OK")

# iv8 轮询：命中前按小步推进，命中即停，不再固定 sleep 900
class FakePollCtx:
    def __init__(self):
        self.steps = 0
        self.sleeps = []
    def eval(self, script, to_py=False):
        if "eventLoop.sleep" in script:
            import re as _re
            m = _re.search(r"sleep\((\d+)\)", script)
            self.sleeps.append(int(m.group(1)) if m else 0)
            self.steps += 1
            return None
        if "netLog.entries" in script:
            return {"url": "/api", "method": "POST", "headers": {}, "cookieHeader": "", "body": ""} if self.steps >= 2 else None
        return None

fctx = FakePollCtx()
entry = wait_request(fctx, 0, "/api", max_ms=900, step_ms=80)
assert entry and entry.get("url") == "/api", entry
assert fctx.sleeps == [80, 80] and sum(fctx.sleeps) < 900, fctx.sleeps
print("P4 iv8 polling steps: OK")

print("REVIEW FIX TESTS PASSED")
