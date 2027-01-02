"""一个生成项目的设置。

site.json 是按导出件认出来的站点信息，重新生成会覆盖；config.json 是用户的设置，同名项以它为准。
登录凭据.json、导出分析.json 各存一样东西，没有就不用。全部读进一个 Config 对象，运行代码只从它取值。
"""
from dataclasses import dataclass, field
import json
from pathlib import Path
import re

from ..settings import ConfigError, DEFAULT_FORMATS, overridden_site_keys, read_config_bytes
from .errors import CollectError

CREDENTIALS_NAME = "登录凭据.json"
ANALYSIS_NAME = "导出分析.json"
OUTPUT_NAME = "响应数据"


def split_path(path):
    """字段路径：列表原样用，字符串按点号和方括号拆开。"""
    if isinstance(path, str):
        return [part for part in re.split(r"[.\[\]]+", path) if part != ""]
    return list(path or [])


@dataclass(slots=True)
class SignOptions:
    """config.json 的 sign 段。优先级：algo 内置模板 > js 自定义函数 > 页面自己的签名函数。"""
    algo: str = ""            # md5_time_path / sha1_md5_time_path / md5_params_secret / hmac_sha256_params
    js: str = ""              # function(url, path, params, time, secret) { return {sign: ...}; }
    secret: str = ""
    header: str = "sign"
    time_header: str = "timestamp"   # 留空则不加
    path_header: str = ""     # 接口要 url/path 头时填头名（如 "url"）
    extra_headers: dict = field(default_factory=dict)   # 固定的签名头，一般不填


@dataclass(slots=True)
class Config:
    """要改值请改项目的 config.json；在程序里改这个对象只影响这一次运行。"""
    # ── 站点 ──
    user_agent: str = ""
    challenge_url: str = ""
    page_url: str = ""
    api_url: str = ""
    api_match: str = ""
    http_method: str = "POST"
    o_name: str = ""          # 服务器发的种子 Cookie
    p_name: str = ""          # 页面脚本算出来的配对 Cookie
    enable_name: str = ""
    has_ruishu: bool = True   # False：纯加速乐或没有保护的站，过 521 后直接请求接口
    # ── 请求 ──
    body_kind: str = "json"   # json / form / multipart
    body_template: object = field(default_factory=dict)
    json_fields: list = field(default_factory=list)      # 嵌着 JSON 字符串的字段路径，发送前转回字符串
    defaults: dict = field(default_factory=dict)         # 导出件没读到的固定值
    search: str = ""
    export_search: str = ""   # 导出时搜的词
    extra_headers: dict = field(default_factory=dict)    # 接口另外要的请求头（登录/鉴权等）
    extra_cookies: dict = field(default_factory=dict)
    request_timeout: int = 30
    proxy: str = ""           # 留空直连，不读环境变量里的代理
    # ── 签名和加解密 ──
    sign_mode: bool = False   # 接口要页面自己算的 sign / timestamp 请求头
    sign: SignOptions = field(default_factory=SignOptions)
    sign_body_fields: list = field(default_factory=list)   # 请求体里的签名字段，由页面签名函数算出后写回
    export_signers: list = field(default_factory=list)     # 导出件带的签名、解密函数，生成时已用自带对照核对过
    export_decrypts: list = field(default_factory=list)
    wrapped_xhr: bool = False   # 页面保护脚本会加密请求体和响应体，用 iv8 里的 XHR 往返加解密
    form_cipher: dict = field(default_factory=dict)        # 表单加密接口：密文字段名、页面加解密脚本
    captcha: dict = field(default_factory=dict)
    # ── 翻页 ──
    start_page: int = 1
    end_page: int = 0         # 0 = 自动抓完全部页（到最大页数、空页自动停）
    page_size: int = 10
    max_pages: int = 200      # 自动模式安全上限，防止接口异常时无限翻页
    paging: dict = field(default_factory=dict)
    page_field: object = ""   # 手填的页码字段路径，盖过 paging.page
    page_zero_based: bool | None = None   # 手填：页码是不是从 0 开始
    page_delay: float = 0.5   # 每页间隔秒数（另有 0~0.5s 随机抖动）；被限流时自动上调
    page_delay_max: float = 5.0
    page_delay_steps: tuple = (0.5, 1.0, 2.0, 4.0, 5.0)
    waf_retry_waits: tuple = (8, 16, 30)    # 被 WAF 403/429 拦下后等多少秒再试
    server_retry_waits: tuple = (3, 10)     # 服务器一时出错（5xx）时等多少秒再要这一页
    resume: bool = True       # 上次没抓完就接着抓；False 每次从头
    # ── 返回内容 ──
    expect_json: bool = False   # 导出样例里这个接口返回的是 JSON
    rows_path: list = field(default_factory=list)   # 记录列表的位置；空 = 按第 1 页认
    rows_path_by_user: bool = False
    total_path: object = ""   # 手填：总数、总页数在响应里的路径
    total_pages_path: object = ""
    html_spec: dict = field(default_factory=dict)
    image_spec: dict = field(default_factory=dict)
    link_template: str = ""   # 记录里没有链接字段时按它补 url，如 https://x/detail?id={id}
    # ── 输出 ──
    output_dir: Path = Path(OUTPUT_NAME)
    output_formats: list = field(default_factory=lambda: list(DEFAULT_FORMATS))   # result.json 总是写，续采靠它
    dedupe_key: str = ""      # 跨页去重字段（点号路径，如 id、data.id）；留空不去重
    clean_html: bool = True   # CSV/SQLite 里清洗掉 HTML 标签
    # ── 这次怎么跑 ──
    selftest: bool = False
    overrides: list = field(default_factory=list)   # config.json 里盖过 site.json 的项

    @property
    def result_file(self):
        return self.output_dir / "result.json"

    @property
    def export_paths(self):
        return {"jsonl": self.output_dir / "result.jsonl", "csv": self.output_dir / "result.csv",
                "sqlite": self.output_dir / "result.db"}

    def paging_rules(self):
        """实际生效的翻页方式：认出来的，加上手填的页码字段和起点。"""
        rules = dict(self.paging or {})
        if self.page_field:
            rules["page"] = split_path(self.page_field)
            if not rules.get("mode"):
                rules["mode"] = "index"
        if self.page_zero_based is not None:
            rules["zeroBased"] = bool(self.page_zero_based)
        return rules

    def via_form(self):
        """翻页要提交页面里的表单。"""
        rules = self.paging_rules()
        return bool(rules.get("viaForm") and rules.get("action"))

    def search_sendable(self):
        """search 能不能代进请求：认出了搜索词字段，且不是表单翻页（那条路提交页面表单，不读 search）。"""
        return bool(self.paging_rules().get("search")) and not self.via_form()

    @classmethod
    def load(cls, code_dir):
        """读 运行代码 目录里的数据文件。读不了就抛 CollectError，不悄悄换成别的设置去跑。"""
        code_dir = Path(code_dir)
        site = _read_project_json(code_dir, "site.json")
        if site is None:
            raise CollectError("bad_settings", "缺少 site.json（站点信息，要和脚本放在同一目录）。请用生成器重新生成项目。")
        user = _read_project_json(code_dir, "config.json") or {}
        get = {**site, **user}.get
        headers, cookies = _read_pair(code_dir, CREDENTIALS_NAME, ("extraHeaders", "extraCookies"), _texts,
                                      "本次不带导出的请求头和 Cookie。")
        signers, decrypts = _read_pair(code_dir, ANALYSIS_NAME, ("signers", "decrypts"), list,
                                       "本次不用导出件带的签名和解密函数。")
        sign = get("sign") or {}
        exported = get("fromExport")
        max_pages = get("maxPages", 200)
        return cls(
            user_agent=get("userAgent", ""), challenge_url=get("challengeUrl", ""), page_url=get("pageUrl", ""),
            api_url=get("apiUrl", ""), api_match=get("apiMatch", ""), http_method=get("httpMethod", "POST"),
            o_name=get("oName", ""), p_name=get("pName", ""), enable_name=get("enableName", ""),
            has_ruishu=get("hasRuishu", True),
            body_kind=get("bodyKind", "json"), body_template=get("bodyTemplate", {}),
            json_fields=list(get("jsonFields", [])), defaults=get("defaults", {}), search=get("search", ""),
            export_search=(exported.get("search") or "") if isinstance(exported, dict) else site.get("search", ""),
            extra_headers={**headers, **get("extraHeaders", {})}, extra_cookies={**cookies, **get("extraCookies", {})},
            request_timeout=max(1, int(get("requestTimeout") or 30)), proxy=get("proxy", ""),
            sign_mode=get("signMode", False),
            sign=SignOptions(algo=sign.get("algo", ""), js=sign.get("js", ""), secret=sign.get("secret", ""),
                             header=sign.get("header") or "sign", time_header=sign.get("timeHeader", "timestamp"),
                             path_header=sign.get("pathHeader", ""), extra_headers=sign.get("extraHeaders", {})),
            sign_body_fields=get("signBodyFields", []), export_signers=signers, export_decrypts=decrypts,
            wrapped_xhr=get("wrappedXhr", False), form_cipher=get("formCipher", {}), captcha=get("captcha", {}),
            start_page=get("startPage", 1), end_page=get("endPage", 0), page_size=get("pageSize", 10),
            max_pages=max_pages if max_pages > 0 else 200, paging=get("paging", {}),
            page_field=get("pageField", ""), page_zero_based=get("pageZeroBased"),
            page_delay=float(get("pageDelay", 0.5)), page_delay_max=float(get("pageDelayMax", 5.0)),
            page_delay_steps=tuple(float(x) for x in get("pageDelaySteps", (0.5, 1.0, 2.0, 4.0, 5.0))),
            waf_retry_waits=tuple(get("wafRetryWaits", (8, 16, 30))), resume=get("resume", True),
            expect_json=get("expectJson", False), rows_path=split_path(get("rowsPath", "")),
            rows_path_by_user=bool(user.get("rowsPath")), total_path=get("totalPath", ""),
            total_pages_path=get("totalPagesPath", ""), html_spec=get("htmlSpec", {}), image_spec=get("imageSpec", {}),
            link_template=get("linkTemplate", ""),
            output_dir=code_dir.resolve().parent / OUTPUT_NAME,
            output_formats=list(get("outputFormats", DEFAULT_FORMATS)), dedupe_key=get("dedupeKey", ""),
            clean_html=get("cleanHtml", True), overrides=overridden_site_keys(site, user))


def _read_project_json(code_dir, name):
    """设置文件；没有返回 None。"""
    path = code_dir / name
    try:
        if not path.is_file():
            return None
        return read_config_bytes(path.read_bytes(), normalized=True)
    except ConfigError as exc:
        reason = str(exc).replace("已有 config.json", name).replace("config.json", name)
        raise CollectError("bad_settings", f"{reason}修好后再运行。") from None
    except OSError:
        raise CollectError("bad_settings", f"读取 {name} 失败，请检查文件权限。") from None


def _texts(values):
    return {str(k): str(v) for k, v in dict(values).items()}


def _read_pair(code_dir, name, keys, convert, consequence):
    """可有可无的数据文件里的两项。没有就是空的；读不懂时说一声，按没有处理。"""
    path = code_dir / name
    if path.is_file():
        try:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            return tuple(convert(data.get(key) or ()) for key in keys)
        except (OSError, ValueError, TypeError, AttributeError):
            print(f"读取 {name} 失败，{consequence}")
    return tuple(convert(()) for _ in keys)
