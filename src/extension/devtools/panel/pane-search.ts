/**
 * 在一栏代码里搜索；把另一栏对到同一段代码
 */
import { paneCodeText, paneFilledRow, paneLineAt, paneRow, paneSelection, paneStart, refreshBraceHighlight, revealLine } from '../code-reading.js';
import { findText, firstAtLeast, forgetFound } from '../find-text.js';
import { lineForOffset } from '../line-map.js';
import { lineStartOffsets } from '../../../core/generator.js';
import { chunkMarks, rowsOf, textOf } from './chunk-marks.js';
import { codeBytecode, codeMapped, codeOriginal, codeRecovered } from './dom.js';
import { session } from './session.js';
import { hideSelTip } from './selection.js';
import { openVisible, pendingPauseScroll } from './pause-rows.js';

// ── 代码搜索 ──
interface SearchState {
  input: HTMLInputElement;
  countEl: HTMLSpanElement;
  pre: HTMLPreElement;
  /** 搜的是哪个词、哪份代码：词变了、这一栏换了代码，就要重新搜 */
  query: string;
  code: string | null;
  /** 每一处在代码里的起点，从前到后 */
  found: Int32Array;
  /** 现在是第几处；没有 -1 */
  current: number;
  /** 已经标在行上的：第几处 → 它的各段（语法高亮会把一处分成几段） */
  marks: Map<number, HTMLElement[]>;
}
const nothing = new Int32Array(0);
const searchState = (which: 'original' | 'recovered', pre: HTMLPreElement): SearchState => ({
  input: document.getElementById('search-' + which) as HTMLInputElement,
  countEl: document.getElementById('search-count-' + which) as HTMLSpanElement,
  pre, query: '', code: null, found: nothing, current: -1, marks: new Map(),
});
export const searchStates: Record<string, SearchState> = {
  original: searchState('original', codeOriginal),
  recovered: searchState('recovered', codeRecovered),
};
const isOpen = (st: SearchState): boolean => !!st.input.closest('.code-panel')?.classList.contains('searching');
/** 一块最多标这么多处（其余的照样算在总数里、也跳得过去）：很长的一行里搜一个字母，有几万处 */
const MAX_MARKS_IN_CHUNK = 2000;

/**
 * 看得见附近的块里标出搜到的每一处。2026-12-30：原来把前 2000 处一次全标上，先把它们所在的行都填进页面，大文件里搜一个词要卡一秒；
 * 2000 处以后的在哪都不标、也跳不过去
 */
const marks = chunkMarks((pre, chunk) => {
  const st = Object.values(searchStates).find((s) => s.pre === pre && s.found.length > 0), rows = rowsOf(chunk);
  if (!st || !rows.length || st.code !== paneCodeText(pre)) return false;
  const first = Number(rows[0].dataset.ln), len = st.query.length;
  const from = firstAtLeast(st.found, paneStart(pre, first)), to = Math.min(from + MAX_MARKS_IN_CHUNK, firstAtLeast(st.found, paneStart(pre, first + rows.length)));
  for (let i = from; i < to;) {
    // 同一行的几处一起标：文字节点只找一遍
    const line = paneLineAt(pre, st.found[i]), end = paneStart(pre, line + 1), base = paneStart(pre, line), at: number[] = [];
    let n = i;
    while (n < to && st.found[n] < end) at.push(st.found[n++] - base);
    const cell = rows[line - first]?.cells[1];
    if (cell) wrapAt(cell, at, len).forEach((segments, k) => {
      st.marks.set(i + k, segments);
      if (i + k === st.current) segments[0]?.classList.add('current');
    });
    i = n;
  }
  return to > from;
}, { splits: true });

/** 把一格里从 at 开始、长 len 的几处包起来，保留语法高亮的片段；返回每一处的各段 */
function wrapAt(cell: Element, at: number[], len: number): HTMLElement[][] {
  const { nodes } = textOf(cell), starts: number[] = [], out: HTMLElement[][] = [];
  let off = 0;
  for (const n of nodes) { starts.push(off); off += n.length; }
  // 从后往前：切开一个节点只影响它和它后面的，前面的位置不变
  for (let k = at.length - 1; k >= 0; k--) {
    const segments: HTMLElement[] = [];
    for (let ni = Math.min(nodes.length - 1, firstAtLeast(starts, at[k] + len)); ni >= 0; ni--) {
      const a = Math.max(at[k], starts[ni]) - starts[ni], b = Math.min(at[k] + len, starts[ni] + nodes[ni].length) - starts[ni];
      if (a >= b) { if (starts[ni] < at[k]) break; continue; }
      let mid = nodes[ni];
      if (b < mid.length) mid.splitText(b);
      if (a > 0) mid = mid.splitText(a);
      const mark = document.createElement('span');
      mark.className = 'search-highlight';
      mid.parentNode!.replaceChild(mark, mid);
      mark.appendChild(mid);
      segments.unshift(mark);
    }
    out[k] = segments;
  }
  return out;
}

/** reveal 为 false：只标出来、不滚动（代码栏重新渲染后接着标时用） */
export function doSearch(id: string, reveal = true): void {
  const st = searchStates[id];
  clearSearch(id);
  st.query = st.input.value;
  st.code = paneCodeText(st.pre);
  if (!st.query) { st.countEl.textContent = ''; return; }
  st.found = st.code === null ? nothing : findText(st.code, st.query);
  if (!st.found.length) { st.countEl.textContent = '无结果'; return; }
  st.current = 0;
  marks.again(st.pre);
  // 拆分了文本节点：括号高亮按偏移重建
  refreshBraceHighlight();
  if (reveal) revealMatch(st);
  renderSearchCount(st);
}
/** 现在这一处换成第 i 处（颜色深一点、计数跟着变） */
function setCurrent(st: SearchState, i: number): void {
  st.marks.get(st.current)?.[0]?.classList.remove('current');
  st.current = i;
  st.marks.get(i)?.[0]?.classList.add('current');
  renderSearchCount(st);
}
/** 搜索框里的词变了、这一栏换了代码：标着的已经不对 */
export function searchStale(id: string): boolean {
  const st = searchStates[id];
  return !st.found.length || st.query !== st.input.value || st.code !== paneCodeText(st.pre);
}
/** 代码栏重新渲染过（断点分析结束、左栏格式化完成……）：搜索框还开着的，按原来的词接着标，停在原来的第几处，不滚动 */
export function searchAgain(pre: HTMLPreElement): void {
  for (const [id, st] of Object.entries(searchStates)) {
    if (st.pre !== pre) continue;
    const was = st.current;
    if (!st.input.value || !isOpen(st)) { clearSearch(id); st.code = null; continue; }
    doSearch(id, false);
    if (was > 0 && was < st.found.length) setCurrent(st, was);
  }
}
function renderSearchCount(st: SearchState): void { st.countEl.textContent = `${st.current + 1}/${st.found.length}`; }
/** 第 i 处标在行上的各段；它那一行还没填进页面的先填上 */
function segmentsOf(st: SearchState, i: number): HTMLElement[] {
  const row = paneRow(st.pre, paneLineAt(st.pre, st.found[i])), chunk = row?.closest<HTMLElement>('.code-chunk');
  if (chunk) { chunk.classList.remove('cv-off'); marks.now(st.pre, chunk); }
  return st.marks.get(i) ?? [];
}
/** 只显示一栏的布局（单栏、源码）：另一栏看不见，不用把它对过去 */
function onePaneLayout(): boolean {
  const l = document.getElementById('code-panels')?.dataset.layout;
  return l === 'tabs' || l === 'source';
}
/** 源码布局（设置 → 编辑器布局 → 源码）：只有还原后代码这一栏，原始混淆代码那一栏不显示 */
export function sourceLayout(): boolean {
  return document.getElementById('code-panels')?.dataset.layout === 'source';
}
/** 立即跳到现在这一处（不用平滑滚动：跨几万行的平滑动画很慢，也容易被同步滚动打断） */
function revealMatch(st: SearchState): void {
  const { pre } = st, line = paneLineAt(pre, st.found[st.current]);
  revealLine(pre, line);
  const first = segmentsOf(st, st.current)[0], row = paneRow(pre, line);
  if (first) first.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
  else row?.scrollIntoView({ block: 'center' });
  openVisible(pre);
  // 2026-11-29 用户改进 5：开着同步时，另一栏跳到同一段代码（还原后的对应位置），与匹配行放在同样的高度
  if (row && syncOn() && !onePaneLayout()) alignPaneTo(pre === codeOriginal ? codeRecovered : codeOriginal, rowOrigin(pre, line), row.getBoundingClientRect().top - pre.getBoundingClientRect().top);
}

// ── 把另一栏对到同一段代码（改进 3：单栏切换时；改进 5：搜索跳转时） ──
function syncOn(): boolean {
  return document.getElementById('btn-sync-scroll')?.getAttribute('aria-pressed') === 'true';
}
/** 这一栏每行对应的原文偏移 */
export function originsOf(pre: HTMLPreElement): number[] | null {
  const sc: any = session.activeScript;
  if (!sc || pre === codeMapped || pre === codeBytecode) return null;
  if (pre === codeOriginal) return sc._formatted ? (sc._formattedOrigins ?? null) : lineStartOffsets(sc.source);
  return typeof sc.recovered === 'string' ? (sc._recoveredOrigins ?? null) : null;
}
/** 第 ln 行（或它下面最近一行有位置的）在原文里的偏移 */
export function rowOrigin(pre: HTMLPreElement, ln: number): number {
  const o = originsOf(pre);
  if (!o) return -1;
  for (let i = ln; i < Math.min(o.length, ln + 50); i++) if (o[i] >= 0) return o[i];
  return -1;
}
/** 把 to 栏里与原文偏移 origin 对应的那一行，放到离栏顶 dy 像素的地方；返回是否对上 */
export function alignPaneTo(to: HTMLPreElement, origin: number, dy: number): boolean {
  if (origin < 0 || to.clientHeight === 0 || pendingPauseScroll.has(to)) return false;
  const o = originsOf(to);
  const i = o ? lineForOffset(o, origin) : -1;
  if (i < 0) return false;
  revealLine(to, i);
  const row = paneRow(to, i);
  if (!row) return false;
  const panels = document.getElementById('code-panels');
  if (panels) panels.dataset.syncHold = '1';
  const pr = to.getBoundingClientRect();
  to.scrollTop += (row.getBoundingClientRect().top - pr.top) - dy;
  openVisible(to);
  // 两栏各自的滚动事件在下一帧派发，之后再恢复同步滚动
  if (panels) requestAnimationFrame(() => requestAnimationFrame(() => { delete panels.dataset.syncHold; }));
  return true;
}
/** 这一栏正在搜索、现在这一处在屏幕上时：它那一行的原文偏移，和离栏顶的距离 */
function searchAnchor(pre: HTMLPreElement): { origin: number; dy: number } | null {
  if (pre.clientHeight === 0) return null;
  for (const st of Object.values(searchStates)) {
    if (st.pre !== pre || !isOpen(st) || st.current < 0 || st.code !== paneCodeText(pre)) continue;
    const line = paneLineAt(pre, st.found[st.current]), row = paneFilledRow(pre, line);
    // 离可见区远的块（cv-off）不排版，不会在屏幕上
    if (!row || row.closest('.cv-off')) continue;
    const dy = row.getBoundingClientRect().top - pre.getBoundingClientRect().top, origin = rowOrigin(pre, line);
    if (dy >= 0 && dy <= pre.clientHeight && origin >= 0) return { origin, dy };
  }
  return null;
}
/** 搜索结果在屏幕上时把另一栏对到它（打开同步时调用）；返回是否对上 */
export function alignToSearch(): boolean {
  if (onePaneLayout()) return false;
  for (const pre of [codeOriginal, codeRecovered]) {
    const a = searchAnchor(pre);
    if (a) return alignPaneTo(pre === codeOriginal ? codeRecovered : codeOriginal, a.origin, a.dy);
  }
  return false;
}
/** 这一栏顶上第一行可见代码：原文偏移与它离栏顶的距离（正在搜索时取当前匹配所在行） */
export function paneAnchor(pre: HTMLPreElement): { origin: number; dy: number } | null {
  if (pre.clientHeight === 0) return null;
  const sa = searchAnchor(pre);
  if (sa) return sa;
  const pr = pre.getBoundingClientRect();
  const x = pr.left + Math.min(pr.width / 2, 120);
  for (let y = pr.top + 2; y < pr.top + Math.min(pr.height, 200); y += 6) {
    const row = document.elementsFromPoint(x, y).map((e) => e.closest('tr.code-row')).find((r) => !!r && pre.contains(r)) as HTMLElement | undefined;
    if (!row) continue;
    const origin = rowOrigin(pre, Number(row.dataset.ln));
    if (origin < 0) continue;
    return { origin, dy: row.getBoundingClientRect().top - pr.top };
  }
  return null;
}
export function clearSearch(id: string): void {
  const st = searchStates[id], chunks = new Set<HTMLElement>();
  // 拆掉高亮外壳、保留里面原来的文本节点（不新建文本节点）：点代码关闭搜索时，浏览器正要把光标放进被点的那个文本节点，
  // 换成新节点会让这次点击的光标和括号高亮丢失；合并相邻文本节点时选区随之调整（live range）。
  // 代码栏重新渲染后旧高亮已不在页面上，跳过即可
  for (const mark of [...st.marks.values()].flat()) {
    const parent = mark.parentNode;
    if (!parent || !mark.isConnected) continue;
    const chunk = mark.closest<HTMLElement>('.code-chunk');
    if (chunk) chunks.add(chunk);
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
  st.marks.clear();
  st.found = nothing;
  st.current = -1;
  st.query = '';
  for (const c of chunks) marks.moved(st.pre, c);
  if (chunks.size) refreshBraceHighlight();
}
export function navigateSearch(id: string, dir: 'prev' | 'next'): void {
  const st = searchStates[id];
  if (!st.found.length) return;
  // 代码栏重新渲染过（例如断点命中后自动应用刷新了右栏）：按现在的内容重新搜索
  if (st.code !== paneCodeText(st.pre)) { doSearch(id); return; }
  setCurrent(st, (st.current + (dir === 'next' ? 1 : -1) + st.found.length) % st.found.length);
  revealMatch(st);
}
// / 快捷键打开搜索
// 2026-11-29 用户要求：两栏顶上的标题、搜索一行默认不显示；按 / 或 Ctrl+F 在正在看的那一栏右上角弹出搜索框，Esc 关闭
export let lastPane: 'original' | 'recovered' | null = null;
export function trackOriginalFocus(): void {
  codeOriginal.addEventListener('focus', () => { lastPane = 'original'; });
}
export function trackRecoveredFocus(): void {
  for (const pre of [codeRecovered, codeMapped, codeBytecode]) pre.addEventListener('focus', () => { lastPane = 'recovered'; });
}
export function closeSearchBox(id: string, refocus: boolean): void {
  const st = searchStates[id];
  if (!isOpen(st)) return;
  st.input.closest('.code-panel')!.classList.remove('searching');
  forgetFound();
  if (refocus) setTimeout(() => st.pre.focus({ preventScroll: true }), 0);
}
/**
 * 2026-12-01 用户：「选中后按 / 就自动搜索选中的，然后不要立刻跳到第一个值」。
 * 代码栏里有选中的文字（一行以内、不超过 200 个字符）时，按 / 或 Ctrl+F：在选区所在的那一栏打开搜索框、填入选中的文字，
 * 标出每一处但不滚动；当前匹配定为选中的这一处（计数显示它是第几个），回车从它往后找。返回是否这样处理了
 */
export function openSearchWithSelection(): boolean {
  for (const id of ['original', 'recovered'] as const) {
    const st = searchStates[id], sel = paneSelection(st.pre);
    if (!sel) continue;
    if (!sel.text.trim() || sel.text.includes('\n') || sel.text.length > 200) return false;
    closeSearchBox(id === 'recovered' ? 'original' : 'recovered', false);
    st.input.closest('.code-panel')?.classList.add('searching');
    st.input.value = sel.text;
    lastPane = id;
    hideSelTip();
    doSearch(id, false);
    // 选中的这一处，没有正好从这里开始的就取它后面的第一处
    const at = firstAtLeast(st.found, sel.fromOffset);
    if (at < st.found.length) setCurrent(st, at);
    st.input.focus({ preventScroll: true });
    st.input.select();
    return true;
  }
  return false;
}
