"""表单加密接口（如邮储）：请求用页面的 SM4/SM2 加密成密文字段，响应用同一把随机 SM4 密钥解密。

先用页面自己的 encryptData / decryptData；加载不到时用同一批脚本里的 sm4 / sm2 对象兜底。
"""
import json
import random
import re

from . import browser
from .errors import CollectError
from .xhr import PageResponse

# 页面加密脚本只用到 jQuery 的几个小工具，不为它加载整个 jQuery（会让 iv8 崩溃）
_JQUERY_SHIM = """
(function () {
  if (typeof window.$ === 'function' && typeof window.$.isArray === 'function') return;
  function jq() { return jq; }
  jq.isArray = Array.isArray || function (x) { return Object.prototype.toString.call(x) === '[object Array]'; };
  jq.each = function (obj, cb) {
    if (obj == null) return obj;
    if (typeof obj.length === 'number' && typeof obj !== 'function') {
      for (var i = 0; i < obj.length; i++) { if (cb.call(obj[i], i, obj[i]) === false) break; }
    } else {
      for (var k in obj) { if (Object.prototype.hasOwnProperty.call(obj, k) && cb.call(obj[k], k, obj[k]) === false) break; }
    }
    return obj;
  };
  jq.extend = function () {
    var t = arguments[0] || {};
    for (var i = 1; i < arguments.length; i++) { var s = arguments[i] || {}; for (var k in s) t[k] = s[k]; }
    return t;
  };
  jq.trim = function (s) { return s == null ? '' : String(s).replace(/^\\s+|\\s+$/g, ''); };
  jq.type = function (v) { return Array.isArray(v) ? 'array' : typeof v; };
  jq.parseJSON = function (s) { return JSON.parse(s); };
  jq.map = function (arr, cb) { var out = []; jq.each(arr, function (i, v) { out.push(cb(v, i)); }); return out; };
  window.jQuery = window.$ = jq;
})()
"""


class FormCipher:
    def __init__(self, config, network):
        self.config, self.network = config, network
        self._sources = {}       # 脚本地址 → 内容
        self._own_ctx = None     # 没有瑞数页面环境时自己开一个，一直用到进程结束
        self._ready_in = None    # 已经载入过加密脚本的环境
        self._page_ok = False    # 页面的加密、解密函数都在

    @property
    def enabled(self):
        return bool(self.config.form_cipher)

    @property
    def _page(self):
        page = self.config.form_cipher.get("page")
        return page if isinstance(page, dict) else {}

    def _name(self, key, default):
        """配置里的字段名、函数名：页面配置优先。"""
        return str(self._page.get(key) or self.config.form_cipher.get(key) or default)

    def _context(self, ctx):
        """载入了加密脚本的环境。优先用瑞数页面的那个。"""
        if ctx is None:
            if self._own_ctx is None:
                self._own_ctx = browser.new_context(self.config, self.config.page_url)
            ctx = self._own_ctx
        if self._ready_in is ctx:
            return ctx
        cipher = self.config.form_cipher
        urls = [str(u) for u in [*(self._page.get("scripts") or []), cipher.get("sm4Url"), cipher.get("sm2Url")] if u]
        urls = list(dict.fromkeys(urls))
        if not urls:
            raise CollectError("cipher_failed", "site.json 的 formCipher 里没有可加载的加解密脚本")
        with self.network.session() as session:
            for url in urls:
                if url not in self._sources:
                    self._sources[url] = self.network.get(
                        session, url, headers={"Accept": "*/*", "Referer": self.config.page_url}).text
        ctx.eval(_JQUERY_SHIM)
        for url in urls:
            try:
                ctx.eval(self._sources[url] or "")
            except Exception as exc:
                print(f"表单加密脚本没跑起来（{url.rsplit('/', 1)[-1]}）：{browser.js_error(exc)}")
        self._ready_in, self._page_ok = ctx, False
        if self._page.get("scripts"):
            encrypt, decrypt = self._name("encryptFn", "encryptData"), self._name("decryptFn", "decryptData")
            try:
                self._page_ok = bool(ctx.eval("typeof %s === 'function' && typeof %s === 'function'" % (encrypt, decrypt)))
            except Exception:   # 名字写成 Foo.encrypt 而 Foo 不存在时，typeof 也会抛错
                self._page_ok = False
            if self._page_ok:
                print(f"表单加密：使用页面自身的 {encrypt}/{decrypt} 加解密")
        return ctx

    def encrypt(self, data, ctx=None):
        """返回（{密文字段: 密文, 密钥字段: 加密后的密钥}, 这次用的明文密钥）。"""
        ctx = self._context(ctx)
        data_field, key_field = self._name("dataField", "chipherData"), self._name("keyField", "chipherKey")
        if self._page_ok:
            out = None
            try:
                raw = ctx.eval("JSON.stringify((%s)(%s))" % (self._name("encryptFn", "encryptData"), json.dumps(data)))
                out = json.loads(raw) if isinstance(raw, str) and raw else None
            except Exception as exc:
                print("页面的加密函数出错，改用内置 SM4/SM2：", browser.js_error(exc))
            if isinstance(out, dict) and data_field in out and key_field in out:
                key = next((v for k, v in out.items() if k not in (data_field, key_field) and isinstance(v, str) and v), "")
                if key:
                    return {data_field: str(out[data_field]), key_field: str(out[key_field])}, key
        cipher = self.config.form_cipher
        key = "".join(random.choice("0123456789abcdef") for _ in range(32))
        try:
            text = ctx.eval("sm4.encrypt(%s, %s)" % (json.dumps(_serialize(data)), json.dumps(key)))
            locked = ctx.eval("sm2.doEncrypt(%s, %s)" % (json.dumps(key), json.dumps(str(cipher.get("pub") or ""))))
        except Exception as exc:
            raise CollectError("cipher_failed", "表单加密失败：页面 encryptData 不可用，内置 SM4/SM2 也没跑起来（%s）"
                               % browser.js_error(exc)) from None
        return {str(cipher.get("dataField") or "chipherData"): str(text),
                str(cipher.get("keyField") or "chipherKey"): str(locked)}, key

    def decrypt(self, resp, key, ctx=None):
        """用这次请求的密钥解响应。密文没解开时明确报错，不当业务数据继续（免得静默抓到 0 条）。"""
        text = getattr(resp, "text", "") or ""
        if not key:
            return resp
        plain = self._decrypt_text(text, key, ctx)
        if plain != text:
            return PageResponse(getattr(resp, "status_code", 0), plain, getattr(resp, "headers", None),
                                getattr(resp, "encoding", None))
        name = str(self.config.form_cipher.get("dataField") or "chipherData")
        try:
            data = json.loads(text)
        except ValueError:
            return resp
        locked = data.get(name) if isinstance(data, dict) else None
        if isinstance(locked, str) and len(locked.strip()) >= 32 and re.fullmatch(r"[0-9a-fA-F]+", locked.strip()):
            raise CollectError("decrypt_failed", "响应是加密的（%s 密文），但页面解密函数和内置算法都没解开" % name)
        return resp

    def _decrypt_text(self, text, key, ctx):
        """解不开、或本来就不是加密响应时，原样返回。"""
        try:
            data = json.loads(text)
        except ValueError:
            return text
        locked = data.get(str(self.config.form_cipher.get("dataField") or "chipherData")) if isinstance(data, dict) else None
        if not isinstance(locked, str) or not locked.strip():
            return text
        ctx = self._context(ctx)
        if self._page_ok:
            # 各站的解密函数收什么不一样：整个响应对象、密文、响应原文，依次试
            for value in (data, locked, text):
                try:
                    raw = ctx.eval("JSON.stringify((%s)(%s, %s))" % (
                        self._name("decryptFn", "decryptData"), json.dumps(value), json.dumps(str(key))))
                    out = json.loads(raw) if isinstance(raw, str) and raw and raw != "undefined" else None
                except Exception:   # 参数形式不对时页面函数会抛错，换下一种
                    continue
                if isinstance(out, str) and out.strip():
                    try:
                        inner = json.loads(out)
                    except ValueError:
                        inner = None
                    if isinstance(inner, (dict, list)):
                        out = inner
                    elif out.strip()[:1] in "{[":
                        return out
                if isinstance(out, (dict, list)):
                    return json.dumps(out, ensure_ascii=False)
        try:
            plain = ctx.eval("sm4.decrypt(%s, %s)" % (json.dumps(locked), json.dumps(str(key))))
        except Exception as exc:
            print("内置 SM4 解密出错：", browser.js_error(exc))
            return text
        return plain if isinstance(plain, str) and plain.strip() else text


def _serialize(data):
    """和页面 encryptData 一样拼成 a=1&b=2：数组重复同名键，不做 URL 编码，跳过 None。"""
    def text(value):
        return {True: "true", False: "false"}[value] if isinstance(value, bool) else value

    return "&".join("%s=%s" % (name, text(item))
                    for name, value in (data.items() if isinstance(data, dict) else ())
                    for item in (value if isinstance(value, (list, tuple)) else [value]) if item is not None)
