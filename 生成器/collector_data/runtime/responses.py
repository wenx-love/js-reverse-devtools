"""看懂返回的是什么：解码、二进制、XML 记录集、挑战页、防火墙的拦截页。"""
import html as html_lib
import json
import re
import urllib.parse

_BINARY_TYPES = ("protobuf", "octet-stream", "image/", "audio/", "video/", "application/pdf",
                 "application/zip", "application/wasm", "font/")


def raw_bytes(resp):
    """响应的原始字节；页面脚本解密出来的响应没有，返回 None。"""
    content = getattr(resp, "content", None)
    return bytes(content) if isinstance(content, (bytes, bytearray)) else None


def body_text(resp):
    """响应正文。requests 在 HTML 没写 charset 时会按 ISO-8859-1 解成乱码，
    这里改按 <meta charset> / UTF-8 / GB18030 解。"""
    raw = raw_bytes(resp)
    encoding = str(getattr(resp, "encoding", None) or "").lower()
    if raw is None or encoding not in ("", "iso-8859-1", "latin-1"):
        return resp.text or ""
    found = re.search(br'<meta[^>]+charset\s*=\s*["\']?\s*([\w-]+)', raw[:4096], re.I)
    if found:
        try:
            return raw.decode(found.group(1).decode("ascii", "ignore"), errors="replace")
        except LookupError:   # 页面写了个不存在的编码名
            pass
    for candidate in ("utf-8-sig", "gb18030"):
        try:
            return raw.decode(candidate)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def is_binary(content_type, raw):
    if any(kind in content_type for kind in _BINARY_TYPES):
        return True
    return bool(raw and b"\x00" in raw[:512]
                and not any(kind in content_type for kind in ("text/", "json", "xml", "javascript")))


def is_full_page(text):
    """完整的网页，不是 AJAX 返回的片段。"""
    return bool(re.search(r"<html[\s>]|<!doctype\s+html", text or "", re.I))


def has_protect_script(text):
    """页面带瑞数保护脚本。正常业务页也会带；没有数据的话就多半是挑战页。"""
    return "r='m'" in text or 'r="m"' in text


def has_challenge_mark(text):
    return "$_ts" in text or has_protect_script(text)


def page_words(text):
    """网页上看得见的字，压成一行。没收尾的脚本、注释一直算到页面结尾，和浏览器一样。"""
    text = re.sub(r"<!--.*?(?:-->|\Z)|<(script|style)\b.*?(?:</\1\s*>|\Z)", " ", text, flags=re.S | re.I)
    return " ".join(html_lib.unescape(re.sub(r"<[^<>]*>", " ", text)).split())


def block_notice(text):
    """防火墙拦截页上写的（类型, 原因），认不出类型时是空的。创宇盾写在脚本的数据里，等脚本跑了页面上才有；
    类型有 pac（精准访问控制）、frequency_high（访问太频繁）等，留空时页面用脚本里自带的那句“疑似黑客攻击”。
    别家的取网页上看得见的字。"""
    text, found = text or "", {}
    for name, value in re.findall(r'"(error_403|error_403_type)"\s*:\s*("(?:[^"\\]|\\.)*")', text):
        try:
            found[name] = json.loads(value)
        except ValueError:
            pass
    spare = re.search(r"""\berror_403['"]\]\s*\|\|\s*(['"])(.+?)\1""", text)
    return found.get("error_403_type", ""), found.get("error_403") or (spare.group(2) if spare else page_words(text))


def error_words(text):
    """出错时的返回里给人看的话：网页只取字，开头常常是一大段样式；别的原样。"""
    return (block_notice(text)[1] if is_full_page(text) else "") or text or ""


def is_record_xml(text):
    """XML 记录集（TRS jpage）：<record> 的 CDATA 里是 HTML 列表项。"""
    return ("<recordset" in text or "<datastore" in text) and "<record" in text


def xml_number(text, tag):
    found = re.search(r"<%s>\s*(\d+)" % tag, text)
    return int(found.group(1)) if found else None


def xml_records(text, rules, page, page_size, url):
    """返回（响应里的全部记录, 其中属于这一页的）。设了 groupSize 时一次请求回一组页，按地址里的起始条数切。"""
    everything = [cdata or html_lib.unescape(plain) for cdata, plain in
                  re.findall(r"<record>\s*(?:<!\[CDATA\[(.*?)\]\]>|(.*?))</record>", text, re.S)]
    names = rules.get("recordRange") if isinstance(rules.get("recordRange"), dict) else {}
    query = urllib.parse.parse_qs(urllib.parse.urlsplit(url or "").query)
    first = str((query.get(str(names.get("start") or "startrecord")) or ["1"])[0]).strip()
    first = int(first) if first.isdigit() else 1
    if first <= 1 and len(everything) <= page_size:
        return everything, everything
    offset = max(0, (page - 1) * page_size - (first - 1))
    return everything, everything[offset:offset + page_size]
