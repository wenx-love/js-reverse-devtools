"""接口返回内容里哪是记录列表、总条数、总页数、有没有下一页、下一页游标。分析导出件时也用这套规则。"""
import json
import re

ROW_KEYS = ("rows", "list", "items", "records", "content", "result", "resultlist", "datas", "data", "root")


def pick_protocol_error(payload):
    """识别 GraphQL / JSON-RPC 的协议层错误对象（不能当正常数据行保存）。"""
    if not isinstance(payload, dict):
        return ""
    if isinstance(payload.get("errors"), list) and payload.get("errors"):
        data = payload.get("data")
        if data in (None, {}, []) or not isinstance(data, (dict, list)):
            first = payload["errors"][0]
            if isinstance(first, dict):
                return str(first.get("message") or first.get("error") or first)[:300]
            return str(first)[:300]
    if isinstance(payload.get("error"), dict):
        if payload.get("result") is None:
            err = payload["error"]
            return str(err.get("message") or err.get("code") or err)[:300]
    if payload.get("jsonrpc") and payload.get("error") is not None and payload.get("result") is None:
        return str(payload.get("error"))[:300]
    return ""


def _json_text(value):
    """嵌在响应里的 JSON 字符串解开；不是的原样返回。"""
    if isinstance(value, str) and value.lstrip()[:1] in ("[", "{"):
        try:
            return json.loads(value)
        except (ValueError, RecursionError):
            pass
    return value


def _row_lists(payload):
    """响应里像“行列表”的列表，按出现顺序：(有常见键名的对象列表, 其余的)，每项是 (条数, 路径, 列表)。
    errors/error 分支不是业务数据，跳过；也不进数组，记录里面嵌的列表不算。"""
    named, others = [], []

    def walk(obj, path):
        if len(path) > 5 or not isinstance(obj, dict):
            return
        for k, v in obj.items():
            kl = str(k).lower()
            if kl in ("errors", "error"):
                continue
            v = _json_text(v)
            if isinstance(v, list):
                objects = any(isinstance(x, dict) for x in v)
                if objects and kl in ROW_KEYS:
                    named.append((len(v), path + [k], v))
                elif objects or (v and kl in ROW_KEYS):   # 常见键名下只有标量的，如图片站的编号数组
                    others.append((len(v), path + [k], v))
            elif isinstance(v, dict):
                walk(v, path + [k])

    walk(payload, [])
    return named, others


def object_lists(payload):
    """响应里的全部对象列表：[(路径, 条数)]。给人核对记录列表有没有认错用。"""
    return [(path, count) for group in _row_lists(payload) for count, path, rows in group
            if any(isinstance(x, dict) for x in rows)]


def find_rows(payload):
    """认出“行列表”，返回（它在响应里的路径, 列表）：先看常见键名（可嵌套、可为 JSON 字符串），
    没有就取最大的带对象元素的 list。整个响应就是列表时路径为空；没有返回 ([], [])。"""
    if isinstance(payload, list):
        return [], payload
    named, others = _row_lists(payload)
    return max(named or others, key=lambda c: c[0], default=(0, [], []))[1:]


def rows_at(payload, path):
    """按路径取列表（途中的 JSON 字符串照样解开）；那里没有列表时返回 None。"""
    value = _json_text(payload)
    for key in path:
        if isinstance(value, dict) and key in value:
            value = value[key]
        elif isinstance(value, list) and str(key).isdigit() and int(key) < len(value):
            value = value[int(key)]
        else:
            return None
        value = _json_text(value)
    return value if isinstance(value, list) else None


TOTAL_KEYS = ("totalcount", "total", "totalelements", "totalsize", "recordstotal",
              "totalrows", "totalrecord", "totalrecords", "sumcount", "count",
              "totalnum", "totalnumber", "totalcnt", "totalhits", "totalresults",
              "turnpagetotalnum", "recordcount", "rowcount", "itemcount", "resultcount", "datacount",
              "listcount", "hits", "found", "numfound", "counttotal")
_TOTAL_KEY_PRIORITY = {k: i for i, k in enumerate(TOTAL_KEYS)}


def pick_total_found(payload, rows_len=None):
    """递归找总数（只走 dict，不进数组，免得把行里的 count 当总数）；找不到返回 None。
    按 TOTAL_KEYS 优先级选择（totalCount 优先于 count），不受 JSON 键顺序影响；
    标准键都没有时再对模糊字段打分，且数值不能小于本页条数。"""
    found = []

    def walk(obj, depth=0):
        if depth > 5 or not isinstance(obj, dict):
            return
        for k, v in obj.items():
            kl = re.sub(r"[^a-z0-9]", "", str(k).lower())
            if kl in _TOTAL_KEY_PRIORITY:
                num = None
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    num = int(v)
                elif isinstance(v, str) and re.sub(r"[,\s]", "", v).isdigit():
                    num = int(re.sub(r"[,\s]", "", v))
                if num is not None and num >= 0:
                    found.append((_TOTAL_KEY_PRIORITY[kl], depth, num))
            if isinstance(v, dict):
                walk(v, depth + 1)

    walk(payload)
    if found:
        found.sort(key=lambda x: (x[0], x[1], -x[2]))
        return found[0][2]
    fuzzy = []
    neg = re.compile(r"(page|pagesize|limit|perpage|offset|start|size|time|timestamp|date|status|code|level|type|ratio|rate|percent|weight|score|price|money|phone|mobile|tel|card|id|width|height|age|year|month|day)")
    core = re.compile(r"(total|count|hits|found|record|records|rows|result|results|num|number)")

    def walk2(obj, depth=0):
        if depth > 5 or not isinstance(obj, dict):
            return
        for k, v in obj.items():
            kl = re.sub(r"[^a-z0-9]", "", str(k).lower())
            num = None
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                num = int(v)
            elif isinstance(v, str) and re.sub(r"[,\s]", "", v).isdigit():
                num = int(re.sub(r"[,\s]", "", v))
            if num is not None and num > 0 and core.search(kl) and not neg.search(kl):
                if rows_len is not None and num < rows_len:
                    continue
                sc = 0
                if kl in TOTAL_KEYS:
                    sc += 6
                if "total" in kl:
                    sc += 3
                if "count" in kl:
                    sc += 3
                if kl.endswith("count") or kl.startswith("count"):
                    sc += 1
                if any(x in kl for x in ("hits", "found", "record", "rows", "result")):
                    sc += 2
                if any(x in kl for x in ("num", "number")):
                    sc += 1
                if rows_len is not None and num > rows_len:
                    sc += 2
                if depth == 0:
                    sc += 1
                fuzzy.append((sc, num, kl))
            if isinstance(v, dict):
                walk2(v, depth + 1)

    walk2(payload)
    if not fuzzy:
        return None
    fuzzy.sort(key=lambda x: (-x[0], -x[1]))
    return fuzzy[0][1]


TOTAL_PAGE_KEYS = ("totalpages", "totalpage", "totalpagecount", "maxpage", "maxpages", "pagecount")
HAS_NEXT_KEYS = ("hasnext", "hasmore", "hasnextpage", "morepages", "hasnextrow", "nextpageavailable")
IS_LAST_KEYS = ("islast", "islastpage", "isend", "lastpage", "islastrow", "nopage")
CURSOR_OUT_KEYS = ("nextcursor", "next_cursor", "scrollid", "scroll_id", "searchafter", "pagetoken",
                   "nexttoken", "continuationtoken", "marker", "nextmark", "cursor")


def number(v):
    """数字或数字文字（可带千分位）→ 整数，别的返回 None。"""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return int(v)
    if isinstance(v, str) and re.sub(r"[,\s]", "", v).isdigit():
        return int(re.sub(r"[,\s]", "", v))
    return None


def pick_total_pages(payload):
    """找总页数字段（totalPages / totalPage / pageCount / maxPage 等）；找不到返回 None。
    同时有 totalPage 和 pageCount 时优先 totalPage（有的接口 pageCount 表示每页条数）。"""
    prio = {k: i for i, k in enumerate(TOTAL_PAGE_KEYS)}
    found = []

    def walk(obj, depth=0):
        if depth > 5 or not isinstance(obj, dict):
            return
        for k, v in obj.items():
            kl = re.sub(r"[^a-z0-9]", "", str(k).lower())
            if kl in prio:
                n = number(v)
                if n is not None and n > 0:
                    found.append((prio[kl], depth, n))
            if isinstance(v, dict):
                walk(v, depth + 1)

    walk(payload)
    if not found:
        return None
    found.sort()
    return found[0][2]


def pick_has_next(payload):
    """找 hasNext / hasMore / isLast 这类布尔翻页标志；返回 True / False / None（没找到）。"""
    def as_bool(v):
        if isinstance(v, bool):
            return v
        if isinstance(v, str) and v.strip().lower() in ("true", "false"):
            return v.strip().lower() == "true"
        if isinstance(v, (int, float)) and v in (0, 1):
            return bool(v)
        return None

    res = None

    def walk(obj, depth=0):
        nonlocal res
        if res is not None or depth > 5 or not isinstance(obj, dict):
            return
        for k, v in obj.items():
            kl = re.sub(r"[^a-z0-9]", "", str(k).lower())
            b = as_bool(v)
            if b is not None and kl in HAS_NEXT_KEYS:
                res = b
                return
            if b is not None and kl in IS_LAST_KEYS:
                res = not b
                return
            if isinstance(v, dict):
                walk(v, depth + 1)

    walk(payload)
    return res


def pick_cursor_value(payload):
    """从响应 JSON 里取下一页游标（nextCursor / scrollId / pageToken / searchAfter / cursor 等）；没有返回 None。"""
    order = {k: i for i, k in enumerate(CURSOR_OUT_KEYS)}
    found = []

    def walk(obj, depth=0):
        if depth > 5 or not isinstance(obj, dict):
            return
        for k, v in obj.items():
            kl = re.sub(r"[^a-z0-9]", "", str(k).lower())
            if kl in order and isinstance(v, (str, int)) and not isinstance(v, bool):
                sv = str(v).strip()
                if sv and sv.lower() not in ("0", "false", "null", "none"):
                    found.append((order[kl], sv))
            if isinstance(v, dict):
                walk(v, depth + 1)

    walk(payload)
    if not found:
        return None
    found.sort(key=lambda x: x[0])
    return found[0][1]
