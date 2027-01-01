/**
 * R 行：代码栏的阅读体验（「源代码」与「解混淆后代码」两栏都用）。
 *
 * - 只读：不用 contenteditable（那样要拦截输入法、拖放、剪切等各种编辑途径），而是在普通文本上用浏览器自己的选区。
 *   单击得到折叠的选区，本模块在那里画一条细竖线光标；方向键、Home/End、PageUp/PageDown（可加 Shift 扩选）由本模块移动选区。
 *   拖选、双击选词仍是浏览器的原生行为；复制时按显示的代码文本输出（不带行号）。
 * - 作用域竖线：按这一栏当前显示的代码扫描大括号（字符串、注释、正则、模板文字里的不算），
 *   每个跨行代码块在 `{` 所在行的缩进列画一条淡色竖线。整栏只有一个覆盖层，每个代码块一个元素，不给每一行加东西。
 * - 括号高亮：光标紧挨着一个已配对的 `{` 或 `}` 时，两个括号字符用 CSS Custom Highlight 着色（不改 DOM），
 *   这对括号之间的竖线加深。只有一对是当前的，换一对时上一对恢复。
 */
import { lineStarts } from '../../core/brace-scopes.js';
import { CODE_CHUNK_ROWS, rowsHeight } from './highlight.js';
import { paneFacts, type PaneFacts } from './pane-facts.js';

interface PaneState {
  pre: HTMLPreElement;
  code: string | null;
  starts: number[];
  /** 括号配对、竖线、能折叠的行（pane-facts.ts）；还没算出来时为 null */
  facts: PaneFacts | null;
  /** `{` 的偏移 → 它的竖线元素（只有当前渲染出来的；相邻行的代码块没有竖线） */
  guideOf: Map<number, HTMLElement>;
  /**
   * 2026-11-30：竖线（nhsa 一栏 19151 条）、贴边行号只画可见区上下 GUIDE_MARGIN 行内的，
   * 原来全部写进 DOM，每次样式重算都要过一遍，选脚本、还原时各卡几百毫秒
   */
  guideKey?: string;
  gutterKey?: string;
  guideRaf?: number;
  /** 每次渲染加一：放到下一个任务的分析发现已经重新渲染过就作废 */
  renderSeq?: number;
  layer: HTMLDivElement | null;
  /** 全部行（按行号）：代码分块渲染后不在同一个 tbody 里 */
  rows: HTMLTableRowElement[] | null;
  /** 横向滚开时贴在左边的行号覆盖层（整栏一个元素，代替近万个 sticky 行号格子） */
  gutter: HTMLDivElement | null;
  /** 贴边行号上的高亮（断点行），与 gutter 同位置叠在上面 */
  gmarks?: HTMLDivElement | null;
  caret: HTMLDivElement | null;
  /** 行高（按首尾两行的位置平均，避免逐行累加的取整误差）与代码文字起点 */
  rh: number;
  ox: number;
  measured: boolean;
  /** 上一次 measure 写进 DOM 的值（没变就不写，免得样式整体重算） */
  /** 已经写给这一栏的 --row-h（见 highlight.ts 的 rowsHeight）；这一栏换了代码也还是它 */
  rowH?: number;
  applied?: { top?: string; rh?: number; ox?: number; gTop?: number; gLh?: number; gW?: string; guideRh?: number };
  /** 合并到下一帧的 measure */
  measureRaf?: number;
  /** 上下移动时保持的目标列 */
  goalCol: number | null;
  /** 2026-11-29 用户要求的代码折叠：已折叠的行（哪些行能折叠见 foldAt） */
  folded: Set<number>;
  /** 每行是否被折叠隐藏（null = 没有折叠） */
  hidden: Uint8Array | null;
  /** 可见行前缀计数：vis[i] = 第 0..i-1 行里可见的行数（null = 全部可见） */
  vis: Int32Array | null;
  /** 折叠记忆：同一个脚本的同一栏重新渲染后按原文位置恢复 */
  foldKey: string | null;
  origins: number[] | null;
  /** Ctrl+A：整栏选中（只改样式，不建真实选区；复制时输出整栏代码） */
  allSel: boolean;
  /**
   * 代码分块（code-panes.ts 的 renderCodeWithLineNumbers）：各块元素（按块号）、每块行数、把第 ci 块的行填进去（已填过的不做）。
   * 2026-12-05：大文件的块先是空占位，看到时才填（见 pause-rows.ts 的 PROGRESSIVE_MIN_ROWS）；按行号取行时先填它所在的块
   */
  chunks: HTMLElement[] | null;
  per: number;
  fill: ((ci: number) => void) | null;
}

/** 折叠记忆：键（脚本 + 栏）→ 折叠行在原文里的偏移 */
const foldMemory = new Map<string, Set<number>>();

const HL = 'ob-brace';
const states = new Map<HTMLPreElement, PaneState>();
let active: { st: PaneState; open: number; close: number } | null = null;
/** 键盘移动后预期的光标位置：选区变成别的位置（鼠标点击）时清掉上下移动的目标列 */
let expected: { st: PaneState; line: number; col: number } | null = null;
let listening = false;

function stateOf(pre: HTMLPreElement): PaneState {
  let st = states.get(pre);
  if (st) return st;
  st = { pre, code: null, starts: [0], facts: null, guideOf: new Map(), layer: null, rows: null, gutter: null, caret: null, rh: 0, ox: 0, measured: false, goalCol: null, folded: new Set(), hidden: null, vis: null, foldKey: null, origins: null, allSel: false, chunks: null, per: 0, fill: null };
  states.set(pre, st);
  pre.tabIndex = 0;
  pre.addEventListener('keydown', (e) => onKey(st!, e));
  // 点折叠行行尾的「⋯ N 行 }」：展开（2026-12-01 用户：「代码收起来之后点省略号可以展开」；原来是选中整个折叠块，
  // 复制折叠的部分仍可以选到这一行行尾后 Ctrl+C，见 onCopy）
  pre.addEventListener('click', (e) => {
    const td = (e.target as Element | null)?.closest?.('td.line-code');
    const tr = td?.parentElement as HTMLTableRowElement | null;
    if (!td || !tr || !tr.classList.contains('folded') || e.button !== 0) return;
    const r = document.createRange();
    r.selectNodeContents(td);
    if (e.clientX <= r.getBoundingClientRect().right + 2) return;
    e.preventDefault();
    toggleFold(st!, Number(tr.dataset.ln));
  });
  // 行号格上点一下：折叠 / 展开这一行开始的块
  pre.addEventListener('mousedown', (e) => {
    const td = (e.target as Element | null)?.closest?.('td.line-num');
    const tr = td?.parentElement as HTMLTableRowElement | null;
    if (!tr || !tr.classList.contains('foldable') || e.button !== 0 || (pre.dataset.numbers && !onFoldArrow(pre, e))) return;
    e.preventDefault();
    toggleFold(st!, Number(tr.dataset.ln));
  });
  pre.addEventListener('dblclick', () => trimWordSelection(st!));
  pre.addEventListener('focus', refreshCaret);
  pre.addEventListener('scroll', () => { syncGutter(st!); scheduleGuides(st!); }, { passive: true });
  pre.addEventListener('blur', refreshCaret);
  new ResizeObserver(() => { if (st!.code !== null) { measure(st!); refreshCaret(); } }).observe(pre);
  // 整栏内容被换掉（例如换成「点击还原」的提示文字）：清掉这一栏的状态。只看直接子节点：
  // 观察整棵子树的代价太大（搜索、选词高亮一次会改动上万个文本节点），那些改动由调用方用 refreshBraceHighlight() 通知
  new MutationObserver(() => {
    if (st!.code !== null && !pre.querySelector(':scope > .code-chunk, :scope > .code-table')) reset(st!);
  }).observe(pre, { childList: true });
  if (!listening) {
    listening = true;
    document.addEventListener('selectionchange', onSelectionChange);
    document.addEventListener('copy', onCopy);
    // 整栏选中：点到别处、按 Esc 就取消
    document.addEventListener('mousedown', () => clearAllSel(), true);
  }
  return st;
}

/** 行号格最左边画小三角的那一条有多宽（panel-layout.css 的 .foldable） */
const FOLD_ARROW_PX = 11;
/** 点在行首的小三角上。数字有别的用处的栏（data-numbers，「字节码还原」点数字是下断点）里，只有点三角才收起、展开 */
export function onFoldArrow(pre: HTMLPreElement, e: MouseEvent): boolean {
  const td = (e.target as Element | null)?.closest?.('td.line-num');
  return !!td && pre.contains(td) && !!td.parentElement?.classList.contains('foldable') && e.clientX - td.getBoundingClientRect().left <= FOLD_ARROW_PX;
}

function reset(st: PaneState): void {
  st.code = null;
  st.chunks = null;
  st.per = 0;
  st.fill = null;
  st.facts = null;
  st.guideOf.clear();
  st.layer = null;
  st.gutter = null;
  st.gmarks = null;
  st.caret = null;
  if (active && active.st === st) setActive(null);
}

/**
 * 代码栏重新渲染后调用：code 是这一栏显示的完整文本（每行一个 tr，与 code.split('\n') 一一对应）。
 * fold：折叠记忆的键（脚本 + 栏）与每行在原文里的偏移；同一个键重新渲染后按原文位置恢复折叠。
 * facts：生成这份代码的 Worker 顺带算好的括号配对、竖线、能折叠的行；没有就自己算
 */
export function codeRendered(pre: HTMLPreElement, code: string, fold?: { key: string; origins: number[] | null }, chunking?: { chunks: HTMLElement[]; per: number; fill: (ci: number) => void }, facts?: PaneFacts): void {
  const st = stateOf(pre);
  st.chunks = chunking?.chunks ?? null;
  st.per = chunking?.per ?? 0;
  st.fill = chunking?.fill ?? null;
  clearAllSel();
  st.folded.clear();
  st.hidden = null;
  st.vis = null;
  st.foldKey = fold?.key ?? null;
  st.origins = fold?.origins ?? null;
  // 只清这一栏的：右栏在后台更新时，左栏正看着的括号高亮留着
  if (active && active.st === st) setActive(null);
  st.code = code;
  st.rows = null;
  st.starts = lineStarts(code);
  st.facts = null;
  st.guideOf.clear();
  st.goalCol = null;
  st.guideKey = '';
  st.gutterKey = '';
  const seq = (st.renderSeq = (st.renderSeq ?? 0) + 1);
  const layer = document.createElement('div');
  layer.className = 'scope-guides';
  layer.setAttribute('aria-hidden', 'true');
  const caret = document.createElement('div');
  caret.className = 'code-caret';
  caret.setAttribute('aria-hidden', 'true');
  // 行号覆盖层：与表格里的行号同样的文字与对齐，平时隐藏，横向滚开时贴在左边
  const gutter = document.createElement('div');
  gutter.className = 'gutter-overlay';
  gutter.setAttribute('aria-hidden', 'true');
  // 横向滚开时由浏览器把它固定在左边：外面包一个高度为 0、position: sticky; left: 0 的元素，放在表格前面。
  // 2026-11-29 用户反馈：以前在 scroll 事件里用 transform 跟着移动，横向滚动由浏览器直接平滑处理、脚本总晚一帧，行号列抖动。
  // 整栏只有这一个 sticky 元素，开销可以忽略（以前慢的是近万个各自 sticky 的行号格子）
  const pin = document.createElement('div');
  pin.className = 'gutter-pin';
  pin.appendChild(gutter);
  // 2026-12-01 用户：横向滚动后行号那一列的断点紫色高亮消失了（贴边行号是一整块纯文字，盖住了表格里带高亮的行号格）。
  // 在它上面再叠一层，按断点行所在的可见行画同样的紫色块
  const gmarks = document.createElement('div');
  gmarks.className = 'gutter-marks';
  gmarks.setAttribute('aria-hidden', 'true');
  pin.appendChild(gmarks);
  pre.insertBefore(pin, pre.firstChild);
  pre.append(layer, caret);
  st.gutter = gutter;
  st.gmarks = gmarks;
  st.layer = layer;
  st.caret = caret;
  st.measured = false;
  st.applied = {};
  // 括号配对、作用域竖线、折叠：要扫一遍整份代码。2026-11-30 nhsa（3.4 MB）这一步要几百毫秒，
  // 大文件放到下一个任务做：代码先显示出来，点击、滚动不用等它；期间又重新渲染了就作废
  const analyse = (): void => {
    if (st.renderSeq !== seq || st.code !== code) return;
    st.facts = facts ?? paneFacts(code, false);
    st.guideKey = '';
    setupFolds(st);
    scheduleMeasure(st);
    refreshCaret();
  };
  if (!facts && code.length > DEFER_ANALYSIS_CHARS) { scheduleMeasure(st); setTimeout(analyse, 0); }
  else analyse();
}

/** 超过这么多字符的代码，括号配对、竖线和折叠放到下一个任务（见 codeRendered） */
const DEFER_ANALYSIS_CHARS = 300_000;

// ── 代码折叠（2026-11-29 用户要求：所有跨行的 { } / [ ] 块，两栏各折各的） ──

/** 能折叠的行刚知道（pane-facts.ts）：标到已经填好的行上（之后才填的块在 chunkFilled 里标），按原文位置恢复这一栏之前的折叠 */
function setupFolds(st: PaneState): void {
  if (st.chunks && st.per) for (let ci = 0; ci < st.chunks.length; ci++) paintFolds(st, ci);
  else for (const line of foldableLines(st)) { const tr = filledRow(st, line); if (tr) foldClasses(st, tr, line); }
  const mem = st.foldKey ? foldMemory.get(st.foldKey) : undefined;
  if (!mem?.size || !st.origins) return;
  for (const line of foldableLines(st)) { const o = st.origins[line]; if (o !== undefined && o >= 0 && mem.has(o)) st.folded.add(line); }
  if (st.folded.size) applyFolds(st);
}

/** 第 line 行能折叠时：折叠后藏到哪一行（含）、行尾显示的提示 */
function foldAt(st: PaneState, line: number): { end: number; label: string } | null {
  const f = st.facts?.folds;
  if (!f) return null;
  for (let lo = 0, hi = f.length / 3 - 1; lo <= hi;) {
    const mid = (lo + hi) >> 1, at = f[3 * mid], end = f[3 * mid + 1];
    if (at === line) return { end, label: '⋯ ' + (end - line) + ' 行' + (f[3 * mid + 2] ? ' ' + st.code!.slice(st.starts[end], lineEnd(st, end)).trim() : '') };
    if (at < line) lo = mid + 1; else hi = mid - 1;
  }
  return null;
}
/** 能折叠的行，从上到下 */
const foldableLines = (st: PaneState): Int32Array => (st.facts?.folds ?? new Int32Array(0)).filter((_, i) => i % 3 === 0);

function allRows(st: PaneState): HTMLTableRowElement[] {
  if (!st.rows || st.rows.length === 0 || !st.rows[0].isConnected) st.rows = Array.from(st.pre.querySelectorAll<HTMLTableRowElement>('tr.code-row'));
  return st.rows;
}

/** 分块渲染时第 ci 块里的行（块还是空占位、或已经不在这一栏里时为 null） */
function chunkRows(st: PaneState, ci: number): HTMLCollectionOf<HTMLTableRowElement> | null {
  const c = st.chunks?.[ci];
  if (!c || c.parentNode !== st.pre) return null;
  const tb = (c.firstElementChild as HTMLTableElement | null)?.tBodies?.[0];
  return tb ? tb.rows : null;
}

/** 已经填好的第 line 行（不触发填充）：折叠等批量更新用 */
function filledRow(st: PaneState, line: number): HTMLTableRowElement | null {
  if (st.chunks && st.per) {
    const ci = Math.floor(line / st.per);
    return chunkRows(st, ci)?.[line - ci * st.per] ?? null;
  }
  return allRows(st)[line] ?? null;
}

/** 设好一行的折叠样式：能不能折叠、折叠着没有、藏没藏起来 */
function foldClasses(st: PaneState, tr: HTMLTableRowElement, line: number): void {
  const f = tr.classList.contains('foldable') ? null : foldAt(st, line);
  if (f) {
    tr.classList.add('foldable');
    const td = tr.cells[1];
    if (td) td.dataset.foldLabel = f.label;
  }
  const h = !!st.hidden && st.hidden[line] === 1;
  if (h !== tr.classList.contains('fold-hidden')) tr.classList.toggle('fold-hidden', h);
  const isFolded = st.folded.has(line) && !h;
  if (isFolded !== tr.classList.contains('folded')) tr.classList.toggle('folded', isFolded);
}

/**
 * 代码栏把第 ci 块的行填进去之后调用：这一块的行补上折叠样式（可折叠、已折叠、被折叠隐藏）。
 * 括号配对、竖线、光标都按行号和偏移算，不用补
 */
export function chunkFilled(pre: HTMLPreElement, ci: number): void {
  const st = states.get(pre);
  if (!st || !st.per) return;
  st.rows = null;
  if (st.facts?.folds.length) paintFolds(st, ci);
}
function paintFolds(st: PaneState, ci: number): void {
  const rows = chunkRows(st, ci);
  if (rows) for (let k = 0; k < rows.length; k++) foldClasses(st, rows[k], ci * st.per + k);
}

function toggleFold(st: PaneState, line: number): void {
  if (!foldAt(st, line)) return;
  if (st.folded.has(line)) st.folded.delete(line); else st.folded.add(line);
  applyFolds(st);
  rememberFolds(st);
}

function rememberFolds(st: PaneState): void {
  if (!st.foldKey || !st.origins) return;
  const set = new Set<number>();
  for (const l of st.folded) { const o = st.origins[l]; if (o !== undefined && o >= 0) set.add(o); }
  foldMemory.set(st.foldKey, set);
}

/** 按 folded 重算每行是否隐藏，并更新行、作用域竖线、贴边行号、分块的占位高度 */
function applyFolds(st: PaneState): void {
  const n = st.starts.length;
  const hidden = new Uint8Array(n);
  let any = false;
  for (const line of [...st.folded].sort((a, b) => a - b)) {
    if (hidden[line]) continue; // 外层已经折叠
    const f = foldAt(st, line);
    if (!f) continue;
    for (let i = line + 1; i <= f.end && i < n; i++) hidden[i] = 1;
    any = true;
  }
  st.hidden = any ? hidden : null;
  // 只改已经填好的行（还是空占位的块填的时候按 hidden 标，见 chunkFilled）
  if (st.chunks && st.per) {
    for (let ci = 0; ci < st.chunks.length; ci++) paintFolds(st, ci);
  } else {
    const rows = allRows(st);
    for (let i = 0; i < n; i++) { const tr = rows[i]; if (tr) foldClasses(st, tr, i); }
  }
  if (any) {
    const vis = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) vis[i + 1] = vis[i] + (hidden[i] ? 0 : 1);
    st.vis = vis;
  } else st.vis = null;
  // 作用域竖线：按可见行重新定位；起点被折叠的整条隐藏（只画可见区附近的）
  st.guideKey = '';
  renderGuides(st);
  // 贴边行号：只列可见行
  st.gutterKey = '';
  renderGutter(st);
  // 分块（content-visibility）的占位高度：屏幕外的块按可见行数占位，否则折叠后下面会留出空白。
  // 按块号算行范围（还是空占位的块没有行可数）
  if (st.chunks && st.per) {
    for (let ci = 0; ci < st.chunks.length; ci++) {
      const chunk = st.chunks[ci];
      if (chunk.parentNode !== st.pre) continue;
      const a = ci * st.per;
      const b = Math.min(n, a + st.per) - 1;
      if (b < a) continue;
      chunk.style.containIntrinsicBlockSize = st.vis ? rowsHeight(st.vis[b + 1] - st.vis[a]) : 'auto ' + rowsHeight(b - a + 1);
    }
    scheduleMeasure(st);
    return;
  }
  for (const chunk of Array.from(st.pre.querySelectorAll<HTMLElement>(':scope > .code-chunk'))) {
    const rs = chunk.querySelectorAll<HTMLTableRowElement>('tr.code-row');
    if (rs.length === 0) continue;
    const a = Number(rs[0].dataset.ln);
    const b = Number(rs[rs.length - 1].dataset.ln);
    if (!st.vis) { chunk.style.containIntrinsicBlockSize = 'auto ' + rowsHeight(rs.length); continue; }
    const v = st.vis[b + 1] - st.vis[a];
    chunk.style.containIntrinsicBlockSize = rowsHeight(v);
  }
  scheduleMeasure(st);
}

/** 断点跳转、搜索跳转等要显示某一行时：展开包住它的折叠 */
export function revealLine(pre: HTMLPreElement, line: number): void {
  const st = states.get(pre);
  if (!st || !st.hidden || !st.hidden[line]) return;
  for (const f of [...st.folded]) { const r = foldAt(st, f); if (r && f < line && line <= r.end) st.folded.delete(f); }
  applyFolds(st);
  rememberFolds(st);
}

/** 验收与调试用：某一栏可折叠的行与已折叠的行 */
export function foldState(pre: HTMLPreElement): { foldable: number[]; folded: number[] } | null {
  const st = states.get(pre);
  return st ? { foldable: [...foldableLines(st)], folded: [...st.folded].sort((a, b) => a - b) } : null;
}

/** 从 line 起按方向找可见的行 */
function visibleLine(st: PaneState, line: number, dir: number): number {
  if (!st.hidden) return line;
  const last = st.starts.length - 1;
  let l = line;
  while (l >= 0 && l <= last && st.hidden[l]) l += dir < 0 ? -1 : 1;
  if (l < 0 || l > last) { l = line; while (l >= 0 && l <= last && st.hidden[l]) l += dir < 0 ? 1 : -1; }
  return Math.max(0, Math.min(last, l));
}

// ── Ctrl+A 整栏选中（2026-11-29 用户反馈：全选时高亮出现得慢；颜色改成不太亮的蓝灰色） ──
// 真实选区会让分块渲染（content-visibility）的全部块都被当作「与用户相关」而一次排版、绘制，长文件要卡一下；
// 这里只给整栏加一个类、由 CSS 把代码行染成蓝灰色（立刻生效），复制时输出整栏代码（与真实全选复制的内容相同）
function selectAll(st: PaneState): void {
  clearAllSel();
  st.allSel = true;
  st.pre.classList.add('all-selected');
  const sel = window.getSelection();
  const a = domFromPos(st, 0, 0);
  if (sel && a) sel.collapse(a.node, a.offset);
}

function clearAllSel(): void {
  for (const st of states.values()) if (st.allSel) { st.allSel = false; st.pre.classList.remove('all-selected'); }
}

/** 验收与调试用：哪一栏处于整栏选中 */
export function allSelectedPane(): string | null {
  for (const st of states.values()) if (st.allSel) return st.pre.id;
  return null;
}

/**
 * 量行高与代码起点，定位覆盖层（作用域竖线、括号配对）与行号列；栏被隐藏时等显示出来（ResizeObserver）再量。
 * 2026-11-30 nhsa（3.4 MB）实测：原来读、写交替（写了覆盖层的 --rh / --ox 再读行号列的位置），每次都逼浏览器同步重算样式与排版，
 * 选一个大脚本时一次点击里调用 5 次、强制排版共约 2.8 秒，面板卡住。现在先把要读的位置全部读完，再写；值没变就不写。
 * 2026-12-30：行高按最后一块的位置平均（避免逐行累加的取整误差），不用为了量它把最后一块的行填上、排版出来
 */
function measure(st: PaneState): void {
  const { pre, layer } = st;
  if (!layer || pre.clientHeight === 0) return;
  const chunks = st.chunks ?? pre.getElementsByClassName('code-chunk'), several = chunks.length > 1;
  const first = st.chunks ? rowOf(st, 0) : pre.querySelector<HTMLTableRowElement>('tr.code-row');
  const last: Element | null = several ? chunks[chunks.length - 1] : pre.querySelector('tbody')?.lastElementChild ?? first;
  if (!first || !last) return;
  const td = first.cells[1];
  if (!td) return;
  // 一行的确切高度：第一次显示、改了缩放时才变，变了先让没画出来的块跟着换，下面读到的位置才是准的
  const h = first.getBoundingClientRect().height, prev = st.applied ?? (st.applied = {});
  if (h > 0 && st.rowH !== h) { st.rowH = h; pre.style.setProperty('--row-h', h + 'px'); }
  // ── 只读 ──
  const pr = pre.getBoundingClientRect();
  const fr = first.getBoundingClientRect();
  const lr = last.getBoundingClientRect();
  const padL = parseFloat(getComputedStyle(td).paddingLeft) || 0;
  const tdLeft = td.getBoundingClientRect().left;
  const pinTop = st.gutter ? (st.gutter.parentElement ? st.gutter.parentElement.getBoundingClientRect().top : pr.top) : 0;
  const gutterW = st.gutter ? first.cells[0].getBoundingClientRect().width : 0;
  const scrollTop = pre.scrollTop, scrollLeft = pre.scrollLeft, clientTop = pre.clientTop, clientLeft = pre.clientLeft;
  // 折叠后首尾之间隔着的是可见行数，不是行号差
  const ll = several ? (chunks.length - 1) * CODE_CHUNK_ROWS : Number((last as HTMLElement).dataset.ln);
  const span = st.vis ? st.vis[ll] - st.vis[0] : ll;
  const rh = span > 0 && !last.classList.contains('fold-hidden') ? (lr.top - fr.top) / span : fr.height;
  const ox = tdLeft - pr.left - clientLeft + scrollLeft + padL;
  const top = (fr.top - pr.top - clientTop + scrollTop) + 'px';
  // ── 只写变了的 ──
  st.rh = rh;
  st.ox = ox;
  if (prev.top !== top) { layer.style.top = top; prev.top = top; }
  if (prev.rh !== rh) { layer.style.setProperty('--rh', rh + 'px'); prev.rh = rh; }
  if (prev.ox !== ox) { layer.style.setProperty('--ox', ox + 'px'); prev.ox = ox; }
  if (st.gutter) {
    const gTop = fr.top - pinTop;
    const gW = gutterW + 'px';
    if (prev.gTop !== gTop) { prev.gTop = gTop; st.gutterKey = ''; }
    if (prev.gLh !== rh) { st.gutter.style.lineHeight = rh + 'px'; prev.gLh = rh; st.gutterKey = ''; }
    if (prev.gW !== gW) { st.gutter.style.width = gW; prev.gW = gW; }
    syncGutter(st);
    renderGutter(st);
    renderGutterMarks(st);
  }
  st.measured = true;
  if (prev.guideRh !== rh) { prev.guideRh = rh; st.guideKey = ''; }
  scheduleGuides(st);
}

/** 渲染、折叠之后要重新量：合并到下一帧做一次（同一帧里多次请求只量一次）；需要立即用到的地方看 st.measured 自己量 */
function scheduleMeasure(st: PaneState): void {
  st.measured = false;
  if (st.measureRaf) return;
  st.measureRaf = requestAnimationFrame(() => { st.measureRaf = 0; if (!st.measured) measure(st); refreshCaret(); });
}

function syncGutter(st: PaneState): void {
  const g = st.gutter;
  if (!g) return;
  // 位置由外层 sticky 元素负责；这里只在越过最左边时切换 visibility（不切 display：那会让整栏重排、重建无障碍树）
  const on = st.pre.scrollLeft > 0;
  if (on !== (g.dataset.on === '1')) {
    g.dataset.on = on ? '1' : '0';
    g.style.visibility = on ? 'visible' : 'hidden';
    renderGutter(st);
    renderGutterMarks(st);
  }
}

/**
 * 横向滚开着时，写出可见区上下 GUIDE_MARGIN 行的行号（折叠藏起来的不列）；窗口没变就不动 DOM。
 * 2026-12-30：原来第一次横向滚开时写出全部行号，nhsa 的 8.4 万行要多一次上百毫秒的排版
 */
function renderGutter(st: PaneState): void {
  const g = st.gutter;
  if (!g || g.dataset.on !== '1' || !st.rh) return;
  const { lo, hi, key } = guideWindow(st);
  if (key === st.gutterKey) return;
  st.gutterKey = key;
  const n = st.starts.length, gw = String(n).length, nums: string[] = [];
  // 第 lo 个可见行是哪一行
  let line = lo;
  if (st.vis) { let a = 0, b = n; while (a < b) { const mid = (a + b) >> 1; if (st.vis[mid + 1] <= lo) a = mid + 1; else b = mid; } line = a; }
  for (; line < n && nums.length < hi - lo; line++) if (!st.hidden?.[line]) nums.push(String(line + 1).padStart(gw, ' '));
  g.textContent = nums.join('\n');
  g.style.top = (st.applied?.gTop ?? 0) + lo * st.rh + 'px';
}

/** 贴边行号显示时，在断点行的位置画紫色块（与表格里断点行的行号格同样式）；不显示时清空 */
function renderGutterMarks(st: PaneState): void {
  const box = st.gmarks;
  const g = st.gutter;
  if (!box || !g) return;
  if (g.dataset.on !== '1' || !st.rh) { if (box.childElementCount) box.replaceChildren(); return; }
  // 2026-12-04：插件下的断点所在行（bp-line，蓝色标签）也画上
  const rows = st.pre.querySelectorAll<HTMLTableRowElement>('tr.code-row.pause-line, tr.code-row.bp-line');
  const gw = String(st.starts.length).length;
  const kids: HTMLElement[] = [];
  for (const row of Array.from(rows)) {
    const ln = Number(row.dataset.ln);
    if (row.classList.contains('fold-hidden')) continue;
    const idx = st.vis ? st.vis[ln] : ln;
    const d = document.createElement('div');
    d.className = 'gm' + (row.classList.contains('pause-line') ? ' gm-pause' : '') + (row.classList.contains('bp-line') ? ' gm-bp' : '');
    d.textContent = String(ln + 1).padStart(gw, ' ');
    d.style.top = idx * st.rh + 'px';
    d.style.height = st.rh + 'px';
    d.style.lineHeight = st.rh + 'px';
    kids.push(d);
  }
  box.replaceChildren(...kids);
  box.style.top = (st.applied?.gTop ?? 0) + 'px';
  box.style.width = g.style.width;
}

/** 断点行标出或清掉后调用：贴边行号上的高亮跟着更新 */
export function refreshGutterMarks(pre: HTMLPreElement): void {
  const st = states.get(pre);
  if (st) renderGutterMarks(st);
}

// ── 位置换算：DOM 位置 ↔（行，列） ──

function rowOf(st: PaneState, line: number): HTMLTableRowElement | null {
  // 分块渐进渲染：先把它所在的块填上，再按块号直接取
  if (st.chunks && st.per) {
    if (line < 0 || line >= st.starts.length) return null;
    const ci = Math.floor(line / st.per);
    st.fill?.(ci);
    return chunkRows(st, ci)?.[line - ci * st.per] ?? null;
  }
  // 代码分块渲染（每块一张表）：渲染时记下全部行，按行号直接取
  if (!st.rows || st.rows.length === 0 || !st.rows[0].isConnected) st.rows = Array.from(st.pre.querySelectorAll<HTMLTableRowElement>('tr.code-row'));
  const tr = st.rows[line];
  return tr && Number(tr.dataset.ln) === line ? tr : (st.pre.querySelector(`tr.code-row[data-ln="${line}"]`) as HTMLTableRowElement | null);
}

function lineEnd(st: PaneState, line: number): number {
  return line + 1 < st.starts.length ? st.starts[line + 1] - 1 : st.code!.length;
}
const lineLen = (st: PaneState, line: number): number => lineEnd(st, line) - st.starts[line];

function posFromDom(st: PaneState, node: Node | null, offset: number): { line: number; col: number } | null {
  if (!node || st.code === null || !st.pre.contains(node)) return null;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!el) return null;
  let tr = el.closest('tr.code-row') as HTMLTableRowElement | null;
  if (!tr) {
    // 选区端点落在两块之间（分块容器或表格上）：取这一块的第一行或最后一行
    if (el.classList.contains('code-chunk') || el.tagName === 'TABLE') {
      const rs = el.querySelectorAll<HTMLTableRowElement>('tr.code-row');
      if (rs.length === 0) return null;
      const atEnd = offset >= el.childNodes.length;
      const r = atEnd ? rs[rs.length - 1] : rs[0];
      const line = Number(r.dataset.ln);
      return atEnd ? { line, col: lineLen(st, line) } : { line, col: 0 };
    }
    // 选区端点落在 tbody 上：offset 指向第几个子节点
    if (el.tagName === 'TBODY') {
      const rows = (el as HTMLTableSectionElement).rows;
      const r = rows[Math.min(offset, rows.length - 1)];
      if (!r) return null;
      const line = Number(r.dataset.ln);
      return offset >= rows.length ? { line, col: lineLen(st, line) } : { line, col: 0 };
    }
    return null;
  }
  const line = Number(tr.dataset.ln);
  const td = tr.cells[1];
  if (!td || !td.contains(node)) {
    // 行号格里，或 tr 本身：行首 / 行尾
    if (node === tr && offset >= 2) return { line, col: lineLen(st, line) };
    return { line, col: 0 };
  }
  const r = document.createRange();
  r.setStart(td, 0);
  r.setEnd(node, offset);
  return { line, col: r.toString().length };
}

function domFromPos(st: PaneState, line: number, col: number): { node: Node; offset: number } | null {
  const tr = rowOf(st, line);
  const td = tr?.cells[1];
  if (!td) return null;
  const w = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
  let acc = 0;
  let last: Text | null = null;
  for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
    const len = t.data.length;
    if (col <= acc + len) return { node: t, offset: col - acc };
    acc += len;
    last = t;
  }
  return last ? { node: last, offset: last.data.length } : { node: td, offset: td.childNodes.length };
}

function charRange(st: PaneState, line: number, col: number): Range | null {
  const a = domFromPos(st, line, col);
  const b = domFromPos(st, line, col + 1);
  if (!a || !b) return null;
  // 字符刚好在两个文本节点的交界：起点放到后一个节点的开头
  const r = document.createRange();
  if (a.node !== b.node && a.node.nodeType === Node.TEXT_NODE && a.offset === (a.node as Text).data.length) {
    r.setStart(b.node, b.offset - 1);
  } else {
    r.setStart(a.node, a.offset);
  }
  r.setEnd(b.node, b.offset);
  return r;
}

// ── 光标 ──

function caretBox(st: PaneState, line: number, col: number): { x: number; y: number } | null {
  const tr = rowOf(st, line);
  if (!tr) return null;
  const pr = st.pre.getBoundingClientRect();
  let x = st.ox;
  if (col > 0) {
    const r = charRange(st, line, col - 1);
    const rect = r ? r.getBoundingClientRect() : null;
    if (rect && (rect.width > 0 || rect.right > 0)) x = rect.right - pr.left - st.pre.clientLeft + st.pre.scrollLeft;
  }
  const y = tr.getBoundingClientRect().top - pr.top - st.pre.clientTop + st.pre.scrollTop;
  return { x, y };
}

function refreshCaret(): void {
  const sel = window.getSelection();
  for (const st of states.values()) {
    if (!st.caret) continue;
    let show = false;
    if (sel && sel.rangeCount > 0 && sel.isCollapsed && document.activeElement === st.pre) {
      const p = posFromDom(st, sel.focusNode, sel.focusOffset);
      if (p) {
        if (!st.measured) measure(st);
        const box = caretBox(st, p.line, p.col);
        if (box) {
          show = true;
          const c = st.caret;
          c.style.left = Math.round(box.x) - 1 + 'px';
          c.style.top = box.y + 'px';
          c.style.height = (st.rh || 20) + 'px';
          // 光标移动后重新开始闪烁（移动时总是可见）
          c.classList.remove('on');
          void c.offsetWidth;
        }
      }
    }
    st.caret.classList.toggle('on', show);
  }
}

// ── 括号高亮 ──

let reapplyQueued = false;
/** 搜索、选词高亮拆分或合并了代码栏的文本节点之后调用：括号高亮按偏移重新建 Range */
export function refreshBraceHighlight(): void {
  if (active) queueReapply();
}

function queueReapply(): void {
  if (reapplyQueued) return;
  reapplyQueued = true;
  requestAnimationFrame(() => { reapplyQueued = false; paintActive(); });
}

function paintActive(): void {
  const reg = (globalThis as any).CSS?.highlights;
  const HighlightCtor = (globalThis as any).Highlight;
  if (!reg || !HighlightCtor) return;
  if (!active || active.st.code === null) { reg.delete(HL); return; }
  const { st, open, close } = active;
  const ranges: Range[] = [];
  for (const off of [open, close]) {
    const line = lineAtOffset(st, off);
    const r = charRange(st, line, off - st.starts[line]);
    if (r) ranges.push(r);
  }
  reg.set(HL, new HighlightCtor(...ranges));
}

function lineAtOffset(st: PaneState, off: number): number {
  let lo = 0;
  let hi = st.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (st.starts[mid] <= off) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** 竖线只画可见区上下这么多行（按可见行计） */
const GUIDE_MARGIN = 300;

/** 可见区上下各 GUIDE_MARGIN 行（按可见行计，折叠藏起来的不算）。按 GUIDE_MARGIN / 3 取整：小幅滚动窗口不变 */
function guideWindow(st: PaneState): { lo: number; hi: number; key: string } {
  const step = Math.max(1, Math.floor(GUIDE_MARGIN / 3));
  const lo = Math.floor(Math.max(0, Math.floor(st.pre.scrollTop / st.rh) - GUIDE_MARGIN) / step) * step;
  const hi = Math.ceil((Math.ceil((st.pre.scrollTop + st.pre.clientHeight) / st.rh) + GUIDE_MARGIN) / step) * step;
  return { lo, hi, key: lo + ':' + hi + ':' + (st.vis ? 'f' : 'n') };
}

/** 按当前滚动位置画出与可见区（上下各 GUIDE_MARGIN 行）相交的竖线；窗口没变就不动 DOM */
function renderGuides(st: PaneState): void {
  const layer = st.layer, list = st.facts?.guides;
  if (!layer || !list) return;
  if (!st.rh) { if (st.guideKey !== 'none') { layer.textContent = ''; st.guideOf.clear(); st.guideKey = 'none'; } return; }
  const { lo, hi, key } = guideWindow(st);
  if (key === st.guideKey) return;
  st.guideKey = key;
  let html = '';
  const shown: number[] = [];
  for (let i = 0; i < list.length; i += 4) {
    const from = list[i], to = list[i + 1];
    let top = from, cnt = to - from + 1;
    if (st.vis) {
      if (st.hidden && st.hidden[from]) continue;
      top = st.vis[from];
      cnt = st.vis[to + 1] - top;
      if (cnt <= 0) continue;
    }
    if (top > hi || top + cnt < lo) continue;
    html += '<div class="scope-guide" data-from="' + from + '" data-to="' + to + '" style="top:calc(var(--rh) * ' + top + ');height:calc(var(--rh) * ' + cnt + ');left:calc(var(--ox) + ' + list[i + 2] + 'ch)"></div>';
    shown.push(list[i + 3]);
  }
  layer.innerHTML = html;
  st.guideOf.clear();
  shown.forEach((open, k) => st.guideOf.set(open, layer.children[k] as HTMLElement));
  if (active && active.st === st) st.guideOf.get(active.open)?.classList.add('active');
}

function scheduleGuides(st: PaneState): void {
  if (st.guideRaf) return;
  st.guideRaf = requestAnimationFrame(() => { st.guideRaf = 0; renderGuides(st); renderGutter(st); });
}

function setActive(next: { st: PaneState; open: number; close: number } | null): void {
  if (active && next && active.st === next.st && active.open === next.open) return;
  if (active) active.st.guideOf.get(active.open)?.classList.remove('active');
  active = next;
  if (active) active.st.guideOf.get(active.open)?.classList.add('active');
  paintActive();
}

/** 配对表（[位置, 配对的位置, …]，按位置排）里 x 那一个配的是哪一个；没有 -1 */
function partnerOf(list: Int32Array | undefined, x: number): number {
  for (let lo = 0, hi = (list?.length ?? 0) / 2 - 1; lo <= hi;) {
    const mid = (lo + hi) >> 1, at = list![2 * mid];
    if (at === x) return list![2 * mid + 1];
    if (at < x) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

/** 光标紧挨着的已配对括号（{ } 以及 2026-12-01 起的 ( ) [ ]）：先看光标右边的字符，再看左边的 */
function braceAt(st: PaneState, line: number, col: number): { open: number; close: number } | null {
  const code = st.code!;
  const base = st.starts[line];
  for (const c of [col, col - 1]) {
    if (c < 0 || c >= lineLen(st, line)) continue;
    const off = base + c, ch = code[off];
    if (!'{}()[]'.includes(ch)) continue;
    const isOpen = '{(['.includes(ch), other = partnerOf(isOpen ? st.facts?.byOpen : st.facts?.byClose, off);
    if (other >= 0) return isOpen ? { open: off, close: other } : { open: other, close: off };
  }
  return null;
}

function onSelectionChange(): void {
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) clearAllSel();
  let st: PaneState | null = null;
  if (sel && sel.rangeCount > 0) for (const s of states.values()) if (s.code !== null && sel.focusNode && s.pre.contains(sel.focusNode)) st = s;
  if (st && sel && sel.isCollapsed) {
    const p = posFromDom(st, sel.focusNode, sel.focusOffset);
    if (p) {
      if (!expected || expected.st !== st || expected.line !== p.line || expected.col !== p.col) st.goalCol = null;
      expected = null;
      const b = braceAt(st, p.line, p.col);
      setActive(b ? { st, ...b } : null);
    }
  }
  refreshCaret();
}

// ── 键盘 ──

const isWord = (c: string): boolean => /[\w$À-￿]/.test(c);

function onKey(st: PaneState, e: KeyboardEvent): void {
  if (st.code === null) return;
  const sel = window.getSelection();
  if (!sel) return;
  const mod = e.ctrlKey || e.metaKey;
  const last = st.starts.length - 1;
  if (mod && (e.key === 'a' || e.key === 'A')) {
    e.preventDefault();
    selectAll(st);
    return;
  }
  if (e.key === 'Escape' && st.allSel) { clearAllSel(); return; }
  if (st.allSel && !mod && e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Meta' && e.key !== 'Alt') clearAllSel();
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'];
  if (!keys.includes(e.key) || e.altKey) return;
  const cur = sel.rangeCount > 0 ? posFromDom(st, sel.focusNode, sel.focusOffset) : null;
  if (!cur) return; // 光标不在这一栏：保留浏览器默认的滚动
  e.preventDefault();
  const shift = e.shiftKey;
  let { line, col } = cur;
  // 有选中范围、不按 Shift 时左右键先收拢到范围的起点或终点
  if (!shift && !sel.isCollapsed && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    const r = sel.getRangeAt(0);
    const edge = e.key === 'ArrowLeft' ? posFromDom(st, r.startContainer, r.startOffset) : posFromDom(st, r.endContainer, r.endOffset);
    if (edge) ({ line, col } = edge);
  } else {
    const text = st.code.slice(st.starts[line], lineEnd(st, line));
    const vertical = e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'PageUp' || e.key === 'PageDown';
    if (vertical) {
      const goal = st.goalCol ?? col;
      const page = Math.max(1, Math.floor(st.pre.clientHeight / (st.rh || 20)) - 1);
      const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : e.key === 'PageUp' ? -page : page;
      line = Math.max(0, Math.min(last, line + step));
      line = visibleLine(st, line, step);
      col = Math.min(goal, lineLen(st, line));
      st.goalCol = goal;
    } else {
      st.goalCol = null;
      if (e.key === 'ArrowLeft') {
        if (col === 0) { if (line > 0) { line = visibleLine(st, line - 1, -1); col = lineLen(st, line); } }
        else if (mod) { let c = col; while (c > 0 && !isWord(text[c - 1])) c--; while (c > 0 && isWord(text[c - 1])) c--; col = c; }
        else col--;
      } else if (e.key === 'ArrowRight') {
        if (col >= text.length) { if (line < last) { line = visibleLine(st, line + 1, 1); col = 0; } }
        else if (mod) { let c = col; while (c < text.length && !isWord(text[c])) c++; while (c < text.length && isWord(text[c])) c++; col = c; }
        else col++;
      } else if (e.key === 'Home') {
        if (mod) { line = 0; col = 0; }
        else { const first = text.length - text.trimStart().length; col = col === first ? 0 : first; }
      } else if (e.key === 'End') {
        if (mod) { line = last; col = lineLen(st, last); }
        else col = text.length;
      }
    }
  }
  const to = domFromPos(st, line, col);
  if (!to) return;
  expected = { st, line, col };
  if (shift && sel.anchorNode && st.pre.contains(sel.anchorNode)) sel.setBaseAndExtent(sel.anchorNode, sel.anchorOffset, to.node, to.offset);
  else sel.collapse(to.node, to.offset);
  ensureVisible(st, line, col);
}

function ensureVisible(st: PaneState, line: number, col: number): void {
  const box = caretBox(st, line, col);
  if (!box) return;
  const pre = st.pre;
  const rh = st.rh || 20;
  if (box.y < pre.scrollTop) pre.scrollTop = box.y;
  else if (box.y + rh > pre.scrollTop + pre.clientHeight) pre.scrollTop = box.y + rh - pre.clientHeight;
  // 左边有固定的行号栏：光标要落在行号栏右边
  const gutter = Math.max(0, st.ox - 16);
  if (box.x < pre.scrollLeft + gutter + 8) pre.scrollLeft = Math.max(0, box.x - gutter - 40);
  else if (box.x > pre.scrollLeft + pre.clientWidth - 8) pre.scrollLeft = box.x - pre.clientWidth + 40;
}

// ── 双击选词：Windows 上浏览器会把词后面的空格一起选上（「智能选择」），这里收回到词本身 ──

function trimWordSelection(st: PaneState): void {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed || st.code === null) return;
  const r = sel.getRangeAt(0);
  const a = posFromDom(st, r.startContainer, r.startOffset);
  const b = posFromDom(st, r.endContainer, r.endOffset);
  if (!a || !b || a.line !== b.line) return;
  const text = st.code.slice(st.starts[a.line] + a.col, st.starts[b.line] + b.col);
  const lead = text.length - text.trimStart().length;
  const trail = text.length - text.trimEnd().length;
  if ((lead === 0 && trail === 0) || lead + trail >= text.length) return;
  const s = domFromPos(st, a.line, a.col + lead);
  const e = domFromPos(st, b.line, b.col - trail);
  if (s && e) sel.setBaseAndExtent(s.node, s.offset, e.node, e.offset);
}

// ── 复制：按显示的代码文本输出，不带行号，行与行之间用换行 ──

function onCopy(e: ClipboardEvent): void {
  for (const st of states.values()) {
    if (st.allSel && st.code !== null && e.clipboardData) { e.clipboardData.setData('text/plain', st.code); e.preventDefault(); return; }
  }
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed || !e.clipboardData) return;
  const r = sel.getRangeAt(0);
  for (const st of states.values()) {
    if (st.code === null || !st.pre.contains(r.startContainer) || !st.pre.contains(r.endContainer)) continue;
    const a = posFromDom(st, r.startContainer, r.startOffset);
    let b = posFromDom(st, r.endContainer, r.endOffset);
    if (!a || !b) return;
    // 2026-11-29 用户：折叠后光标只能到折叠行的 { 后面，复制不到被折叠的部分。
    // 选区终点在折叠行的行尾时，复制一直延伸到被折叠部分的最后一行（含收尾的 }）
    const fb = st.folded.has(b.line) ? foldAt(st, b.line) : null;
    if (fb && b.col >= lineLen(st, b.line)) b = { line: fb.end, col: lineLen(st, fb.end) };
    const from = st.starts[a.line] + Math.min(a.col, lineLen(st, a.line));
    const to = st.starts[b.line] + Math.min(b.col, lineLen(st, b.line));
    e.clipboardData.setData('text/plain', st.code.slice(from, to));
    e.preventDefault();
    return;
  }
}

/**
 * 左栏选中表达式求值用（2026-12-01 用户：选中后鼠标悬停显示值）：这一栏当前选区的起止行列、选中的文字，
 * 以及这一栏的代码与「行 → 原文偏移」表。没有选区、选区不在这一栏、或是 Ctrl+A 全选时返回 null
 */
export function paneSelection(pre: HTMLPreElement): { from: { line: number; col: number }; to: { line: number; col: number }; fromOffset: number; toOffset: number; text: string; code: string; fromLineText: string; origins: number[] | null } | null {
  const st = states.get(pre);
  if (!st || st.code === null || st.allSel) return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const r = sel.getRangeAt(0);
  if (!pre.contains(r.startContainer) || !pre.contains(r.endContainer)) return null;
  const a = posFromDom(st, r.startContainer, r.startOffset);
  const b = posFromDom(st, r.endContainer, r.endOffset);
  if (!a || !b) return null;
  const from = st.starts[a.line] + Math.min(a.col, lineLen(st, a.line));
  const to = st.starts[b.line] + Math.min(b.col, lineLen(st, b.line));
  if (to <= from) return null;
  const ls = st.starts[a.line];
  return { from: a, to: b, fromOffset: from, toOffset: to, text: st.code.slice(from, to), code: st.code, fromLineText: st.code.slice(ls, ls + lineLen(st, a.line)), origins: st.origins };
}

/** 这一栏代码里 [start, end) 对应的文字范围（跨行时按行分段；被折叠的行跳过）。两栏互相定位时高亮用 */
export function paneRanges(pre: HTMLPreElement, start: number, end: number): Range[] {
  const st = states.get(pre);
  if (!st || st.code === null || end <= start) return [];
  const out: Range[] = [];
  const la = lineAtOffset(st, start);
  const lb = lineAtOffset(st, Math.max(start, end - 1));
  for (let ln = la; ln <= lb && ln - la < 400; ln++) {
    const a = ln === la ? start - st.starts[ln] : 0;
    const b = ln === lb ? end - st.starts[ln] : lineLen(st, ln);
    if (b <= a) continue;
    const s1 = domFromPos(st, ln, a);
    const e1 = domFromPos(st, ln, b);
    if (!s1 || !e1) continue;
    const r = document.createRange();
    r.setStart(s1.node, s1.offset);
    r.setEnd(e1.node, e1.offset);
    out.push(r);
  }
  return out;
}

/** 这一栏代码里偏移所在的行 */
export function paneLineAt(pre: HTMLPreElement, offset: number): number {
  const st = states.get(pre);
  return st && st.code !== null ? lineAtOffset(st, offset) : -1;
}
/** 第 line 行在这一栏代码里从哪里开始；没有这一行（最后一行的下一行）时在代码末尾之后 */
export function paneStart(pre: HTMLPreElement, line: number): number {
  const st = states.get(pre);
  return st && st.code !== null ? st.starts[line] ?? st.code.length + 1 : 0;
}

/**
 * 这一栏第 line 行的元素（没有这一行时为 null）。分块渐进渲染时先把它所在的块填上：
 * 跳转、断点行、两栏对齐等要用到某一行时调用
 */
export function paneRow(pre: HTMLPreElement, line: number): HTMLTableRowElement | null {
  const st = states.get(pre);
  if (!st || st.code === null) return pre.querySelector<HTMLTableRowElement>(`tr.code-row[data-ln="${line}"]`);
  return rowOf(st, line);
}

/** 同 paneRow，但不填块：还没填上的行返回 null（一次标很多行时用，没填的块填的时候再标） */
export function paneFilledRow(pre: HTMLPreElement, line: number): HTMLTableRowElement | null {
  const st = states.get(pre);
  if (!st || st.code === null) return pre.querySelector<HTMLTableRowElement>(`tr.code-row[data-ln="${line}"]`);
  if (line < 0 || line >= st.starts.length) return null;
  return filledRow(st, line);
}

/** 这一栏正显示着的就是这份代码，行对应的原文位置、记折叠用的键也一样：不用重新渲染 */
export function paneShows(pre: HTMLPreElement, code: string, fold?: { key: string; origins: number[] | null }): boolean {
  const st = states.get(pre), to = fold?.origins ?? null;
  if (!st || st.code !== code || st.foldKey !== (fold?.key ?? null) || !pre.querySelector('tr.code-row')) return false;
  return st.origins === to || (!!st.origins && !!to && st.origins.length === to.length && st.origins.every((o, i) => o === to[i]));
}

/** 这一栏代码的行数（还没渲染代码时为 0）；分块渐进渲染时不等于已经填上的行数 */
export function paneLineCount(pre: HTMLPreElement): number {
  const st = states.get(pre);
  return st && st.code !== null ? st.starts.length : 0;
}

/** 这一栏现在显示的代码（还没渲染代码时为 null）：跳转到别的脚本时用来等左栏换好 */
export function paneCodeText(pre: HTMLPreElement): string | null {
  const st = states.get(pre);
  return st && st.code !== null && pre.querySelector('tr.code-row') ? st.code : null;
}

/** 验收与调试用：当前高亮的一对括号所在的行列 */
export function activeBraces(): { pane: string; open: [number, number]; close: [number, number] } | null {
  if (!active) return null;
  const { st, open, close } = active;
  const lo = lineAtOffset(st, open);
  const lc = lineAtOffset(st, close);
  return { pane: st.pre.id, open: [lo, open - st.starts[lo]], close: [lc, close - st.starts[lc]] };
}
