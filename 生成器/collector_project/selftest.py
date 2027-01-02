"""生成后的自检：试跑前两页、换请求体格式重试、失败提示。"""
from __future__ import annotations

import contextlib
from dataclasses import dataclass
import importlib.util
import io
import json
import re
import sys
import traceback
from pathlib import Path

from collector_data.components import LIBRARY
from collector_data.runtime.config import CREDENTIALS_NAME
from collector_data.runtime.errors import error_code
from collector_data.diagnostics import (
    data_failure_tip, inspect_raw_pages, inspect_saved_result, output_failure, report_failure,
)
from project_files import write_text_atomic as _write_text_atomic
from selftest_temp import selftest_workspace

from .generate import _project_safety_error, _read_site, SCRIPT_NAME, uses_library


def _tls_policy_error(text: str) -> bool:
    return any(x in text.upper() for x in ("UNSAFE_LEGACY_RENEGOTIATION_DISABLED", "CERTIFICATE_VERIFY_FAILED", "TLS_POLICY_BLOCKED"))


class _TeeWriter:
    """自检输出同时写进内存缓冲和回调（界面上实时显示自检日志）。"""

    def __init__(self, buf, on_output=None):
        self.buf = buf
        self.on_output = on_output

    def write(self, text):
        if not text:
            return 0
        self.buf.write(text)
        if self.on_output:
            try:
                self.on_output(text)
            except Exception:
                pass
        return len(text)

    def flush(self):
        pass


# 原样重试、换请求体格式都不会成功的失败。403/429 是被拦下了：每次重试都要重新过挑战、再打同一个接口，只会拦得更久
FINAL_REASONS = frozenset({"tls_blocked", "no_challenge_script"})
FINAL_HTTP_STATUS = frozenset({400, 401, 403, 404, 405, 406, 410, 422, 429})
# 接口没收下这次会话（挑战没过），和请求体格式无关：原样再试一次就够
CHALLENGE_HTTP_STATUS = frozenset({202, 412, 521})


def _selftest_failure_is_final(st: dict) -> bool:
    """非瞬时/无意义的失败：重试或换请求体格式都不太可能成功，直接返回省得白等。"""
    if st.get("dataCode") and not st.get("ok"):
        return True  # 数据或文件层的确定性失败
    if st.get("blocked") or _tls_policy_error(str(st.get("detail")) + " " + str(st.get("log"))):
        return True
    if st.get("structured"):
        return st.get("reason") in FINAL_REASONS or st.get("httpStatus") in FINAL_HTTP_STATUS
    # 旧项目没有结构化状态，只能看日志字样
    text = "\n".join(str(st.get(k) or "") for k in ("detail", "log"))
    if re.search(r"接口状态码：\s*(?:%s)\b" % "|".join(map(str, sorted(FINAL_HTTP_STATUS))), text):
        return True
    return "页面上没有找到" in text and ("r='m'" in text or 'r="m"' in text or "外链脚本" in text)


def selftest(project_dir: Path, on_output=None, *, temp_parent: Path | None = None, body_kind: str = "") -> dict:
    """生成后自检：从指定起始页开始，在临时输出目录中最多核对两页。body_kind 是这次换用的请求体格式。
    绝不在正式「响应数据」目录里读写/删除任何文件，也不改项目的设置：取消和超时会直接结束进程，来不及还原。"""
    with selftest_workspace(temp_parent) as tmp_root:
        return _selftest_in_dir(project_dir, tmp_root, on_output, body_kind)


@dataclass
class Trial:
    """试跑一次的情况。新旧两种项目跑法不同，都统一成这样再判断结果。"""
    start: int = 1
    end: int = 1
    code: int = 0                 # 脚本的退出码
    report: dict | None = None    # 运行代码给的状态；旧项目没有，只能看日志
    failure: dict | None = None   # 运行代码核对数据时发现的问题
    has_progress: bool = True     # 结果里有逐页进度；很早以前的项目没有
    via_form: bool = False
    paged: bool = False           # 认出了页码或游标字段
    dedupe_key: str = ""
    formats: tuple = ()
    body_template: object = None


@contextlib.contextmanager
def _project_modules(code_dir: Path):
    """让项目里的脚本能互相导入；离开时清掉，不影响同一进程里接着自检的别的项目。"""
    def forget():
        for name in [n for n in sys.modules if n == "common" or n.split(".")[0] == LIBRARY]:
            del sys.modules[name]

    path = list(sys.path)
    forget()
    sys.path.insert(0, str(code_dir))
    importlib.invalidate_caches()
    try:
        yield
    finally:
        sys.path[:] = path
        forget()


def _run_library(code_dir: Path, out_dir: Path, state: dict, trial: Trial, body_kind: str) -> None:
    """运行库的项目：直接调用它的自检入口。"""
    collect = importlib.import_module(f"{LIBRARY}.runtime.collect")
    config = collect.Config.load(code_dir)
    config.body_kind = body_kind or config.body_kind
    trial.via_form = config.via_form()
    state.update(structured=True, facts={"viaForm": trial.via_form, "method": str(config.http_method).upper(),
                                         "bodyKind": config.body_kind})
    try:
        collector, trial.code = collect.selftest(config, out_dir)
    except Exception as exc:
        state.update(reason=exc.code if type(exc).__name__ == "CollectError" else error_code(exc))
        raise
    rules = config.paging_rules()
    trial.report, trial.failure = collector.report, collector.report.get("dataFailure")
    trial.start, trial.end = config.start_page, config.end_page
    trial.paged = bool(rules.get("page") or rules.get("cursor"))
    trial.dedupe_key, trial.formats, trial.body_template = config.dedupe_key, tuple(config.output_formats), config.body_template


def _run_script(script: Path, out_dir: Path, state: dict, trial: Trial, body_kind: str) -> None:
    """早先生成的项目：设置是脚本里的全局变量，改好再调用它的 main()。"""
    # 脚本可能是同一秒内重写的同长度文件，先移除可能过期的字节码，避免跑到上一版
    for source in (script, script.with_name("common.py")):
        with contextlib.suppress(OSError):
            Path(importlib.util.cache_from_source(str(source))).unlink(missing_ok=True)
    spec = importlib.util.spec_from_file_location("_selftest_collector", str(script))
    mod = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(mod)
        for part in (mod, sys.modules.get("common")) if body_kind else ():   # 两个脚本各读了一份
            if hasattr(part, "BODY_KIND"):
                part.BODY_KIND = body_kind
        # 新一些的项目运行时可能从第一页识别出分页；单页、已到末页时由脚本提前结束。
        trial.has_progress = hasattr(mod, "SELFTEST_MODE")
        paging = getattr(mod, "PAGING", None) or {}
        trial.via_form = bool(paging.get("viaForm") and paging.get("action"))
        trial.paged = bool(paging.get("page") or paging.get("cursor"))
        state["facts"] = {"viaForm": trial.via_form, "method": str(getattr(mod, "HTTP_METHOD", "") or "").upper(),
                          "bodyKind": str(getattr(mod, "BODY_KIND", "") or "")}
        start = int(mod.START_PAGE)
        last = int(getattr(mod, "END_PAGE", 0) or 0)
        limit = int(getattr(mod, "MAX_PAGES", 0) or 0)
        end = start + int((trial.has_progress or trial.via_form) and limit != 1)
        trial.start, trial.end = start, min(end, last) if last else end
        mod.SELFTEST_MODE, mod.RESUME, mod.END_PAGE = True, False, trial.end
        mod.OUTPUT_DIR = out_dir
        for name, filename in (("OUTPUT_FILE", "result.json"), ("OUTPUT_JSONL", "result.jsonl"),
                               ("CSV_FILE", "result.csv"), ("SQLITE_FILE", "result.db")):
            setattr(mod, name, out_dir / filename)
        trial.code = mod.main()
    except Exception as exc:
        if hasattr(mod, "RUN_REPORT"):
            state.update(_report_state(mod.RUN_REPORT), reason=mod.error_code(exc) if hasattr(mod, "error_code") else "")
        raise
    trial.report, trial.failure = getattr(mod, "RUN_REPORT", None), getattr(mod, "DATA_FAILURE", None)
    trial.dedupe_key = getattr(mod, "DEDUPE_KEY", "") or ""
    trial.formats = tuple(getattr(mod, "OUTPUT_FORMATS", ()) or ())
    trial.body_template = getattr(mod, "BODY_TEMPLATE", None)


def _selftest_in_dir(project_dir: Path, tmp_root: Path, on_output, body_kind: str) -> dict:
    code_dir = Path(project_dir) / "运行代码"
    script = code_dir / SCRIPT_NAME
    if not script.is_file():
        return {"ok": False, "how": "fail", "detail": f"没有 {SCRIPT_NAME}", "log": ""}
    blocked = _project_safety_error(code_dir)
    if blocked:
        return {"ok": False, "how": "fail", "detail": blocked, "log": "", "blocked": True}
    out_dir = tmp_root / "响应数据"
    out_dir.mkdir(parents=True, exist_ok=True)
    log = io.StringIO()
    writer = _TeeWriter(log, on_output)
    state, trial = {}, Trial()   # state：运行代码给的状态和项目事实，跟结果一起返回
    try:
        with (_project_modules(code_dir), contextlib.redirect_stdout(writer), contextlib.redirect_stderr(writer)):
            if uses_library(code_dir):
                _run_library(code_dir, out_dir, state, trial, body_kind)
            else:
                _run_script(script, out_dir, state, trial, body_kind)
    except Exception:
        return {"ok": False, "how": "fail", "detail": traceback.format_exc(limit=3), "log": log.getvalue(), **state}
    if trial.report is not None:
        state.update(_report_state(trial.report))
    return {**_judge(trial, out_dir, log.getvalue(), state), "log": log.getvalue(), **state}


def _judge(trial: Trial, out_dir: Path, log: str, state: dict) -> dict:
    """试跑正常结束后，核对退出码和它保存的内容。"""
    failure = output_failure(log, trial.code) if trial.report is None else report_failure(trial.report, trial.code)
    if failure:
        return failure
    if trial.code == 7:
        found = trial.failure or {}
        return {"ok": False, "how": "fail", "dataCode": found.get("dataCode", "invalid_progress"),
                "detail": found.get("detail", "数据核对未通过。")}
    if trial.code != 0:
        tail = [line.strip().rstrip("。；") for line in log.splitlines() if line.strip() and not line.startswith("===")][-3:]
        detail = "；".join(tail) or f"退出码 {trial.code}"
        # 旧项目不给状态，只能看日志里有没有提到验证码
        if state.get("captcha") or not state.get("structured") and any(
                k in log for k in ("验证码", "请刷新后重试", '"status":40001', '"status":10001', "验证码已失效")):
            detail += "（接口返回业务校验错误，可能需要图形验证码或有效会话，不是生成器参数问题）"
        return {"ok": False, "how": "fail", "detail": detail}
    saved = out_dir / "result.json"
    if saved.exists():
        res = inspect_saved_result(saved, expected_range=(trial.start, trial.end), require_progress=trial.has_progress,
                                   key_path=trial.dedupe_key, formats=trial.formats)
        if (res.get("ok") and not trial.has_progress and trial.via_form and trial.end > trial.start
                and all((out_dir / f"page-{n}.html").is_file() for n in (trial.start, trial.end))):
            pair = inspect_raw_pages(out_dir, trial.start, trial.end, legacy_pair=True)
            if not pair["ok"]:
                return pair
            res["detail"] += "，已核对两页 HTML 不同"
    else:
        # 仅在脚本正常退出且没有主结果时启用原始页兜底。显式空列表或坏 JSON 不能被掩盖。
        res = inspect_raw_pages(out_dir, trial.start, trial.end if trial.via_form or trial.paged else trial.start,
                                body=trial.body_template, form=trial.via_form)
    if res.get("ok") and not res.get("maxPages"):
        if trial.report is None:
            match = re.search(r"(?m)^最大页数：\s*(\d{1,12})\s*$", log)
            pages = int(match[1]) if match else 0
        else:
            pages = int(trial.report.get("maxPages") or 0)
        if pages and pages >= (res.get("endPage") or trial.start):
            res["maxPages"] = pages
    return res


def _report_state(report: dict) -> dict:
    """运行代码的状态里，决定要不要重试、给什么提示的那几项。"""
    state = {"structured": True}
    for key in ("reason", "httpStatus", "captcha", "refused"):
        if report.get(key):
            state[key] = report[key]
    return state


def selftest_with_variants(project_dir: Path, on_output=None, cancel_event=None, *, temp_parent: Path | None = None) -> dict:
    """自检；第 1 页失败时按情况换请求体格式再试。试的时候不改项目文件，试通了才把 bodyKind 写进 config.json。"""
    cfg_path = Path(project_dir) / "运行代码" / "config.json"

    def is_cancelled() -> bool:
        return bool(cancel_event is not None and cancel_event.is_set())

    def cancelled_result(base=None) -> dict:
        res = dict(base or {})
        res.update({"ok": False, "how": "fail", "detail": "已取消自检", "tried": []})
        return res

    def run_once(body_kind: str = "") -> dict:
        return selftest(project_dir, on_output=on_output, temp_parent=temp_parent, body_kind=body_kind)

    def read_config() -> dict:
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        except Exception:
            return {}
        return cfg if isinstance(cfg, dict) else {}

    if is_cancelled():
        return cancelled_result()
    first = run_once()
    if first.get("ok"):
        return first
    if is_cancelled():
        return cancelled_result(first)
    if _selftest_failure_is_final(first):
        first["tried"] = []
        return first
    paging = {**(_read_site(cfg_path.parent) or {}), **read_config()}.get("paging")
    via_form = bool((first.get("facts") or {}).get("viaForm")
                    or isinstance(paging, dict) and paging.get("viaForm") and paging.get("action"))
    if via_form:
        first["tried"] = []
        return first
    # 偶发失败（挑战轮抖动/限速）先原样再试一次
    if is_cancelled():
        return cancelled_result(first)
    retry = run_once()
    if retry.get("ok"):
        return retry
    first = retry
    if is_cancelled():
        return cancelled_result(first)
    if _selftest_failure_is_final(first):
        first["tried"] = []
        return first
    facts = first.get("facts") or {}
    # GET 接口的参数在地址里，换 BODY_KIND 没意义；很早以前生成的项目没有 config.json，没地方改
    if facts.get("method") == "GET" or not cfg_path.is_file() or first.get("httpStatus") in CHALLENGE_HTTP_STATUS:
        first["tried"] = []
        return first
    current = read_config().get("bodyKind") or facts.get("bodyKind") or "json"

    def set_kind(kind: str) -> None:
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        if not isinstance(cfg, dict):
            raise ValueError("config.json 根不是对象")
        cfg["bodyKind"] = kind
        _write_text_atomic(cfg_path, json.dumps(cfg, ensure_ascii=False, indent=2))

    tried = []
    for kind in ("json", "form", "multipart"):
        if kind == current:
            continue
        if is_cancelled():
            return cancelled_result(first)
        res = run_once(kind)
        tried.append({"kind": kind, "ok": bool(res.get("ok")), "detail": res.get("detail", "")})
        if res.get("ok"):
            try:
                set_kind(kind)
            except (OSError, ValueError) as exc:
                return {**res, "ok": False, "how": "fail", "tried": tried,
                        "detail": f"请求体格式换成 {kind} 能通过，但写不进 config.json：{exc}。请把它的 bodyKind 改成 {kind} 再自检。"}
            return {**res, "changed": kind, "tried": tried}
        if _selftest_failure_is_final(res):
            break
    first["tried"] = tried
    return first


SELFTEST_TIPS = {
    "auth": ("自检失败：接口需要登录态（401/跳登录）。请确认导出时已登录并让插件导出请求头值（round.secret.json 的 "
             f"clickedRequestHeaders），或手填到 运行代码/{CREDENTIALS_NAME} 的 extraHeaders"
             "（如 \"Authorization\": \"Bearer ...\"）后重试。"),
    "captcha": "自检失败：接口要求图形验证码或业务校验。看日志里的验证码提示，可稍后重试，或在 运行代码/config.json 里写 captcha 覆盖。",
    "waf": "自检失败：被 WAF/限流拦截（403/429）。稍等一会儿再生成，或把 运行代码/config.json 里的 pageDelay / pageDelayMax 调大后重试。",
    "refused": ("自检失败：网站防火墙的「精准访问控制」拦下了这个接口，不是验证码没过，也不是生成的参数有问题。"
                "建议先停半小时以上再重新生成。想确认是不是这条网络暂时被限制了，用浏览器打开同一个页面搜一次，"
                "浏览器也搜不出数据就是。"),
    "no_challenge_script": ("自检失败：挑战页/页面没找到 r='m' 保护脚本。看日志里的 HTTP 状态：400/空页面常见于被限流、"
                            "challengeUrl/pageUrl 不对；稍后重试或检查 运行代码/site.json 的 challengeUrl / pageUrl（要改就写进 config.json）。"),
    "challenge_page": "自检失败：挑战/加载页面没返回 200 完整页面。检查 运行代码/site.json 的 challengeUrl / pageUrl（要改就写进 config.json），或稍后重试。",
    "http_400": "自检失败：接口返回 HTTP 400（参数/表单字段或 token 可能过期，也可能站点限流）。看日志里的接口返回；可重新导出最新一轮再生成。",
    "xhr_not_captured": ("自检失败：页面脚本没改写/没捕获到目标 XHR。确认 运行代码/site.json 的 apiUrl / apiMatch 与页面请求一致"
                         "（要改就写进 config.json），或重新导出并点开要采集的接口。"),
    "network": "自检失败：网络连接超时/SSLError。检查网络或代理后重试。",
}


def _tip_reason(st: dict, text: str) -> str:
    """失败归到哪一类提示。先看运行代码给的状态，再看日志和返回内容里的字样。"""
    status, reason = st.get("httpStatus"), st.get("reason")
    if status == 401:
        return "auth"
    if st.get("captcha"):
        return "captcha"
    if status in (403, 429):
        return "refused" if st.get("refused") else "waf"
    if reason in ("network", "tls"):
        return "network"
    if reason in SELFTEST_TIPS:
        return reason
    if status == 400:
        return "http_400"
    old = not st.get("structured")   # 旧项目只有日志，状态码也只能从字样认
    if any(k in text for k in ("sso.", "登录状态", "未登录", "Unauthorized")) or "authorization" in text.lower() \
            or old and "401" in text:
        return "auth"
    # 这两样只给旧项目按字样认：新项目的日志里，过了的验证码、后来放行的限流也会提到，要看上面的状态
    if old and "验证码" in text:
        return "captcha"
    if old and any(k in text for k in ("创宇盾", "WAF", "限流", "Too Many Requests", "访问被拦截", "403", "429")):
        return "waf"
    if "页面上没有找到" in text and ("r='m'" in text or 'r="m"' in text or "外链脚本" in text):
        return "no_challenge_script"
    if "带 P 请求仍返回" in text or "返回的不是带保护脚本的完整页面" in text:
        return "challenge_page"
    if old and ("接口状态码： 400" in text or "接口状态码：400" in text):
        return "http_400"
    if "拿签名后的请求失败" in text or "没有捕获到接口 XHR" in text:
        return "xhr_not_captured"
    if any(k in text for k in ("超时", "Timeout", "SSLError", "ConnectionError")):
        return "network"
    return ""


def selftest_failure_tip(st: dict) -> str:
    """自检失败后给可操作的下一步提示（界面最后一行）。"""
    if st.get("blocked"):
        return str(st.get("detail") or "项目安全检查未通过。")
    if st.get("dataCode"):
        return data_failure_tip(st["dataCode"])
    text = "\n".join(str(st.get(k) or "") for k in ("detail", "log"))
    if _tls_policy_error(text):
        return "自检失败：TLS 安全校验未通过。请检查证书链或联系服务方更新 TLS 配置。"
    return SELFTEST_TIPS.get(_tip_reason(st, text)) or (
        f"自检失败：看操作日志最后几行；按提示检查 运行代码/site.json 的 challengeUrl / apiUrl 和 {CREDENTIALS_NAME}，或重新导出后再生成。")
