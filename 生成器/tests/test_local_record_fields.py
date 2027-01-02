# -*- coding: utf-8 -*-
"""子元素没有 class 的列表：摘要、来源、日期各归各位；注释掉的验证码代码不算。合成数据，不访问网络。"""
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import 生成采集器 as g  # noqa: E402
from collector_analysis.security import _detect_captcha  # noqa: E402
from html_list import extract_html_rows, infer_html_list_spec  # noqa: E402

SOURCES = ["甲市发展改革委", "乙部办公厅", "丙省市场监督管理局", "示例政府网", "丁总署"]
SUMMARIES = [
    "为落实有关管理办法，我委编制了本目录，现印发给你们，请遵照执行。",
    "本办法已于2026年7月3日经第19次部务会议通过，现予公布，自2027年1月1日起施行。",
    "现将有关管理办法印发给你们，请结合实际认真组织实施。",
    "《决定》已经2025年11月19日常务会议审议通过，现予公布。",
    "为推动相关产业高质量发展，我部编制了发展规划，现予发布。",
]


def dl_page():
    records = "".join(
        f'<dl><dd><strong><a href="./t{i}.html">关于印发第{i}号示例管理办法的通知</a></strong>'
        f"<p>{summary}</p><span>{source}<em>|</em>2026/08/0{i}</span></dd></dl>"
        for i, (source, summary) in enumerate(zip(SOURCES, SUMMARIES), 1))
    return f'<div class="list"><div class="list-left">{records}</div></div>'


class PlainRecordTests(unittest.TestCase):
    def test_summary_source_and_date_come_from_their_own_elements(self):
        html = dl_page()
        rows = extract_html_rows(html, infer_html_list_spec(html), "https://x.test/a/")
        self.assertEqual([row["date"] for row in rows], [f"2026/08/0{i}" for i in range(1, 6)])
        self.assertEqual([row["source"] for row in rows], SOURCES)
        self.assertEqual([row["summary"] for row in rows], SUMMARIES)

    def test_standalone_date_beats_a_date_inside_a_sentence(self):
        # 旧项目的规格里没有任何子选择器，日期也要取对
        spec = {"container": {"tag": "li", "classes": ["r"]}}
        cases = [
            ('<a href="/1">示例公告标题甲</a><p>本办法自2027年1月1日起施行。</p><i>发布时间：2026-08-05 10:30</i>',
             "2026-08-05"),
            ('<a href="/2">关于2027年1月1日起调整的通知</a><b>2026年8月6日</b>', "2026年8月6日"),
            ('<a href="/3">示例公告标题丙</a><p>报名截止时间：2026-09-01</p><em>[2026-08-07]</em>', "2026-08-07"),
            ('<a href="/4">示例公告标题丁</a><p>会议已于2026年8月8日召开。</p>', "2026年8月8日"),
            ('<a href="/5">示例公告标题戊</a><span><i>2026</i>-<i>08</i>-<i>09</i></span>', "2026-08-09"),
        ]
        rows = extract_html_rows("".join(f'<li class="r">{body}</li>' for body, _ in cases), spec)
        self.assertEqual([row["date"] for row in rows], [date for _, date in cases])

    def test_table_prefers_the_date_cell_over_a_date_in_the_title(self):
        html = "<table><tr class='r'><td><a href='/1'>2027年1月1日起执行的价格公告</a></td><td>2026-08-05</td></tr></table>"
        rows = extract_html_rows(html, {"container": {"tag": "tr", "classes": ["r"]}})
        self.assertEqual(rows[0]["date"], "2026-08-05")

    def test_labelled_source_and_label_words(self):
        def rows(meta):
            html = "".join(f'<ul><li class="r"><a href="/{i}">示例公告标题第{i}条内容</a>'
                           f"<span>{meta.format(i=i)}</span></li></ul>" for i in range(1, 6))
            return extract_html_rows(html, infer_html_list_spec(html))

        self.assertEqual({r["source"] for r in rows("来源：示例政府网 发布时间：2026-08-0{i}")}, {"示例政府网"})
        for meta in ("发布时间 | 2026-08-0{i}", "浏览{i}次 | 2026-08-0{i}", "2026-08-0{i}"):
            self.assertEqual({r["source"] for r in rows(meta)}, {""}, meta)


class CaptchaDetectionTests(unittest.TestCase):
    GET = "function f(){ $('#i').attr('src', base + 'verify/getVerify?_v=' + r); }\n"
    CHECK = '$.ajax({url: base + "verify/checkVerify", data: {"verifyInput": txt}});\n'

    def detect(self, script):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "001.js").write_text(script, encoding="utf-8")
            return _detect_captcha("x.test", "/list/index.html", Path(tmp), "https://x.test/list/index.html")

    def test_live_code_is_detected(self):
        found = self.detect("var u = 'https://x.test//a';\n" + self.GET + self.CHECK)
        self.assertEqual(found["checkUrl"], "https://x.test/list/verify/checkVerify")

    def test_commented_out_code_is_ignored(self):
        dead = "// function check() {\n//     " + self.CHECK + "// }\n"
        self.assertEqual(self.detect(self.GET + dead), {})
        self.assertEqual(self.detect(self.GET + "/*\n" + self.CHECK + "*/\n"), {})


if __name__ == "__main__":
    unittest.main()
