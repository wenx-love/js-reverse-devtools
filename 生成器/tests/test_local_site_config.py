"""运行脚本每个项目都一样：站点信息在 site.json，用户设置在 config.json（优先）。合成分析结果，不联网。"""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'tests'))
from load_project import load_collector
from collector_data.runtime.errors import CollectError
from collector_data.runtime.paging import build_body
from collector_data.settings import SITE_KEYS

ENTRY = '翻页获取数据.py'
REPLACED = '替换下来的设置.json'


def site_info(host='a.invalid', *, page='page', size=15, kind='a', **extra):
    return dict(files=[], userAgent='UA', apiUrl=f'https://{host}/api/list', apiMatch='/api/list',
                apiPath='/api/list', challengeUrl=f'https://{host}/', pageUrl=f'https://{host}/list.html',
                oName='', pName='', enableName='', hasRuishu=False, bodyFields=[page, 'size', 'type'],
                bodyTemplate={page: 1, 'size': size, 'type': kind},
                paging={'page': [page], 'size': ['size'], 'search': None, 'mode': 'index', 'zeroBased': False},
                **extra)


class SiteConfigTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='local-site-')
        self.addCleanup(temp.cleanup)
        self.tmp = Path(temp.name)
        for owner, attr in [(socket, 'getaddrinfo'), (socket.socket, 'connect')]:
            guard = patch.object(owner, attr, side_effect=AssertionError('禁止联网'))
            guard.start()
            self.addCleanup(guard.stop)
        import 生成采集器 as generator
        self.g = generator

    def generate(self, info, name='proj'):
        out = self.tmp / name
        return out, self.g.generate(self.tmp, out, info=info)

    def read(self, out, name):
        return json.loads((out / '运行代码' / name).read_text('utf-8'))

    def write(self, out, name, values):
        (out / '运行代码' / name).write_text(json.dumps(values, ensure_ascii=False), 'utf-8')

    def edit(self, out, **changes):
        self.write(out, 'config.json', {**self.read(out, 'config.json'), **changes})

    def scripts(self, out):
        code = out / '运行代码'
        return {path.relative_to(code).as_posix(): path.read_bytes() for path in code.rglob('*.py')}

    def load(self, out):
        """项目实际生效的设置。"""
        with redirect_stdout(io.StringIO()):
            return load_collector(out).config

    def body(self, out, page=2):
        return build_body(self.load(out), page, 15)

    def assert_stops(self, out, word):
        with self.assertRaises(CollectError) as caught:
            self.load(out)
        self.assertEqual(caught.exception.code, 'bad_settings')
        self.assertIn(word, str(caught.exception))

    def test_scripts_are_identical_and_values_come_from_data_files(self):
        first, _ = self.generate(site_info(), 'a')
        second, _ = self.generate(site_info('b.invalid', page='pageNo', size=30), 'b')
        self.assertEqual(self.scripts(first), self.scripts(second))
        self.assertFalse(set(SITE_KEYS) & set(self.read(first, 'config.json')))
        one, two = self.load(first), self.load(second)
        self.assertEqual((one.api_url, one.page_size, one.paging['page']), ('https://a.invalid/api/list', 15, ['page']))
        self.assertEqual((two.api_url, two.page_size, two.paging['page']), ('https://b.invalid/api/list', 30, ['pageNo']))

    def test_hand_edits_take_effect_and_survive_regeneration(self):
        out, result = self.generate(site_info())
        self.assertEqual(result['notes'], [])
        self.edit(out, endPage=3, defaults={'extra': 'x'}, bodyTemplate={'page': 1, 'size': 15, 'type': 'mine'})
        body = self.body(out)
        self.assertEqual((self.load(out).end_page, body['page'], body['type'], body['extra']), (3, 2, 'mine', 'x'))

        _, result = self.generate(site_info(kind='b'))
        self.assertIn('bodyTemplate', ''.join(result['notes']))
        self.assertEqual(self.read(out, 'site.json')['bodyTemplate']['type'], 'b')
        body = self.body(out)
        self.assertEqual((body['type'], body['extra']), ('mine', 'x'))

        config = self.read(out, 'config.json')
        del config['bodyTemplate']
        self.write(out, 'config.json', config)
        self.assertEqual(self.body(out)['type'], 'b')

    def test_other_site_does_not_inherit_overrides(self):
        out, _ = self.generate(site_info())
        mine = {'page': 1, 'size': 15, 'type': 'mine'}
        self.edit(out, bodyTemplate=mine, defaults={'extra': 'x'})
        _, result = self.generate(site_info('b.invalid', kind='b'))
        self.assertIn('换了站点', ''.join(result['notes']))
        config = self.read(out, 'config.json')
        self.assertEqual(('bodyTemplate' in config, config['defaults']), (False, {}))
        self.assertEqual(self.read(out, REPLACED), {'bodyTemplate': mine, 'defaults': {'extra': 'x'}})
        self.assertEqual(self.load(out).body_template['type'], 'b')

    def make_old_project(self, name, *, keep_site=False, **changes):
        """旧版生成器生成的项目：脚本自带站点值，生成器还把站点项写在 config.json 里。"""
        out, _ = self.generate(site_info(), name)
        site = self.read(out, 'site.json')
        old = {k: site[k] for k in ('bodyKind', 'bodyTemplate', 'jsonFields', 'paging', 'captcha',
                                    'htmlSpec', 'imageSpec')}
        self.edit(out, **old)
        self.edit(out, **changes)
        (out / '运行代码' / 'common.py').write_text('BODY_KIND = "json"\n', 'utf-8')
        (out / '运行代码' / ENTRY).write_text('from common import BODY_KIND\nSTART_PAGE = 1\nEND_PAGE = 0\nMAX_PAGES = 200\n', 'utf-8')
        if not keep_site:
            (out / '运行代码' / 'site.json').unlink()
        return out

    def test_regenerating_an_old_project_replaces_its_scripts(self):
        out = self.make_old_project('scripts')
        library = out / '运行代码' / 'collector_lib'
        (library / 'runtime' / 'gone.py').write_text('x = 1\n', 'utf-8')   # 上一版运行库里有、这一版没有的模块
        self.generate(site_info(), 'scripts')
        fresh, _ = self.generate(site_info(), 'fresh')
        self.assertEqual(self.scripts(out), self.scripts(fresh))

    def test_upgrading_an_unedited_old_project_is_silent(self):
        out = self.make_old_project('same')
        _, result = self.generate(site_info(), 'same')
        self.assertEqual(result['notes'], [])
        self.assertFalse(set(SITE_KEYS) & set(self.read(out, 'config.json')))
        self.assertFalse((out / '运行代码' / REPLACED).exists())

    def test_upgrading_an_edited_old_project(self):
        mine = {'page': 1, 'size': 15, 'type': 'mine'}
        out = self.make_old_project('old', bodyTemplate=mine, bodyKind='form', endPage=4, pageDelay=2.5)
        _, result = self.generate(site_info(), 'old')
        notes = ''.join(result['notes'])
        self.assertIn('bodyTemplate', notes)
        self.assertEqual(self.read(out, REPLACED), {'bodyTemplate': mine})
        config = self.load(out)
        self.assertEqual((config.body_template['type'], config.body_kind, config.end_page, config.page_delay),
                         ('a', 'form', 4, 2.5))   # 请求体格式可能是自检切换过的，保留

    def test_values_written_by_an_old_generator_are_not_taken_for_edits(self):
        # 新版生成过之后又用旧版生成：site.json 还在，config.json 里的站点项是旧版写的
        out = self.make_old_project('mixed', keep_site=True)
        _, result = self.generate(site_info(kind='b'), 'mixed')
        self.assertFalse(set(SITE_KEYS) & set(self.read(out, 'config.json')))
        self.assertEqual(self.load(out).body_template['type'], 'b')
        self.assertIn('bodyTemplate', ''.join(result['notes']))

    def test_deleted_site_json_is_rebuilt_without_losing_overrides(self):
        out, _ = self.generate(site_info())
        self.edit(out, bodyTemplate={'page': 1, 'size': 15, 'type': 'mine'})
        (out / '运行代码' / 'site.json').unlink()
        self.generate(site_info())
        self.assertEqual(self.load(out).body_template['type'], 'mine')

    def test_page_sync_leaves_new_scripts_alone(self):
        out, _ = self.generate(site_info())
        before = self.scripts(out)
        self.assertTrue(self.g.set_project_pages(out, 2, 5))
        self.assertEqual(self.scripts(out), before)
        config = self.load(out)
        self.assertEqual((config.start_page, config.end_page), (2, 5))

    def test_page_sync_still_rewrites_scripts_of_old_projects(self):
        out = self.make_old_project('old')
        script = out / '运行代码' / ENTRY
        self.assertTrue(self.g.set_project_pages(out, 2, 5))
        text = script.read_text('utf-8')
        self.assertIn('START_PAGE = 2', text)
        self.assertIn('END_PAGE = 5', text)

    def test_unusable_data_files_stop_the_run(self):
        out, _ = self.generate(site_info())
        code = out / '运行代码'
        self.assertEqual(self.g._project_safety_error(code), '')
        good_site = (code / 'site.json').read_bytes()
        (code / 'site.json').unlink()
        self.assert_stops(out, 'site.json')
        (code / 'site.json').write_text('{', 'utf-8')
        self.assertIn('site.json', self.g._project_safety_error(code))
        self.assert_stops(out, 'site.json')
        (code / 'site.json').write_bytes(good_site)
        self.edit(out, endPage='bad')
        self.assert_stops(out, 'endPage')
        (code / 'config.json').unlink()   # 没有 config.json 不算错：按 site.json 跑
        self.assertEqual(self.load(out).page_size, 15)


if __name__ == '__main__':
    unittest.main()
