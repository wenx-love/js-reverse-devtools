"""从页面脚本里读出对象字面量、变量默认值和字符串拼接。"""
from __future__ import annotations

import html as html_lib
import re
from pathlib import Path

from .files import _read_text_if_exists


def _html_input_defaults(round_dir: Path, meta: dict) -> dict:
    """页面隐藏 input 的 class / name → value，给「从页面 JS 反推请求体模板」当默认值。"""
    defaults = {}
    stage2 = meta.get("stage2") if isinstance(meta.get("stage2"), dict) else {}
    texts = []
    for hname in (stage2.get("html") or "", "200.html", "200返回的HTML.html", "seed.html"):
        if not hname:
            continue
        hp = round_dir / hname
        if hp.is_file():
            try:
                texts.append(_read_text_if_exists(hp))
            except Exception:
                pass

    def attrs(tag):
        out = {}
        for m in re.finditer(r'([\w:-]+)\s*=\s*(["\'])(.*?)\2', tag, re.S):
            out[m.group(1).lower()] = html_lib.unescape(m.group(3))
        for m in re.finditer(r'([\w:-]+)\s*=\s*([^\s"\'>]+)', tag):
            out.setdefault(m.group(1).lower(), html_lib.unescape(m.group(2)))
        return out

    for text in texts:
        for tagm in re.finditer(r"<input\b[^>]*>", text, re.I):
            a = attrs(tagm.group(0))
            if "value" not in a:
                continue
            val = a.get("value", "")
            keys = (a.get("class", "") or "").split()
            if a.get("name"):
                keys.append(a["name"])
            for key in keys:
                k = str(key).strip().lower()
                if k and k not in defaults:
                    defaults[k] = val
    return defaults


def _js_var_defaults(src: str) -> dict:
    out = {}
    for m in re.finditer(r'\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*([\'"])([^\'"]*)\2', src):
        out.setdefault(m.group(1), m.group(3))
    for m in re.finditer(r'\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(-?\d+(?:\.\d+)?)\s*[;,\n]', src):
        out.setdefault(m.group(1), m.group(2))
    return out


def _parse_js_object_literal(src: str, start: int):
    """从 src[start]=='{' 解析 JS 对象字面量，返回 (嵌套结构, 结束位置)。值保留字面量或 ("expr", 标识符)。"""
    n = len(src)

    def skip_ws(i):
        while i < n:
            if src[i] in " \t\r\n":
                i += 1
            elif src.startswith("//", i):
                j = src.find("\n", i)
                i = n if j < 0 else j + 1
            elif src.startswith("/*", i):
                j = src.find("*/", i + 2)
                i = n if j < 0 else j + 2
            else:
                break
        return i

    def read_string(i):
        q = src[i]
        i += 1
        buf = []
        while i < n:
            ch = src[i]
            if ch == "\\" and i + 1 < n:
                buf.append(src[i:i + 2])
                i += 2
                continue
            if ch == q:
                return "".join(buf), i + 1
            buf.append(ch)
            i += 1
        return "".join(buf), i

    def read_expr(i, stops):
        j = i
        depth = 0
        while j < n:
            ch = src[j]
            if ch in "'\"`":
                q = ch
                j += 1
                while j < n:
                    if src[j] == "\\":
                        j += 2
                        continue
                    if src[j] == q:
                        j += 1
                        break
                    j += 1
                continue
            if src.startswith("//", j):
                k = src.find("\n", j)
                j = n if k < 0 else k + 1
                continue
            if src.startswith("/*", j):
                k = src.find("*/", j + 2)
                j = n if k < 0 else k + 2
                continue
            if ch in "([{":
                depth += 1
                j += 1
                continue
            if ch in ")]}":
                if ch == "}" and depth == 0 and "}" in stops:
                    break
                depth = max(0, depth - 1)
                j += 1
                continue
            if depth == 0 and ch in stops:
                break
            j += 1
        return src[i:j].strip(), j

    def parse_obj(i):
        assert src[i] == "{"
        i = skip_ws(i + 1)
        out = {}
        while i < n:
            i = skip_ws(i)
            if i >= n:
                break
            if src[i] == "}":
                return out, i + 1
            if src[i] == ",":
                i += 1
                continue
            if src[i] in "'\"":
                key, i = read_string(i)
            else:
                m = re.match(r"[A-Za-z_$][\w$]*", src[i:])
                if not m:
                    _raw, i = read_expr(i, ",}")
                    if i < n and src[i] == ",":
                        i += 1
                    continue
                key = m.group(0)
                i += m.end()
            i = skip_ws(i)
            if i >= n or src[i] != ":":
                _raw, i = read_expr(i, ",}")
                if i < n and src[i] == ",":
                    i += 1
                continue
            i = skip_ws(i + 1)
            if i < n and src[i] == "{":
                val, i = parse_obj(i)
            else:
                raw, i = read_expr(i, ",}")
                raw = raw.strip()
                if raw[:1] in "'\"" and len(raw) >= 2 and raw[-1] == raw[0]:
                    q = raw[0]
                    val = ("lit", raw[1:-1].replace("\\" + q, q).replace("\\\\", "\\"))
                elif re.fullmatch(r"-?\d+(?:\.\d+)?", raw):
                    val = float(raw) if "." in raw else int(raw)
                elif raw in ("true", "false"):
                    val = ("lit", raw == "true")
                elif raw in ("null", "undefined", ""):
                    val = ("lit", "")
                else:
                    val = ("expr", raw)
            out[key] = val
            i = skip_ws(i)
            if i < n and src[i] == ",":
                i += 1
            elif i < n and src[i] == "}":
                return out, i + 1
        return out, i

    return parse_obj(start)


def _resolve_js_template(shape, inputs: dict, js_vars: dict):
    num_keys = {"pageno", "pageindex", "pagenum", "page", "pageidx", "pagesize", "size", "limit"}

    def leaf(key, v):
        kl = str(key).lower()
        if kl in inputs:
            s = str(inputs[kl]).strip()
            if kl in num_keys and re.fullmatch(r"-?\d+", s):
                try:
                    return int(s)
                except Exception:
                    return s
            return inputs[kl]
        if isinstance(v, tuple):
            if v[0] == "lit":
                return v[1]
            return js_vars.get(str(v[1]).strip(), "")
        if isinstance(v, (int, float)):
            return v
        return ""

    def walk(obj):
        out = {}
        for k, v in obj.items():
            out[k] = walk(v) if isinstance(v, dict) else leaf(k, v)
        return out

    return walk(shape)


def _flatten_js_defaults(obj, prefix="", out=None) -> dict:
    if out is None:
        out = {}
    for k, v in obj.items():
        path = f"{prefix}.{k}" if prefix else str(k)
        if isinstance(v, dict):
            _flatten_js_defaults(v, path, out)
            continue
        if isinstance(v, tuple):
            if v and v[0] == "lit":
                val = v[1]
            else:
                continue
        elif isinstance(v, (str, int, float, bool)) or v is None:
            val = v
        else:
            continue
        out[path] = val
        out.setdefault(str(k), val)
        out.setdefault(path.split(".")[-1], val)
    return out


def _vue_data_defaults(src: str) -> dict:
    """Vue 的 data() / data: function() 里 return 的初始数据（如 prizeId、ssdm、start）。"""
    out = {}
    for m in re.finditer(r"\bdata\s*:\s*function\s*\([^)]*\)\s*\{|\bdata\s*\(\s*\)\s*\{", src):
        chunk = src[m.end():m.end() + 6000]
        rm = re.search(r"\breturn\s*\{", chunk)
        if not rm or rm.start() > 3000:
            continue
        brace = m.end() + rm.end() - 1
        try:
            obj, _ = _parse_js_object_literal(src, brace)
        except Exception:
            continue
        if isinstance(obj, dict) and obj:
            for k, v in _flatten_js_defaults(obj).items():
                out.setdefault(k, v)
    if not out:
        for m in re.finditer(r"\bdata\s*:\s*\{", src):
            brace = m.end() - 1
            try:
                obj, _ = _parse_js_object_literal(src, brace)
            except Exception:
                continue
            if isinstance(obj, dict) and obj:
                for k, v in _flatten_js_defaults(obj).items():
                    out.setdefault(k, v)
                break
    return out


_JS_STRING_RE = re.compile(r"""(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1|`((?:\\.|[^\\`])*)`""")


def _js_skip_group(src: str, i: int) -> int:
    """src[i] 是 ( 或 [：返回配对括号之后的位置；括号里的字符串不参与配对。配不上返回 -1。"""
    depth = 0
    while i < len(src):
        ch = src[i]
        if ch in "'\"`":
            m = _JS_STRING_RE.match(src, i)
            if not m:
                return -1
            i = m.end()
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
            if not depth:
                return i + 1
        i += 1
    return -1


def _js_string_parts(m) -> list:
    """一个字符串字面量拆成 [(是否字面文字, 内容)]；模板串里的 ${…} 算表达式。"""
    if m.group(3) is None:
        return [(True, m.group(2))]
    return [(not i % 2, piece) for i, piece in enumerate(re.split(r"\$\{([^{}]*)\}", m.group(3)))]


_JS_PLUS_RE = re.compile(r"\s*\+(?![+=])\s*")
_JS_NAME_RE = re.compile(r"[A-Za-z_$][\w$]*|\d+")
_JS_MEMBER_RE = re.compile(r"\??\.[A-Za-z_$][\w$]*")


def _js_concat_parts(src: str, first) -> tuple[list, int]:
    """从一个字符串字面量起，把后面用 + 接上的部分拆成 [(是否字面文字, 内容)]；另返回拼到哪里为止。"""
    parts = _js_string_parts(first)
    end = first.end()
    while True:
        plus = _JS_PLUS_RE.match(src, end)
        if not plus:
            return parts, end
        i = start = plus.end()
        lit = _JS_STRING_RE.match(src, i)
        if lit:
            parts += _js_string_parts(lit)
            end = lit.end()
            continue
        head = _JS_NAME_RE.match(src, i)
        if head:
            i = head.end()
        elif not src.startswith("(", i):
            return parts, end
        while True:  # .名字、(调用)、[下标]
            member = _JS_MEMBER_RE.match(src, i)
            if member:
                i = member.end()
            elif src.startswith(("(", "["), i):
                i = _js_skip_group(src, i)
                if i < 0:
                    return parts, end
            else:
                break
        parts.append((False, src[start:i]))
        end = i
