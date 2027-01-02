"""把分析结果写成生成前的预判说明。"""
from __future__ import annotations

import re

from .files import CREDENTIALS_NAME
from .paging import _captured_search


# 插件导出格式版本（round.json 的 reproContract）。约定见 docs/插件对接需求.md
SUPPORTED_CONTRACT = 5


def preflight_lines(info: dict) -> list[str]:
    """根据导出件的离线分析结果给出生成前预判（只读导出件，不发网络请求）。"""
    out = []
    if (info.get("contract") or 0) > SUPPORTED_CONTRACT:
        out.append(f"预判：导出件版本是 {info['contract']}，比生成器支持的 {SUPPORTED_CONTRACT} 新，"
                   "新增的内容可能认不出；请更新生成器。")
    if info.get("formCipher"):
        fc = info.get("formCipher") or {}
        if fc.get("page"):
            out.append(f"预判：表单加密接口（{fc.get('dataField')}/{fc.get('keyField')}），已找到页面加解密脚本，"
                       f"采集时用页面 {fc.get('page', {}).get('encryptFn', 'encryptData')}/{fc.get('page', {}).get('decryptFn', 'decryptData')} 加解密请求和响应。")
        else:
            out.append(f"预判：检测到表单加密接口（{fc.get('dataField')}/{fc.get('keyField')}），"
                       "生成时会联网获取页面业务脚本与 SM2/SM4 加解密脚本，还原明文请求模板。")
    if not info.get("apiUrl"):
        out.append("预判：没认出业务接口（导出时要在插件里点开要采集的接口再导出），生成会失败。")
        return out
    if info.get("hasJiasule"):
        if info.get("hasRuishu", True):
            out.append("预判：检测到加速乐外层（X-Via-JSL / __jsluid_*）；生成的采集器遇到 521 会自动过加速乐 JS 挑战，再走瑞数。")
        else:
            out.append("预判：检测到加速乐（X-Via-JSL / __jsluid_*），没发现瑞数标志；按纯加速乐站点生成，过 521 后直接请求接口。")
    elif not info.get("hasRuishu", True):
        out.append("预判：没检测到瑞数挑战标志，也没有加速乐痕迹；按普通会话生成（不加载挑战脚本）。")
    method = (info.get("httpMethod") or "POST").upper()
    wrapped = bool(info.get("wrappedXhr"))
    tpl = info.get("bodyTemplate")
    fields = list(tpl.keys()) if isinstance(tpl, dict) else []
    paging = info.get("paging") or {}
    page_path = paging.get("page")
    size_path = paging.get("size")
    if wrapped:
        kinds = []
        if info.get("wrappedRequest"):
            kinds.append("请求体")
        if info.get("wrappedResponse"):
            kinds.append("响应体")
        kind_txt = "+".join(kinds) or "请求/响应"
        if fields:
            shown = "、".join(str(x) for x in fields[:6]) + ("…" if len(fields) > 6 else "")
            out.append(f"预判：识别到瑞数 XHR 加密（{kind_txt}信封串）；已从页面 JS 反推请求模板 "
                       f"{len(fields)} 个字段（{shown}），将走 iv8 XHR 往返加解密。")
        else:
            out.append(f"预判：识别到瑞数 XHR 加密（{kind_txt}信封串），但没从页面 JS 找到请求结构；"
                       "需要在 运行代码/config.json 里填 bodyTemplate，自检可能不通过。")
    else:
        if fields:
            shown = "、".join(str(x) for x in fields[:8]) + ("…" if len(fields) > 8 else "")
            out.append(f"预判：请求模板已识别（{len(fields)} 个字段：{shown}）。")
        elif info.get("bodyFields"):
            shown = "、".join(str(x) for x in (info.get("bodyFields") or [])[:8])
            out.append(f"预判：没识别出请求体模板（接口字段：{shown}），可能需要在 运行代码/config.json 里填 bodyTemplate。")
        if method == "GET" and not fields and not info.get("htmlSpec"):
            out.append("预判：GET 接口没有可用参数模板，可能需要重新导出带 query 的样例。")
        if info.get("paramsFrom") == "js" and fields:
            shown = "、".join(str(x) for x in fields[:8]) + ("…" if len(fields) > 8 else "")
            out.append(f"预判：接口参数在抓包里被加密，已从页面脚本还原请求参数（{shown}）。")
    if paging.get("mode") == "record_range":
        _rr = paging.get("recordRange") or {}
        desc = (f"预判：响应是 XML 记录集（record 里是 HTML 列表），翻页走 URL 参数 "
                f"{_rr.get('start')}/{_rr.get('end')}/{_rr.get('per')}，每页 {paging.get('perPage')} 条")
        if paging.get("totalRecord"):
            desc += f"，共 {paging.get('totalRecord')} 条 / {paging.get('totalPages') or '?'} 页"
        out.append(desc + "。")
    elif paging.get("viaForm"):
        act = paging.get("action") or ""
        p1 = paging.get("pageAction") or ""
        if p1 and p1.rstrip("/") != act.rstrip("/"):
            out.append(f"预判：识别到表单翻页（第 1 页提交 {p1}，翻页走 {act}），自检最多核对 2 页。")
        else:
            out.append(f"预判：识别到表单翻页（{act}），自检最多核对 2 页。" if act else "预判：识别到表单翻页，自检最多核对 2 页。")
    elif page_path:
        def _path_txt(p):
            return ".".join(str(x) for x in p) if isinstance(p, (list, tuple)) else str(p)
        desc = f"预判：分页字段 {_path_txt(page_path)}"
        if size_path:
            desc += f" / {_path_txt(size_path)}"
        sz = _template_page_size(info) or 0
        if sz:
            desc += f"，每页 {sz} 条"
        if paging.get("mode") == "offset":
            desc += "（offset 偏移模式）"
        elif paging.get("zeroBased"):
            desc += "（页码从 0 开始）"
        out.append(desc + "。")
    elif paging.get("cursor"):
        def _path_txt2(p):
            return ".".join(str(x) for x in p) if isinstance(p, (list, tuple)) else str(p)
        out.append(f"预判：识别到游标翻页（请求字段 {_path_txt2(paging.get('cursor'))}），采集时把响应里的下一页游标填回该字段。")
    else:
        if info.get("htmlSpec"):
            if (info.get("htmlPages") or 0) or info.get("htmlTotal"):
                out.append("预判：分页在页面链接里（没有接口分页字段），采集时按页面上的首页/下一页链接翻页（导出时停在中间页会先回到第 1 页）。")
            else:
                out.append("预判：没识别出接口分页字段（paging.page 为空）；静态 HTML 列表页会按页面上的首页/下一页链接翻页（停在中间页会先回到第 1 页），找不到链接时只抓导出时那一页。")
        else:
            out.append("预判：没识别出分页字段（paging.page 为空），可能只能抓到第 1 页，需要在 运行代码/config.json 里填 bodyTemplate / paging。")
    if len(info.get("rowLists") or []) > 1:
        chosen = "、".join(f"{path}（{count} 条）" for mine, path, count in info["rowLists"] if mine)
        others = "、".join(f"{path}（{count} 条）" for mine, path, count in info["rowLists"] if not mine)
        how = "" if info.get("rowsPath") else "样例认不准，采集时再按第 1 页最长的列表定；"
        out.append(f"预判：响应里有 {len(info['rowLists'])} 个列表，记录取 {chosen}，不取 {others}；{how}"
                   "不对就在 运行代码/config.json 里写 rowsPath（照这里的写法，如 data.list）。")
    if info.get("imageSpec"):
        spec = info.get("imageSpec") or {}
        item_field = str(spec.get("itemField") or "ID")
        item_disp = "ID" if item_field.lower() == "id" else item_field
        txt = "预判：响应是图片型数据（每页返回名单图片"
        if spec.get("itemsPath"):
            txt += f"，并带 {info.get('imageItemCount') or spec.get('itemCount') or 0} 个 {item_disp}"
        txt += "）；采集时会下载图片到 响应数据/images/，并在 result.json 记录图片路径、URL"
        if spec.get("itemsPath"):
            txt += f" 和每页 {item_disp} 记录"
        out.append(txt + "。")
        total = info.get("imageTotal") or 0
        if total:
            sz = _template_page_size(info) or 0
            if sz:
                out.append(f"预判：响应里识别到总条数 {total}（每页 {sz} 条 → 最大页数 {(int(total) + sz - 1) // sz}）。")
            else:
                out.append(f"预判：响应里识别到总条数 {total}。")
    if info.get("apiFrom") == "observed_get":
        out.append(f"预判：没有点开的接口，按导出件里观察到的页面请求认出数据接口（GET {info.get('apiPath', '')}）。")
    if info.get("htmlSpec"):
        spec = info.get("htmlSpec") or {}
        names = ["title", "url"] + [k for k in ("date", "source", "category", "summary")
                                    if spec.get("label" if k == "category" else k)]
        if (info.get("paging") or {}).get("mode") == "record_range":
            out.append("预判：XML 记录集 record 内的 HTML 列表已识别（每条提取 " + "、".join(names) + "），解析结果写入 result.json。")
        else:
            out.append("预判：响应是 HTML 列表页，已识别列表结构（每条提取 " + "、".join(names) + "），解析结果写入 result.json。")
        if info.get("htmlTotal"):
            try:
                total = int(info["htmlTotal"])
                sz = _template_page_size(info) or 0
                if sz:
                    out.append(f"预判：页面里识别到总条数 {total}（每页 {sz} 条 → 最大页数 {(total + sz - 1) // sz}）。")
                else:
                    out.append(f"预判：页面里识别到总条数 {total}。")
            except Exception:
                pass
        try:
            _html_pages = int(info.get("htmlPages") or 0)
        except Exception:
            _html_pages = 0
        if _html_pages:
            out.append(f"预判：页面分页控件显示最大页数 {_html_pages}。")
    term = _captured_search(info)[0]
    if term:
        field = ".".join(str(x) for x in info["paging"]["search"])
        out.append(f"预判：导出时搜的是「{term}」（请求字段 {field}）；换词改 config.json 的 search，清空表示不带关键词。")
    if info.get("linkTemplate"):
        out.append(f"预判：记录里没有链接字段，按页面脚本的拼法补 url：{info['linkTemplate']}"
                   "（config.json 的 linkTemplate，可改或清空）。")
    if info.get("extraHeaders"):
        _eh_names = "、".join(list((info.get("extraHeaders") or {}).keys())[:8])
        out.append(f"预判：已从导出件读取 {len(info['extraHeaders'])} 个请求头值（{_eh_names}），采集时会带上。")
    if info.get("missingAuthHeaders"):
        _miss = "、".join((info.get("missingAuthHeaders") or [])[:6])
        out.append(f"预判：接口请求头里有登录/鉴权字段（{_miss}），但导出件没有它们的值；采集会缺少登录态（401/跳登录）。"
                   f"可让插件导出请求头值（round.secret.json 的 clickedRequestHeaders），或手填到生成项目的 运行代码/{CREDENTIALS_NAME}。")
    if info.get("exportSigners"):
        _names = "、".join(str(f["name"]) for s in info["exportSigners"] for f in s["fields"])
        out.append(f"预判：导出件带签名函数（{_names}），自带的 {info.get('signerTests')} 组对照全部算对，采集时每次现算。")
        if info.get("signerUnsure"):
            out.append("预判：插件对这个签名函数有保留：" + "；".join(info["signerUnsure"][:4]) + "。")
    if info.get("signerProblems"):
        out.append(f"预判：导出件带的签名函数没通过核对（{info['signerProblems'][0]}），没有使用。")
    if info.get("otherSigners") and not info.get("exportSigners") and not info.get("signerProblems"):
        out.append("预判：导出件里的签名函数是别的接口的（" + "、".join(info["otherSigners"][:3])
                   + "），没有用在要采集的接口上。")
    if info.get("exportDecrypts"):
        out.append("预判：导出件带解密函数，自带对照全部解对，响应会先解密再解析。")
    if info.get("decryptProblems"):
        out.append(f"预判：导出件带的解密函数没通过核对（{info['decryptProblems'][0]}），没有使用。")
    if info.get("signMode") and not info.get("signCoveredByExport"):
        if info.get("signerFound"):
            out.append("预判：接口要页面签名（getSign/jsonMD5ToStr），采集器会自动调用页面函数算签名。")
        elif not info.get("staleSignHeaders"):
            out.append("预判：接口要 sign 请求头，但导出件里认不出算法、也没有它的值，接口很可能请求失败。"
                       "可在 运行代码/config.json 的 sign 段补 js 或 algo。")
    if info.get("pairPaging"):
        _pp = info["pairPaging"]
        _field = ".".join(str(x) for x in _pp["path"])
        _seen = "、".join("没带" if v is None else str(v) for v in _pp["values"])
        out.append(f"预判：对比两条样例确认分页字段是 {_field}（两次请求分别是 {_seen}）。")
    if info.get("staleSignHeaders"):
        _names = "、".join(info["staleSignHeaders"][:6])
        _what = ("这些请求头每次请求都在变" if set(info["staleSignHeaders"]) <= set(info.get("changedHeaders") or [])
                 else "接口带签名类请求头")
        out.append(f"预判：{_what}（{_names}），导出件里认不出算法，采集时只能带导出那一刻的旧值，"
                   "服务器要是核对时效或请求内容（比如翻到别的页），请求会失败。"
                   "导出前在插件面板里点开这些字段、认出算法就能带出；也可以在 运行代码/config.json 的 sign 段补 js 或 algo。")
        _computed = [str(f["name"]) for s in info.get("exportSigners") or [] for f in s["fields"]
                     if f["at"] == "header"]
        if _computed:
            out.append(f"预判：{'、'.join(_computed)} 由签名函数现算，{_names} 还是旧值，两边可能对不上；"
                       "服务器要是核对它们是否配套，请求会直接失败。")
    _bs = info.get("bodySign")
    if isinstance(_bs, dict) and _bs.get("fn"):
        out.append(f"预判：请求体里有签名字段（{'、'.join(_bs.get('fields') or [])}），"
                   f"采集时会调用页面函数 {_bs.get('fn')} 为每次请求重新计算签名/时间戳。")
    if info.get("captcha"):
        out.append("预判：识别到图形验证码接口，采集时会尝试多算法识别投票校验。")
    if not info.get("hasSamples"):
        out.append("预判：没有 observedSamples 请求/响应样例，模板和分页主要靠页面/表单推断，可能不准。")
    evidence = info.get("evidence") or {}
    if evidence:
        line = "预判：判断依据 —— " + "；".join(f"{k}：{v}" for k, v in evidence.items()) + "。"
        if any("推测" in v for v in evidence.values()):
            line += ("带“推测”的和网页对不上时：生成后把 运行代码/site.json 里的 bodyTemplate / paging 整项复制到 config.json 再改"
                     "（config.json 优先，重新生成也保留）；"
                     "接口不对要在插件里点开正确的请求重新导出。")
        out.append(line)
    return out


def _template_page_size(info: dict) -> int:
    """样例请求体里的每页条数（paging.size 路径或顶层 limit/pageSize/size）；拿不到返回 0。"""
    tpl = info.get("bodyTemplate") or {}
    path = (info.get("paging") or {}).get("size")

    def dig(obj, keys):
        cur = obj
        for k in keys or []:
            if isinstance(cur, dict):
                if k not in cur:
                    return None
                cur = cur[k]
            elif isinstance(cur, list) and isinstance(k, int) and 0 <= k < len(cur):
                cur = cur[k]
            else:
                return None
        return cur

    def _num(x):
        if isinstance(x, bool):
            return None
        if isinstance(x, int):
            return x
        if isinstance(x, str) and re.fullmatch(r"\d+", x.strip()):
            return int(x.strip())
        return None

    v = _num(dig(tpl, path)) if path else None
    if v and v > 0:
        return v
    # 2026-12-19：翻页表单（如 query_form 的 pageModel.pageSize）里的每页条数
    form_fields = (info.get("paging") or {}).get("formFields") or {}
    v = _num(dig(form_fields, path)) if path else None
    if v and v > 0:
        return v
    for k in ("limit", "pageSize", "size"):
        v = _num(tpl.get(k))
        if v and v > 0:
            return v
    v = _num(info.get("pageSize"))
    if v and v > 0:
        return v
    return 0
