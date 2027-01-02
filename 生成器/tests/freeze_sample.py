# -*- coding: utf-8 -*-
"""把一份真实导出件做成能放进仓库的固定样本（tests/fixtures/rounds/<名字>/）。

用法：python tests/freeze_sample.py <导出目录> <名字> [--keep 原样留下的值 ...]

导出件里有登录 Cookie、请求头、页面正文和接口返回，不能原样进仓库。这里做三件事：
1. 精简：脚本只留会影响分析结果的片段；别的接口的样例、页面里用不到的大块内容去掉。
2. 换值：正文、请求参数、返回内容、凭据全部换成同形状的假值（长度、大小写、数字还是数字）。
   默认全换，只留翻页/日期/来源这类界面词、日期、6 位以内的数字、常见扩展名。
   字母数字按一次性随机数替换，换完找不回原值。
3. 核对：固定样本的分析结果必须和原件一样（只差换掉的值），否则报错不写。

最后列出仍和原件相同的长字符串。放进仓库前要人工看一遍：里面不该有账号、姓名、令牌。
"""
import argparse
import hashlib
import hmac
import html as html_lib
import json
import os
import re
import shutil
import sys
import tempfile
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit, urlunsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from collector_analysis.analyze import analyze_round  # noqa: E402
from collector_analysis.files import _JS_BLOB_CACHE, _TEXT_CACHE  # noqa: E402
from html_list import (  # noqa: E402
    extract_html_rows, html_pagination_current, html_pagination_links, html_pagination_pages, html_total_count,
)

ROUNDS = HERE / "fixtures" / "rounds"
PAGE_NAMES = ("200.html", "seed.html", "412.html")
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36"

# 列表解析、翻页识别要看的词，换掉就认不出了
UI_WORDS = re.compile(
    "共找到|检索结果|相关结果|搜索结果|发布机构|发布单位|发文机关|上一页|下一页|第一页|最后一页|首页|末页|尾页|上页|下页|找到|总计|约有|"
    "发布于|发布|发文|成文|更新|公开|公示|印发|刊登|发表|录入|浏览|阅读|次数|查看|点击|详情|更多|全部|不限|来源|日期|时间|"
    "[共总条页个篇份项第到每年月日于]")
DATES = re.compile(r"(?<!\d)(?:19|20)\d{2}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?"
                   r"(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?!\d)"
                   r"|(?<!\d)20[0-3]\d(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01])(?!\d)"
                   r"|(?<!\d)1[6-9]\d{8}(?:\d{3})?(?!\d)")
KEEP_WORDS = frozenset(
    "http https www com cn gov org net edu html htm shtml jhtml jsp do action aspx php pdf jpg jpeg png gif webp svg doc docx "
    "xls xlsx zip rar json xml text application javascript css js charset utf gb2312 gbk true false null undefined success ok "
    "error get post asc desc next prev previous first last end page of total width device initial scale refresh edge chrome ie "
    "zh en us keep alive no cache nosniff max age path secure httponly samesite lax none bytes xmlhttprequest "
    "gzip deflate br content type accept image all expires domain version mon tue wed thu fri sat sun "
    "jan feb mar apr may jun jul aug sep oct nov dec gmt".split())
PRIVATE_NAME = re.compile(r"user|account|login|phone|mobile|email|idcard|token|session|openid|passw|secret|auth|cookie", re.I)
GENERIC_HEADERS = frozenset(
    "accept accept-language accept-encoding cache-control connection content-type content-length dnt pragma priority "
    "sec-ch-ua sec-ch-ua-mobile sec-ch-ua-platform sec-fetch-dest sec-fetch-mode sec-fetch-site sec-fetch-user "
    "upgrade-insecure-requests x-requested-with host".split())
# 响应头只留分析要看的。别的没用，有的还带 CDN 节点名（按访问者所在地分配，会透露大致位置）或站点的内网地址
RESPONSE_HEADERS = frozenset({"content-type", "set-cookie", "x-via-jsl"})
# 返回内容里可能有访问者自己的地址。版本号（143.0.0.0）和本机地址不算
IP = re.compile(r"(?<![\d.])(?!127\.0\.0\.1)(?!\d+\.0\.0\.0)(?:\d{1,3}\.){3}\d{1,3}(?![\d.])"
                r"|(?<![\w:])(?:[0-9a-fA-F]{1,4}:){3,7}(?::?[0-9a-fA-F]{1,4}){1,4}(?![\w:])")
POOL = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥乾坤震巽坎离艮兑"
CJK = re.compile(r"[\u3400-\u9fff]")


class Scrubber:
    """同一个值在各处换成同一个假值，跨文件的对应关系不变。"""

    def __init__(self, keep=()):
        self.salt = os.urandom(16)
        self.keep = set(keep)
        self.fixed = {}      # 指定换成什么（搜索词）

    def _run(self, run):
        """一段字母数字：逐位换成同类字符。"""
        digest = hmac.new(self.salt, run.encode(), hashlib.sha512).digest()
        while len(digest) < len(run):
            digest += hmac.new(self.salt, digest, hashlib.sha512).digest()
        hexlike = len(run) >= 16 and (re.fullmatch(r"[0-9a-f]+", run) or re.fullmatch(r"[0-9A-F]+", run))
        out = []
        for i, (ch, n) in enumerate(zip(run, digest)):
            if ch.isdigit():
                out.append(ch if ch == "0" and i == 0 else str(n % 9 + 1))
            else:
                letter = "abcdef"[n % 6] if hexlike else chr(97 + n % 26)
                out.append(letter.upper() if ch.isupper() else letter)
        return "".join(out)

    def _ip(self, m):
        if m[0] in self.keep:
            return m[0]
        number = hmac.new(self.salt, m[0].encode(), hashlib.sha256).digest()[0] % 250 + 1
        return f"2001:db8::{number}" if ":" in m[0] else f"192.0.2.{number}"

    def _segments(self, text, number_limit, letters_limit=0):
        plain = unquote(text)
        if plain != text:   # 值里带着 %2B、%E4%B8%AD 这类编码：解开换完再照样编回去
            return quote(self._segments(self.chinese(plain), number_limit, letters_limit),
                         safe="".join(c for c in "!#$&'()*+,/:;=?@[]{}| \"" if c in text))

        text = IP.sub(self._ip, text)

        def run(m):
            s = m[0]
            if s in self.keep or s.lower() in KEEP_WORDS or (s.isdigit() and len(s) <= number_limit):
                return s
            if s.isalpha() and len(s) <= letters_limit:
                return s
            return self._run(s)

        out, last = [], 0
        for m in DATES.finditer(text):
            out += [re.sub(r"[A-Za-z0-9]+", run, text[last:m.start()]), m[0]]
            last = m.end()
        return "".join(out) + re.sub(r"[A-Za-z0-9]+", run, text[last:])

    def chinese(self, text):
        out, last = [], 0
        for m in UI_WORDS.finditer(text):
            out += [CJK.sub(lambda c: POOL[ord(c[0]) * 2654435761 % len(POOL)], text[last:m.start()]), m[0]]
            last = m.end()
        return "".join(out) + CJK.sub(lambda c: POOL[ord(c[0]) * 2654435761 % len(POOL)], text[last:])

    def text(self, text):
        """正文、返回内容：中文和字母数字都换。"""
        if text in self.keep:
            return text
        if text in self.fixed:
            return self.fixed[text]
        return self._segments(self.chinese(text), 6)

    def param(self, text, name=""):
        """请求参数：数字编号和短单词多半是栏目号、排序方式这类固定值，留着；像账号令牌的名字一律换。"""
        if text in self.keep:
            return text
        if text in self.fixed:
            return self.fixed[text]
        if PRIVATE_NAME.search(str(name)):
            return self.text(text)
        return self._segments(self.chinese(text), 12, 12)

    def code(self, text):
        """脚本片段：只换中文和长令牌，标识符不动。"""
        def token(m):
            s = m[0]
            mixed = re.search(r"\d", s) and re.search(r"[A-Za-z]", s)
            return self._run(s) if mixed and s not in self.keep else s
        text = re.sub(r"[A-Za-z0-9]{20,}", token, IP.sub(self._ip, self.chinese(text)))
        return re.sub(r"\\u([4-9][0-9a-fA-F]{3})",
                      lambda m: "\\u%04x" % ord(POOL[int(m[1], 16) * 2654435761 % len(POOL)]), text)

    def leaves(self, value, scrub, name=""):
        if isinstance(value, dict):
            return {k: self.leaves(v, scrub, k) for k, v in value.items()}
        if isinstance(value, list):
            return [self.leaves(v, scrub, name) for v in value]
        if isinstance(value, str):
            if value.lstrip()[:1] in ("{", "["):
                try:
                    inner = json.loads(value)
                except ValueError:
                    pass
                else:
                    return json.dumps(self.leaves(inner, scrub, name), ensure_ascii=False, separators=(",", ":"))
            return scrub(value, name) if scrub == self.param else scrub(value)
        if type(value) is int and abs(value) >= 10 ** 7 and not DATES.fullmatch(str(value)):
            return int(self._run(str(abs(value)))) * (1 if value > 0 else -1)
        return value

    def pairs(self, raw):
        """a=1&b=2：逐个值换，写法（编码）照旧。"""
        out = []
        for part in raw.split("&"):
            name, eq, value = part.partition("=")
            plain = unquote(value.replace("+", " "))
            new = self.leaves(plain, self.param, unquote(name)) if plain else plain
            out.append(name + eq + (quote(new, safe="!'()*~-._") if new != plain else value))
        return "&".join(out)

    def url(self, url):
        parts = urlsplit(url)
        path = re.sub(r"[A-Za-z0-9]{24,}", lambda m: self._run(m[0]) if re.search(r"\d", m[0]) and m[0] not in self.keep
                      else m[0], parts.path)
        return urlunsplit(parts._replace(netloc=IP.sub(self._ip, parts.netloc), path=IP.sub(self._ip, path),
                                         query=self.pairs(parts.query) if parts.query else ""))

    def response_headers(self, text):
        out = []
        for line in text.splitlines():
            name, colon, value = line.partition(":")
            kind = name.strip().lower()
            if not colon or line.startswith("HTTP/") or kind == "content-type":
                out.append(line)
            elif kind in RESPONSE_HEADERS:
                out.append(f"{name}:{self.text(value)}")
        return "\n".join(out).rstrip("\n") + "\n"

    def body(self, raw, content_type=""):
        """请求体原文：JSON、表单，或整串密文。"""
        if not isinstance(raw, str) or not raw:
            return raw
        if raw.lstrip()[:1] in ("{", "["):
            return self.leaves(raw, self.param)
        if "form" in str(content_type).lower():
            return self.pairs(raw)
        return self._segments(self.chinese(raw), 0)

    TAG = re.compile(r"<!--.*?-->|<script\b[^>]*>.*?</script\s*>|<[^>]*>|[^<]+|<", re.S | re.I)
    ATTR = re.compile(r"([\w:@.-]+)(\s*=\s*)(\"[^\"]*\"|'[^']*'|[^\s>\"']+)")
    STRUCTURE = frozenset("class id name type rel method target r charset http-equiv lang for role colspan rowspan istitle "
                          "opentype language defer async disabled checked selected".split())

    def page(self, page):
        def attribute(m):
            name, eq, raw = m[1].lower(), m[2], m[3]
            mark = raw[0] if raw[:1] in "\"'" else ""
            value = raw[1:-1] if mark else raw
            if name in self.STRUCTURE or not value:
                return m[0]
            if name in ("href", "src", "action", "tagname"):
                new = self.code(value) if value.lower().startswith("javascript:") else self.url(value)
            elif name.startswith("on"):
                new = self.code(value)
            else:
                plain = html_lib.unescape(value)
                new = html_lib.escape(self.leaves(plain, self.param if name == "value" else self.text), quote=True)
            return m[1] + eq + mark + new + mark

        def token(m):
            s = m[0]
            if s[:7].lower() == "<script":
                head, tail = re.match(r"<script\b[^>]*>", s, re.I)[0], re.search(r"</script\s*>$", s, re.I)[0]
                return self.ATTR.sub(attribute, head) + self.code(s[len(head):-len(tail)]) + tail
            if s[:4] == "<!--":
                return ""
            if s[:1] == "<":
                return self.ATTR.sub(attribute, s)
            return html_lib.escape(self.text(html_lib.unescape(s)), quote=False) if "&" in s else self.text(s)

        return self.TAG.sub(token, page)


# ---------------------------------------------------------------- 分析结果
def facts(folder):
    """这份导出件分析出来的全部事实；网页列表再加上逐条记录和翻页链接。"""
    _TEXT_CACHE.clear()
    _JS_BLOB_CACHE.clear()
    info = analyze_round(Path(folder))
    out = {k: v for k, v in info.items() if k not in ("files", "scripts", "roundDir", "meta", "userAgent")}
    if info["htmlSpec"] and info["paging"].get("mode") != "record_range":
        page = next((p for p in (Path(folder) / n for n in PAGE_NAMES) if p.is_file()), None)
        text, url = page.read_text(encoding="utf-8", errors="replace"), info["url"]
        out["列表页"] = {
            "rows": extract_html_rows(text, info["htmlSpec"], url), "links": html_pagination_links(text, url),
            "current": html_pagination_current(text, url), "pages": html_pagination_pages(text, url),
            "total": html_total_count(text)}
    return json.loads(json.dumps(out, ensure_ascii=False, default=str))


class Reducer:
    """在副本上删内容，分析结果变了就退回去。"""

    def __init__(self, folder):
        self.folder = folder
        self.want = facts(folder)

    def same(self):
        try:
            return facts(self.folder) == self.want
        except Exception:
            return False

    def write_if_same(self, path, text):
        old = path.read_bytes()
        path.write_text(text, encoding="utf-8", newline="")
        if self.same():
            return True
        path.write_bytes(old)
        return False

    def drop(self, path):
        data = path.read_bytes()
        path.unlink()
        if self.same():
            return True
        path.write_bytes(data)
        return False

    def shrink(self, path, before, body, after=""):
        """删掉 body 里用不着的语句，从大块试到小块。返回留下的内容。"""
        parts = [x for x in re.split(r"(?<=[;{}\n])", body) if x]
        size = max(1, len(parts) // 2)
        while parts:
            i = 0
            while i < len(parts):
                rest = parts[:i] + parts[i + size:]
                if self.write_if_same(path, before + "".join(rest) + after):
                    parts = rest
                else:
                    i += size
            if size == 1:
                break
            size = max(1, size // 2)
        return "".join(parts)

    def shrink_page(self, path, limit=40_000, floor=1_500):
        text = path.read_text(encoding="utf-8", errors="replace")
        for pattern in (r"<!--.*?-->", r"<style\b.*?</style\s*>", r"<svg\b.*?</svg\s*>", r"\sstyle=\"[^\"]*\""):
            slim = re.sub(pattern, "", text, flags=re.S | re.I)
            if slim != text and self.write_if_same(path, slim):
                text = slim
        for m in reversed(list(re.finditer(r"(<script\b[^>]*>)(.+?)(</script\s*>)", text, re.S | re.I))):
            before, after = text[:m.end(1)], text[m.start(3):]
            if self.write_if_same(path, before + after):
                text = before + after
            else:
                text = before + self.shrink(path, before, m[2], after) + after
        tried = set()
        while len(text) > limit:   # 大页面：从最大的元素开始试着整块去掉
            spans = [x for x in _element_spans(text) if floor < x[1] - x[0] < len(text) * 0.9
                     and text[x[0]:x[1]] not in tried]
            if not spans:
                break
            a, b = max(spans, key=lambda x: x[1] - x[0])
            tried.add(text[a:b])
            if self.write_if_same(path, text[:a] + text[b:]):
                text = text[:a] + text[b:]


def _element_spans(text):
    """各个元素在源码里的起止位置。"""
    starts = [0]
    for line in text.splitlines(keepends=True):
        starts.append(starts[-1] + len(line))

    class Spans(HTMLParser):
        def __init__(self):
            super().__init__(convert_charrefs=False)
            self.open, self.found = [], []

        def handle_starttag(self, tag, attrs):
            line, col = self.getpos()
            self.open.append((tag, starts[line - 1] + col))

        def handle_endtag(self, tag):
            line, col = self.getpos()
            end = text.find(">", starts[line - 1] + col) + 1
            for i in range(len(self.open) - 1, -1, -1):
                if self.open[i][0] == tag:
                    self.found.append((self.open[i][1], end))
                    del self.open[i:]
                    break

    parser = Spans()
    parser.feed(text)
    return parser.found


# ---------------------------------------------------------------- 元数据和样例
def slim_meta(meta):
    """round.json 只留分析要用的项，去掉校验和、字节数、时间。"""
    def names(items):
        return [{"name": x["name"]} for x in items or [] if isinstance(x, dict) and x.get("name")]

    out = {k: meta[k] for k in ("url", "status", "challengeJs", "challengeKind", "entry", "cookiePair", "reproContract",
                                "addedParams", "observedRequests", "clickedRequest") if k in meta}
    out.update(capturedAt="2026-12-31T00:00:00.000Z", userAgent=USER_AGENT, seedCookies=names(meta.get("seedCookies")))
    if meta.get("ts"):
        out["ts"] = {"nsd": 1}
    for part in ("stage1", "stage2"):
        stage = meta.get(part)
        if isinstance(stage, dict):
            out[part] = {k: stage[k] for k in ("state", "url", "html", "header") if stage.get(k)}
            for key in ("scripts", "dropped"):
                out[part][key] = [{k: x[k] for k in ("file", "url") if x.get(k)} if isinstance(x, dict) else x
                                  for x in stage.get(key) or []]
            for key in ("setCookies", "newCookies"):
                out[part][key] = names(stage.get(key))
    return out


def trim_response(raw, rows=60, chars=80, cipher=256):
    """返回内容只留结构：长文字截短，整串密文截短。"""
    def walk(value, depth=0):
        if isinstance(value, dict):
            return {k: walk(v, depth + 1) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(v, depth + 1) for v in value[:rows]]
        if isinstance(value, str) and len(value) > chars and not re.match(r"(?:https?:)?//\S+$", value):
            if value.lstrip()[:1] in "{[":
                try:
                    return json.dumps(walk(json.loads(value), depth + 1), ensure_ascii=False, separators=(",", ":"))
                except ValueError:
                    pass
            return value[:cipher if re.fullmatch(r"[\w+/=]+", value) else chars]
        return value

    try:
        return json.dumps(walk(json.loads(raw)), ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        return raw[:4000] if isinstance(raw, str) else raw


def slim_rows(raw, fields=12, nested=2):
    """每条记录只留前几个字段，里面嵌的列表只留两项：列表有几条、字段叫什么才是分析要看的。"""
    def short(value):
        if isinstance(value, dict):
            return {k: short(v) for k, v in list(value.items())[:fields]}
        return [short(v) for v in value[:nested]] if isinstance(value, list) else value

    def walk(value):
        if isinstance(value, dict):
            return {k: walk(v) for k, v in value.items()}
        if isinstance(value, list):
            return [short(v) for v in value]
        if isinstance(value, str) and value[:1] in ("{", "["):
            try:
                return json.dumps(walk(json.loads(value)), ensure_ascii=False, separators=(",", ":"))
            except ValueError:
                pass
        return value

    try:
        return json.dumps(walk(json.loads(raw)), ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError):
        return raw


def scrub_folder(folder, scrub, meta, secret):
    """换值，写回各文件。"""
    meta = json.loads(json.dumps(meta))
    meta["url"] = scrub.url(meta["url"])
    for part in ("stage1", "stage2"):
        stage = meta.get(part) or {}
        if stage.get("url"):
            stage["url"] = scrub.url(stage["url"])
        for key in ("scripts", "dropped"):
            for item in stage.get(key) or []:
                if isinstance(item, dict) and item.get("url"):
                    item["url"] = scrub.url(item["url"])
    for item in [*(meta.get("observedRequests") or []), meta.get("clickedRequest") or {}]:
        if item.get("path"):
            item["path"] = scrub.url(item["path"])
    if meta.get("challengeJs"):
        meta["challengeJs"] = scrub.url(str(meta["challengeJs"]))

    def headers(items):
        return [{"name": h["name"], "value": USER_AGENT if h["name"].lower() == "user-agent" else
                 h["value"] if h["name"].lower() in GENERIC_HEADERS else
                 scrub.url(h["value"]) if h["name"].lower() in ("referer", "origin") else scrub.text(h["value"])}
                for h in items or []]

    clean = {"seedCookies": [{"name": c["name"], "value": scrub.text(str(c.get("value") or ""))}
                             for c in secret.get("seedCookies") or []]}
    if isinstance(secret.get("stage2"), dict):
        clean["stage2"] = {key: [{"name": c["name"], "value": scrub.text(str(c.get("value") or ""))}
                                 for c in secret["stage2"].get(key) or []] for key in ("setCookies", "newCookies")}
    if "observedSamples" in secret:
        clean["observedSamples"] = []
        for sample in secret["observedSamples"]:
            item = {k: sample[k] for k in ("method", "path", "paramNames", "status", "contentType", "responseContentType",
                                           "opened") if k in sample}
            item["path"] = scrub.url(item["path"])
            if sample.get("query"):
                item["query"] = scrub.pairs(sample["query"])
            if "body" in sample:
                item["body"] = scrub.body(sample["body"], sample.get("contentType"))
            if "headers" in sample:
                item["headers"] = headers(sample["headers"])
            response = sample.get("response")
            if isinstance(response, str):
                item["response"] = (scrub.leaves(response, scrub.text) if response.lstrip()[:1] in ("{", "[")
                                    else scrub.page(response) if "<" in response else scrub.body(response))
            clean["observedSamples"].append(item)
    if "clickedRequestHeaders" in secret:
        clean["clickedRequestHeaders"] = headers(secret["clickedRequestHeaders"])
    _dump(folder / "round.json", meta)
    _dump(folder / "round.secret.json", clean)
    for path in folder.iterdir():
        text = path.read_text(encoding="utf-8", errors="replace") if path.suffix != ".json" else ""
        if path.suffix == ".html":
            path.write_text(scrub.page(text), encoding="utf-8", newline="")
        elif path.suffix in (".js", ".mjs"):
            path.write_text(scrub.code(text), encoding="utf-8", newline="")
        elif path.suffix in (".txt", ".header"):
            path.write_text(scrub.response_headers(text), encoding="utf-8", newline="")


def _dump(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="")


# ---------------------------------------------------------------- 核对
def differences(original, frozen, scrub, where=""):
    """固定样本的分析结果和原件不一致的地方；换过的值不算。"""
    if isinstance(original, dict) and isinstance(frozen, dict):
        if original.keys() != frozen.keys():
            return [f"{where}：键不同 {sorted(set(original) ^ set(frozen))}"]
        return [d for k in original for d in differences(original[k], frozen[k], scrub, f"{where}.{k}")]
    if isinstance(original, list) and isinstance(frozen, list):
        if len(original) != len(frozen):
            return [f"{where}：长度 {len(original)} → {len(frozen)}"]
        return [d for i, (a, b) in enumerate(zip(original, frozen)) for d in differences(a, b, scrub, f"{where}[{i}]")]
    if type(original) is type(frozen) is str:
        for value, instead in (scrub.fixed if scrub else {}).items():
            original = original.replace(value, instead).replace(quote(value), quote(instead))
    if original == frozen or type(original) is type(frozen) is str and _shape(original) == _shape(frozen):
        return []
    if type(original) is type(frozen) is int and original >= 10 ** 7 and len(str(original)) == len(str(frozen)):
        return []
    return [f"{where}：{_shape(original)} → {_shape(frozen)}"]


def _shape(value):
    """值的形状：中文、字母、数字各算一类，标点原样。"""
    if not isinstance(value, str):
        return repr(value)
    text = IP.sub("IP", html_lib.unescape(value))
    while unquote(text) != text:   # 有的地址把中文编码了两遍
        text = unquote(text)
    text = CJK.sub("中", text)
    return re.sub(r"[a-z]", "a", re.sub(r"[A-Z]", "A", re.sub(r"[0-9]", "9", text)))


def leftovers(original, folder):
    """原件的值（凭据、请求、返回、页面文字）里，仍出现在固定样本中的长片段。"""
    pieces = set()

    def collect(value):
        if isinstance(value, dict):
            for v in value.values():
                collect(v)
        elif isinstance(value, list):
            for v in value:
                collect(v)
        elif isinstance(value, str):
            plain = UI_WORDS.sub(" ", DATES.sub(" ", unquote(value)))
            pieces.update(re.findall(r"[\u3400-\u9fff]{3,}", plain))
            pieces.update(x for x in re.findall(r"[A-Za-z0-9]{7,}", plain) if re.search(r"\d", x))

    secret = json.loads((original / "round.secret.json").read_text(encoding="utf-8-sig"))
    for key in ("seedCookies", "stage2", "clickedRequestHeaders"):
        collect(secret.get(key))
    for sample in secret.get("observedSamples") or []:
        collect([sample.get(k) for k in ("query", "body", "headers", "response")])
    for name in PAGE_NAMES:
        if (original / name).is_file():
            page = (original / name).read_text(encoding="utf-8", errors="replace")
            collect(re.sub(r"<script\b.*?</script\s*>|<[^>]*>", " ", page, flags=re.S | re.I))
            collect(re.findall(r"(?:value|content|title|alt)=[\"']([^\"']+)", page))
    found = {}
    for path in sorted(folder.iterdir()):
        text = path.read_text(encoding="utf-8", errors="replace")
        for piece in pieces:
            if piece in text:
                found.setdefault(piece, []).append(path.name)
    return found


def freeze(export, name, keep=()):
    export, target = Path(export), ROUNDS / name
    with tempfile.TemporaryDirectory(prefix="freeze-sample-") as tmp:
        work = Path(tmp) / "round"
        work.mkdir()
        for path in export.iterdir():
            if path.is_file() and (path.suffix in (".html", ".js", ".mjs") or path.name.endswith((".headers.txt", ".header"))
                                   or path.name in ("round.json", "round.secret.json")):
                shutil.copy2(path, work / path.name)
        original = facts(work)
        meta = slim_meta(json.loads((work / "round.json").read_text(encoding="utf-8-sig")))
        secret = json.loads((work / "round.secret.json").read_text(encoding="utf-8-sig"))
        clicked = (meta.get("clickedRequest") or {}).get("path")
        _dump(work / "round.json", meta)
        for sample in secret.get("observedSamples") or []:
            sample["response"] = trim_response(sample.get("response"))
        _dump(work / "round.secret.json", secret)
        reducer = Reducer(work)
        found = differences(original, reducer.want, None)
        if found:
            raise SystemExit("精简元数据后分析结果变了：\n  " + "\n  ".join(found[:20]))
        for sample in [x for x in secret.get("observedSamples") or [] if x.get("path") != clicked]:
            rest = dict(secret, observedSamples=[x for x in secret["observedSamples"] if x is not sample])
            if reducer.write_if_same(work / "round.secret.json", json.dumps(rest, ensure_ascii=False)):
                secret = rest
        rows = dict(secret, observedSamples=[dict(x, response=slim_rows(x.get("response")))
                                             for x in secret.get("observedSamples") or []])
        if "observedSamples" in secret and reducer.write_if_same(work / "round.secret.json",
                                                                 json.dumps(rows, ensure_ascii=False)):
            secret = rows
        for path in sorted([*work.glob("*.js"), *work.glob("*.mjs")], key=lambda p: -p.stat().st_size):
            if not reducer.drop(path):
                reducer.shrink(path, "", path.read_text(encoding="utf-8", errors="replace"))
        for page in PAGE_NAMES:
            if (work / page).is_file():
                reducer.shrink_page(work / page)
        for part in ("stage1", "stage2"):   # 脚本清单里去掉没留下的
            if isinstance(meta.get(part), dict):
                meta[part]["scripts"] = [x for x in meta[part]["scripts"]
                                         if not isinstance(x, dict) or (work / str(x.get("file"))).is_file()]
        short = dict(meta, observedRequests=[{k: v for k, v in x.items() if k != "headerNames"}
                                             for x in meta.get("observedRequests") or []])
        for candidate in (short, meta):
            if reducer.write_if_same(work / "round.json", json.dumps(candidate, ensure_ascii=False)):
                meta = candidate
                break
        else:
            raise SystemExit("去掉没留下的脚本后分析结果变了")

        scrub = Scrubber(keep)
        term = reducer.want["paging"].get("search")
        value = reducer.want["bodyTemplate"]
        for key in term or []:
            value = value.get(key) if isinstance(value, dict) else None
        if isinstance(value, str) and value and not value.isdigit():
            scrub.fixed[value] = "示例词"
        scrub_folder(work, scrub, meta, secret)
        found = differences(reducer.want, facts(work), scrub)
        if found:
            raise SystemExit("换值后分析结果变了：\n  " + "\n  ".join(found[:30]))
        if target.exists():
            shutil.rmtree(target)
        shutil.copytree(work, target)
    size = sum(p.stat().st_size for p in target.iterdir())
    print(f"{name}：{len(list(target.iterdir()))} 个文件，{size / 1000:.1f} KB")
    for path in sorted(target.iterdir()):
        print(f"    {path.stat().st_size:>8,}  {path.name}")
    for piece, files in sorted(leftovers(export, target).items()):
        print(f"  仍和原件相同：{piece}（{'、'.join(files)}）")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    cli = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    cli.add_argument("export", help="真实导出目录")
    cli.add_argument("name", help="固定样本的名字（一般用域名）")
    cli.add_argument("--keep", nargs="*", default=(), help="确认不敏感、要原样留下的值")
    args = cli.parse_args()
    freeze(args.export, args.name, args.keep)
