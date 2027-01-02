# -*- coding: utf-8 -*-
"""假站点：五种翻页方式，各 3 页、每页 3 条。某一页可以先返回别的东西（验证码、412、503……）再放行。不访问网络。

用法：site = FakeSite("页码在请求体里", lambda page: None)；result = site.collect(项目目录, 设置...)
"""
import contextlib
import io
import json
import re
from types import SimpleNamespace
from unittest.mock import patch

import requests

from load_project import load_collector, saved

SITE = "https://x.test"
PAGES = 3


def reply(status, body, content_type="application/json"):
    response = requests.Response()
    response.status_code, response.encoding, response._content = status, "utf-8", body.encode("utf-8")
    response.headers["Content-Type"] = content_type
    return response


def firewall_page(kind="pac", words="创宇盾提示您：当前访问已被云防御精准访问控制拦截。"):
    """创宇盾的拦截页，照真实页面的结构写：开头一大段样式，原因在脚本的数据里，中文是 \\u 转义。"""
    data = json.dumps({"error_403": words, "client_ip": "203.0.113.9", "time_error": "02/Jan/2027:13:09:20 +0800",
                       "error_403_type": kind, "display": False, "error_403_en": "Your request has been blocked"})
    return ("<!DOCTYPE html>\n<html>\n<head>\n<meta charset=\"utf-8\" />\n<style>\nbody{ background:#fff; font-size:14px;}\n"
            + ".r-tip01 { color: #333; font-size: 18px; display: block; }\n" * 6 + "</style>\n</head>\n<body>\n"
            '<span class="r-tip01" id="error_403"></span><p>当前网址：<span id="url"></span></p>\n<script>\n'
            f"    var data = {data};\n    document.getElementById('error_403').innerText = data['error_403'] || '疑似黑客攻击';\n"
            "</script>\n</body>\n</html>")


def titles(*pages):
    return [f"第 {n} 页第 {i} 条公告标题" for n in pages for i in (1, 2, 3)]


def items(n):
    return [f'<li><a href="/news/{n}{i}.html">{title}</a><span>2026-09-0{i}</span></li>'
            for i, title in enumerate(titles(n), 1)]


def html(n, tail):
    return reply(200, f"<html><body><ul>{''.join(items(n))}</ul>{tail}<p>共 9 条</p></body></html>", "text/html")


def linked_page(n):
    return html(n, f'<a href="/list/{n + 1}.html">下一页</a>' if n < PAGES else "")


def page_with_form(n):
    return html(n, f'<form action="/query" method="post"><input type="hidden" name="pageNo" value="{n}"></form>')


def json_page(n):
    return reply(200, json.dumps({"total": 9, "rows": [{"id": f"{n}{i}", "title": t} for i, t in enumerate(titles(n))]}))


def xml_page(n):
    records = "".join(f"<record><![CDATA[{item}]]></record>" for item in items(n))
    return reply(200, f"<datastore><totalrecord>9</totalrecord><totalpage>3</totalpage>"
                      f"<recordset>{records}</recordset></datastore>", "text/xml")


# 翻页方式：(运行代码里的设置, 从发出的请求里读页码的正则, 这一页的内容)
CASES = {
    "页码在请求体里": (
        {"api_url": SITE + "/api/list", "body_template": {"pageNo": 1}, "paging": {"page": ["pageNo"], "mode": "index"}},
        r"pageNo\D+(\d+)", json_page),
    "页码在地址路径里": (
        {"api_url": SITE + "/list/1.json", "body_template": {"page": 1},
         "paging": {"page": ["page"], "mode": "index", "urlPathTemplate": "/list/{page}.json"}},
        r"/list/(\d+)", json_page),
    "记录区间": (
        {"api_url": SITE + "/proxy", "body_template": {},
         "paging": {"mode": "record_range", "recordRange": {"start": "startrecord", "end": "endrecord", "per": "perpage"}}},
        r"startrecord=(\d+)", xml_page),
    "跟着页面链接翻": (
        {"api_url": SITE + "/list/1.html", "body_template": {}, "paging": {}, "http_method": "GET"},
        r"/list/(\d+)", linked_page),
    "页面表单翻页": (
        {"api_url": SITE + "/search", "body_template": {"pageNo": 1, "kw": "x"},
         "paging": {"viaForm": True, "action": "/query", "page": ["pageNo"], "mode": "index", "formFields": {"pageNo": "1"}}},
        r"pageNo\D+(\d+)", page_with_form),
}


class FakeSite:
    def __init__(self, case, respond=None):
        self.case = case
        self.settings, self.pattern, self.answer = CASES[case]
        self.respond = respond or (lambda page: None)   # 返回响应或抛错，就顶替这一页的正常内容
        self.asked = []      # 依次请求了哪几页
        self.rounds = 0      # 过了几次挑战
        self.waits = []      # 采集脚本等了几次、各多少秒

    def serve(self, sent):
        number = int(re.search(self.pattern, sent)[1])
        page = (number - 1) // 3 + 1 if self.case == "记录区间" else number
        if sent.startswith(SITE + "/search"):
            page = 1                                    # 提交搜索的地址不认页码，要哪页都给第 1 页
        self.asked.append(page)
        instead = self.respond(page)
        return self.answer(page) if instead is None else instead

    @contextlib.contextmanager
    def open(self):
        """顶替过挑战：直接给一个会话。"""
        self.rounds += 1
        yield SimpleNamespace(session=object(), ctx=None, href=SITE + "/list/1.html", html="", failed_scripts=[])

    def collect(self, project, *, solve=None, open=None, **changes):
        """用这个站点跑一次项目的采集。solve、open 可换掉识别验证码、过挑战；changes 是要改的设置。"""
        collector = load_collector(project, **{**self.settings, "expect_json": False, "page_size": 3, "page_delay": 0, **changes})

        def fetch(session, ctx, body, referer, *, paging_action="", request_url="", api_match=""):
            return self.serve(f"{paging_action or request_url or collector.config.api_url} {json.dumps(body)}")

        collector.fetcher.fetch = fetch
        collector.challenge.open = open or self.open
        collector.network.get = lambda session, url, **kw: self.serve(url)
        collector.network.post = lambda session, url, **kw: self.serve(f"{url} {kw['data'].decode()}")
        if solve is not None:
            collector.captcha.solve = solve
        log = io.StringIO()
        with contextlib.redirect_stdout(log), patch("time.sleep", self.waits.append):
            code = collector.run()
        result = saved(collector)
        return SimpleNamespace(rc=code, asked=self.asked, titles=[row["title"] for row in result.get("rows") or []], saved=result,
                               report=collector.report, log=log.getvalue(), folder=collector.config.output_dir)
