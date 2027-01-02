# -*- coding: utf-8 -*-
"""第 2 轮改进回归：分析/生成子进程、JS/HTML 缓存、HTML 引擎升级、config.json、
签名引擎、输出格式、去重、续采指纹、耗时统计、运行时 HTML 兜底、日志限行。"""
import atexit
import hashlib
import hmac
import json
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

from load_project import edit_config, load_collector, read_site, Reply, run, saved
from collector_analysis.files import _TEXT_CACHE
from collector_data.runtime.config import Config, SignOptions
from collector_data.runtime.paging import build_body
from collector_data.runtime.results import fingerprint
from collector_data.runtime.signing import Signer
from collector_project.process import _run_prepare_subprocess
from html_list import (
    extract_html_rows as extract, html_total_count as total_fn, infer_html_list_spec as infer, parse_html_dom as parse,
)
from samples import sample
import 生成采集器 as g

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
TMP = Path(tempfile.mkdtemp(prefix="round2-test-"))
atexit.register(shutil.rmtree, TMP, True)


def make_export(name, meta_extra, secret):
    d = TMP / name
    d.mkdir(parents=True, exist_ok=True)
    meta = {
        "url": "https://api.example.test/graphql",
        "userAgent": "Mozilla/5.0 test",
        "status": 200,
        "seedCookies": [],
        "observedRequests": [],
        "stage2": {},
    }
    meta.update(meta_extra)
    (d / "round.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    (d / "round.secret.json").write_text(json.dumps(secret, ensure_ascii=False), encoding="utf-8")
    return d


# ==================== 1. 缓存 / HTML 引擎 / 子进程分析生成 ====================
gs = sample("ggzyjy.gansu.gov.cn")
i1 = g.analyze_round(gs)
assert _TEXT_CACHE, "analyze_round 应通过缓存读取 JS/HTML"
i2 = g.analyze_round(gs)
assert i1["htmlSpec"] == i2["htmlSpec"] and i1["paging"] == i2["paging"]
print("cache/snapshot: OK")

# 标题是 h1、不是链接（epub.cnipa.gov.cn 的检索结果）
h1_html = "<html><body><div class='main'>" + "".join(
    f"<div class='item'><h1 class='title'>[发明公布] 一种示例装置{i}</h1><dl><dt>申请公布日</dt><dd>2026-11-0{i}</dd></dl></div>"
    for i in range(1, 5)) + "</div></body></html>"
spec = infer(h1_html)
assert spec and spec["container"]["tag"] == "div" and spec["title"]["tag"] == "h1", spec
rows = extract(h1_html, spec)
assert len(rows) == 4 and all(r["title"].startswith("[发明公布]") for r in rows), rows
table_html = ("<html><body><table><tbody>" + "".join(
    f"<tr><td>测试采购公告标题第{i}条</td><td>2026-12-0{i}</td><td>采购公告</td></tr>" for i in range(1, 5)
) + "</tbody></table><input id='totalCount' value='44'></body></html>")
s_tbl = infer(table_html)
r_tbl = extract(table_html, s_tbl)
assert len(r_tbl) == 4 and r_tbl[0]["title"].startswith("测试采购公告") and r_tbl[0]["date"] == "2026-12-01", r_tbl
root = parse(table_html)
assert total_fn(table_html, root=root) == 44
heading_html = "<html><body><div class='list'>" + "".join(
    f"<div class='item'><h3 class='title'>重要通知标题第{i}条</h3><span class='date'>2026-11-0{i}</span>"
    f"<div class='summary'>摘要内容{i}</div></div>" for i in range(1, 5)
) + "</div></body></html>"
s_hd = infer(heading_html)
r_hd = extract(heading_html, s_hd)
assert len(r_hd) == 4 and r_hd[0]["url"] == "" and r_hd[0]["title"] == "重要通知标题第1条", r_hd
print("html engine: OK")

# GraphQL 合成导出：嵌套 variables 分页 + 模板结构保留
gql_body = {
    "operationName": "Search",
    "query": "query Search($page:Int!,$size:Int!,$kw:String){items(id title){id title}}",
    "variables": {"page": 1, "size": 10, "keyword": "abc"},
}
gql_resp = {"data": {"items": [{"id": "g1", "title": "gql-1"}], "total": 3}}
gql_meta = {
    "url": "https://api.example.test/graphql",
    "clickedRequest": {"method": "POST", "path": "/graphql", "host": "api.example.test",
                       "paramNames": [], "bodyNames": ["operationName", "query", "variables"],
                       "headerNames": ["Content-Type"], "contentType": "application/json"},
}
gql_secret = {"observedSamples": [{
    "method": "POST", "path": "/graphql", "contentType": "application/json",
    "body": json.dumps(gql_body, ensure_ascii=False), "status": 200,
    "responseContentType": "application/json", "response": json.dumps(gql_resp, ensure_ascii=False),
}]}
gql_dir = make_export("gql-round", gql_meta, gql_secret)
gi = g.analyze_round(gql_dir)
assert gi["httpMethod"] == "POST" and gi["paging"]["page"] == ["variables", "page"], gi["paging"]
assert gi["paging"]["size"] == ["variables", "size"], gi["paging"]
assert gi["bodyTemplate"]["variables"]["size"] == 10

# JSON-RPC 合成导出：params 内分页
rpc_body = {"jsonrpc": "2.0", "id": 1, "method": "search", "params": {"pageNo": 1, "pageSize": 5, "kw": "x"}}
rpc_meta = {"url": "https://api.example.test/rpc",
            "clickedRequest": {"method": "POST", "path": "/rpc", "host": "api.example.test",
                               "paramNames": [], "bodyNames": ["jsonrpc", "id", "method", "params"],
                               "headerNames": ["Content-Type"], "contentType": "application/json"}}
rpc_secret = {"observedSamples": [{
    "method": "POST", "path": "/rpc", "contentType": "application/json",
    "body": json.dumps(rpc_body, ensure_ascii=False), "status": 200,
    "responseContentType": "application/json", "response": json.dumps({"jsonrpc": "2.0", "result": {"total": 2, "items": [{"id": 1}]}}),
}]}
rpc_dir = make_export("rpc-round", rpc_meta, rpc_secret)
ri = g.analyze_round(rpc_dir)
assert ri["paging"]["page"] == ["params", "pageNo"] and ri["paging"]["size"] == ["params", "pageSize"], ri["paging"]
print("GraphQL / JSON-RPC: OK")

# 子进程 --prepare（_run_prepare_subprocess）端到端
gql_out = TMP / "gql-out"
chunks = []
pres = _run_prepare_subprocess(gql_dir, gql_out, 1, 0, on_output=chunks.append, timeout=90)
assert pres.get("ok"), pres
joined = "".join(chunks)
assert "预判：" in joined and "variables.page / variables.size" in joined, joined
assert "operationName" in joined and "query" in joined, joined
assert pres["generated"]["method"] == "POST" and "/graphql" in pres["generated"]["apiUrl"]
cfg = json.loads((gql_out / "运行代码" / "config.json").read_text(encoding="utf-8"))
site = read_site(gql_out)
for k in ("startPage", "endPage", "pageSize", "outputFormats",
          "dedupeKey", "requestTimeout", "proxy", "extraHeaders", "sign"):
    assert k in cfg, k
for k in ("paging", "bodyTemplate", "htmlSpec"):
    assert k in site and k not in cfg, k
assert site["paging"]["page"] == ["variables", "page"]
assert site["bodyTemplate"]["variables"]["page"] == 1
print("prepare subprocess + config.json / site.json: OK")

# ==================== 2. 配置加载 / 运行时 JSON / 输出 / 去重 / 指纹 ====================
# 修改 config.json 验证覆盖生效：endPage=2(0-based page 字段 => 跑到 page=2 即两页)、去重 id、签名模板
edit_config(gql_out, endPage=2, pageSize=2, pageDelay=0, dedupeKey="id", cleanHtml=True, requestTimeout=12,
            sign={"algo": "md5_time_path", "secret": "s3cret", "header": "x-sign",
                  "timeHeader": "x-time", "pathHeader": "x-path", "extraHeaders": {}})
m = load_collector(gql_out)
c = m.config
assert (c.end_page, c.dedupe_key, c.page_delay, c.request_timeout, c.proxy, c.sign.algo) == (2, "id", 0, 12, "", "md5_time_path")
assert build_body(c, 3, 10)["variables"]["page"] == 3 and build_body(c, 3, 10)["variables"]["size"] == 10
assert build_body(c, 3, 10)["query"] == gql_body["query"]


# 签名模板：用可控时间计算
def md5(text):
    return hashlib.md5(text.encode("utf-8")).hexdigest()


def builtin(params, **options):
    with patch("time.time", return_value=1700000000.0):
        return Signer(Config(sign=SignOptions(**options))).builtin(params, "https://api.example.test/p")


with patch("time.time", return_value=1700000000.0):
    sig_headers = m.signer.page_sign(None, {"a": 1}, url="https://api.example.test/graphql", method="POST")
assert sig_headers == {"x-sign": md5("1700000000000_/graphql_s3cret"), "x-time": "1700000000000", "x-path": "/graphql"}, sig_headers
assert builtin({"b": 2, "a": "x"}, algo="md5_params_secret", secret="sec")["sign"] == md5("seca=x&b=2sec")
assert builtin({"a": True, "b": {"c": [None, 1]}}, algo="md5_params_secret")["sign"] == md5("a=true&b.c.0=null&b.c.1=1")
assert builtin({"a": "1"}, algo="hmac_sha256_params", secret="k")["sign"] == hmac.new(b"k", b"a=1", hashlib.sha256).hexdigest()
assert builtin({}, algo="sha1_md5_time_path", secret="k")["sign"] == md5(hashlib.sha1(b"1700000000000_/p_k").hexdigest())
assert builtin({}, algo="md5_time_path", secret="k", time_header="", extra_headers={"f": 1}) == {"sign": md5("1700000000000_/p_k"), "f": "1"}
assert builtin({}, algo="") is None and builtin({}, algo="没有这个") is None


# sign.js 优先级（没配 algo 时）
class FakeCtx:
    def __init__(self):
        self.exposed = {}

    def expose(self, data, name):
        self.exposed[name] = data

    def eval(self, script, to_py=False):
        return {"x-js": "from-js", "t": "123"}


ctx = FakeCtx()
options = SignOptions(js="(url, path, params, time, secret) => ({'x-js': 'from-js', 't': time})")
out_js = Signer(Config(sign=options, sign_mode=True)).page_sign(ctx, {"q": 1}, url="https://api.example.test/p", method="POST")
assert out_js == {"x-js": "from-js", "t": "123"}, out_js
assert ctx.exposed["signInput"]["path"] == "/p"
print("signature engine: OK")

# 采集：GraphQL 两页、第二页重复 id 去重、HTML 标签清洗到 CSV、CSV/SQLite、耗时日志、configHash
def make_fetcher(calls):
    def fetch(body, url):
        calls.append(body["variables"]["page"])
        if calls[-1] == 1:
            rows = [{"id": "a1", "title": "<b>标题一</b>", "extra": {"k": "v1"}},
                    {"id": "a2", "title": "标题二", "extra": {"k": "v2"}}]
        else:
            rows = [{"id": "a2", "title": "重复条", "extra": {"k": "dup"}},
                    {"id": "a3", "title": "标题三", "extra": {"k": "v3"}}]
        return Reply({"data": {"items": rows}, "total": 3})
    return fetch


calls = []
rc, log = run(m, make_fetcher(calls))
print(log[-900:])
assert rc == 0 and calls == [1, 2], (rc, calls)
res = saved(m)
assert [r["id"] for r in res["rows"]] == ["a1", "a2", "a3"], res["rows"]
assert res.get("configHash") == fingerprint(c) and len(res["configHash"]) == 16
assert "去重：跳过 1 条" in log and "本页耗时" in log and "总耗时" in log and "平均每页" in log
assert "预计剩余" in log  # 第 1 页已知总页数 2，会显示预计剩余
csv_bytes = c.export_paths["csv"].read_bytes()
assert csv_bytes.startswith(b"\xef\xbb\xbf")
csv_text = csv_bytes.decode("utf-8-sig")
assert "extra.k" in csv_text and "标题一" in csv_text and "<b>" not in csv_text, csv_text
con = sqlite3.connect(str(c.export_paths["sqlite"]))
try:
    n_rec = con.execute("SELECT COUNT(*) FROM records").fetchone()[0]
    first_data = json.loads(con.execute("SELECT data FROM records ORDER BY id LIMIT 1").fetchone()[0])
finally:
    con.close()
assert n_rec == 3 and first_data["id"] == "a1"
print("outputs(csv/sqlite)/dedupe/timing: OK")

# 断点续采：指纹一致 → 从第 2 页续；指纹不一致 → 不续采从头抓
one_page = {**res, "rows": res["rows"][:2], "endPage": 1}
c.result_file.write_text(json.dumps(one_page, ensure_ascii=False), encoding="utf-8")
calls = []
rc, log = run(m, make_fetcher(calls))
assert rc == 0 and calls == [2] and "从第 2 页继续" in log, (calls, log[-500:])
assert len(saved(m)["rows"]) == 3, saved(m)
c.result_file.write_text(json.dumps({**one_page, "configHash": "deadbeefdeadbeef"}, ensure_ascii=False), encoding="utf-8")
c.export_paths["jsonl"].unlink()
calls = []
rc, log = run(m, make_fetcher(calls))
assert rc == 0 and calls == [1, 2] and "指纹与当前不一致" in log and "不续采" in log, (calls, log[-600:])
print("resume fingerprint: OK")

# ==================== 3. 运行时 HTML 兜底 + 表格/GBK 解码 ====================
html_body = ("<html><head><meta charset='gbk'><title>列表</title></head><body>"
             "<table><tbody>" + "".join(
                 f"<tr><td>运行时识别公告标题第{i}条</td><td>2026-10-0{i}</td><td>公告</td></tr>"
                 for i in range(1, 5)
             ) + "</tbody></table><input id='totalCount' value='12'></body></html>")
html_meta = {
    "url": "https://html.example.test/list",
    "clickedRequest": {"method": "GET", "path": "/list", "host": "html.example.test",
                       "paramNames": ["page", "pageSize"], "headerNames": []},
    "observedRequests": [{"method": "GET", "path": "/list", "host": "html.example.test",
                          "type": "Document", "paramNames": ["page", "pageSize"]}],
}
html_secret = {"observedSamples": [{
    "method": "GET", "path": "/list", "query": "page=1&pageSize=10", "status": 200,
    "responseContentType": "text/html", "response": html_body,
}]}
html_dir = make_export("html-round", html_meta, html_secret)
hi = g.analyze_round(html_dir)
assert hi["httpMethod"] == "GET" and not hi["htmlSpec"], hi.get("htmlSpec")
html_out = TMP / "html-out"
g.generate(html_dir, html_out, start_page=1, end_page=0, info=hi)
hm = load_collector(html_out, end_page=2)
assert hm.config.html_spec == {} and hm.config.page_delay >= 0


def html_fetch(body, url):
    if body.get("page", 1) == 1:
        text = html_body
    else:
        text = "<html><body><table><tbody>" + "".join(
            f"<tr><td>第2页公告标题第{i}条</td><td>2026-10-1{i}</td><td>公告</td></tr>" for i in range(1, 4)
        ) + "</tbody></table></body></html>"
    # 网页没写 charset 时 requests 按 ISO-8859-1 解，正文其实是 GBK
    return Reply(text.encode("gb18030"), content_type="text/html", encoding="ISO-8859-1")


rc, hlog = run(hm, html_fetch)
print(hlog[-700:])
assert rc == 0, (rc, hlog[-1000:])
assert "运行时从响应 HTML 自动识别到列表结构" in hlog
hres = saved(hm)
assert hres["totalCount"] == 12 and len(hres["rows"]) == 7, (hres["totalCount"], len(hres["rows"]))
assert hres["rows"][0]["title"] == "运行时识别公告标题第1条", hres["rows"][0]
assert "运行时识别公告标题第1条" in (hm.config.output_dir / "page-1.html").read_text(encoding="utf-8")
print("runtime HTML fallback + GBK decode: OK")

# 二进制响应：按原始字节存 page-N.bin（不做文本解码）
raw_bin = b"\x08\x96\x01\x12\x05hello\x00\xff"
hm = load_collector(html_out, end_page=0, resume=False)
rc, blog = run(hm, lambda body, url: Reply(raw_bin, content_type="application/x-protobuf"))
assert rc == 0 and "响应是二进制" in blog and "page-1.bin" in blog, (rc, blog[-500:])
assert (hm.config.output_dir / "page-1.bin").read_bytes() == raw_bin
print("binary response: OK")

# ==================== 4. UI 日志限行 ====================
root = g.create_root()
try:
    app = g.App(root)
    for i in range(3600):
        app.log(f"line-{i}")
    app.view.trim_log()
    line_count = int(app.text.index("end-1c").split(".")[0])
    first_line = app.text.get("1.0", "1.end")
    last_line = app.text.get("end-2l", "end-1c")
    print("log lines:", line_count, "first:", first_line, "last:", last_line)
    assert line_count <= app.view.MAX_LOG_LINES + app.view.TRIM_SLACK + 2, line_count
    assert "line-3599" in last_line and "line-0" not in first_line
finally:
    try:
        app._cancel_generate()
    except Exception:
        pass
    try:
        root.destroy()
    except Exception:
        pass
print("ui log trim: OK")

print("ROUND 2 FEATURE TESTS PASSED")
