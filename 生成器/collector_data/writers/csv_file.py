"""CSV 投影规则供保存和离线核对共用，按字段首次出现的顺序确定表头。"""
import csv
import html
import io
import json
import re

from .atomic import append_bytes, staged_file


_OUTPUT_TAG = re.compile(r'</?[A-Za-z][A-Za-z0-9:_-]*(?:\s[^<>]*)?/?>')


def clean_cell(value, clean_html=True):
    if clean_html and isinstance(value, str) and _OUTPUT_TAG.search(value):
        return ' '.join(html.unescape(_OUTPUT_TAG.sub(' ', value)).split())
    return value


def flatten_row(row, prefix='', clean_html=True):
    if not isinstance(row, dict):
        return {prefix or 'value': clean_cell(row, clean_html)}
    flat = {}
    for name, value in row.items():
        part = str(name).replace('\\', '\\\\').replace('.', '\\.')
        if not part.strip():
            raise ValueError('CSV 列名为空')
        key = prefix + '.' + part if prefix else part
        if isinstance(value, dict):
            flat.update(flatten_row(value, key, clean_html))
        else:
            if isinstance(value, list):
                value = json.dumps(value, ensure_ascii=False, allow_nan=False)
            flat[key] = clean_cell(value, clean_html)
    return flat


def parent_columns(names):
    """被展开成子列的字段名。列名按没转义的点分层；字段名自带的点写成 \\.，截出来的前缀不会和真列名重合。"""
    return {name[:i] for name in names for i, char in enumerate(name) if char == '.'}


def save_csv(path, rows, *, clean_html=True, columns=None, new_rows=None, before_replace=None):
    if new_rows is not None and columns:
        changes = [flatten_row(r, clean_html=clean_html) for r in new_rows]
        known = set(columns)
        # 表头里已按子列展开的字段，这条是空值：不算新列
        folded = parent_columns(columns) - known
        for row in changes:
            for name in [n for n in row if n in folded and row[n] in (None, '')]:
                del row[name]
        if all(row.keys() <= known for row in changes):
            block = io.StringIO(newline='')
            csv.DictWriter(block, fieldnames=columns).writerows(changes)
            append_bytes(path, [block.getvalue().encode('utf-8')])
            return
    flat = [flatten_row(r, clean_html=clean_html) for r in rows]
    names = list(dict.fromkeys(key for row in flat for key in row))
    # 同一字段有的记录是对象、有的是 null：只留展开出的子列，不另开一个整列全空的列
    spare = {n for n in parent_columns(names).intersection(names) if all(r.get(n) in (None, '') for r in flat)}
    if spare:
        names = [n for n in names if n not in spare]
        flat = [{k: v for k, v in r.items() if k not in spare} for r in flat]
    if not names and rows:
        raise ValueError('没有可展示的 CSV 列')
    names = names or ['title']
    with staged_file(path, before_replace=before_replace) as tmp:
        with tmp.open('w', encoding='utf-8-sig', newline='') as stream:
            writer = csv.DictWriter(stream, fieldnames=names)
            writer.writeheader()
            writer.writerows(flat)
    if columns is not None:
        columns[:] = names
