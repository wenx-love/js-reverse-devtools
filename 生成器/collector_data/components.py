"""生成项目带的运行库：collector_data 里的这几部分原样复制过去，包名换成 collector_lib。

只读这里列出的文件，不扫描目录：打包时漏了哪个会直接报错，不会生成出缺模块的项目。
"""
from functools import lru_cache
import hashlib
from importlib.resources import files

from .runtime import VERSION

LIBRARY = 'collector_lib'
MODULES = {
    '': ('settings', 'export_analysis'),
    'html_engine': ('__init__', 'dom', 'records', 'page_info', 'infer'),
    'writers': ('__init__', 'atomic', 'history', 'json_file', 'jsonl_file', 'csv_file', 'sqlite_file', 'outputs',
                'progress', 'store'),
    'runtime': ('__init__', 'errors', 'config', 'browser', 'jiasule', 'network', 'signing', 'xhr', 'form_cipher',
                'challenge', 'paging', 'picking', 'fetch', 'captcha', 'responses', 'images', 'results', 'collect'),
}

_INIT = '''"""采集运行库：过挑战、签名、翻页、解析、写结果。由生成器整包写入，每个项目内容都一样，不用改。

要改什么都改上一级的 config.json。升级运行库：用新版生成器执行 --upgrade <项目目录>，站点信息和设置不动。
"""
VERSION = "{version}"
'''


@lru_cache(maxsize=1)
def library_files():
    """{相对路径: 源码}，第一项是包的 __init__.py。"""
    sources = {}
    for folder, names in MODULES.items():
        base = files('collector_data')
        for name in names:
            path = f'{folder}/{name}.py' if folder else f'{name}.py'
            try:
                sources[path] = base.joinpath(*path.split('/')).read_text(encoding='utf-8-sig')
            except OSError:
                raise RuntimeError(f'缺少运行库文件 collector_data/{path}，请检查安装文件。') from None
    digest = hashlib.sha256('\0'.join(f'{path}\0{text}' for path, text in sources.items()).encode('utf-8'))
    return {'__init__.py': _INIT.format(version=f'{VERSION}-{digest.hexdigest()[:8]}'), **sources}


def library_version(init_source=None):
    """运行库的版本；不给源码时是生成器自带的这一份。认不出返回空串。"""
    source = library_files()['__init__.py'] if init_source is None else init_source
    _, _, rest = source.partition('VERSION = "')
    return rest.partition('"')[0]
