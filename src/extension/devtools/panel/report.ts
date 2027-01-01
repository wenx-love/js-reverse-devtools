/**
 * 转换报告的窗口化列表
 */
import { changeAt, changeCount, type PackedChanges } from '../../../core/panel-view.js';
import { Slice } from '../turns.js';
import { reportQueryEl, reportScopeEl, reportShownEl, transformCountEl, transformListEl } from './dom.js';
import { esc } from './text.js';

// ── 转换报告 ──
/**
 * 转换报告：只渲染看得见的行（2026-11-30 用户：「点击什么滑动什么立刻响应」）。
 * nhsa（3.4 MB）有约 2 万条转换，原来全部写进 DOM（12 万个元素），报告页每次显示 / 隐藏都要整体重排 3–4 秒，
 * 切底部页签时整个面板卡住（p47-perf-probe 的 trace：LayoutInvalidationTracking 里 transform-item 被重新加入排版 4 × 2 万次）。
 * 现在数据留在内存里，每行固定高度，滚动时只重绘屏幕上下各 30 行；搜索与范围筛选按数据做。
 * 2026-12-30：记录按列存（core/panel-view.ts），要画、要搜的那一行才写成文字
 */
const REPORT_ROW_H = 26;
const REPORT_OVERSCAN = 30;
/** 原文、换成的各最多写这么多个字符：过长的会撑爆布局 */
const REPORT_TEXT = 120;
interface ReportRow { loc: string; exact: boolean; tag: string; rule: string; orig: string; repl: string }
let all: PackedChanges | undefined;
/** 筛选留下的是第几条；没有筛选时 null */
let picked: number[] | null = null;
let windowKey = '';
let filterSeq = 0;

export function showTransforms(changes: PackedChanges | undefined): void {
  if (changes && changes === all && !picked) return;
  all = changes;
  transformCountEl.textContent = String(changeCount(changes));
  transformListEl.scrollTop = 0;
  void applyReportFilter();
}
function rowAt(i: number): ReportRow {
  const t = changeAt(all!, i, REPORT_TEXT);
  return { loc: (t.line > 0 ? 'L' + t.line + ':' + t.column : '位置未知') + (t.exact ? '' : '≈'), exact: t.exact, tag: t.kind === 'runtime' ? '运行时' : t.kind === 'static' ? '静态' : '', rule: t.rule || '', orig: t.original, repl: t.replaced };
}
/** 几万条一次搜不完：每占满一小段时间让一次，搜到一半又改了词的不再往下搜 */
export async function applyReportFilter(): Promise<void> {
  const mine = ++filterSeq, q = (reportQueryEl?.value ?? '').trim().toLowerCase(), scope = reportScopeEl?.value ?? 'all', n = changeCount(all);
  const text = (r: ReportRow): string => (scope === 'orig' ? r.orig : scope === 'new' ? r.repl : scope === 'loc' ? r.loc : r.loc + ' ' + r.tag + ' ' + r.orig + ' → ' + r.repl);
  const found: number[] = [], slice = new Slice();
  if (q) {
    for (let i = 0; i < n; i++) {
      if (slice.due()) { await slice.rest(); if (mine !== filterSeq) return; }
      if (text(rowAt(i)).toLowerCase().includes(q)) found.push(i);
    }
  }
  picked = q ? found : null;
  if (reportShownEl) reportShownEl.textContent = q ? '(显示 ' + found.length + '/' + n + ')' : '';
  renderReportWindow(true);
}
function reportRowHtml(r: ReportRow): string {
  return '<div class="transform-item">' +
    '<span class="transform-loc" title="' + (r.exact ? '原文位置（行从 1、列从 0）' : '该变化落在前一步生成的节点上，位置取所在原文片段的起点') + '">' + esc(r.loc) + '</span>' +
    (r.tag ? '<span class="transform-kind" title="' + esc(r.rule) + '">' + r.tag + '</span>' : '') +
    '<code class="transform-orig" title="' + esc(r.orig) + '">' + esc(r.orig) + '</code>' +
    '<span class="transform-arrow">→</span>' +
    '<code class="transform-new" title="' + esc(r.repl) + '">' + esc(r.repl) + '</code>' +
  '</div>';
}
/** again：内容或列表的大小变了，窗口没动也重画 */
export function renderReportWindow(again = false): void {
  const n = picked ? picked.length : changeCount(all);
  if (n === 0) { transformListEl.innerHTML = ''; windowKey = ''; return; }
  const h = transformListEl.clientHeight || 400;
  const top = transformListEl.scrollTop;
  const first = Math.max(0, Math.floor(top / REPORT_ROW_H) - REPORT_OVERSCAN);
  const last = Math.min(n, Math.ceil((top + h) / REPORT_ROW_H) + REPORT_OVERSCAN);
  const key = n + ':' + first + ':' + last;
  if (!again && key === windowKey && transformListEl.firstElementChild) return;
  windowKey = key;
  let html = '';
  for (let i = first; i < last; i++) html += reportRowHtml(rowAt(picked ? picked[i] : i));
  transformListEl.innerHTML = '<div class="report-spacer" style="height:' + (n * REPORT_ROW_H) + 'px"><div class="report-window" style="transform:translateY(' + (first * REPORT_ROW_H) + 'px)">' + html + '</div></div>';
}
let reportScrollRaf = 0;
export function wireReportScroll(): void {
  transformListEl.addEventListener('scroll', () => {
    if (reportScrollRaf) return;
    reportScrollRaf = requestAnimationFrame(() => { reportScrollRaf = 0; renderReportWindow(); });
  });
}
let reportFilterTimer: number | undefined;
export function wireReportFilter(): void {
  reportQueryEl?.addEventListener('input', () => { window.clearTimeout(reportFilterTimer); reportFilterTimer = window.setTimeout(() => { transformListEl.scrollTop = 0; void applyReportFilter(); }, 150); });
}
