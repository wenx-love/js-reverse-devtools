"""按翻页方式算每一页要发什么：请求体、地址、页面表单。"""
import html as html_lib
import json
import re
import time
import urllib.parse

from .config import split_path


_MISSING = object()


def dig(obj, path, default=None):
    """按路径取值，途中的列表可用下标；取不到返回 default。"""
    for key in split_path(path):
        if isinstance(obj, dict) and key in obj:
            obj = obj[key]
        elif isinstance(obj, list) and str(key).isdigit() and int(key) < len(obj):
            obj = obj[int(key)]
        else:
            return default
    return obj


def put(obj, path, value):
    """按路径写值；上层必须已经在。"""
    for key in path[:-1]:
        obj = obj[key]
    obj[path[-1]] = value


def _set_page(body, rules, page, size):
    """把页码（或偏移）和每页条数写进请求参数。"""
    if rules.get("page"):
        if rules.get("mode") == "offset":
            value = (page - 1) * size + int(rules.get("offsetBase") or 0)
        else:
            value = page - 1 if rules.get("zeroBased") else page
        put(body, rules["page"], value)
    if rules.get("size"):
        put(body, rules["size"], size)


def build_body(config, page, page_size, cursor=None):
    """按导出样例的请求体模板改分页、搜索字段。"""
    body = json.loads(json.dumps(config.body_template or {}))
    if isinstance(body, dict):
        for name, value in (config.defaults or {}).items():
            body.setdefault(name, value)
    rules = config.paging_rules()
    _set_page(body, rules, page, int(page_size))
    if config.search and rules.get("search"):
        put(body, rules["search"], config.search)
    if cursor is not None and rules.get("cursor"):
        try:
            put(body, rules["cursor"], cursor)
        except (KeyError, IndexError, TypeError):
            print("提醒：请求模板里没有游标字段的上层结构，这次请求没带游标")
    if isinstance(body, dict) and "timestamp" in body:
        body["timestamp"] = int(time.time() * 1000)
    for path in config.json_fields or []:   # 嵌着 JSON 字符串的字段改完再转回字符串
        value = dig(body, path, _MISSING)
        if value is not _MISSING:
            put(body, path, json.dumps(value, ensure_ascii=False))
    return body


def page_url(config, page, page_size, total_count=None):
    """页码不在请求体里时这一页的地址；翻页不靠地址的返回空串。

    - 页码在地址路径里：套 urlPathTemplate。
    - 记录区间（TRS jpage 的 dataproxy.jsp）：起止条数拼到地址上。页面按 groupSize 一次取一组，
      目标页再从这组记录里切；没有 groupSize 时按页取。"""
    rules = config.paging_rules()
    parts = urllib.parse.urlsplit(config.api_url)
    template = rules.get("urlPathTemplate")
    if isinstance(template, str) and "{page}" in template and page > 0:
        return urllib.parse.urlunsplit(parts._replace(path=template.replace("{page}", str(page))))
    names = rules.get("recordRange")
    size = int(page_size or 0) or int(rules.get("perPage") or 0)
    if rules.get("mode") != "record_range" or not isinstance(names, dict) or not names or size <= 0:
        return ""
    group = max(1, int(rules.get("groupSize") or 1))
    first = (page - 1) // group * group + 1
    last = first + group - 1
    if group > 1 and rules.get("totalPages"):
        last = min(last, int(rules["totalPages"]))
    end = last * size
    if isinstance(total_count, int) and total_count > 0:
        end = min(end, total_count)
    values = {str(names.get("start") or "startrecord"): (first - 1) * size + 1,
              str(names.get("end") or "endrecord"): end, str(names.get("per") or "perpage"): size}
    query = [(k, v) for k, v in urllib.parse.parse_qsl(parts.query, keep_blank_values=True) if k not in values]
    return urllib.parse.urlunsplit(parts._replace(query=urllib.parse.urlencode(query + list(values.items()))))


# ---------------------------------------------------------------- 页面表单
def form_page_body(config, fields, page, page_size):
    """表单翻页：用结果页里翻页表单的字段（含最新的 __RequestVerificationToken 等），改页码和每页条数。"""
    body = dict(fields or {})
    _set_page(body, config.paging_rules(), page, int(page_size))
    return body


def fill_form(fresh, template):
    """以当前页面里的表单字段为底（字段名、最新 token 都对），空的值从导出模板里
    按字段末段名（searchStr / indexSearchModel.searchStr）带过来。"""
    out = dict(fresh or {})
    by_last_name = {str(k).split(".")[-1].lower(): k for k in out}
    for name, value in (template or {}).items():
        if value in (None, ""):
            continue
        own = name if name in out else by_last_name.get(str(name).split(".")[-1].lower())
        if own is not None and out[own] in (None, ""):
            out[own] = value
    return out


def form_path(action):
    """表单提交到哪个路径。"""
    action = action or ""
    return (urllib.parse.urlparse(action).path if "://" in action else action.split("?")[0]).rstrip("/")


def result_form_fields(config, html, action, page_name):
    """结果页里翻页表单的字段：先找提交地址对得上的，再找带页码字段的；没有就用导出时的。"""
    forms = [form for form in page_forms(html) if form["fields"]]
    want = str(action or "").rstrip("/")
    for form in forms:
        if want and form_path(form["action"]) == want:
            return dict(form["fields"])
    for form in forms:
        if page_name and page_name in form["fields"]:
            return dict(form["fields"])
    return dict((config.paging or {}).get("formFields") or {})


def page_forms(html):
    """页面里的 <form>：[{action, method, enctype, fields}]，fields 是 input/select/textarea 的名字到值。"""
    def attribute(tag, name, default=""):
        found = re.search(r'\b' + name + r'\s*=\s*["\']([^"\']*)', tag, re.I)
        return html_lib.unescape(found.group(1)) if found else default

    forms = []
    for head, inner in re.findall(r"(<form[^>]*>)(.*?)</form>", html or "", re.S | re.I):
        fields = {}
        for tag in re.findall(r"<input[^>]*>", inner, re.I):
            name = attribute(tag, "name")
            kind = attribute(tag, "type", "text").lower()
            if (not name or kind in ("submit", "button", "image", "reset", "file")
                    or kind in ("checkbox", "radio") and "checked" not in tag.lower()):
                continue
            fields.setdefault(name, attribute(tag, "value", "true" if kind == "checkbox" else ""))
        for name, options in re.findall(r"<select[^>]*name\s*=\s*[\"']([^\"']+)[\"'][^>]*>(.*?)</select>", inner, re.S | re.I):
            chosen = (re.search(r'<option[^>]*selected[^>]*value\s*=\s*["\']([^"\']*)', options, re.I)
                      or re.search(r'<option[^>]*value\s*=\s*["\']([^"\']*)', options, re.I))
            fields.setdefault(html_lib.unescape(name), html_lib.unescape(chosen.group(1)) if chosen else "")
        for name, text in re.findall(r"<textarea[^>]*name\s*=\s*[\"']([^\"']+)[\"'][^>]*>(.*?)</textarea>", inner, re.S | re.I):
            fields.setdefault(html_lib.unescape(name), html_lib.unescape(text).strip())
        method = re.search(r'method\s*=\s*["\']?([a-zA-Z]+)', head, re.I)
        forms.append({"action": attribute(head, "action"), "method": (method.group(1) if method else "get").lower(),
                      "enctype": attribute(head, "enctype").lower(), "fields": fields})
    return forms
