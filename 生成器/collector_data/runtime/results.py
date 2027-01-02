"""结果文件：主进度 result.json 每页整份原子更新，再按设置更新 JSONL / CSV / SQLite；以及续采要核对的配置指纹。"""
import hashlib
import json
import re
import urllib.parse

from ..writers.history import keep_previous
from ..writers.sqlite_file import column_value
from ..writers.store import ResultStore
from .config import split_path
from .paging import build_body, dig


def fingerprint(config):
    """实际生效的请求、翻页、去重、列表结构的指纹：和上次不一样就不能接着抓。

    拿第 4 页的请求体算：会被覆盖的初始页码不影响指纹。时间戳每次都变，不算。"""
    try:
        body = build_body(config, 4, config.page_size, cursor="__CURSOR__")
    except (KeyError, IndexError, TypeError, ValueError):
        body = config.body_template
    if isinstance(body, dict):
        body = {k: v for k, v in body.items() if k != "timestamp"}
    source = {"version": 2, "apiUrl": config.api_url, "method": config.http_method, "bodyKind": config.body_kind,
              "body": body, "jsonFields": config.json_fields, "paging": config.paging_rules(),
              # 导出时的词从请求模板挪到了 search，实际请求没变（body 里照样带着），指纹也不变
              "search": "" if config.search == config.export_search else config.search,
              "pageSize": config.page_size, "htmlSpec": config.html_spec, "imageSpec": config.image_spec,
              "defaults": config.defaults, "dedupeKey": config.dedupe_key}
    if config.link_template:
        source["linkTemplate"] = config.link_template
    if config.rows_path_by_user:   # 换了记录列表，旧结果里的记录就不是同一种东西
        source["rowsPath"] = config.rows_path
    text = json.dumps(source, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]


def fill_links(rows, template):
    """接口记录里没有链接字段时，按页面脚本的拼法（config.json 的 linkTemplate）补 url。"""
    names = re.findall(r"\{([A-Za-z_$][\w$]*)\}", template or "")
    for row in rows:
        if not names or column_value(row, "url"):   # 接口自己给了链接就用它的
            continue
        values = [row.get(name) for name in names]
        if any(type(v) not in (str, int) or str(v) == "" for v in values):
            continue
        link = template
        for name, value in zip(names, values):
            link = link.replace("{" + name + "}", urllib.parse.quote(str(value), safe="/:._-~!$'()*,;=@%+"))
        row["url"] = link


def dedupe_key(row, path):
    """一条记录按 dedupeKey 取出的去重键；没设、取不到时返回 None。"""
    value = dig(row, path) if path and isinstance(row, dict) else None
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    return "k", json.dumps(value, ensure_ascii=False, sort_keys=True) if isinstance(value, (dict, list)) else str(value)


def list_row_key(row):
    """网页列表里一条记录的去重键：地址 + 标题；没有地址时用标题、日期、摘要。"""
    url, title = str(row.get("url") or ""), str(row.get("title") or "")
    return ("html", url, title) if url else ("html", "", title, str(row.get("date") or ""), str(row.get("summary") or ""))


class ResultFiles:
    """一次采集写的结果。"""

    def __init__(self, config):
        self.config = config
        self.fingerprint = fingerprint(config)
        self._store = ResultStore()

    @property
    def blocked(self):
        """被占用、没权限而没写成的格式，放开后再写就行。"""
        return self._store.blocked

    def rebuild(self, rows, only=None):
        """派生文件按主结果整份重建（给了 only 就只重建这几个格式），返回写失败的说明。"""
        config = self.config
        return self._store.export(config.export_paths, rows, config.output_formats, config.clean_html,
                                  selected=only, reset=only is None)

    def retry(self, rows):
        """再写一次还没写成的派生文件，写好了的不动。返回仍然失败的说明。"""
        config = self.config
        return self._store.export(config.export_paths, rows, config.output_formats, config.clean_html, new_rows=[])

    def note_blocked(self):
        """把没写成的格式记进 result.json 的 pendingExports，返回记了没有。"""
        return self._store.note_blocked(self.config.result_file)

    def keep_previous(self):
        """把上次的几个结果文件复制到 历史结果/，返回那个目录。"""
        return keep_previous(self.config.result_file, self.config.export_paths.values())

    def save(self, rows, total, last_page, progress=None, *, new_rows=None, reset=False, next_cursor=None,
             next_page_url=None, page_url=None, rows_path=None):
        """先提交主结果，再更新派生文件（只追加 new_rows，或整份重建）。返回写失败的说明。"""
        config = self.config
        metadata = {"totalCount": total, "startPage": config.start_page, "endPage": int(last_page),
                    "pageSize": config.page_size, "search": config.search, "completed": False, "nextCursor": next_cursor}
        if progress is not None:
            metadata.update(progress.metadata())
        metadata.update({name: value for name, value in (("nextPageUrl", next_page_url), ("pageUrl", page_url),
                                                         ("rowsPath", rows_path or None)) if value is not None})
        metadata["configHash"] = self.fingerprint
        state, errors = self._store.commit(config.result_file, config.export_paths, rows, metadata, config.output_formats,
                                           config.clean_html, new_rows=new_rows, reset=reset)
        if progress is not None and progress.status == "range_complete":
            print("提示：仅核对所选范围，不能据此确认全量条数。")
        elif state == "different":
            print(f"提醒：已保存 {len(rows)} 条，声明总数为 {total}。仅选择部分页时条数可能不同，请核对范围。")
        elif state == "equal":
            print("已保存行数与声明总数相同，仅核对数量，未核验逐条完整性。")
        elif state == "unknown":
            print("未获得有效总数，无法核对全量条数。")
        return errors
