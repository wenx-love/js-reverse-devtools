"""图形验证码：取图 → 多个引擎、多种预处理各认一遍 → 按置信度投票 → 提交校验 → 写通过后的 Cookie。

引擎是 ddddocr 的默认 / old / beta 三个模型加 RapidOCR；预处理有灰度放大、最大对比通道、Otsu 二值。
没过就换新图重试，次数是 captcha.tries（默认 4）。
"""
import io
import json
import random
import re
import time
import urllib.parse

from .fetch import FORM_TYPE

_MARKS = ("验证码", "请刷新后重试")


def needs_captcha(resp):
    """接口要求先过图形验证码（业务码 10001/40001，或提示验证码、请刷新后重试）。"""
    if resp is None:
        return False
    try:
        data = resp.json()
    except ValueError:
        data = None
    if isinstance(data, dict):
        if str(data.get("status")) in ("10001", "40001") or str(data.get("code")) in ("10001", "40001"):
            return True
        message = str(data.get("message") or data.get("msg") or "")
        if any(mark in message for mark in _MARKS):
            return True
    text = resp.text or ""
    return resp.status_code in (400, 401, 403, 429, 500) and any(mark in text for mark in _MARKS)


# ---------------------------------------------------------------- 识别
def _prepared(image, kind):
    """预处理后的图片（PNG）；处理不了就用原图。kind：gray 灰度放大 / channel 最大对比通道 / otsu 二值。"""
    try:
        import numpy as np
        from PIL import Image, ImageOps
        im = Image.open(io.BytesIO(image))
        if kind == "channel":
            pixels = np.array(im.convert("RGB"))
            layers = [pixels[:, :, i] for i in range(3)] + [pixels.max(axis=2), pixels.min(axis=2)]
            im = Image.fromarray(max(layers, key=lambda layer: float(layer.std())))
        else:
            im = im.convert("L")
        if im.width < 200:
            im = im.resize((im.width * 2, im.height * 2), Image.LANCZOS)
        im = ImageOps.autocontrast(im)
        if float(np.array(im).mean()) < 128:
            im = ImageOps.invert(im)
        if kind == "otsu":
            import cv2
            _, binary = cv2.threshold(np.array(im), 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
            im = Image.fromarray(cv2.medianBlur(binary, 3))
        out = io.BytesIO()
        im.save(out, format="PNG")
        return out.getvalue()
    except Exception as exc:
        print(f"验证码预处理失败（{kind}），用原图识别：{exc}")
        return image


HALF_WIDTH = {code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F)}   # RapidOCR 常把数字认成全角的，和别的引擎对不上


def vote(candidates):
    """candidates 是 [(文字, 置信度, 来源, 权重)]。同样的文字累加得分，返回得分最高的那个写法。"""
    groups = {}
    for text, confidence, _source, weight in candidates:
        text = str(text or "").strip()
        if not text:
            continue
        same = "".join(ch for ch in text if ch.isalnum()).casefold() or text.casefold()
        group = groups.setdefault(same, {"score": 0.0, "hits": 0, "best": ((-1.0, -1.0), "")})
        confidence = max(0.0, min(1.0, float(confidence)))
        group["score"] += float(weight) * (0.25 + confidence)
        group["hits"] += 1
        group["best"] = max(group["best"], ((float(weight), confidence), text), key=lambda x: x[0])
    return max(groups.values(), key=lambda g: (round(g["score"], 4), g["hits"]))["best"][1] if groups else ""


class Recognizer:
    """识别引擎，模型用到才加载。"""

    def __init__(self, ddddocr):
        self._ddddocr = ddddocr
        self._models = {}
        self._rapid = None
        self._rapid_broken = False

    def _dddd(self, image, model):
        if model not in self._models:
            self._models[model] = self._ddddocr.DdddOcr(show_ad=False, **({model: True} if model != "default" else {}))
        try:
            out = self._models[model].classification(image, png_fix=True, probability=True)
        except TypeError:   # 旧版 ddddocr 没有 probability
            out = self._models[model].classification(image, png_fix=True)
        if isinstance(out, dict):
            return str(out.get("text") or ""), float(out.get("confidence") or 0.0)
        return str(out or ""), 0.6

    def _rapidocr(self, image):
        """第二引擎：原图和放大的灰度图各认一遍。装不上、跑不了时说一声，之后不再试。"""
        if self._rapid_broken:
            return
        try:
            import numpy as np
            from PIL import Image, ImageOps
            if self._rapid is None:
                from rapidocr_onnxruntime import RapidOCR
                self._rapid = RapidOCR()
            im = Image.open(io.BytesIO(image)).convert("RGB")
            gray = ImageOps.autocontrast(im.convert("L").resize((im.width * 2, im.height * 2), Image.LANCZOS)).convert("RGB")
            for source, picture in (("RapidOCR", im), ("RapidOCR灰阶", gray)):
                out = self._rapid.text_recognizer([np.array(picture)[:, :, ::-1].copy()])
                for item in (out[0] if isinstance(out, tuple) else out) or []:
                    if isinstance(item, (list, tuple)) and len(item) >= 2:
                        text = "".join(ch for ch in str(item[0] or "").strip() if ch.isalnum())
                        if text:
                            yield text, float(item[1]), source, 0.8
        except Exception as exc:
            self._rapid_broken = True
            print("RapidOCR 用不了，只用 ddddocr：", exc)

    def candidates(self, image):
        runs = [("默认", "default", 1.0, image), ("old模型", "old", 0.9, image), ("beta模型", "beta", 0.75, image)]
        runs += [("默认+" + name, "default", 0.8, _prepared(image, kind))
                 for name, kind in (("灰阶预处理", "gray"), ("通道预处理", "channel"), ("Otsu二值", "otsu"))]
        found = []
        for source, model, weight, picture in runs:
            try:
                text, confidence = self._dddd(picture, model)
            except Exception as exc:
                print("验证码识别出错（%s）：%s" % (source, exc))
                continue
            if text:
                found.append((text, confidence, source, weight))
        found += self._rapidocr(image)
        return [(text.translate(HALF_WIDTH), *rest) for text, *rest in found]


# ---------------------------------------------------------------- 取图和提交
class CaptchaSolver:
    def __init__(self, config, network, xhr, fetcher):
        self.config, self.network, self.xhr, self.fetcher = config, network, xhr, fetcher
        self._recognizer = None

    def solve(self, session, ctx=None, referer=""):
        """通过返回 True。有页面环境时，校验请求从页面里发，让保护脚本给它加签名参数。"""
        options = self.config.captcha or {}
        if not options.get("getUrl") or not options.get("checkUrl"):
            return False
        if self._recognizer is None:
            try:
                import ddddocr
            except Exception as exc:
                print("验证码自动识别需要 ddddocr：", exc)
                return False
            self._recognizer = Recognizer(ddddocr)
        self._prepare_cookies(session, options)
        for _ in range(max(1, int(options.get("tries") or 4))):
            image = self._image(session, options)
            if image is None:
                continue
            candidates = self._recognizer.candidates(image)
            if candidates:
                print("验证码候选：" + "，".join("%s=%s(%.2f)" % (source, text, confidence)
                                           for text, confidence, source, _ in candidates)[:300])
            code = vote(candidates)
            if not code:
                print("验证码识别结果为空，重试")
                continue
            passed = self._submit(session, ctx, referer, options, code)
            if passed:
                self.network.set_cookie(session, options.get("cookieName") or "vcode", options.get("cookieValue") or "1",
                                        domain=self.network.page_host)
                return True
            if passed is not None:
                time.sleep(0.5)
        return False

    def _with_seed(self, options):
        """取图地址加一个随机参数，不拿缓存。"""
        url = options["getUrl"]
        return url + ("&" if "?" in url else "?") + (options.get("cacheParam") or "_v") + "=" + str(random.random())

    def _prepare_cookies(self, session, options):
        """补上页面脚本会写的统计、会话 Cookie：创宇盾等 WAF 按这套 Cookie 判断是不是真浏览器。"""
        host = urllib.parse.urlparse(options["getUrl"]).hostname or ""
        if not any(c.name == "__jsluid_s" and str(c.domain or "") == host for c in session.cookies):
            try:   # 空手请求一次，让响应把 WAF 的 Cookie 种下
                self.network.get(session, self._with_seed(options), headers=self._headers("prime"))
            except Exception as exc:
                print("验证码预请求失败，继续取图：", exc)
        root = _root_domain(self.network.page_host)
        if not root:
            return

        def put(name, value):
            self.network.set_cookie(session, name, value, domain="." + root)

        now = time.time()
        if options.get("yfxId"):
            stamp = str(int(now * 1000))
            visit = dict.fromkeys(("_yfx_firsttime", "_yfx_lasttime", "_yfx_visittime", "_yfx_lastvisittime",
                                   "_yfx_domidgroup"), stamp)
            visit.update(_yfx_domallsize="100", _yfx_cookie="2026" + str(random.randint(10 ** 15, 10 ** 16 - 1)))
            put("_yfx_session_" + str(options["yfxId"]), json.dumps(visit, separators=(",", ":")))
            put("cookienum", str(random.random()))
        if options.get("hmId"):
            put("Hm_lvt_" + str(options["hmId"]), str(int(now)))
            put("Hm_lpvt_" + str(options["hmId"]), str(int(now)))
            put("HMACCOUNT", "%016X" % random.getrandbits(64))

    def _image(self, session, options):
        """取一张图；失败时说明原因，返回 None。"""
        try:
            resp = self.network.get(session, self._with_seed(options), headers=self._headers("nav"))
        except Exception as exc:
            print("取验证码图片失败：", exc)
            return None
        kind = (resp.headers.get("content-type") or "").lower()
        if resp.status_code == 200 and (kind.startswith("image/") or resp.content[:4] in (b"\x89PNG", b"GIF8")
                                        or resp.content[:3] == b"\xff\xd8\xff"):
            return resp.content
        print("取验证码图片失败：HTTP %s %s" % (resp.status_code, (resp.text or "")[:120].replace("\n", " ")))
        return None

    def _submit(self, session, ctx, referer, options, code):
        """提交校验。通过 True，没通过 False，没提交成 None。"""
        form = {options.get("field") or "verifyInput": code}
        referer = referer or self.config.page_url
        try:
            if ctx is not None:
                request = self.xhr.capture(ctx, form, referer, api_url=options["checkUrl"],
                                           api_match=options.get("checkMatch") or "/checkVerify", form=True, method="POST")
                resp = self.fetcher.send(session, request, urllib.parse.urljoin(referer, request.url))
            else:
                resp = self.network.post(session, options["checkUrl"], data=urllib.parse.urlencode(form),
                                         headers=self._headers("json"))
        except Exception as exc:
            print("提交验证码失败：", exc)
            return None
        try:
            answer = resp.json()
        except ValueError:
            answer = {}
        passed = False
        if isinstance(answer, dict):
            field = options.get("okField") or "code"
            if field in answer:
                passed = str(answer.get(field)) == str(options.get("okValue", 0))
            elif "status" in answer:
                passed = str(answer.get("status")) in ("0", "1", "200")
        print("验证码识别结果“%s”（多算法投票），提交校验：HTTP %s %s" % (code, resp.status_code, str(answer)[:120]))
        return resp.status_code == 200 and passed

    def _headers(self, kind):
        """nav：直接打开图片地址（创宇盾的精准访问控制只放行这种）；prime：页面里的 <img>；json：校验请求。"""
        config = self.config
        agent = config.user_agent
        found = re.search(r"(?:Edg|Chrome)/(\d+)", agent)
        version = found.group(1) if found else "120"
        headers = {
            "User-Agent": agent, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "sec-ch-ua": '"%s";v="%s", "Not/A)Brand";v="8", "Chromium";v="%s"' % (
                "Microsoft Edge" if "Edg/" in agent else "Google Chrome", version, version),
            "sec-ch-ua-mobile": "?0", "sec-ch-ua-platform": '"Windows"',
        }
        page = urllib.parse.urlparse(config.page_url)
        origin = f"{page.scheme}://{page.netloc}"
        image = urllib.parse.urlparse(config.captcha.get("getUrl") or "")
        if kind == "nav":
            headers.update({
                "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
                "Upgrade-Insecure-Requests": "1", "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate",
                "Sec-Fetch-Site": "none", "Sec-Fetch-User": "?1"})
        elif kind == "prime":
            headers.update({
                "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
                "Sec-Fetch-Dest": "image", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Site": "same-site",
                "Referer": origin + "/" if image.netloc and image.netloc != page.netloc else config.page_url})
        else:
            check = urllib.parse.urlparse(config.captcha.get("checkUrl") or config.captcha.get("getUrl") or config.api_url)
            if (page.scheme, page.netloc) == (check.scheme, check.netloc):
                site = "same-origin"
            else:
                sibling = page.hostname and check.hostname and page.hostname.split(".", 1)[-1] == check.hostname.split(".", 1)[-1]
                site = "same-site" if sibling else "cross-site"
            headers.update({
                "Accept": "application/json, text/javascript, */*; q=0.01", "Origin": origin, "Referer": origin + "/",
                "Content-Type": FORM_TYPE + "; charset=UTF-8", "X-Requested-With": "XMLHttpRequest",
                "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Site": site})
        return headers


def _root_domain(host):
    """a.b.gov.cn → b.gov.cn；a.b.com → b.com"""
    parts = [x for x in (host or "").split(".") if x]
    if len(parts) >= 3 and parts[-2] in ("com", "net", "org", "gov", "edu", "co", "ac") and len(parts[-1]) == 2:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])
