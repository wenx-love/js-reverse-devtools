/**
 * 右栏的「原始源码」：盖在还原后代码上面，显示 source map 里带着的打包之前的文件。选文件、随断点和跳转一起走、行号对回脚本。
 * 盖着的时候底下的还原后代码照常更新、滚动，切回去就是最新的
 */
import { generatedAt, isVendorSource, originalNear, sourceLabel, type SourceMapData } from '../../../core/source-map.js';
import type { Script } from './types.js';
import { btnMapped, codeMapped, codeOriginal, codeRecovered, mappedBox, mappedFile, mappedNote } from './dom.js';
import { shortUrl } from './text.js';
import { setStatus } from './log.js';
import { session } from './session.js';
import { renderCodeWithLineNumbers } from './code-panes.js';
import { clearSearch, rowOrigin, searchAgain, searchStates } from './pane-search.js';
import { applyPauseMark, isPauseScript } from './pause-rows.js';
import { flashRow, revealOffset } from './jump.js';
import { turnToPane } from './locate.js';
import { declaredMap, diffText, loadMap, mapOf } from './source-maps.js';
import { lineStartsOfScript } from './field-origin.js';

let shown: { sc: Script; map: SourceMapData; src: number } | null = null;
/** 用户打开着「原始源码」：换到别的脚本时，有 source map 的接着看原始源码 */
let want = false;

const posOf = (sc: Script, offset: number): { line: number; column: number } => {
  const starts = lineStartsOfScript(sc);
  let l = 0;
  for (let hi = starts.length - 1; l < hi;) { const mid = (l + hi + 1) >> 1; if (starts[mid] <= offset) l = mid; else hi = mid - 1; }
  return { line: l, column: offset - starts[l] };
};
function near(offset: number): { src: number; line: number } | null {
  if (!shown) return null;
  const p = posOf(shown.sc, offset);
  return originalNear(shown.map, p.line, p.column);
}

/** 用户现在看着哪里：看得见的定位行、断点行，没有就是屏幕中间那一行 */
function lookingAt(sc: Script): number {
  const pre = codeRecovered.clientHeight > 0 && typeof sc.recovered === 'string' ? codeRecovered : codeOriginal, box = pre.getBoundingClientRect();
  const seen = (sel: string): boolean => { const r = pre.querySelector(sel)?.getBoundingClientRect(); return !!r && r.bottom > box.top && r.top < box.bottom; };
  if (session.lastJump?.sc === sc && seen('tr.code-row.jump-line')) return session.lastJump.offset;
  if (session.pauseMark && isPauseScript(sc) && seen('tr.code-row.pause-line')) return session.pauseMark.offset;
  for (const dy of [0, 24, -24]) {
    const row = document.elementsFromPoint(box.left + Math.min(box.width / 2, 120), box.top + box.height / 2 + dy).map((e) => e.closest('tr.code-row')).find((r) => !!r && pre.contains(r)) as HTMLElement | undefined;
    const o = row ? rowOrigin(pre, Number(row.dataset.ln)) : -1;
    if (o >= 0) return o;
  }
  return -1;
}

function listFiles(map: SourceMapData): void {
  const groups = [document.createElement('optgroup'), document.createElement('optgroup')];
  groups[0].label = '业务代码';
  groups[1].label = '第三方、打包工具的代码';
  map.sources.forEach((f, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = sourceLabel(map, i) + (f.content === null ? '（没有源码）' : '');
    groups[isVendorSource(f) ? 1 : 0].append(o);
  });
  mappedFile.replaceChildren(...groups.filter((g) => g.children.length));
}
function showFile(src: number): void {
  if (!shown) return;
  shown.src = src;
  const f = shown.map.sources[src];
  mappedFile.value = String(src);
  mappedFile.title = f.url;
  const code = f.content ?? '// source map 里没有带这个文件的源码，只知道位置：\n// ' + sourceLabel(shown.map, src);
  renderCodeWithLineNumbers(codeMapped, code, { key: shown.sc.url + '|src|' + f.url, origins: null });
  codeMapped.scrollTo(0, 0);
}
function flash(line: number, sticky: boolean): void {
  if (shown && shown.map.sources[shown.src].content !== null) flashRow(codeMapped, line, sticky);
}

/** 盖上去。offset：打开到脚本原文的这一处；不给就是现在看着的地方 */
function show(sc: Script, map: SourceMapData, offset?: number): void {
  const at = offset ?? lookingAt(sc);
  session.bytecode?.uncover();
  if (shown?.map !== map) listFiles(map);
  shown = { sc, map, src: shown?.map === map ? shown.src : -1 };
  const o = at >= 0 ? near(at) : null;
  const first = map.sources.findIndex((f) => f.content !== null && !isVendorSource(f));
  const src = o?.src ?? Math.max(0, first);
  mappedBox.hidden = false;
  btnMapped.setAttribute('aria-pressed', 'true');
  const warn = diffText(mapOf(sc) ?? { map });
  mappedNote.textContent = warn || map.sources.length + ' 个文件';
  mappedNote.title = warn;
  mappedNote.classList.toggle('warn', !!warn);
  if (shown.src !== src) showFile(src);
  moveSearch(codeMapped);
  applyPauseMark(sc, false);
  if (o) flash(o.line, true);
}
/** 收起来，露出还原后代码；停在同一处 */
function hide(keepPlace: boolean): void {
  const was = shown, line = was ? middleLine() : -1;
  shown = null;
  mappedBox.hidden = true;
  btnMapped.setAttribute('aria-pressed', 'false');
  moveSearch(codeRecovered);
  if (keepPlace && was && line >= 0 && was.sc === session.activeScript) {
    const g = generatedAt(was.map, was.src, line);
    if (g) revealOffset(was.sc, lineStartsOfScript(was.sc)[g.line] + g.column);
  }
}
function middleLine(): number {
  const box = codeMapped.getBoundingClientRect();
  const mark = [...codeMapped.querySelectorAll<HTMLElement>('tr.code-row.jump-line, tr.code-row.pause-line')].find((r) => { const b = r.getBoundingClientRect(); return b.bottom > box.top && b.top < box.bottom; });
  const row = mark ?? (document.elementFromPoint(box.left + 120, box.top + box.height / 2)?.closest('tr.code-row') as HTMLElement | null);
  return row && codeMapped.contains(row) ? Number(row.dataset.ln) : -1;
}
/** 右栏的搜索框搜的是看得见的那一份 */
export function moveSearch(pre: HTMLPreElement): void {
  const st = searchStates.recovered;
  if (st.pre === pre) return;
  clearSearch('recovered');
  st.pre = pre;
  searchAgain(pre);
}

function paintButton(sc: Script | null): void {
  const m = sc ? mapOf(sc) : null, told = !!sc && !!declaredMap(sc);
  btnMapped.disabled = !sc;
  btnMapped.classList.toggle('ready', !!m);
  btnMapped.title = m ? '看打包之前的原始源码（source map 里带着 ' + m.map.sources.length + ' 个文件）'
    : told ? '这个脚本写了 source map：点一下取来，看打包之前的原始源码'
      : '这个脚本没有写 source map。点一下试着向网站要「脚本地址.map」（请求一次）';
}
async function open(sc: Script, offset?: number): Promise<void> {
  if (!mapOf(sc)) setStatus('正在取 ' + shortUrl(sc.url) + ' 的 source map…');
  const r = await loadMap(sc, true);
  if (session.activeScript !== sc) return;
  paintButton(sc);
  if (!r.ok) { setStatus('没有原始源码：' + r.why); return; }
  want = true;
  // 单栏布局下右栏可能没显示着：先记下现在看着哪里，再切过去
  const at = offset ?? lookingAt(sc);
  turnToPane(codeRecovered);
  show(sc, r.map, at);
  setStatus('右栏是打包之前的原始源码（' + shortUrl(sc.url) + ' 的 source map，' + r.map.sources.length + ' 个文件）' + (r.diff ? '。' + diffText(r) : ''));
}

/** 选中了一个脚本（或它的 source map 地址刚知道）：写了 source map 的现在就取；没写的不发请求 */
export function offerSourceMap(sc: Script | null): void {
  if (shown && shown.sc !== sc) hide(false);
  paintButton(sc);
  if (!sc || !declaredMap(sc)) return;
  void loadMap(sc).then((r) => {
    if (session.activeScript !== sc) return;
    paintButton(sc);
    if (r.ok && want && !shown) show(sc, r.map);
  });
}

export function wireMappedView(): void {
  session.mapped = {
    showing: (sc) => shown?.sc === sc,
    lineOf: (offset, turn) => {
      const o = near(offset);
      if (!shown || !o) return -1;
      if (o.src !== shown.src) { if (!turn) return -1; showFile(o.src); }
      return shown.map.sources[o.src].content === null ? -1 : o.line;
    },
    offsetOf: (line, column) => {
      const g = shown && generatedAt(shown.map, shown.src, line, column);
      return shown && g ? (lineStartsOfScript(shown.sc)[g.line] ?? -1) + g.column : -1;
    },
    follow: (sc, offset, sticky) => {
      const line = shown?.sc === sc ? session.mapped!.lineOf(offset, true) : -1;
      if (line >= 0) flash(line, sticky);
    },
    want: (sc, offset) => {
      want = true;
      if (session.activeScript === sc && shown?.sc !== sc) void open(sc, offset);
    },
    close: () => { want = false; if (shown) hide(false); },
  };
  btnMapped.addEventListener('click', () => {
    const sc = session.activeScript;
    if (shown) { want = false; hide(true); } else if (sc) void open(sc);
  });
  document.getElementById('mapped-back')?.addEventListener('click', () => { want = false; hide(true); });
  mappedFile.addEventListener('change', () => { showFile(Number(mappedFile.value)); applyPauseMark(shown?.sc ?? null, false); });
  // 点行号：左栏跳到这一行打包以后的地方
  codeMapped.addEventListener('click', (e) => {
    const td = (e.target as Element | null)?.closest?.('td.line-num'), row = td?.closest<HTMLElement>('tr.code-row');
    if (!row || !shown || row.classList.contains('foldable')) return;
    const at = session.mapped!.offsetOf(Number(row.dataset.ln), 0);
    if (at < 0) { setStatus('这一行没有留在打包以后的代码里'); return; }
    revealOffset(shown.sc, at);
  });
  paintButton(session.activeScript);
}
