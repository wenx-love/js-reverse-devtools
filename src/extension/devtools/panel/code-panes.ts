/**
 * 两栏代码：分块渲染、高亮、选词
 */
import { chunkFilled, codeRendered, paneShows } from '../code-reading.js';
import { highlightLines, highlightLinesFrom, packState, unpackState, CODE_CHUNK_ROWS, HIGHLIGHT_MAX_LINES, HIGHLIGHT_START, rowsHeight } from '../highlight.js';
import { cellHtml, columnsOf } from '../long-line.js';
import type { PaneFacts } from '../pane-facts.js';
import { chunksOf, dropMarks, highlightMarks, markChunk } from './chunk-marks.js';
import { codeBytecode, codeOriginal, codeRecovered } from './dom.js';
import { esc } from './text.js';
import { CHUNK_WATCH_MIN_ROWS, type ChunkFiller, HIGHLIGHT_MAX_CHARS, PROGRESSIVE_MIN_ROWS, chunkWatchers, codeRowHtml, fillers, openVisible, paneName, pauseLog, renderSeqOf, runInBackground } from './pause-rows.js';
import { searchAgain } from './pane-search.js';

/**
 * 大文件的颜色。高亮有跨行的状态，只能从头按顺序算：在后台一块一块往下算，算到哪一块，哪一块里已经填上的行就换成带颜色的写法
 * （只换 td 里面，行与格子元素不变；文字逐字不变），还没填的记下这一块开头的状态，填的时候直接带颜色（fillChunk）。
 * 生成这份代码的 Worker 已经给了各块状态的，不用算。期间这一栏重新渲染了就作废。让路规则见 runInBackground。
 *
 * 2026-12-30：原来由近到远把全部行都填进页面。nhsa 两栏各 8.4 万行，显示一次在后台要占主线程四五秒，正赶上断点停下就一起卡；
 * 填完以后页面里有两百多万个节点，找一次元素就要 40 毫秒。现在没滚到的一直不填，滚到时填一块 1～2 毫秒
 */
function highlightLater(pre: HTMLPreElement, lines: string[], seq: number): void {
  const nChunks = Math.ceil(lines.length / CODE_CHUNK_ROWS), f = fillers.get(pre);
  // 行数不多、只是字多的：各块都已经填上了，没有 filler
  const filler = f && f.seq === seq ? f : null, chunks = filler ? filler.chunks : chunksOf(pre);
  let state = HIGHLIGHT_START, c = 0;
  if (filler && filler.known >= nChunks) return;
  runInBackground(() => pre.clientHeight > 0, () => renderSeqOf.get(pre) === seq && pre.isConnected, () => {
    const from = c * CODE_CHUNK_ROWS, r = highlightLinesFrom(lines.slice(from, from + CODE_CHUNK_ROWS), state), chunk = chunks[c];
    if (filler) { filler.states[c] = packState(state); filler.known = c + 1; }
    if (chunk && (!filler || (filler.filled[c] && !filler.hasColor[c]))) {
      const tds = chunk.querySelectorAll<HTMLElement>('.line-code');
      for (let j = 0; j < tds.length && j < r.html.length; j++) tds[j].innerHTML = cellHtml(r.html[j]);
      if (filler) filler.hasColor[c] = 1;
      markChunk(pre, chunk, true);
    }
    state = r.state;
    return ++c < nChunks;
  });
}
function watchChunks(pre: HTMLPreElement): void {
  chunkWatchers.get(pre)?.disconnect();
  const io = new IntersectionObserver((entries) => {
    const f = fillers.get(pre);
    for (const e of entries) {
      const el = e.target as HTMLElement;
      // 渐进渲染还没填上的块：靠近可见区就填上
      if (e.isIntersecting && f && el.classList.contains('ph')) {
        const ci = Number(el.dataset.c);
        if (f.chunks[ci] === el) fillChunk(pre, f, ci);
      }
      el.classList.toggle('cv-off', !e.isIntersecting);
      if (e.isIntersecting) markChunk(pre, el);
    }
  }, { root: pre, rootMargin: '2000px 0px 2000px 0px' });
  for (const c of chunksOf(pre)) io.observe(c);
  chunkWatchers.set(pre, io);
}
/** 把第 ci 块的行填进去（已经填过、或这一栏已经重新渲染过就不做） */
function fillChunk(pre: HTMLPreElement, f: ChunkFiller, ci: number): void {
  if (f.filled[ci] || fillers.get(pre) !== f) return;
  const chunk = f.chunks[ci];
  if (!chunk || chunk.parentNode !== pre) return;
  const c = ci * CODE_CHUNK_ROWS, lines = f.lines.slice(c, c + CODE_CHUNK_ROWS), colored = ci < f.known;
  const cells = colored ? highlightLinesFrom(lines, unpackState(f.states[ci])).html : lines.map(esc);
  chunk.innerHTML = '<table class="code-table"><tbody>' + cells.map((x, i) => codeRowHtml(c + i, f.gutterWidth, x)).join('') + '</tbody></table>';
  chunk.classList.remove('ph');
  f.filled[ci] = 1;
  if (colored) f.hasColor[ci] = 1;
  // 这一块的行补上折叠样式和各种标记（断点行、跳转行是先用 paneRow 填上再标的，不用补）
  chunkFilled(pre, ci);
  markChunk(pre, chunk, true);
}
/** facts：生成这份代码的 Worker 顺带算好的（pane-facts.ts） */
export function renderCodeWithLineNumbers(pre: HTMLPreElement, code: string, fold?: { key: string; origins: number[] | null }, facts?: PaneFacts): void {
  // 重新生成出来的和正显示着的一字不差（断点停下时常见：新读到的值没有改变代码）：不重画，滚动位置、选区、折叠、搜索结果都不动
  if (paneShows(pre, code, fold)) { pauseLog(paneName(pre) + ' render: same'); return; }
  pauseLog(paneName(pre) + ' render: h=' + pre.clientHeight + ' top=' + Math.round(pre.scrollTop));
  const lines = code.split('\n');
  const gutterWidth = String(lines.length).length;
  // 语法高亮：只包标签、不改字符（textContent 与原行逐字相同）。超大的代码不加高亮：片段太多会让渲染、布局和搜索变卡
  // 2026-11-30 用户：「JS 文件代码的主题都没了（没有颜色）」。超大的代码先不带颜色显示，渲染完在后台分批上色（见 highlightLater）
  const small = lines.length <= HIGHLIGHT_MAX_LINES && code.length <= HIGHLIGHT_MAX_CHARS;
  const hlSeq = (renderSeqOf.get(pre) ?? 0) + 1;
  renderSeqOf.set(pre, hlSeq);
  dropMarks(pre);
  // 2026-11-29（性能第 2 项）：每 CODE_CHUNK_ROWS 行一块，每块外面一层 content-visibility: auto（见 panel-layout.css 的 .code-chunk）。
  // 屏幕外的块由浏览器跳过排版、绘制和命中测试。
  // 占位高度按行数给出（见 rowsHeight），跳过的块与渲染出来时一样高，滚动条和每一行的位置都不变
  // 每块各自一张表，宽度只由自己的行决定，屏幕外的块也不计入可滚动宽度：在短行区域就无法横向滚动，
  // 上下滚过长短不一的区域时横向位置还会跳。所以每块的最小宽度设为全文最长一行的宽度（等宽字体按字符数算，制表符按 2 列），
  // 与不分块时整张表一样宽
  let maxCols = 0;
  for (const l of lines) if (l.length * 2 > maxCols) maxCols = Math.max(maxCols, columnsOf(l));
  // 行号格：左右内边距 8 + 12 与 1px 右边框；代码格：左右内边距各 16
  pre.style.setProperty('--code-min-w', `calc(${gutterWidth}ch + 21px + ${maxCols}ch + 32px)`);
  const big = lines.length > CHUNK_WATCH_MIN_ROWS;
  if (lines.length > PROGRESSIVE_MIN_ROWS) {
    // 渐进渲染（见 ChunkFiller）：先只插入空的块，cv-off 与 ph 都是 content-visibility: hidden，高度按行数占位
    const nChunks = Math.ceil(lines.length / CODE_CHUNK_ROWS);
    let html = '';
    for (let ci = 0; ci < nChunks; ci++) {
      const n = Math.min(CODE_CHUNK_ROWS, lines.length - ci * CODE_CHUNK_ROWS);
      html += `<div class="code-chunk cv-off ph" data-c="${ci}" style="contain-intrinsic-block-size:auto ${rowsHeight(n)}"></div>`;
    }
    pre.innerHTML = html;
    const chunks = Array.from(pre.children) as HTMLElement[], given = facts?.hl?.length === nChunks ? facts.hl : null;
    const f: ChunkFiller = { seq: hlSeq, lines, gutterWidth, chunks, filled: new Uint8Array(nChunks), hasColor: new Uint8Array(nChunks), states: given ?? new Uint8Array(nChunks), known: given ? nChunks : 1 };
    fillers.set(pre, f);
    watchChunks(pre);
    // R 行：作用域竖线、括号配对、只读光标都按这一栏显示的代码计算；按行号取行时先填它所在的块
    codeRendered(pre, code, fold, { chunks, per: CODE_CHUNK_ROWS, fill: (ci) => fillChunk(pre, f, ci) }, facts);
    // 第一块立刻填上（跳到别的脚本时等的是「这一栏有行了」；量行高也从第一行量起）
    fillChunk(pre, f, 0);
  } else {
    fillers.delete(pre);
    const hl = small ? highlightLines(lines) : lines.map(esc);
    let html = '';
    for (let c = 0; c < lines.length; c += CODE_CHUNK_ROWS) {
      const n = Math.min(CODE_CHUNK_ROWS, lines.length - c);
      // 2026-11-30：大文件的块先以 cv-off（content-visibility: hidden）插入，浏览器连样式都不算；靠近可见区时由 watchChunks 打开
      html += `<div class="code-chunk${big ? ' cv-off' : ''}" style="contain-intrinsic-block-size:auto ${rowsHeight(n)}"><table class="code-table"><tbody>`;
      for (let i = c; i < c + n; i++) html += codeRowHtml(i, gutterWidth, hl[i]);
      html += '</tbody></table></div>';
    }
    pre.innerHTML = html;
    if (big) watchChunks(pre);
    // R 行：作用域竖线、括号配对、只读光标都按这一栏显示的代码计算
    codeRendered(pre, code, fold, undefined, facts);
  }
  if (!small) highlightLater(pre, lines, hlSeq);
  openVisible(pre);
  // 2026-11-29 用户反馈「搜索完之后点一下代码，高亮就没了」：断点分析结束、左栏格式化完成等都会重新渲染代码栏，搜索高亮随之清掉。
  // 这一栏的搜索框还开着时，按原来的搜索词在后台重新标出（不跳到第一个匹配，不打断正在看的位置）
  searchAgain(pre);
}

// ── 选中一个词时标出同名的地方 ──
// 选中一个词时，两栏里同一个词的其他出现处标成灰底（选中的那一处本身是黄色选区）。
// 用 CSS Custom Highlight，不改 DOM：以前把每处都包进 span，会拆掉选区所在的文本节点，也要在近万行里改 DOM。
// 屏幕外的块先不标：单个字母在一栏里可能有几万处（chunk-marks.ts）
/** 现在标着的词 */
let wordShown: MarkedWord | null = null;
const wordMarks = highlightMarks('ob-word', (_pre, chunk) => (wordShown ? wordRangesIn(chunk, wordShown) : []));
/**
 * part：选中的是一个词的一部分（headers 里的 hea），别的词里的 hea 也标（2026-12-25 用户：「我选中hea，其它hea就不出现阴影了，这个我要求也要出现阴影」）。
 * 选中的是整个词时照旧只标整个的（选中 u，不标 url 里的 u）
 */
export interface MarkedWord { word: string; part: boolean }
/** 前一个、后一个字符：选区边上还连着标识符字符的，选中的就是词的一部分。只有一个字符的不标：到处都是 */
export function markedWord(text: string, before: string, after: string): MarkedWord | null {
  const word = text.trim(), id = /[a-zA-Z0-9_$]/;
  if (!markableWord(word)) return null;
  const part = (!/^\s/.test(text) && id.test(before) && id.test(word[0])) || (!/\s$/.test(text) && id.test(after) && id.test(word[word.length - 1]));
  return part && word.length < 2 ? null : { word, part };
}
export function wordPattern({ word, part }: MarkedWord): RegExp {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(part ? escaped : `(?<![a-zA-Z0-9_$])${escaped}(?![a-zA-Z0-9_$])`, 'g');
}
/** root 里 word 的每一处 */
function wordRangesIn(root: Node, marked: MarkedWord): AbstractRange[] {
  const { word } = marked, re = wordPattern(marked), out: AbstractRange[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let tn = walker.nextNode() as Text | null; tn; tn = walker.nextNode() as Text | null) {
    const text = tn.data;
    if (text.indexOf(word) < 0) continue;
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) out.push(new StaticRange({ startContainer: tn, startOffset: m.index, endContainer: tn, endOffset: m.index + m[0].length }));
  }
  return out;
}
/** 选中的是不是一个词。单个字符只认能当变量名的（2026-12-17 用户：选中 u，另一个 u 没有阴影）；标点、数字、单个汉字不标 */
export function markableWord(word: string): boolean {
  return word.length > 0 && word.length <= 60 && !/\s/.test(word) && (word.length > 1 || /[A-Za-z_$]/.test(word));
}
// 监听选择变化
let selTimer: any = null;
export function watchWordSelection(): void {
  document.addEventListener('selectionchange', () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(() => {
      wordShown = null;
      wordMarks.clear();
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) return;
      // 选区两边紧挨着的字符：同一个词在一个文本节点里
      const r = sel.getRangeAt(0), beside = (n: Node, i: number): string => (n.nodeType === Node.TEXT_NODE ? (n as Text).data[i] ?? '' : '');
      const word = markedWord(sel.toString(), beside(r.startContainer, r.startOffset - 1), beside(r.endContainer, r.endOffset));
      if (!word) return;
      // 在搜索框等输入框里选字不触发代码高亮（否则每次输入都要遍历两栏全部代码）
      const ae = document.activeElement as HTMLElement | null;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return;
      // 在两个代码面板中都高亮
      wordShown = word;
      wordMarks.again(codeOriginal, codeRecovered, codeBytecode);
    }, 150);
  });
}
