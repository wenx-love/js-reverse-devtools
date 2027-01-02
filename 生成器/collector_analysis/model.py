"""分析各步之间传的数据。每一步读什么、产出什么，看这里和那一步的参数。

顺序和衔接在 analyze.py 的 analyze_round；分页字典原样写进 site.json，所以仍是 dict，键列在 Paging 里。
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict


@dataclass
class Export:
    """读进来的一轮导出件。"""
    round_dir: Path
    meta: dict      # round.json
    secret: dict    # round.secret.json；没有或读不出时为空

    @property
    def url(self) -> str:
        return self.meta.get("url") or ""


@dataclass
class Interface:
    """要采集哪个接口。"""
    path: str
    method: str
    host: str
    match: str
    origin: str           # 凭什么认的：clicked / observed_json / observed / post / known / observed_get / page_url / form；认不出为空
    fields: list          # 请求记录里的字段名（保护脚本加的已去掉）
    chosen: dict | None   # 认定的那条请求记录
    clicked: dict | None  # 导出时点开的那条
    form: dict | None     # 拿页面表单当接口时的那个表单
    observed: list        # 全部请求记录，本站的排前面
    added: set            # 保护脚本给每个请求现加的参数名
    page_url: str         # 打开哪个页面过挑战


@dataclass
class Samples:
    """接口的样例请求。"""
    sample: dict | None   # 拿来做模板的那条；导出件带解密函数时响应是解开的
    pair: dict | None     # 同一接口的第二条，对比出分页字段和每次在变的请求头
    all: list


@dataclass
class ExportedAnalysis:
    """导出件自带的分析结果。"""
    signers: list           # 这个接口的签名函数（还没核对）
    other_signers: list     # 别的接口的，预判里提一下
    decrypts: list          # 这个接口的解密函数，核对通过的
    decrypt_problems: list


@dataclass
class RequestTemplate:
    """请求怎么发。后面几步认出分页、签名时会换掉 template 和 fields。"""
    content_type: str
    body_kind: str          # json / form / multipart
    template: object        # 请求参数模板（dict / list），认不出为 None
    fields: list
    params_from: str        # "js"：模板是从页面脚本推出来的
    form_cipher: dict | None
    request_wrapped: bool   # 请求体、响应体是保护脚本的加密串
    response_wrapped: bool
    response: object        # 样例响应解析出的 JSON

    @property
    def wrapped_xhr(self) -> bool:
        return bool(self.request_wrapped or self.response_wrapped)


class Paging(TypedDict, total=False):
    """怎么翻页。采集脚本按这些键翻。前五个总在，其余认出对应翻法时才有。"""
    page: list | None       # 页码 / 偏移字段在请求里的路径
    size: list | None       # 每页条数字段的路径
    search: list | None     # 搜索词字段的路径
    mode: str | None        # index 页码 / offset 偏移 / cursor 游标 / record_range 记录区间
    zeroBased: bool | None  # 页码从 0 起
    offsetBase: int         # 偏移从 1 起
    cursor: list            # 游标字段的路径
    # 页面表单翻页
    viaForm: bool
    action: str
    method: str
    formFields: dict
    pageAction: str         # 第 1 页的提交另有接口时
    pageFields: list
    pageMethod: str
    searchHint: str
    # 页码在地址路径里
    urlPathTemplate: str
    # XML 记录区间
    recordRange: dict
    perPage: int
    groupSize: int
    totalRecord: int
    totalPages: int


@dataclass
class PagingCandidates:
    """请求模板里名字拿不准的字段，别处都找不到分页时才用。"""
    ambiguous: list   # [(路径, 样例值)]：index / idx
    fuzzy: list       # [(路径, 样例值, 名字)]：名字里带 page
    cursor: list      # [(路径, 名字)]：游标、翻页 token


@dataclass
class TemplatePaging:
    """从请求模板和两条样例里认出的分页。"""
    template: object          # 两条样例对比出分页字段时，模板里会补上它
    paging: Paging
    json_fields: list         # 嵌着 JSON 字符串、发送前要拼回字符串的字段路径
    pair_paging: dict | None  # 两条样例对比出的字段和两次的值
    candidates: PagingCandidates


@dataclass
class Finished:
    """分页定下来之后从模板和响应里补出来的东西。"""
    template: object
    fields: list
    body_sign: dict | None    # 按页面脚本猜的请求体签名
    image_spec: dict | None   # 图片型响应
    image_total: int
    image_item_count: int
    page_size: int            # 从响应推出来的每页条数，0 = 没推出


@dataclass
class HtmlList:
    """接口返回网页时的列表结构。"""
    spec: dict | None
    total: int | None
    pages: int
    page_size: int | None     # 记录区间翻页时页面配置里的每页条数


@dataclass
class Signing:
    """签名和请求头。"""
    api_query: str            # 接口地址上要带的固定参数
    body_sign: dict | None    # 有核对过的签名函数时不再用猜的
    template: object
    extra_headers: dict
    changed_headers: set      # 两条样例里值在变的请求头
    stale_headers: list       # 认不出算法、只能带旧值的签名头
    missing_headers: list     # 点开的请求带了、导出件里没有值的鉴权头
    export_signers: list      # 核对通过的签名函数
    signed_fields: list
    signer_problems: list
    heuristic_js: str         # 按页面猜的签名脚本，核对过的函数顶替它时仍记下
