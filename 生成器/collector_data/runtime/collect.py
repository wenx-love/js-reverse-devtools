"""一次采集：续采、逐页请求和处理、入库、汇总。"""
import re
import time
import urllib.parse

from ..html_engine import (
    extract_html_rows, html_normalize_url, html_pagination_current, html_pagination_links, html_pagination_pages,
    html_total_count, infer_html_list_spec, parse_html_dom,
)
from ..writers.atomic import file_stamp
from ..writers.json_file import (
    backup_checkpoint, count_state, error_document, explicit_empty_list, load_checkpoint, save_json_result,
)
from ..writers.outputs import EXPORT_LABELS
from ..writers.progress import checkpoint_prefix, PAGE_ERRORS, PageProgress, valid_progress
from .captcha import CaptchaSolver, needs_captcha
from .challenge import Challenge, open_result_page
from .config import Config
from .errors import error_code
from .fetch import Fetcher
from .form_cipher import FormCipher
from .images import image_urls, ImagePages
from .network import Network
from .paging import build_body, dig, fill_form, form_page_body, form_path, page_forms, page_url, result_form_fields
from .picking import (
    find_rows, number, pick_cursor_value, pick_has_next, pick_protocol_error, pick_total_found, pick_total_pages, rows_at,
)
from .responses import (
    body_text, error_words, has_challenge_mark, has_protect_script, is_binary, is_full_page, is_record_xml, raw_bytes,
    xml_number, xml_records,
)
from .results import dedupe_key, fill_links, list_row_key, ResultFiles
from .signing import Signer
from .xhr import PageXhr

# 处理完一页后的去向：取下一页 / 页号不变再请求（静态列表还在换位置）/ 正常收尾 / 会话失效，重新过挑战后从这一页
# 接着抓。处理函数返回这四个之一，或者返回退出码（整数），表示就此结束、不打汇总。
NEXT, AGAIN, DONE, RENEW = object(), object(), object(), object()

# 退出码：0 正常，2 设置不对，4 请求失败，5 没有记录，6 写文件失败，7 自检发现数据有问题
EXIT_SETTINGS, EXIT_REQUEST, EXIT_EMPTY, EXIT_WRITE, EXIT_DATA = 2, 4, 5, 6, 7

ALREADY_DONE = "上次结果已完成到目标范围"
# 抓完了但导出文件被占用没写成：这么久以内再运行，当作照着提示来补写，不重新抓；再久就是新的一次采集，如每天定时跑的
EXPORT_RETRY_HOURS = 12


class Collector:
    """一个项目的采集器：按设置把各部分接好。run() 跑一次，返回退出码；report 是这次运行的状态，自检直接读。"""

    def __init__(self, config):
        self.config = config
        self.network = Network(config)
        self.signer = Signer(config)
        self.xhr = PageXhr(config, self.network, self.signer)
        self.cipher = FormCipher(config, self.network)
        self.fetcher = Fetcher(config, self.network, self.signer, self.xhr, self.cipher)
        self.captcha = CaptchaSolver(config, self.network, self.xhr, self.fetcher)
        self.challenge = Challenge(config, self.network)
        self.report = {}

    def run(self):
        self.report = {}   # HTTP 状态、失败原因、写盘错误、总页数……
        code = check_settings(self.config)
        if code:
            return code
        run = CollectRun(self)
        code = run.resume()
        if code is None:
            code = run.collect()
        return run.summary() if code is None else code


def check_settings(config):
    """设置有问题就不开跑，不动任何输出。没问题返回 0，否则返回退出码。"""
    if config.start_page < 1 or config.page_size <= 0 or (config.end_page and config.end_page < config.start_page):
        print(f"配置错误：startPage={config.start_page} endPage={config.end_page} pageSize={config.page_size}"
              "（要求 startPage>=1、pageSize>0、endPage==0 或 endPage>=startPage）")
        return EXIT_SETTINGS
    # 换了词却代不进请求：照跑抓到的还是导出时的条件，result.json 却记成新词，还会从头覆盖旧结果
    if config.search and config.search != config.export_search and not config.search_sendable():
        print(f"配置错误：config.json 的 search 填了「{config.search}」，但这个项目没法把它代进请求（认不出搜索词字段，或是表单翻页）。"
              "请把 search 清空；要换词，在网页上搜新词后重新导出、重新生成。")
        return EXIT_SETTINGS
    if config.overrides:
        print("提示：这些项按 config.json 的值跑，不是 site.json 里按导出件认出来的：" + "、".join(config.overrides))
    return 0


class LinkWalk:
    """静态 HTML 列表按页面上的「下一页/首页」链接翻页时的状态
    （2026-12-22 zbzx.lzjtu.edu.cn：4.htm 是第 2 页，链接在 HTML 里）。"""

    def __init__(self, next_url, saved_page_url, head_done, skip):
        self.url = next_url              # 非空：下一次请求这个链接
        self.linked = bool(next_url)     # 这次运行在按链接翻页
        # 导出时可能停在中间页：先回到第 1 页；起始页大于 1 时再顺着「下一页」走过去
        self.head_done = head_done       # 已经回到第 1 页（或不用回）
        self.head_lost = False           # 认不出回第 1 页的链接
        self.back_seen = set()
        self.skip = skip                 # 回到第 1 页后还要走过几页
        self.via_xhr = False             # 直接 GET 拿到的是加密页时，改由页面自己发 XHR
        self.visited = {saved_page_url.rstrip("/")} if saved_page_url else set()


class ListPage:
    """一页 HTML 里读出来的东西。"""

    def __init__(self, url):
        self.url = url          # 这一页的地址
        self.root = None        # 解析好的 DOM
        self.rows = []
        self.total = None       # 页面上写的总条数
        self.nav = {}           # 首页 / 下一页 / 上一页链接
        self.page_count = 0     # 页码控件标出的页数


def _pages(total, size):
    return (total + size - 1) // size if total and size else 0


class CollectRun:
    """一次采集的进度和现场。"""

    def __init__(self, parts):
        self.parts, self.config, self.report = parts, parts.config, parts.report
        self.fetcher, self.network, self.pacer = parts.fetcher, parts.network, parts.fetcher.pacer
        config = self.config
        # 结果
        self.files = ResultFiles(config)
        self.images = ImagePages(config, self.network)
        self.rows = []
        self.seen = set()                 # 见过的去重键
        self.total = None                 # 声明的总条数，以第一次看到的为准
        self.raw_pages = []               # 单独保存的原始页
        # 服务器出错时各等几秒再要。自检失败后会整个重跑，不在这里等
        self.server_waits = () if config.selftest else config.server_retry_waits
        self.output_errors = self.report["writeErrors"] = []
        self.started = time.monotonic()
        self.pages_done = 0
        # 翻页方式
        rules = config.paging_rules()
        self.html_spec = config.html_spec or None
        self.spec_checked = bool(self.html_spec)
        self.cursor_mode = bool(rules.get("cursor") and (rules.get("mode") == "cursor" or not rules.get("page")))
        self.via_form = config.via_form()
        self.pageable = bool(rules.get("page") or self.cursor_mode or self.via_form or rules.get("mode") == "record_range")
        # 页数上限。用户写明的结束页（如维普显示 250 页）不能被默认的 200 页截断
        self.max_pages = max(config.max_pages if config.max_pages > 0 else 200,
                             config.end_page - config.start_page + 1 if config.end_page else 0)
        # 进度和续采
        self.cursor = None
        self.last_saved = config.start_page - 1
        self.exports_ready = False        # 派生文件已和主结果一致，可以只追加
        self.checkpoint = {}              # 随主结果一起保存的下一页位置
        self.old_result = False           # 目录里有这次不接着用的旧结果，第一次入库前先备份
        self.exports_left = []            # 上次已经抓完、只差没写成的导出格式
        self.previous = None
        self.resume_from = None
        self.resume_next_url = ""
        self.resume_page_url = ""
        # JSON 响应里的记录列表在哪。认定后整次采集固定用它：同一响应里常有推荐、置顶这类列表，末页记录少时比它还长
        self.rows_path = list(config.rows_path)
        self.rows_fixed = config.rows_path_by_user
        # 翻页现场
        self.round = None                 # 过完挑战的会话
        self.session = self.ctx = None
        self.renewed_at = None            # 上次重新过挑战时停在哪
        self.round_pages = 0              # 这一轮会话里已经顺利处理了几页
        self.referer = ""
        self.result_ctx = None            # 表单翻页时给结果页另开的页面环境
        self.form_fields = None           # 结果页里翻页表单的字段
        self.form_lost = False            # 换了会话，结果页要重新提交表单才拿得到
        self.form_errors = 0              # 提交表单连着几次遇到服务器出错
        self.captcha_passed = False       # 当前这一页已经过了验证码
        self.page_doc_url = config.api_url
        self.result_page_url = config.api_url
        self.sent_url = ""                # 最近一次接口请求的地址，XML 记录按它里面的起始条数切片

    # ── 断点续采 ──
    def resume(self):
        """按上次的结果定下从哪一页开始。返回 None 往下跑，返回退出码则停。"""
        config = self.config
        self.old_result = config.result_file.is_file()
        if config.resume and self.old_result:
            code = self.load_previous()
            if code is not None:
                return code
            if self.exports_left:
                return self.finish_exports()
        self.resume_next_url = html_normalize_url(self.resume_next_url) if self.resume_next_url else ""
        self.resume_page_url = html_normalize_url(self.resume_page_url) if self.resume_page_url else ""
        if self.resume_from is not None and not self.resume_next_url and not self.cursor_mode:
            self.find_saved_next_link()
        resumed = self.resume_from is not None
        self.first_page = self.page = self.resume_from if resumed else config.start_page
        self.progress = PageProgress(config.start_page, config.end_page, self.first_page + self.max_pages - 1,
                                     sample=config.selftest, key_path=config.dedupe_key)
        if resumed:
            if not self.progress.restore(self.previous):
                return self.data_failure("invalid_progress", self.last_saved)
            # 校验主结果后才能重建派生文件。续采第一份新结果仍须与上次的实际记录比较。
            self.note_errors(self.files.rebuild(self.rows))
            self.exports_ready = True
            self.old_result = False   # 接着往下抓，旧记录都还在
            print(f"检测到未抓完的 result.json：已抓 {len(self.rows)} 条，到第 {self.last_saved} 页 → 从第 {self.resume_from} 页继续（想从头抓就把 config.json 的 resume 改成 false）")
        self.seen_cursors = {self.cursor} if self.cursor else set()
        self.walk = LinkWalk(self.resume_next_url, self.resume_page_url, head_done=resumed,
                             skip=0 if self.pageable or resumed else config.start_page - 1)
        return None

    def load_previous(self):
        """读旧 result.json。必须指纹、起始页、数据类型、游标都匹配才接着抓；旧结果缺指纹不合并。"""
        path = self.config.result_file
        try:
            stamp = file_stamp(path)
            previous = load_checkpoint(path)
            if not isinstance(previous, dict) or error_document(previous):
                raise ValueError("result.json 根不是对象")
            rows = previous.get("rows")
            if not isinstance(rows, list) or not all(isinstance(x, dict) for x in rows):
                raise ValueError("rows 不是数组")
            if not valid_progress(previous, len(rows)):
                previous = checkpoint_prefix(previous)
                if previous is None or self.cursor_mode:
                    raise ValueError("保存进度不一致")
                backup = backup_checkpoint(path, stamp)
                print(f"提醒：已按实际页边界恢复截短的断点，原件已备份到 {backup.name}")
            if previous.get("countCheck") and previous["countCheck"] != count_state(
                    len(rows), previous.get("totalCount"), previous.get("completed")):
                print("提醒：上次条数核对状态已过期，按当前实际记录重新核对。")
            self.previous = previous
            reason = self.why_not_resume(previous, rows)
            if reason == ALREADY_DONE:
                if time.time() - stamp[3] / 1e9 < EXPORT_RETRY_HOURS * 3600:
                    self.exports_left = [x for x in previous.get("pendingExports") or () if x in self.config.output_formats]
            elif previous.get("runStatus") == "incomplete":
                print("提醒：上次未完成：" + PAGE_ERRORS[previous["stopReason"]])
            if self.exports_left:
                return None
            if reason:
                print(f"不续采（{reason}），从头开始抓")
            else:
                self.take_over(previous, rows)
        except OSError:
            print("旧 result.json 无法安全读取或备份，已保留原文件。")
            return self.data_failure("invalid_progress", self.config.start_page)
        except (TypeError, ValueError, OverflowError, RecursionError):
            try:
                backup = backup_checkpoint(path, stamp)
            except OSError:
                print("旧 result.json 备份失败，已停止并保留原文件。")
                return self.data_failure("invalid_progress", self.config.start_page)
            print(f"读取旧 result.json 失败，原件已备份到 {backup.name}，不续采，从头开始抓。")
            self.old_result = False
            self.start_over()
            self.cursor = None
            self.resume_next_url = self.resume_page_url = ""
        return None

    def why_not_resume(self, previous, rows):
        """上次的结果不能接着抓时说明原因，能接着抓返回空串。"""
        config = self.config
        end, search = int(previous.get("endPage") or 0), previous.get("search") or ""
        if not rows:
            return "上次没有已保存记录"
        if not previous.get("configHash"):
            return "旧结果缺少配置指纹（旧版本生成）"
        if str(previous["configHash"]) != self.files.fingerprint:
            return "运行配置指纹与当前不一致（接口/请求模板/分页/搜索/去重改过）"
        if previous.get("startPage") is None or int(previous["startPage"]) != config.start_page:
            return "起始页与上次不同"
        if int(previous.get("pageSize") or 0) != config.page_size or (
                search != config.search and (search or config.search != config.export_search)):
            return "页大小或搜索词与上次不同"
        if end < config.start_page:
            return "上次结束页小于当前起始页"
        if self.reached_end(previous, end):
            return ALREADY_DONE
        if self.via_form:
            return "表单翻页需要现场 token，不自动续采"
        if self.cursor_mode and not (isinstance(previous.get("nextCursor"), str) and previous["nextCursor"]):
            return "游标任务缺少下一页游标"
        return ""

    def reached_end(self, previous, end):
        """上次是不是已经抓到头了。到头的再运行要从头抓；没到头的从下一页接着抓。"""
        if self.config.end_page:
            return end >= self.config.end_page
        # 自动：看有没有到过末页
        reason = previous.get("stopReason")
        if reason == "count_conflict":
            # 条数和声明的总数，到了末页才会去比。这时去要“下一页”只会是空的，就永远等不到重新抓了
            return True
        if reason == "requested_end" or not previous.get("runStatus"):
            # 按结束页停下的，那一页可能正好就是末页；很早的结果没有运行状态。都按页数、总数推
            last = previous.get("totalPages") or _pages(int(previous.get("totalCount") or 0), self.config.page_size)
            if last:
                return end >= last
        return bool(previous.get("completed")) and reason != "requested_end"

    def finish_exports(self):
        """上次已经抓完，只是导出文件被占用没写成：按 result.json 补写它们就结束，不重新抓。返回退出码。"""
        names = "、".join(EXPORT_LABELS[name] for name in self.exports_left)
        print(f"上次已经抓完，只差 {names} 没写成：这次只补写，不重新抓取")
        errors = self.files.rebuild(self.previous["rows"], only=self.exports_left)
        if not errors:
            try:
                save_json_result(self.config.result_file, {k: v for k, v in self.previous.items() if k != "pendingExports"})
            except OSError:
                errors = ["result.json 写入失败：请检查文件占用、磁盘空间和目录权限。"]
        self.note_errors(errors)
        if errors:
            print("提示：还是写不进去，这次没有重新抓取。要不管它直接重新抓，把 config.json 的 resume 改成 false")
            return EXIT_WRITE
        print(f"{names} 已补写完整。要重新抓取，再运行一次")
        print("保存到：", self.config.result_file)
        return 0

    def take_over(self, previous, rows):
        """接着上次的结果往下抓。"""
        self.rows = rows
        self.last_saved = int(previous.get("endPage") or 0)
        self.resume_from = self.last_saved + 1
        self.total = number(previous.get("totalCount"))
        if self.cursor_mode:
            self.cursor = previous["nextCursor"]
        if isinstance(previous.get("nextPageUrl"), str):
            self.resume_next_url = previous["nextPageUrl"].strip()
        if isinstance(previous.get("pageUrl"), str):
            self.resume_page_url = previous["pageUrl"].strip()
        if isinstance(previous.get("rowsPath"), list) and previous["rowsPath"]:
            self.rows_path, self.rows_fixed = previous["rowsPath"], True
        for row in rows:
            self.seen.add(list_row_key(row))
            key = dedupe_key(row, self.config.dedupe_key)
            if key is not None:
                self.seen.add(key)

    def start_over(self):
        """丢掉读进来的旧结果，从起始页重抓。"""
        self.rows, self.seen = [], set()
        self.resume_from = self.total = None
        self.last_saved = self.config.start_page - 1

    def find_saved_next_link(self):
        """静态 HTML 链接翻页续采：新结果从 nextPageUrl 直接续；旧结果没有该字段时，
        从上一页保存的 page-N.html 里找「下一页」链接（避免又从第 1 页重复抓）。"""
        saved = self.raw_path("html", self.resume_from - 1)
        if (saved.is_file() or self.resume_page_url) and ("runStatus" not in self.previous or not self.pageable):
            try:
                text = saved.read_text(encoding="utf-8", errors="replace") if saved.is_file() else ""
                links = html_pagination_links(text, self.resume_page_url or self.config.api_url) if text else {}
            except Exception as exc:
                print("读取上一页保存的 HTML 续采失败，改为从头开始抓：", exc)
                self.start_over()
                return
            self.resume_next_url = links.get("next") or ""
            if not self.resume_next_url and saved.is_file():
                print("上一页保存的 HTML 没有下一页链接，无法按链接续采，改为从头开始抓")
                self.start_over()
        if self.resume_from is not None and self.resume_next_url:
            print(f"按上一页保存的下一页链接续采：{self.resume_next_url}")

    # ── 翻页 ──
    def collect(self):
        """过挑战、逐页抓。中途会话失效就重新过一次挑战，从停下的那一页接着抓。返回值同 collect_pages。"""
        while True:
            self.round = None
            try:
                with self.parts.challenge.open() as opened:
                    code = self.collect_pages(opened)
            except Exception as exc:
                if self.round is not None or self.renewed_at is None:
                    raise
                print("重新过挑战失败，已完成的页都已保存：", exc)
                self.report["reason"] = error_code(exc)
                return EXIT_REQUEST
            if code is not RENEW:
                return code

    def collect_pages(self, opened):
        """用过完挑战的会话逐页抓。返回 None 表示翻页结束（接着打汇总），
        RENEW 表示会话失效、要换一个会话再来，其余是退出码。"""
        self.round, self.session, self.ctx = opened, opened.session, opened.ctx
        self.round_pages = 0
        if not (self.referer and self.walk.url):   # 跟着页面链接翻时，来源是上一个列表页，换了会话也不变
            self.referer = self.resume_page_url or opened.href
        try:
            while True:
                self.page_started = time.monotonic()
                if self.config.end_page and self.page > self.config.end_page:
                    break
                if self.page - self.first_page >= self.max_pages:
                    print(f"达到安全上限 {self.max_pages} 页，停止翻页")
                    break
                step = self.one_page()
                if step is DONE:
                    break
                if step is NEXT:
                    self.page += 1
                elif step is not AGAIN:
                    return step
                self.round_pages += 1
                self.fetcher.got_page = True
                self.pacer.sleep()
        finally:
            if self.result_ctx is not None:
                self.result_ctx.close()
                self.result_ctx = None
        return None

    def needs_challenge(self, resp):
        """站点又要求过挑战：412/202（瑞数）、521（加速乐）；已经抓成过页、又回不带说明的 400，是瑞数的令牌失效了。"""
        if resp.status_code in (202, 412, 521):
            return True
        return bool(resp.status_code == 400 and self.config.has_ruishu and self.round_pages
                    and not (resp.text or "").lstrip().startswith(("{", "[")))

    def renew(self, why):
        """换一个会话再请求这一页。同一个位置只换一次：重新过了挑战还是不行，就不是会话的问题。
        自检不在这里换，它失败后会整个重跑。返回 RENEW，不该换时返回 None。"""
        spot = (self.page, self.walk.url)
        if self.config.selftest or self.renewed_at == spot:
            return None
        self.renewed_at = spot
        self.form_lost = self.form_fields is not None and self.page > self.first_page
        self.form_fields = None
        print(f"提醒：{why}，会话失效，重新过挑战后从第 {self.page} 页接着抓")
        self.pacer.sleep()
        return RENEW

    def one_page(self):
        """请求并处理当前页。返回 NEXT / AGAIN / DONE / RENEW，或直接结束用的退出码。"""
        self.captcha_passed = False
        resp = self.request_steadily()
        if not isinstance(resp, int) and self.captcha_solved(resp):
            # 整页重新请求，不单独重发接口：页码可能在地址里，这一页也可能是按页面链接或表单取的
            print("验证码通过，重新请求这一页")
            self.captcha_passed = True
            resp = self.request_steadily()
            self.report["captcha"] = not isinstance(resp, int) and needs_captcha(resp)   # 已经过了，再失败就是别的原因
        if isinstance(resp, int):
            return resp
        print("接口状态码：", resp.status_code)
        self.report["httpStatus"] = resp.status_code
        if resp.status_code != 200:
            step = self.renew(f"站点返回 {resp.status_code}") if self.needs_challenge(resp) else None
            if step is None:
                print(error_words(body_text(resp))[:300])
                if self.fetcher.refused(resp):
                    self.report["refused"] = True
                    if not self.config.selftest:   # 自检失败后另有一条提示
                        print("提醒：这次一页都没抓到就被网站防火墙拦下，不是翻页太快；连着重试没有用，先停半小时以上再运行")
                return EXIT_REQUEST
            return step
        content_type = (resp.headers.get("content-type") or "").lower()
        raw = raw_bytes(resp)
        text = body_text(resp)
        if is_binary(content_type, raw):   # 先看类型和原始字节，二进制不进 JSON 进度
            return self.take_binary(content_type, raw if raw is not None else text.encode("utf-8", errors="replace"))
        if "json" in content_type or text.lstrip()[:1] in ("{", "["):
            return self.take_json(resp, text)
        if is_record_xml(text):
            return self.take_record_xml(content_type, text)
        return self.take_document(resp, content_type, text)

    # ── 请求这一页 ──
    def request_steadily(self):
        """请求这一页；服务器一时出错（5xx）时等一会儿再要。"""
        resp = self.request_page()
        for wait in self.server_waits:
            if not self.server_failed(resp):
                break
            print(f"服务器返回 HTTP {resp.status_code}，{wait} 秒后重新请求第 {self.page} 页…")
            time.sleep(wait)
            resp = self.request_page()
        return resp

    def server_failed(self, resp):
        """服务器一时出错（5xx）。521 是加速乐要过挑战，不算。有的接口用 500 要验证码（信用中国的 40001），等几秒再要
        还是一样，也不算；这一页已经过了验证码还这样，就照出错等一等。"""
        if isinstance(resp, int) or not 500 <= resp.status_code < 600 or self.needs_challenge(resp):
            return False
        return self.captcha_passed or not (self.config.captcha and needs_captcha(resp, plainly=True))

    def request_page(self):
        """按当前的翻页方式请求这一页。返回响应；请求失败返回退出码。"""
        if self.form_lost:
            unfinished = self.reopen_form_result()
            if unfinished is not None:
                return unfinished
        elif self.via_form and self.form_fields is None and self.page == self.first_page:
            resp = self.submit_form()
            if resp is not None:
                return resp
        if self.walk.url:
            return self.follow_link()
        if self.via_form and self.form_fields is not None and self.page > self.first_page:
            return self.post_form_page()
        return self.call_api()

    def request_failed(self, what, exc):
        print(what, exc)
        self.report["reason"] = error_code(exc)
        if self.report["reason"] == "xhr_not_captured" and self.round.failed_scripts:
            print("这些页面脚本没跑起来，接口请求没被改写可能和它们有关："
                  + "；".join(f"{name}（{why}）" for name, why in self.round.failed_scripts[:5]))
        return EXIT_REQUEST

    def submit_form(self):
        """表单翻页第 1 页：按浏览器提交 <form> 的样子做页面跳转 POST，拿回完整结果页。
        拿回来的不是带保护脚本的完整页面时返回 None，改用 iv8 XHR 提交；请求失败返回退出码。"""
        rules = self.config.paging_rules()
        action = rules.get("pageAction") or ""
        url = urllib.parse.urljoin(self.referer, action) if action else self.config.api_url
        want = urllib.parse.urlparse(url).path.rstrip("/")
        fresh = next((form["fields"] for form in page_forms(self.round.html)
                      if form["fields"] and form_path(form["action"]) == want), None)
        names = rules.get("pageFields") if action else None
        fields = dict.fromkeys(names, "") if names else dict(self.config.body_template or {})
        if fresh is not None:
            fields = fill_form(fresh, fields)
        hint = str(rules.get("searchHint") or "")
        for name in fields if hint else ():
            low = str(name).lower()
            if not str(fields[name] or "").strip() and (
                    "search" in low or "keyword" in low or low in ("q", "key", "kw", "query")):
                fields[name] = hint
        self.network.take_page_cookies(self.session, self.ctx)
        print(f"重新提交表单，拿新的结果页：{url}" if self.form_lost else f"\n=== 第 {self.page} 页，表单提交 {url} ===")
        try:
            resp = self.network.post(self.session, url, data=urllib.parse.urlencode(fields).encode("utf-8"),
                                     headers=self.fetcher.document_headers(self.referer))
        except Exception as exc:
            return self.request_failed("提交表单失败：", exc)
        if self.server_failed(resp) and self.form_errors < len(self.server_waits):
            self.form_errors += 1
            return resp   # 等一会儿重新提交；一直出错才换成从页面里提交
        self.form_errors = 0
        if resp.status_code != 200 or not self.is_result_page(resp.text):
            print("返回的不是带保护脚本的完整页面，改用 iv8 XHR 提交")
            return None
        self.result_page_url = url
        return resp

    def reopen_form_result(self):
        """换了会话，结果页跟着作废：重新提交表单、载入新的结果页，接着从它翻到停下的那一页。载入了返回 None。
        没拿到结果页时返回那次的响应或退出码，再请求这一页还会重新提交。它的内容是第 1 页，不能当成这一页收下。"""
        resp = self.submit_form()
        if resp is None:   # 和第 1 页一样：直接提交拿不到，就从页面里提交
            resp = self.call_api(self.first_page)
        if isinstance(resp, int) or resp.status_code != 200 or needs_captcha(resp):
            return resp
        text = body_text(resp)
        if not self.is_result_page(text):
            print(f"重新提交表单后没拿到结果页，没法翻到第 {self.page} 页")
            return EXIT_REQUEST
        self.open_form_result(text)
        return None

    def is_result_page(self, text):
        """能当结果页用：完整网页；有页面环境时还要带保护脚本，后面的请求才发得出去。"""
        return is_full_page(text) and (self.ctx is None or has_protect_script(text))

    def follow_link(self):
        """请求静态列表页面上的链接。返回响应；失败返回退出码。"""
        walk = self.walk
        self.network.take_page_cookies(self.session, self.ctx)
        print(f"\n=== 第 {self.page} 页，页面链接 {walk.url} ===")
        if not walk.via_xhr:
            resp = self.get_link()
            # 2026-12-23 www.acftu.org：瑞数保护页直接 GET 回来的链接和分页脚本还是加密的
            # （datas-ts / href=javascript:void(0) / _$xx(...)）；改用 iv8 里页面自己发 XHR：
            # 保护脚本会现加动态参数，服务器返回已解开的 HTML（真链接、字面量分页变量）。
            locked = self.ctx is not None and not isinstance(resp, int) and (
                "datas-ts" in resp.text
                or "$_" in resp.text and re.search(r'href=["\']javascript:\s*void\(0\)', resp.text, re.I))
            if not locked:
                return resp
            walk.via_xhr = True
        try:
            return self.fetcher.fetch(self.session, self.ctx, {}, self.referer, request_url=walk.url,
                                      api_match=urllib.parse.urlparse(walk.url).path or self.config.api_match)
        except Exception as exc:
            return self.request_failed("拿签名后的请求失败：", exc)

    def get_link(self):
        try:
            return self.network.get(self.session, self.walk.url, headers=self.fetcher.document_headers(self.referer))
        except Exception as exc:
            return self.request_failed("请求页面链接失败：", exc)

    def post_form_page(self):
        """表单翻页第 2 页起：带着结果页里的表单字段请求翻页接口。"""
        action = self.config.paging_rules().get("action")
        print(f"\n=== 第 {self.page} 页，翻页接口 {action} ===")
        try:
            body = form_page_body(self.config, self.form_fields, self.page, self.config.page_size)
            return self.fetcher.fetch(self.session, self.ctx, body, self.page_doc_url, paging_action=action)
        except Exception as exc:
            return self.request_failed("拿签名后的请求失败：", exc)

    def call_api(self, page=0):
        config, page = self.config, page or self.page
        cursor = self.cursor if self.cursor_mode and page > config.start_page else None
        if config.paging_rules().get("mode") == "cursor":
            print(f"\n=== 第 {page} 页，cursor={str(cursor or '')[:60]} ===")
        else:
            print(f"\n=== 第 {page} 页，start={(page - 1) * config.page_size} ===")
        try:
            body = build_body(config, page, config.page_size, cursor=cursor)
            self.sent_url = page_url(config, page, config.page_size, self.total)
            return self.fetcher.fetch(self.session, self.ctx, body, self.referer, request_url=self.sent_url)
        except Exception as exc:
            return self.request_failed("拿签名后的请求失败：", exc)

    def captcha_solved(self, resp):
        """这一页要求图形验证码时自动识别一次，通过返回 True。"""
        if not needs_captcha(resp):
            return False
        self.report["captcha"] = True
        if not self.config.captcha:
            return False
        print("接口要求验证码，尝试自动识别…")
        return self.parts.captcha.solve(self.session, ctx=self.ctx, referer=self.referer)

    # ── 原始页 ──
    def raw_path(self, ext, page=None):
        return self.config.output_dir / f"page-{self.page if page is None else page}.{ext}"

    def save_raw(self, ext, content):
        """把这一页原样存下来。"""
        path = self.raw_path(ext)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else content.encode("utf-8", errors="replace"))
        self.raw_pages.append(path)
        return path

    def forget_raw(self, path):
        """只用来换位置的页不算进「单独保存的原始页」。"""
        if self.raw_pages and self.raw_pages[-1] == path:
            self.raw_pages.pop()

    def take_binary(self, content_type, content):
        path = self.save_raw("bin", content)
        print(f"响应是二进制（Content-Type: {content_type or '无'}）→ 存成 {path.name}")
        self.log_page_stats(0)
        if self.rows:
            print("二进制响应不并入 JSON 进度，停止翻页（已保留之前的 JSON 结果）")
        if self.config.selftest:
            return self.stop("no_list")
        return NEXT if not self.rows and self.config.end_page and self.page < self.config.end_page else DONE

    # ── XML 记录集 ──
    def take_record_xml(self, content_type, text):
        """2026-12-23 www.lanzhou.gov.cn（TRS jpage）：响应是 XML 记录集，<record> CDATA 里是 HTML 列表。"""
        path = self.save_raw("xml", text)
        print(f"响应是 XML 记录集（Content-Type: {content_type or '无'}）→ 存成 {path.name}")
        pages = xml_number(text, "totalpage") or 0
        everything, records = xml_records(text, self.config.paging_rules(), self.page, self.config.page_size, self.sent_url)
        combined = "<html><body><ul>" + "".join(records) + "</ul></body></html>"
        if not self.html_spec:
            self.html_spec = self.infer_spec(combined, None, "运行时 XML 记录 HTML 结构推断失败：")
        rows = []
        if self.html_spec:
            try:
                rows = extract_html_rows(combined, self.html_spec, self.config.page_url, deduplicate=False)
            except Exception as exc:
                print("XML 记录解析失败：", exc)
        self.observe_total(xml_number(text, "totalrecord"), "XML", len(rows))
        total_pages = pages or _pages(self.total, self.config.page_size)
        if self.page == self.first_page:
            print("totalCount：", self.total if self.total is not None else "未知")
            self.announce_pages(total_pages)
        if has_challenge_mark(text) and not rows:
            print("注意：这页里有瑞数挑战标记（$_ts / r='m'），可能是挑战页，不是业务数据")
        if not records:
            empty_set = not everything and re.search(r"<recordset\b[^>]*(?:/>|>\s*</recordset>)", text, re.I)
            return self.empty_page(bool(empty_set), pages) or DONE
        if not rows:
            return self.stop("no_list")
        if len(rows) != len(records):
            print(f"提醒：XML 有 {len(records)} 条，实际提取 {len(rows)} 条，保留已提取的记录。")
            self.progress.warn(self.page, "partial_parse", expected=len(records), actual=len(rows))
        code = self.save_page(self.new_list_rows(rows), total_pages, pages=pages)
        return code or (DONE if self.progress.stopped else NEXT)

    def infer_spec(self, text, root, failure):
        """从返回的网页里认列表结构；认不出返回 None。"""
        self.spec_checked = True
        try:
            return infer_html_list_spec(text, root=root)
        except Exception as exc:
            print(failure, exc)
            return None

    # ── HTML / 文本 ──
    def take_document(self, resp, content_type, text):
        """响应是 HTML / 文本：原样存成 .html / .txt，不冒充 .json；认得出列表就解析入库。"""
        head = text.lstrip()[:200].lower()
        if "html" in content_type or head.startswith(("<!doctype", "<html")):
            ext = "html"
        elif content_type.startswith("text/"):
            ext = "txt"
        else:
            ext = "html" if head.startswith("<") else "txt"
        marked = has_challenge_mark(text)
        unexpected = (self.config.expect_json and head.lstrip("\ufeff").startswith("<")
                      and not self.via_form and not self.html_spec)
        if unexpected and marked and self.round_pages:
            step = self.renew("接口返回了挑战页")
            if step is not None:
                return step
        path = self.save_raw(ext, text)
        print(f"响应不是 JSON（Content-Type: {content_type or '无'}）→ 存成 {path.name}")
        if unexpected:
            # 参数不对时服务器常给一页默认网页（条数、条件都不是要的那个），不能当列表解析
            if marked:
                print("注意：这页里有瑞数挑战标记（$_ts / r='m'），可能是挑战页，不是业务数据")
            return self.stop("unexpected_html")
        if self.via_form and self.page == self.first_page and ext == "html" and self.is_result_page(text):
            self.open_form_result(text)
        found = self.read_list(ext, resp, text)
        if found.rows:
            return self.take_list(found, ext, text, path)
        if marked:
            # 正常业务页也可能带瑞数保护脚本（<script r='m'>$_ts=...）；已经解析出列表就不算挑战页
            print("注意：这页里有瑞数挑战标记（$_ts / r='m'），可能是挑战页，不是业务数据")
            step = self.renew("列表页变成了挑战页") if self.rows and self.round_pages else None
            if step is not None:
                self.forget_raw(path)
                return step
        return self.take_unlisted()

    def open_form_result(self, text):
        """表单翻页的结果页：取翻页表单的字段，再把页面载进新的页面环境，后续翻页从那里发。"""
        rules = self.config.paging_rules()
        self.form_fields = result_form_fields(self.config, text, rules.get("action"), (rules.get("page") or [None])[0])
        self.form_lost = False
        self.page_doc_url = urllib.parse.urljoin(self.referer, self.result_page_url)
        if self.ctx is None:
            return
        try:
            self.result_ctx, self.round.failed_scripts = open_result_page(
                self.config, self.network, self.session, text, self.page_doc_url)
        except Exception as exc:
            print("载入结果页脚本上下文失败：", exc)
            return
        self.ctx = self.result_ctx
        print("已把结果页载入新的 iv8 上下文，后续翻页从这里发")

    def read_list(self, ext, resp, text):
        """按导出/运行时推断的列表结构读一页；DOM 只解析一次。"""
        url = self.walk.url or str(getattr(resp, "url", "") or "") or self.result_page_url or self.config.api_url
        if not url.startswith("http"):
            url = urllib.parse.urljoin(self.referer or self.config.page_url, url)
        found = ListPage(html_normalize_url(url))
        if ext != "html":
            return found
        self.page_doc_url = found.url
        found.root = parse_html_dom(text)
        if not self.spec_checked:
            self.html_spec = self.infer_spec(text, found.root, "运行时 HTML 列表结构推断失败：")
            print("运行时从响应 HTML 自动识别到列表结构，本页及后续页按此解析" if self.html_spec
                  else "运行时未识别到 HTML 列表结构，仅保存原始页面")
        if self.html_spec:
            try:
                found.rows = extract_html_rows(text, self.html_spec, found.url, root=found.root)
                found.total = html_total_count(text, root=found.root)
                found.nav = html_pagination_links(text, found.url, root=found.root) or {}
                found.page_count = html_pagination_pages(text, found.url, root=found.root)
            except Exception as exc:
                print("HTML 列表解析失败：", exc)
        return found

    def move_to_start(self, found, ext, text, path):
        """下载的那一页可能是中间页（4.htm 是 2/5）：先回到第 1 页再按链接顺序抓，避免漏掉前面的页；
        起始页大于 1 时再顺着「下一页」走过去。这一页只用来换位置时返回 AGAIN，走不到起始页返回 DONE，
        就是要抓的页返回 None。"""
        walk = self.walk
        first_link = found.nav.get("first") or ""
        move_to = ""
        here = found.url.rstrip("/")
        if ext == "html" and first_link:
            walk.linked = True
        if ext == "html" and not walk.head_done:
            # 带页码参数的接口本来就按页码请求，认不出首页链接时不沿链接往回走
            back = first_link or ("" if self.pageable else found.nav.get("back") or "")
            if back and back.rstrip("/") != here:
                if first_link:
                    print(f"发现分页首页链接：{first_link}，改为从首页开始按页面链接抓取")
                    move_to, walk.head_done = first_link, True
                elif back.rstrip("/") not in walk.back_seen and len(walk.back_seen) < self.max_pages:
                    print(f"当前页不是第 1 页，按分页链接往回找：{back}")
                    walk.back_seen.add(here)
                    move_to = back
                else:
                    walk.head_lost = True
            elif not self.pageable and not first_link:
                walk.head_lost = html_pagination_current(text, found.url, root=found.root) > 1
            if not move_to:
                walk.head_done = True
            if walk.head_lost:
                print("认不出回到第 1 页的链接，只能从当前页往后抓；要抓全请回到第 1 页重新导出")
                self.progress.warn(self.page, "head_missing")
                walk.skip = 0
        if not move_to and walk.skip > 0:
            next_url = found.nav.get("next") or ""
            if not next_url or next_url.rstrip("/") in walk.visited or next_url.rstrip("/") == here:
                print(f"按页面链接翻不到第 {self.config.start_page} 页，停止")
                self.forget_raw(path)
                return DONE
            walk.visited.add(here)
            walk.skip -= 1
            move_to = next_url
        if not move_to:
            return None
        walk.linked = True
        walk.url = move_to
        self.referer = found.url
        self.forget_raw(path)
        return AGAIN

    def take_list(self, found, ext, text, path):
        """解析出记录的 HTML 页：起点挪对后入库，并定下下一页链接。"""
        step = self.move_to_start(found, ext, text, path)
        if step is not None:
            return step
        self.observe_total(found.total, "页面", len(found.rows))
        # 页码控件标出的页数比按总条数估的准（2026-12-22 www.chinadegrees.cn 没有「共 N 条」，但有 1..7 页码）
        total_pages = found.page_count or _pages(self.total, self.config.page_size)
        if self.page == self.first_page:
            print("totalCount：", self.total if self.total is not None else "未知")
            self.announce_pages(total_pages)
        new_rows = self.new_list_rows(found.rows)
        walk = self.walk
        here, next_url = found.url.rstrip("/"), found.nav.get("next") or ""
        walk.linked = bool(walk.linked or walk.url or next_url or walk.head_lost)
        terminal = problem = ""
        if next_url and (next_url.rstrip("/") == here or next_url.rstrip("/") in walk.visited):
            current = html_pagination_current(text, found.url, root=found.root) if ext == "html" else 0
            if found.page_count and max(self.page, current) >= found.page_count:
                # 2026-12-23 wwj.gansu.gov.cn / 2026-12-24 www.csc.edu.cn：末页的“下一页”按钮仍回指当前页，
                # 同时页面明确声明总页数（或当前页控件已标到末页）。达到声明的末页按正常结束处理，不能误判循环。
                terminal = "last_page"
            else:
                problem = "page_loop"
            next_url = ""
        # 数字导航可能只展示部分页码。保留其下界，不用它截断可见的下一页。
        # 没找到第 1 页时，这里的页号对不上站点页码，不能拿声明页数判矛盾
        if walk.linked and not next_url and not terminal and found.page_count > self.page and not walk.head_lost:
            problem = problem or "end_conflict"
        code = self.save_page(new_rows, total_pages, pages=0 if walk.linked else found.page_count,
                              more=True if next_url else None, problem=problem,
                              terminal=terminal or ("no_next" if walk.linked and not next_url else ""),
                              can_page=walk.linked or self.pageable, linked=walk.linked,
                              next_page_url=next_url, page_url=found.url)
        if code:
            return code
        if self.progress.stopped:
            return DONE
        if next_url:
            walk.visited.add(here)
            walk.url = next_url
            self.referer = found.url
        return NEXT

    def take_unlisted(self):
        """认不出列表的页：不写 result.json；指定了 endPage 时按范围翻，自动模式没有翻页依据就停。"""
        self.log_page_stats(0)
        if self.rows:
            print("响应不是可解析的结构化列表，停止翻页（已保留之前的 JSON 结果）")
            return self.stop("no_list") if self.config.selftest else DONE
        if self.config.selftest and not self.pageable:
            return DONE
        if self.config.end_page and self.page < self.config.end_page:
            return NEXT
        if not self.config.end_page:
            print("响应无法解析出列表且未指定结束页，停止翻页")
        return DONE

    # ── JSON ──
    def take_json(self, resp, text):
        config = self.config
        try:
            payload = resp.json()
        except ValueError:
            print("返回不是 JSON：", text[:200])
            return EXIT_REQUEST
        if pick_protocol_error(payload) or error_document(payload):
            print("接口返回协议错误（按失败处理）")
            return self.stop("error_document") if config.selftest else EXIT_REQUEST
        rows = self.list_rows(payload)
        objects = [x for x in rows if isinstance(x, dict)]
        pictures = image_urls(payload, config.image_spec or {})
        if pictures and (config.image_spec or not objects):
            rows = self.images.rows(payload, self.page, pictures, self.session)
        else:
            skipped = len(rows) - len(objects)
            if skipped:
                print(f"提示：忽略 {skipped} 条非对象记录（本采集器只保存对象行）")
                if not objects:
                    return self.stop("invalid_row")
                self.progress.warn(self.page, "filtered_rows", count=skipped)
            rows = objects
            fill_links(rows, config.link_template)
        total = number(dig(payload, config.total_path)) if config.total_path else None
        if total is None:
            total = pick_total_found(payload, rows_len=len(rows))
        declared_pages = number(dig(payload, config.total_pages_path)) if config.total_pages_path else None
        declared_pages = (pick_total_pages(payload) if declared_pages is None else declared_pages) or 0
        has_next = pick_has_next(payload)
        next_cursor = pick_cursor_value(payload) if self.cursor_mode else None
        self.observe_total(total, "接口返回的", len(rows), explicit=bool(config.total_path))
        # 声明页数优先。没有明确分页信号时保留按首次总数推算的上限。
        total_pages = declared_pages or self.progress.pages or _pages(self.total, config.page_size)
        print("totalCount：", self.total if self.total is not None else "未知")
        if self.page == self.first_page:
            self.announce_pages(total_pages)
        if not rows:
            explicit = explicit_empty_list(payload) or bool(self.rows_path and rows_at(payload, self.rows_path) == [])
            return self.empty_page(explicit, declared_pages, has_next or bool(next_cursor)) or DONE
        rows = self.drop_duplicates(rows)
        print("本页条数：", len(rows))
        terminal = problem = ""
        if has_next is False:
            terminal = "last_page"
            print("接口 hasNext/hasMore=false，停止翻页")
        elif self.cursor_mode and not next_cursor:
            if has_next or (declared_pages or self.progress.pages) > self.page:
                problem = "missing_cursor"
            else:
                terminal = "cursor_end"
                print("接口没有返回下一页游标，停止翻页")
        elif next_cursor:
            if next_cursor in self.seen_cursors:
                problem = "page_loop"
            self.seen_cursors.add(next_cursor)
        code = self.save_page(rows, total_pages, pages=declared_pages, more=True if next_cursor else has_next,
                              terminal=terminal, problem=problem, next_cursor=next_cursor)
        if code:
            return code
        if self.progress.stopped:
            return DONE
        self.cursor = next_cursor
        return NEXT

    def list_rows(self, payload):
        """这一页的记录列表。site.json 里的位置是按导出样例认的，第 1 次用时对不上就重新认；认定后不再变。"""
        if self.rows_path:
            rows = rows_at(payload, self.rows_path)
            if rows is not None:
                self.rows_fixed = True
                return rows
            where = ".".join(str(x) for x in self.rows_path)
            if self.rows_fixed:
                print(f"提醒：响应里没有记录列表 {where}"
                      + ("（config.json 的 rowsPath），请核对" if self.config.rows_path_by_user else ""))
                return []
            print(f"提醒：响应里没有导出样例里的记录列表 {where}，重新识别")
        path, rows = find_rows(payload)
        # 只认对象列表：图片站的编号数组另有取法，不从这里定
        self.rows_path = path if any(isinstance(x, dict) for x in rows) else []
        self.rows_fixed = bool(self.rows_path)
        return rows

    def drop_duplicates(self, rows):
        """按 dedupeKey 去掉前面页见过的记录。"""
        name = self.config.dedupe_key
        if not name:
            return rows
        kept = []
        for row in rows:
            key = dedupe_key(row, name)
            if key is not None and key in self.seen:
                continue
            if key is not None:
                self.seen.add(key)
            kept.append(row)
        if len(kept) != len(rows):
            print(f"去重：跳过 {len(rows) - len(kept)} 条（dedupeKey={name}）")
        return kept

    def new_list_rows(self, rows):
        """HTML / XML 列表：去掉和前面页重复的记录。"""
        kept = []
        for row in rows:
            key = list_row_key(row)
            if key not in self.seen:
                self.seen.add(key)
                kept.append(row)
        if len(kept) != len(rows):
            print(f"本页条数：{len(kept)}（解析到 {len(rows)} 条，去掉与前面页重复的 {len(rows) - len(kept)} 条）")
        else:
            print("本页条数：", len(kept))
        return kept

    # ── 记账和入库 ──
    def observe_total(self, value, source, row_count, *, explicit=False):
        if type(value) is not int or value < 0:
            return
        if not explicit and value < row_count:
            print(f"提醒：{source}识别到的总数 {value} 小于本页条数 {row_count}，已忽略该总数")
            self.progress.warn(self.page, "ignored_total", actual=value, count=row_count)
        elif self.total is None:
            self.total = value
        elif value != self.total:
            print(f"提醒：第 {self.page} 页{source}总数 {value} 与之前 {self.total} 不一致，仍按 {self.total} 计算")
            self.progress.warn(self.page, "total_changed", expected=self.total, actual=value)

    def announce_pages(self, total_pages):
        if total_pages:
            print("最大页数：", total_pages)
            self.report["maxPages"] = total_pages
            end = self.config.end_page
            if end > total_pages:
                print(f"提醒：结束页 {end} 超过最大页数 {total_pages}，实际最多抓到第 {total_pages} 页")
            elif end and end < total_pages and not self.config.selftest:   # 自检本来就只试两页
                left = f"第 {end + 1} 到 {total_pages} 页" if end + 1 < total_pages else f"第 {total_pages} 页"
                print(f"提示：结束页设的是 {end}，{left}这次不抓。要一直抓到最后一页，把结束页留空（config.json 里 endPage 写 0）")

    def save_page(self, rows, total_pages, *, pages=0, more=None, terminal="", problem="", can_page=None,
                  linked=False, next_cursor=None, next_page_url=None, page_url=None):
        """本页记录核对后入库。返回 0；要停时返回非 0 退出码。"""
        estimate = 0 if linked or self.cursor_mode else _pages(self.total, self.config.page_size)
        if not self.progress.accept(self.page, rows, total=self.total, pages=pages, more=more, terminal=terminal,
                                    problem=problem, pageable=self.pageable if can_page is None else can_page,
                                    estimated_end=estimate):
            return self.stop(self.progress.reason)
        if self.progress.duplicate_streak:
            print(f"提醒：第 {self.page} 页没有新增记录，已记录重复页，按分页依据继续核对。")
        self.rows.extend(rows)
        self.checkpoint.update(next_cursor=next_cursor, next_page_url=next_page_url, page_url=page_url)
        if not self.commit(rows):
            return EXIT_WRITE
        self.last_saved = self.progress.last
        print(f"已保存第 {self.page} 页进度：累计 {len(self.rows)} 条 -> {self.config.result_file}")
        self.log_page_stats(total_pages)
        if self.progress.status == "incomplete":
            if self.config.selftest:
                return self.data_failure(self.progress.reason, self.page)
            print("提醒：" + PAGE_ERRORS[self.progress.reason])
        return 0

    def empty_page(self, explicit, pages=0, more=None):
        """这一页没有记录：看是正常到头还是不该空。返回 0 表示正常收尾，否则是退出码。"""
        self.progress.empty(self.page, explicit=explicit, total=self.total, pages=pages, more=more)
        if explicit:
            print("列表结构有效，包含 0 条记录。")
            self.report["emptyList"] = True
        if not self.progress.completed:
            return self.stop(self.progress.reason)
        if not self.rows:
            return EXIT_EMPTY
        self.checkpoint.clear()
        return 0 if self.commit([]) else EXIT_WRITE

    def commit(self, new_rows):
        """写结果。主结果写成了返回 True；派生文件失败只记下来，下次从主结果重建。"""
        if self.old_result and not self.keep_old_result():
            return False
        errors = self.files.save(self.rows, self.total, self.progress.last, self.progress, new_rows=new_rows,
                                 reset=not self.exports_ready, rows_path=self.rows_path if self.rows_fixed else None,
                                 **self.checkpoint)
        self.note_errors(errors)
        saved = not any(error.startswith("result.json") for error in errors)
        self.exports_ready = self.exports_ready or saved
        return saved

    def note_errors(self, errors):
        """记下现在还有哪些文件没写成。同一件事只在刚出现时说一次，后来补上了也说一声，不再算失败。"""
        for error in errors:
            if error not in self.output_errors:
                print(f"提醒：{error}")
        if self.output_errors and not errors:
            print("刚才没写成的文件已补写完整")
        self.output_errors[:] = errors

    def settle_exports(self):
        """抓完了还有文件没写成：杀毒软件扫描这类占用很快就放开，等一下再写一次。还不行就记进 result.json。
        返回 True 表示再运行一次就能只补写它们。"""
        if not self.output_errors:
            return False
        time.sleep(1)
        self.note_errors(self.files.retry(self.rows))
        if not self.files.blocked or not self.config.resume or self.config.selftest:
            return False
        try:
            return self.files.note_blocked()
        except OSError:
            return False

    def unsaved(self):
        """收尾时再说一遍哪些文件没写成，返回退出码。"""
        print("提醒：有文件没写成：" + "".join(self.output_errors))
        return EXIT_WRITE

    def keep_old_result(self):
        """这次从头抓，第一次入库就会整份替换旧结果：先备份，中途失败也找得回来。备份不成就停下，旧文件不动。"""
        try:
            folder = self.files.keep_previous()
        except OSError as exc:
            error = "result.json 写入失败：旧结果备份不了，已停止并保留原文件。请检查磁盘空间和目录权限。"
            self.output_errors.append(error)
            print(f"提醒：{error}", exc)
            return False
        self.old_result = False
        if folder is not None:
            print(f"提示：这次从头开始抓，上次的结果已备份到 {folder}")
        return True

    def stop(self, code):
        """这一页不收：只更新已保存结果的状态，保留最后有效页及其下一页位置。返回退出码。"""
        self.progress.fail(code)
        if self.checkpoint and not self.commit([]):
            return EXIT_WRITE
        if self.config.selftest:
            return self.data_failure(code, self.page)
        if code == "repeated_pages":
            print("连续两页响应相同或整页均为重复记录，停止翻页。")
        print(f"提醒：第 {self.page} 页：{PAGE_ERRORS[code]}")
        if self.output_errors:
            return self.unsaved()
        return 0 if self.rows else EXIT_EMPTY

    def data_failure(self, code, page):
        message = f"第 {page} 页：{PAGE_ERRORS[code]}"
        self.report["dataFailure"] = {"dataCode": code, "detail": message}
        print("数据核对失败：" + message)
        return EXIT_DATA

    def log_page_stats(self, total_pages):
        self.pages_done += 1
        elapsed = time.monotonic() - self.started
        line = f"本页耗时 {max(0.0, time.monotonic() - self.page_started):.2f}s（累计 {elapsed:.1f}s，已抓 {len(self.rows)} 条"
        target = min(filter(None, (total_pages, self.config.end_page)), default=0)
        if self.page < target:
            line += f"，预计剩余约 {(target - self.page) * elapsed / self.pages_done:.0f}s"
        print(line + "）")

    # ── 汇总 ──
    def summary(self):
        rerun_helps = self.settle_exports()
        elapsed = time.monotonic() - self.started
        timing = f"总耗时：{elapsed:.1f}s" + (f"，平均每页 {elapsed / self.pages_done:.2f}s" if self.pages_done else "")
        if not self.rows:
            print("\n=== 汇总 ===")
            if self.raw_pages:
                print("响应不是可解析的 JSON/HTML 列表，没有写 result.json（保留目录里原有结果文件，如有）")
                print("保存的 HTML/文本/二进制页：", *self.raw_pages, sep="\n    ")
                print(timing)
                return EXIT_WRITE if self.output_errors else 0
            print("没有成功保存任何页，保留原有结果文件")
            print(f"总耗时：{elapsed:.1f}s")
            return EXIT_WRITE if self.output_errors else EXIT_EMPTY
        if self.raw_pages:
            print("\n原始 HTML/文本/二进制页已单独保存：", *self.raw_pages, sep="\n    ")
        print("\n=== 汇总 ===")
        print("totalCount：", self.total)
        print("已抓取条数：", len(self.rows))
        if self.progress.status == "source_end":
            print("已从首页到达末页。")
        elif self.progress.status == "range_complete":
            left = 0 if self.config.selftest else self.report.get("maxPages", 0) - self.progress.last
            print(f"已完成第 {self.config.start_page} 至 {self.progress.last} 页，未确认全量完整性。"
                  + (f"后面还有 {left} 页没抓。" if left > 0 else ""))
        else:
            print("提醒：已保存可用记录，未确认全量完整性。")
        if self.progress.warnings:
            print(f"有 {len(self.progress.warnings)} 项分页提醒，详见 result.json 的 pageWarnings。")
        print("保存到：", self.config.result_file)
        print(timing)
        if self.output_errors:
            code = self.unsaved()
            if rerun_helps:
                print(f"提示：关闭占用文件的程序，{EXPORT_RETRY_HOURS} 小时内再运行一次：只补写这些文件，不重新抓取")
            return code
        return 0


def main(code_dir):
    """按 运行代码 目录里的设置跑一次正式采集，返回退出码。"""
    return Collector(Config.load(code_dir)).run()


def selftest(config, output_dir):
    """自检：从起始页开始最多试两页，结果写到 output_dir，不碰正式的 响应数据。返回（采集器, 退出码）。"""
    last = config.start_page + int(config.max_pages != 1)
    config.end_page = min(last, config.end_page) if config.end_page else last
    config.output_dir = output_dir
    config.selftest, config.resume = True, False
    collector = Collector(config)
    return collector, collector.run()
