"""SQLite：记录的每个字段一列（展开方式同 result.csv），原始记录完整放在 data。"""
from contextlib import closing
import json
import re
import sqlite3
import time

from .atomic import check_database_idle, file_stamp, staged_file
from .csv_file import clean_cell, flatten_row


# 常用列按这个顺序认键名（不区分大小写）：各站点接口叫法不一样，如 messageTitle、noticeTime、releasetime。
# 日期只认发布/创建类，不拿开始、截止、更新时间充数。整列都取不到值的常用列不建
_COLUMN_KEYS = {
    'title': (r'title', r'.*(?<!sub)(?<!short)title'),
    'url': (r'url', r'(?!.*(?:pic|img|image|icon|logo|video|live|thumb|banner)).*(?:url|link|href)'),
    'date': (r'date',
             r'(?:publish|pub|release|notice|issue|message|news|post|doc)_?(?:publish_?|rel_?|pub_?)?(?:date|time)',
             r'(?:create|add|write)_?(?:date|time)'),
}
# SQLite 一张表最多 2000 列；拿编号当键名的记录会超出，多出来的字段只留在 data 里
_MAX_DB_COLUMNS = 1000


def column_value(obj, column):
    """记录里可以放进常用列 column（title/url/date）的值，没有返回空串。"""
    for rank, pattern in enumerate(_COLUMN_KEYS[column]):
        for key, value in obj.items():
            if type(value) not in (str, int, float) or not re.fullmatch(pattern, str(key), re.I):
                continue
            text = str(value).strip()
            if not text:
                continue
            # link/xxxUrl 这类名字也可能是开关或编号，只收像地址的字符串
            if column == 'url' and rank and not (type(value) is str and any(c in text for c in '/.?')):
                continue
            # 秒或毫秒时间戳换成日期时间，原值仍在 data 里
            if column == 'date' and re.fullmatch(r'\d{10}(?:\d{3})?', text):
                return time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(int(text[:10])))
            return str(value)
    return ''


def _record_cells(row, clean_html):
    """一条记录除 id、data 以外的列：取得到值的常用列在前，后面是记录自己的字段。"""
    obj = row if isinstance(row, dict) else {}
    named = {k: v for k, v in obj.items() if str(k).strip()} if isinstance(row, dict) else row
    try:
        flat = flatten_row(named, clean_html=clean_html)
    except ValueError:  # 嵌套对象里有空字段名，当不了列名
        flat = {}
    fields, taken = {}, {'id', 'data'}
    for key, value in flat.items():
        name = key
        while name.lower() in taken:  # SQLite 列名不分大小写
            name += '_2'
        taken.add(name.lower())
        fields[name] = None if value is None else str(value)
    common = {}
    for column in _COLUMN_KEYS:
        own = next((name for name in fields if name.lower() == column), None)
        value = column_value(obj, column)
        if value:
            common[column] = clean_cell(value, clean_html)
        elif own is not None:
            common[column] = fields[own]
        if own is not None:
            del fields[own]
    return {**common, **fields}


def sqlite_payloads(rows, clean_html=True):
    """逐条给出 (列名到值, 原始记录 JSON)。"""
    for row in rows:
        data = json.dumps(row, ensure_ascii=False, allow_nan=False)
        yield _record_cells(row, clean_html), data


def _quote(name):
    return '"' + name.replace('"', '""') + '"'


def _create_table(db, table, names):
    db.execute(f'CREATE TABLE {table} (id INTEGER PRIMARY KEY AUTOINCREMENT, '
               + ''.join(f'{_quote(name)} TEXT, ' for name in names) + 'data TEXT NOT NULL)')


def _fill_database(path, rows, clean_html, *, create):
    records = [({k.lower(): (k, v) for k, v in cells.items()}, data)
               for cells, data in sqlite_payloads(rows, clean_html)]
    found, filled = {}, set()
    for cells, _ in records:
        for key, (name, value) in cells.items():
            found.setdefault(key, name)  # 列顺序跟记录里的字段顺序走
            if value not in (None, ''):
                filled.add(key)
    rank = {column: i for i, column in enumerate(_COLUMN_KEYS)}
    with closing(sqlite3.connect(path, timeout=1)) as db:
        db.execute('PRAGMA trusted_schema=OFF')
        with db:
            db.execute('BEGIN IMMEDIATE')  # 建表、补列、插入一起提交或一起撤销
            old = [] if create else [c[1] for c in db.execute('PRAGMA table_info(records)')
                                     if c[1] not in ('id', 'data')]
            columns = {name.lower(): name for name in old}
            # 整列都没值的字段不建列，原值在 data 里
            added = [(key, name) for key, name in found.items() if key in filled and key not in columns]
            added = added[:max(0, _MAX_DB_COLUMNS - len(columns))]
            columns.update(added)
            keys = sorted(columns, key=lambda key: rank.get(key, len(rank)))  # 常用列在前
            names = [columns[key] for key in keys]
            if create:
                _create_table(db, 'records', names)
            elif added:  # 后面页才有值的字段：整表换一次，data 仍放最后
                _create_table(db, 'records_new', names)
                kept = ', '.join(['id', *map(_quote, old), 'data'])
                db.execute(f'INSERT INTO records_new ({kept}) SELECT {kept} FROM records')
                db.execute('DROP TABLE records')
                db.execute('ALTER TABLE records_new RENAME TO records')
            targets = ', '.join([*map(_quote, names), 'data'])
            db.executemany(f'INSERT INTO records({targets}) VALUES ({", ".join("?" * (len(keys) + 1))})',
                           ((*(cells.get(key, (None, None))[1] for key in keys), data) for cells, data in records))


def save_sqlite(path, rows, *, clean_html=True, append=False, before_replace=None):
    if append:
        if file_stamp(path) is None:
            raise FileNotFoundError
        check_database_idle(path)
        _fill_database(path, rows, clean_html, create=False)
        return
    with staged_file(path, database=True, before_replace=before_replace) as tmp:
        _fill_database(tmp, rows, clean_html, create=True)
