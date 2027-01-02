"""写和改生成出来的项目。"""
from __future__ import annotations

import json
import re
import shutil
import sys
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from collector_analysis.analyze import analyze_round
from collector_analysis.files import CREDENTIALS_NAME
from collector_analysis.paging import _captured_search
from collector_analysis.preflight import _template_page_size, preflight_lines
from collector_analysis.security import (
    _detect_form_cipher, _ENCRYPTED_FORM_MESSAGE, _fetch_form_cipher_assets, UnsupportedFormError,
)
from collector_data.components import LIBRARY, library_files, library_version
from collector_data.runtime.config import ANALYSIS_NAME
from collector_data.settings import local_options, overridden_site_keys, SCHEMA_VERSION, SITE_KEYS
from project_files import _encoded, write_text_atomic as _write_text_atomic, ProjectError, SettingsSnapshot
from templates import COLLECT_SCRIPT, RUN_CMD_EXE_T, RUN_CMD_T

SCRIPT_NAME = "翻页获取数据.py"


def _read_source(path: Path) -> str:
    """项目里的脚本源码；没有或读不了返回空串。"""
    try:
        return path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError):
        return ""


def uses_library(code_dir: Path) -> bool:
    """项目现在跑的是不是整包的运行库。只看有没有那个目录不够：之后又用旧版生成器生成过的，目录会留着。"""
    return f"from {LIBRARY}." in _read_source(Path(code_dir) / SCRIPT_NAME)


def _project_safety_error(code_dir: Path) -> str:
    """只读检查旧版生成模板；在导入、自检和启动代码之前调用。"""
    try:
        for name in ('config.json', 'site.json'):
            SettingsSnapshot.load(Path(code_dir) / name)
    except ProjectError as exc:
        return str(exc)
    if uses_library(code_dir):
        return ""
    common = Path(code_dir) / "common.py"
    try:
        source = common.read_bytes()
    except FileNotFoundError:
        return ""  # 单文件项目没有公共模块
    except OSError:
        return "无法读取项目的 common.py，已停止运行。请检查文件权限。"
    # _CompatSSLAdapter 是 2026-12-22 之前的旧模板名；新模板用 _LegacyServerConnectAdapter
    # （严格校验证书 + 只允许旧服务器初始握手）。不安全的证书关闭标志仍然拦截。
    if (b"_CompatSSLAdapter" in source or b"_CIPHER_STATE" in source or b"CERT_NONE" in source
            or b"check_hostname = False" in source or re.search(rb"verify\s*=\s*False", source)):
        return "该项目使用旧版 TLS 或远程脚本模板，已停止运行。请使用更新后的生成器重新生成。"
    return ""


def set_project_pages(project_dir: Path, start_page: int | None, end_page: int, *, site_pages: int = 0) -> bool:
    """同步起始页/结束页到项目的 config.json，起始页给 None 就不动它；已经一样的不写。写入失败返回 False。
    结束页为 0（自动）时，site_pages 是网站现在的页数：安全上限放到它的两倍，以后变多也不会被截断。
    早先生成的项目页码还写在 翻页获取数据.py 里，要一起改。"""
    code_dir = Path(project_dir) / "运行代码"
    p = code_dir / SCRIPT_NAME
    values_in_script = not _uses_site_json(code_dir)
    try:
        settings = SettingsSnapshot.load(code_dir / 'config.json')
        changes = {}
        updates = {'endPage': int(end_page)}
        if start_page is not None:
            updates['startPage'] = int(start_page)
        _start = int(updates.get('startPage', settings.values.get('startPage') or 1))
        _end = int(end_page)
        _needed = _end - _start + 1 if _end else 2 * (site_pages - _start + 1)
        try:
            _old_max = int(settings.values.get('maxPages') or 200)
        except (TypeError, ValueError):
            _old_max = 0
        if _needed > 0 and _old_max < _needed:
            updates['maxPages'] = _needed
        if values_in_script and p.is_file():
            t = p.read_text(encoding="utf-8")
            t2 = t
            if start_page is not None:
                t2 = re.sub(r"(?m)^START_PAGE = .*$", f"START_PAGE = {int(start_page)}", t2, count=1)
            t2 = re.sub(r"(?m)^END_PAGE = .*$",
                        f"END_PAGE = {int(end_page)}  # 0 = 自动抓完全部页；默认填最大页数，可手改",
                        t2, count=1)
            if 'maxPages' in updates:
                t2 = re.sub(r"(?m)^MAX_PAGES = .*$",
                            f"MAX_PAGES = {int(updates['maxPages'])}  # 自动模式安全上限（防止接口异常时无限翻页）",
                            t2, count=1)
            if t2 != t:
                changes[p] = t2
        if not changes and all(settings.values.get(key) == value for key, value in updates.items()):
            return True
        save_config = settings.original is not None or not values_in_script
        settings.save(updates if save_config else None, changes, writer=_write_text_atomic)
        return True
    except (ProjectError, OSError, TypeError, ValueError):
        return False


REPLACED_NAME = "替换下来的设置.json"   # 重新生成时从 config.json 里换掉的旧值，留着好找回


def _read_site(code_dir: Path) -> dict | None:
    """项目里已有的 site.json。没有返回 None（早先生成的项目）；读不懂返回空字典。"""
    path = code_dir / "site.json"
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _site_host(values: dict) -> str:
    return urlsplit(urljoin(str(values.get("pageUrl") or ""), str(values.get("apiUrl") or ""))).hostname or ""


def _uses_site_json(code_dir: Path) -> bool:
    """项目里现有的运行脚本是不是读 site.json 的版本（早先的脚本把站点值写死在里面）。
    只看有没有 site.json 不够：之后又用旧版生成器生成过的项目，会留着一份过时的 site.json。"""
    return uses_library(code_dir) or "_read_project_json(" in _read_source(Path(code_dir) / "common.py")


def _runtime_changes(code_dir: Path) -> tuple[dict, list]:
    """把运行代码换成生成器自带的这一份要改哪些文件。返回（要写的, 要删的）；内容一样的不写。"""
    library = code_dir / LIBRARY
    if library.is_symlink() or library.is_junction():
        raise ProjectError(f"{LIBRARY} 是链接，已停止写入。")
    wanted = {library / Path(name): text for name, text in library_files().items()}
    writes = {code_dir / SCRIPT_NAME: COLLECT_SCRIPT}
    for path, text in wanted.items():
        if not path.is_file() or path.read_bytes() != _encoded(text):
            writes[path] = text
    # 早先的两个脚本合在 common.py 里；运行库换过版本时，去掉这一版没有的模块
    stale = [path for path in [code_dir / "common.py", *library.rglob("*.py")] if path.is_file() and path not in wanted]
    return writes, stale


def _clear_bytecode(code_dir: Path) -> None:
    """同一秒内重写的同长度脚本，Python 可能仍用旧的字节码：改过运行代码后清掉。"""
    for cache in [code_dir / "__pycache__", *(code_dir / LIBRARY).rglob("__pycache__")]:
        shutil.rmtree(cache, ignore_errors=True)


def upgrade_runtime(project_dir: Path) -> tuple[str, str]:
    """只换运行代码；站点信息、设置、登录凭据和已抓的结果都不动。返回（原来的版本, 现在的版本）。"""
    code_dir = Path(project_dir) / "运行代码"
    if not (code_dir / SCRIPT_NAME).is_file():
        raise ProjectError(f"{project_dir} 不是生成的项目：没有 运行代码/{SCRIPT_NAME}。")
    if not _uses_site_json(code_dir):
        raise ProjectError("这个项目是早先的格式（站点信息写在脚本里），没法只换运行代码，请用导出件重新生成。")
    blocked = _project_safety_error(code_dir)
    if blocked:
        raise ProjectError(blocked)
    before = library_version(_read_source(code_dir / LIBRARY / "__init__.py")) if uses_library(code_dir) else ""
    writes, stale = _runtime_changes(code_dir)
    SettingsSnapshot.load(code_dir / "config.json").save(None, writes, remove=stale, writer=_write_text_atomic)
    _clear_bytecode(code_dir)
    return before or "单文件版", library_version()


def _plan_overrides(existing: dict, site: dict, upgrading: bool, site_changed: bool) -> tuple[list, list, list]:
    """重新生成时 config.json 里的站点项怎么办。返回（要删掉的项, 值被换掉的项, 给用户看的说明）。

    用户写在 config.json 里的站点项优先于 site.json，重新生成也保留。两种情况例外：
    upgrading —— 项目现在还是旧版脚本，那时这些项由生成器写在 config.json 里，照旧按这次的分析更新；
    site_changed —— 同一个输出目录换了站点，旧站的值不带过去。"""
    drop = []
    if upgrading or site_changed:
        # 请求体格式可能是上次自检切换过的：同一站点升级时，和这次分析不一样就留着
        drop = [k for k in SITE_KEYS
                if k in existing and not (k == "bodyKind" and not site_changed and existing[k] != site[k])]
    replaced = overridden_site_keys(site, {k: existing[k] for k in drop})
    if site_changed and existing.get("defaults"):
        replaced.append("defaults")
    notes = []
    if replaced:
        reason = "换了站点，config.json 里这几项没有带过来" if site_changed else "config.json 里这几项和这次分析的不一样，已按这次分析更新"
        notes.append(f"{reason}：{'、'.join(replaced)}。原值存在 运行代码/{REPLACED_NAME}，要沿用就把对应项写回 config.json。")
    kept = overridden_site_keys(site, {k: v for k, v in existing.items() if k not in drop})
    if kept:
        notes.append(f"config.json 里的 {'、'.join(kept)} 盖过了这次按导出件认出来的值（在 site.json）；不需要就从 config.json 删掉。")
    return drop, replaced, notes


def _read_credentials(path: Path) -> dict | None:
    """项目里已有的 登录凭据.json；没有返回 None。读不懂就报错，别把手改过的内容覆盖掉。"""
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        return {"site": str(data.get("site") or ""),
                "extraHeaders": dict(data.get("extraHeaders") or {}),
                "extraCookies": dict(data.get("extraCookies") or {})}
    except (OSError, ValueError, TypeError, AttributeError):
        raise ProjectError(f"{path.name} 读不懂（不是合法 JSON），请修好或删掉后再生成。") from None


def _split_credentials(info: dict, existing_cfg: dict, old: dict | None) -> tuple[dict, dict, dict]:
    """登录请求头和 Cookie 只进 登录凭据.json；config.json 里的同名两项留给用户手填。
    返回（凭据文件内容, config.extraHeaders, config.extraCookies）。"""
    site = _site_host(info)
    headers = dict(info.get("extraHeaders") or {})
    cookies = dict(info.get("extraCookies") or {})
    cfg_headers = dict(existing_cfg.get("extraHeaders") or {})
    cfg_cookies = dict(existing_cfg.get("extraCookies") or {})
    if old is None:
        # 旧版生成的项目把值写在 config.json 里：整体搬进凭据文件
        old = {"extraHeaders": cfg_headers, "extraCookies": cfg_cookies}
        cfg_headers, cfg_cookies = {}, {}
    elif old["site"] and old["site"] != site:
        old, cfg_headers, cfg_cookies = {}, {}, {}   # 同一个输出目录换了站点，旧站的登录信息不带过去
    credentials = {
        "说明": "导出时点开的请求带的请求头和 Cookie（含登录信息）。分享项目前删掉这个文件。",
        "site": site,
        "extraHeaders": headers or old.get("extraHeaders") or {},
        "extraCookies": cookies or old.get("extraCookies") or {},
    }
    fresh = {str(k).lower() for k in headers}
    return (credentials,
            {k: v for k, v in cfg_headers.items() if k.lower() not in fresh},
            {k: v for k, v in cfg_cookies.items() if k not in cookies})


def run_cmd_text() -> str:
    """一键运行.cmd：记下生成时用的解释器（打包版记 exe 本身），不写死某台机器的路径。"""
    exe = Path(sys.executable)
    if getattr(sys, "frozen", False):
        return RUN_CMD_EXE_T.substitute(APP=str(exe).replace("%", "%%"))
    if exe.name.lower() == "pythonw.exe":
        exe = exe.with_name("python.exe")   # 界面常用 pythonw 启动；批处理里要看得到输出
    return RUN_CMD_T.substitute(PYTHON=str(exe).replace("%", "%%"))


def generate(round_dir: Path, out_dir: Path, *, start_page=None, end_page=None, page_size=None, info=None) -> dict:
    """写出项目。start_page / end_page 是这次指定的页码，盖过项目里原来的；不给就沿用原来的，新项目是第 1 页到自动（0）。"""
    settings = SettingsSnapshot.load(Path(out_dir) / '运行代码' / 'config.json')
    info = info if info is not None else analyze_round(round_dir)
    _fc_raw = info.get("formCipher") if isinstance(info.get("formCipher"), dict) else None
    if _fc_raw is None and _detect_form_cipher(info.get("bodyKind"), info.get("bodyTemplate"), None):
        _fc_raw = _detect_form_cipher(info.get("bodyKind"), info.get("bodyTemplate"), None)
    if _fc_raw and not _fc_raw.get("page"):
        # 表单加密接口：生成时现场取页面业务脚本/加解密脚本，还原明文模板 + formCipher 配置
        _extra, _ccfg = _fetch_form_cipher_assets(Path(round_dir), info)
        if not _ccfg:
            raise UnsupportedFormError(_ENCRYPTED_FORM_MESSAGE)
        _info2 = analyze_round(Path(round_dir), extra_sources=_extra)
        _fc = dict(_info2.get("formCipher") or _fc_raw)
        _fc.update(_ccfg)
        _info2["formCipher"] = _fc
        info = _info2
    if page_size is None:
        page_size = _template_page_size(info) or 10
    out_dir = Path(out_dir)
    code_dir = out_dir / "运行代码"
    src_dir = out_dir / "源码文件"
    data_dir = out_dir / "响应数据"
    for d in (code_dir, src_dir, data_dir):
        d.mkdir(parents=True, exist_ok=True)

    defaults = info.get("defaults") or {}
    body_fields = info.get("bodyFields") or []
    if not info.get("apiUrl"):
        raise RuntimeError("认不出业务接口：导出的这一轮里没有看起来像翻页的请求。"
                           "在插件的请求列表里点开要采集的那个接口，再点「导出这一轮」，用新导出的目录生成。")

    chosen = {key: int(value) for key, value in (("startPage", start_page), ("endPage", end_page)) if value is not None}
    options = local_options({**settings.values, **chosen}, page_size=int(page_size))
    if options.get('endPage'):
        _need_pages = int(options['endPage']) - int(options['startPage']) + 1
        if _need_pages > int(options.get('maxPages') or 0):
            options['maxPages'] = _need_pages
    search_term, template = _captured_search(info)
    # 这两项是从导出件读出来的；记下写了什么，重新生成时用来判断用户有没有改过
    from_export = {"search": search_term, "linkTemplate": info.get("linkTemplate") or ""}
    site = json.loads(json.dumps({
        "schemaVersion": SCHEMA_VERSION,
        "userAgent": info["userAgent"], "challengeUrl": info["challengeUrl"], "pageUrl": info["pageUrl"],
        "apiUrl": info["apiUrl"], "apiMatch": info["apiMatch"], "httpMethod": info.get("httpMethod") or "POST",
        "oName": info["oName"], "pName": info["pName"], "enableName": info["enableName"],
        "hasRuishu": bool(info.get("hasRuishu", True)), "signMode": bool(info.get("signMode")),
        "wrappedXhr": bool(info.get("wrappedXhr")), "expectJson": bool(info.get("expectJson")),
        "formCipher": dict(info.get("formCipher") or {}),
        "signBodyFields": list(info.get("signBodyFields") or []),
        "bodyFields": body_fields, "bodyKind": info.get("bodyKind") or "json", "bodyTemplate": template,
        "jsonFields": info.get("jsonFields") or [], "paging": info.get("paging") or {},
        "rowsPath": info.get("rowsPath") or [],
        "captcha": info.get("captcha") or {}, "htmlSpec": info.get("htmlSpec") or {},
        "imageSpec": info.get("imageSpec") or {},
        "pageSize": _template_page_size(info) or 10, **from_export,
    }, ensure_ascii=False, allow_nan=False))

    # config.json 只放用户的设置
    sign_cfg = {
        "algo": "", "js": str(info.get("signJs") or ""), "secret": "", "header": "sign",
        "timeHeader": "timestamp", "pathHeader": "", "extraHeaders": {},
    }
    existing_cfg = settings.values
    credentials_path = code_dir / CREDENTIALS_NAME
    old_credentials = _read_credentials(credentials_path)
    credentials, cfg_headers, cfg_cookies = _split_credentials(info, existing_cfg, old_credentials)
    # 凭据文件每次生成都重写；分享项目时删掉了它，再看 site.json
    previous_host = (old_credentials or {}).get("site") or _site_host(_read_site(code_dir) or {})
    site_changed = bool(previous_host) and previous_host != _site_host(site)
    upgrading = settings.original is not None and not _uses_site_json(code_dir)
    drop, replaced, notes = _plan_overrides(existing_cfg, site, upgrading, site_changed)
    config = {
        **options,
        "pageDelay": 0.5, "pageDelayMax": 5.0,
        "wafRetryWaits": [8, 16, 30], "pageDelaySteps": [0.5, 1.0, 2.0, 4.0, 5.0],
        **from_export, "fromExport": from_export, "defaults": defaults,
        "totalPath": "", "totalPagesPath": "", "pageField": "", "pageZeroBased": None,
        "requestTimeout": 30, "proxy": "",
        "extraHeaders": cfg_headers,
        "extraCookies": cfg_cookies,
        "sign": sign_cfg,
    }
    if settings.original is not None:
        # 重新生成：站点信息在 site.json 里按新导出更新；用户运行参数保留（界面可通过结束页同步再改）
        for _pk in ("pageDelay", "pageDelayMax",
                    "wafRetryWaits", "pageDelaySteps", "totalPath", "totalPagesPath",
                    "pageField", "pageZeroBased",
                    "requestTimeout", "proxy"):
            if _pk in existing_cfg:
                config[_pk] = existing_cfg[_pk]
        if not site_changed and isinstance(existing_cfg.get("defaults"), dict):
            config["defaults"] = {**defaults, **existing_cfg["defaults"]}
        _last = existing_cfg.get("fromExport") if isinstance(existing_cfg.get("fromExport"), dict) else {}
        _kept = ["linkTemplate"]
        _paging = (None if "paging" in drop else existing_cfg.get("paging")) or site["paging"]
        if _paging.get("search") and not _paging.get("viaForm"):
            _kept.append("search")  # 代不进请求的词不沿用，否则采集一启动就停
        for _pk in _kept:  # 用户改过的才保留，没改过就跟着新导出走
            if _pk in existing_cfg and existing_cfg[_pk] != _last.get(_pk, ""):
                config[_pk] = existing_cfg[_pk]
        if isinstance(existing_cfg.get("sign"), dict):
            _es = existing_cfg["sign"]
            if info.get("exportSigners") and _es.get("js") and _es.get("js") == info.get("heuristicSignJs"):
                _es = {**_es, "js": ""}  # 上一版按页面猜的签名函数，让位给核对过的
            for _sk2 in ("header", "timeHeader", "pathHeader", "extraHeaders"):
                if _sk2 in _es:
                    config["sign"][_sk2] = _es[_sk2]
            if any(str(_es.get(_sk3) or "").strip() for _sk3 in ("algo", "js", "secret")):
                for _sk3 in ("algo", "js", "secret"):
                    if _sk3 in _es:
                        config["sign"][_sk3] = _es[_sk3]
    # 运行代码每个项目都一样，整包复制；站点信息全部在 site.json
    runtime_files, stale = _runtime_changes(code_dir)
    project_files = {
        **runtime_files,
        code_dir / 'site.json': json.dumps(site, ensure_ascii=False, indent=2),
        code_dir / '一键运行.cmd': run_cmd_text(),
        credentials_path: json.dumps(credentials, ensure_ascii=False, indent=2),
    }
    if replaced:
        project_files[code_dir / REPLACED_NAME] = json.dumps({k: existing_cfg[k] for k in replaced},
                                                             ensure_ascii=False, indent=2)
    analysis_path = code_dir / ANALYSIS_NAME
    signers, decrypts = info.get("exportSigners") or [], info.get("exportDecrypts") or []
    if signers or decrypts:
        project_files[analysis_path] = json.dumps({"signers": signers, "decrypts": decrypts},
                                                  ensure_ascii=False, indent=2)
    else:
        stale.append(analysis_path)   # 按这次的导出件来，别用上一份的函数
    settings.save(config, project_files, drop=drop, remove=stale, writer=_write_text_atomic)
    _clear_bytecode(code_dir)

    # 源码文件：把导出件里两段 HTML 和脚本复制过去（给人看）
    for name in info["files"]:
        if name in ("412.html", "200.html", "412返回的HTML.html", "seed.html") or re.match(r"^\d{3}_.*\.m?js$", name, re.I) or name in ("挑战JS.js", "challenge.js"):
            (src_dir / name).write_bytes((Path(round_dir) / name).read_bytes())
    missing = [x for x in ("apiPath", "bodyFields") if not info.get(x)]
    if info.get("hasRuishu", True) and not info.get("pName"):
        missing.append("pName")
    return {"outDir": str(out_dir), "info": info,
            "collect": str(code_dir / SCRIPT_NAME),
            "missing": missing, "notes": notes}


def prepare_project(round_dir: Path, out_dir: Path, start_page: int, end_page: int, emit) -> dict:
    """分析导出件、逐行交出预判、写项目。返回界面要显示的几项（--prepare 子进程经 JSON 传回）。"""
    info = analyze_round(round_dir)
    for line in preflight_lines(info):
        emit(line)
    r = generate(round_dir, out_dir, start_page=start_page, end_page=end_page, info=info)
    return {"outDir": r["outDir"], "method": r["info"]["httpMethod"], "apiUrl": r["info"]["apiUrl"],
            "missing": r["missing"], "notes": r.get("notes") or []}
