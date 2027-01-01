/**
 * 断点时行尾的值、定值，点开看完整内容
 */
import { parseStruct, arrayNeedsRows, structSummary, type StructParts } from '../object-preview.js';
import { lineStartOffsets } from '../../../core/generator.js';
import { highlightLines } from '../highlight.js';
import { lineForOffset } from '../line-map.js';
import { unpackSpans, type PackedSpans } from '../../../core/packed-spans.js';
import type { LoadStability } from '../../../core/restored-view.js';
import type { Script } from './types.js';
import { chunkMarks, rowsOf } from './chunk-marks.js';
import { codeBytecode, codeOriginal, codeRecovered } from './dom.js';
import { esc } from './text.js';
import type { StopValues } from './value-text.js';
import { session } from './session.js';
import { fieldObsByUrl, fixedDeclsOf, globalValuesByUrl, loadKeyOf, loadStatus, nameEvidenceByUrl, observedKeyByUrl, pauseSnaps, structuralByUrl, wireRequests } from './semantic-store.js';
import { callSandbox } from './format-worker.js';
import { decodedSpansOf, fnFormatCache } from './selection.js';

export function clearSemanticEvidence(): void {
  fieldObsByUrl.clear();
  observedKeyByUrl.clear();
  pauseSnaps.length = 0;
  wireRequests.length = 0;
  nameEvidenceByUrl.clear();
  structuralByUrl.clear();
  session.inlinePause = null;
  session.branchPause = null;
  constValuesByUrl.clear();
  globalValuesByUrl.clear();
}
export function fixedValuesFor(script: Script): { declStart: number; value: string; kind: ConstKind; loads: LoadStability }[] {
  const m = constValuesByUrl.get(script.url);
  const fixed = fixedDeclsOf(script);
  if (!m || !fixed.size) return [];
  const out: { declStart: number; value: string; kind: ConstKind; loads: LoadStability }[] = [];
  for (const d of fixed) { const v = m.get(d); if (v && !v.truncated) out.push({ declStart: d, value: v.value, kind: v.kind, loads: loadStatus(loadKeyOf(script, d)) }); }
  return out;
}
const INLINE_MAX = 6;

// ── 定值（2026-11-29 用户：「_0x528173 不是定值吗？哪些是定值显示出来，太长用省略号，点一下上方出现完整的值」） ──
// 还原视图按加密库参数约定认出、且从未重新赋值的 key / iv / 密钥文本等（script._cryptoConstants）；
// 断点时读到一次值后整个页面期间都显示（定值不会变），在两栏里出现这个名字的每一行行尾。点行尾在上方弹出完整的值
type ConstKind = 'string' | 'number' | 'boolean';
export const constValuesByUrl = new Map<string, Map<number, { value: string; kind: ConstKind; truncated: boolean }>>();
const CONST_SHORT = 28;
function constDisplay(v: { value: string; kind: ConstKind; truncated: boolean }): { short: string; full: string } {
  const full = v.kind === 'string' ? JSON.stringify(v.value) + (v.truncated ? '（读到的值被截断在 2000 字符）' : '') : v.value;
  const body = v.kind === 'string' ? JSON.stringify(v.value.length > CONST_SHORT ? v.value.slice(0, CONST_SHORT) : v.value) : v.value;
  const short = v.kind === 'string' && v.value.length > CONST_SHORT ? body.slice(0, -1) + '…"' : body;
  return { short, full };
}
/**
 * 2026-12-01 用户：「代码最后的黄色写在注释 // 原名… 的前面，点击黄色的那些值可以展开」。
 * 黄色说明不再用整行的 ::after（只能排在行尾、注释后面），改成在行尾 // 注释前面插一个空元素，文字用它的 ::before 画：
 * 元素里没有文字节点，复制、搜索、光标、行列换算都不受影响。行被重新上色（innerHTML 换掉）后重新标一遍，由 placeInlineMarker 补回。
 * 点它弹出这一行每一项的完整值（可选中复制）。
 */
export interface InlineItem { name: string; full: string; ref?: { objectId: string; pauseId: number } }
export const inlineItemsOfTd = new WeakMap<Element, InlineItem[]>();
export function placeInlineMarker(td: Element): void {
  const text = td.getAttribute('data-inline');
  let m = td.querySelector(':scope > .inl') as HTMLElement | null;
  if (!text) { m?.remove(); return; }
  if (!m) { m = document.createElement('span'); m.className = 'inl'; m.title = '点开看完整的值'; }
  m.setAttribute('data-inline', text);
  // 行尾的 // 注释前面；整行只有注释、或注释后面还有代码时放在行尾
  let before: Node | null = null;
  const coms = td.querySelectorAll(':scope > .tk-com');
  const last = coms[coms.length - 1] as HTMLElement | undefined;
  if (last && (last.textContent || '').startsWith('//')) {
    let tail = true;
    for (let n = last.nextSibling; n; n = n.nextSibling) if (n !== m && (n.textContent || '').trim()) { tail = false; break; }
    let head = false;
    for (let n = td.firstChild; n && n !== last; n = n.nextSibling) if (n !== m && (n.textContent || '').trim()) { head = true; break; }
    if (tail && head) before = last;
  }
  if (m.parentNode !== td || m.nextSibling !== before) td.insertBefore(m, before);
}
/**
 * 一栏的行尾说明：哪一行写什么。decorateInline 每次按当时的状态给每栏排一份，看得见附近的行马上标，别的滚到附近时按它标。
 * 2026-12-30：原来每次都在全部行上清一遍、再标一遍，nhsa 的两栏各 8.4 万行，断点停一次为它卡一秒多
 */
interface InlinePlan { decorate(row: HTMLTableRowElement, ln: number): void }
const plans = new WeakMap<HTMLElement, InlinePlan>();
/** 标过的行：换一份之前先清干净 */
const marked = new Map<HTMLElement, Set<HTMLTableRowElement>>();
const inlineMarks = chunkMarks((pre, chunk) => {
  const plan = plans.get(pre), rows = rowsOf(chunk);
  if (!plan || !rows.length) return;
  const base = Number(rows[0].dataset.ln);
  for (let i = 0; i < rows.length; i++) plan.decorate(rows[i], base + i);
}, { gone: drop });
function drop(pre: HTMLElement): void { plans.delete(pre); marked.delete(pre); }
/** 改名后的名字 → 原名（按声明位置排好）、原名 → 新名字。一份还原视图只排一次：可读名字有几万个 */
interface Renames { back: Map<string, { original: string; declStart: number }[]>; shown: Map<string, string> }
const renamesOf = new WeakMap<object, Renames>();
function renamesIn(list: { original: string; renamedTo: string; declStart: number }[]): Renames {
  let got = renamesOf.get(list);
  if (got) return got;
  got = { back: new Map(), shown: new Map() };
  for (const r of list) {
    const same = got.back.get(r.renamedTo);
    if (same) same.push(r); else got.back.set(r.renamedTo, [r]);
    got.shown.set(r.original, r.renamedTo);
  }
  for (const same of got.back.values()) same.sort((a, b) => a.declStart - b.declStart);
  renamesOf.set(list, got);
  return got;
}
const NO_RENAMES: [] = [];

/**
 * 停在断点上、右栏还没换上新的还原视图时，核对过的解码值先写在左栏的行尾：_0x29ae5c(732, "APtb") = "Signature"（2026-12-30）。
 * 值不到半秒就核对完了，几百 KB 的脚本生成一次视图要几秒。右栏里已经有的不写；新的换上以后全部撤掉
 */
const decodedEarly = new WeakMap<Script, PackedSpans>();
export function showDecodedEarly(sc: Script, spans: PackedSpans): void {
  if (decodedSpansOf.get(sc) === spans) return;
  decodedEarly.set(sc, spans);
  if (session.activeScript === sc && session.inlinePause?.url === sc.url) decorateInline();
}
/** 右栏换上了新的视图 */
export function dropDecodedEarly(sc: Script): void { decodedEarly.delete(sc); }
const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n) + '…' : s);
/** 原文 [from, to) 这一行里要先写的：调用的写法、值。shown：右栏里已经换上的 */
export function decodedInRow(source: string, early: PackedSpans, shown: PackedSpans | undefined, from: number, to: number): { call: string; value: string }[] {
  const out: { call: string; value: string }[] = [];
  for (const d of unpackSpans(early, from, to)) {
    if (shown && unpackSpans(shown, d.start, d.end).some((x) => x.start === d.start && x.end === d.end)) continue;
    if (out.push({ call: source.slice(d.start, d.end).replace(/\s+/g, ' '), value: d.text }) >= INLINE_MAX) break;
  }
  return out;
}

/** 一行里的名字：注释和字符串里的不算 */
const withoutText = (raw: string): string => raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""').replace(/\/\/.*$/, '');
/** 这一行（去掉了注释和字符串的）用到的变量此刻的值，最多 INLINE_MAX 个。used：已经写过的名字；keyOf：代码里的名字 → 读到的名字 */
function valuesIn(text: string, v: StopValues, used: Set<string>, keyOf: (shown: string) => string): { part: string; item: InlineItem }[] {
  const out: { part: string; item: InlineItem }[] = [];
  // 对象字段：name.field（右栏解码后是点号写法），有断点时读到的字段值就显示
  for (const m of text.matchAll(/(^|[^\w$.])([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)/g)) {
    const shown = m[2] + '.' + m[3];
    if (used.has(shown)) continue;
    const key = keyOf(m[2]) + '.' + m[3], value = v.map.get(key);
    if (value === undefined) continue;
    used.add(shown);
    if (out.push({ part: shown + ' = ' + value, item: { name: shown, full: v.full.get(key) ?? value } }) >= INLINE_MAX) break;
  }
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    if (out.length >= INLINE_MAX) break;
    const shown = m[0];
    if (used.has(shown) || (m.index! > 0 && text[m.index! - 1] === '.')) continue;
    const key = keyOf(shown), value = v.map.get(key), ref = v.refs.get(key);
    if (value === undefined) continue;
    used.add(shown);
    out.push({ part: shown + ' = ' + value, item: { name: shown + (key !== shown ? '（原名 ' + key + '）' : ''), full: v.full.get(key) ?? value, ...(ref ? { ref } : {}) } });
  }
  return out;
}
/** 一栏的行尾说明都去掉 */
function clearRows(pre: HTMLPreElement): void {
  for (const row of marked.get(pre) ?? []) {
    const td = row.cells[1];
    row.classList.remove('cov-skip');
    td.removeAttribute('data-inline');
    placeInlineMarker(td);
    inlineItemsOfTd.delete(td);
  }
  drop(pre);
}
/** 「字节码还原」那一栏：停在翻出来的代码上，has 说的那几行写上变量此刻的值（vm-stops.ts）。null：都去掉 */
export function decorateBytecode(v: (StopValues & { has(ln: number): boolean }) | null): void {
  clearRows(codeBytecode);
  if (!v) return;
  const touched = new Set<HTMLTableRowElement>();
  marked.set(codeBytecode, touched);
  plans.set(codeBytecode, { decorate(row, ln) {
    const td = v.has(ln) ? row.cells[1] : undefined, got = td ? valuesIn(withoutText(td.textContent || ''), v, new Set(), (n) => n) : [];
    if (!td || !got.length) return;
    inlineItemsOfTd.set(td, got.map((x) => x.item));
    td.setAttribute('data-inline', got.map((x) => x.part).join(', '));
    placeInlineMarker(td);
    touched.add(row);
  } });
  inlineMarks.again(codeBytecode);
}

export function decorateInline(): void {
  for (const pre of [codeOriginal, codeRecovered]) clearRows(pre);
  const sc: any = session.activeScript;
  if (!sc) return;
  const ip = session.inlinePause && session.inlinePause.url === sc.url ? session.inlinePause : null;
  const bp = session.branchPause && session.branchPause.url === sc.url ? session.branchPause : null;
  // 已经读到值的定值
  const store = constValuesByUrl.get(sc.url);
  const consts = store ? ((sc._cryptoConstants ?? []) as { declStart: number; original: string; name: string }[]).map((c) => ({ ...c, v: store.get(c.declStart) })).filter((c) => !!c.v) : [];
  if (!ip && !bp && consts.length === 0) return;
  const early = ip ? decodedEarly.get(sc) : undefined, inView = typeof sc.recovered === 'string' ? decodedSpansOf.get(sc) : undefined;
  const inRange = (o: number) => !!ip && o >= ip.start && o < ip.end && !ip.nested.some(([x, y]) => o >= x && o < y);
  const names = renamesIn(sc._semanticRenames ?? NO_RENAMES);
  // 新名字 → 原名。可读名字会在不同函数里重复（item、config……）：同名的按声明位置排好，查的时候取这一行之前最近的那个声明
  const originalOf = (name: string, lineOrigin: number): string | undefined => {
    const list = names.back.get(name);
    if (!list) return undefined;
    if (list.length === 1 || lineOrigin < 0) return list[0].original;
    let lo = 0, hi = list.length - 1, ans = 0;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (list[mid].declStart <= lineOrigin) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return list[ans].original;
  };
  const panes: { pre: HTMLPreElement; origins: number[] | null; renamed: boolean }[] = [
    { pre: codeOriginal, origins: sc._formatted ? sc._formattedOrigins : lineStartOffsets(sc.source), renamed: false },
    { pre: codeRecovered, origins: typeof sc.recovered === 'string' ? sc._recoveredOrigins : null, renamed: true },
  ];
  for (const { pre, origins, renamed } of panes) {
    if (!Array.isArray(origins)) continue;
    // 分支说明挂在分支语句起点所在的那一行
    const tails = new Map<number, string[]>();
    for (const n of bp?.notes ?? []) {
      const i = lineForOffset(origins, n.start);
      if (i < 0) continue;
      if (!tails.has(i)) tails.set(i, []);
      tails.get(i)!.push('⑂ ' + n.text);
    }
    // 这一栏里定值显示成什么名字（右栏改过名的用新名字）
    const cs = consts.map((c) => {
      const shown = renamed ? (names.shown.get(c.original) ?? c.original) : c.original;
      return { shown, original: c.original, d: constDisplay(c.v!), label: loadStatus(loadKeyOf(sc, c.declStart)) === 'differs' ? '（定值，每次打开页面会换）' : '（定值）', at: new RegExp('(^|[^\\w$.])' + shown.replace(/\$/g, '\\$') + '(?![\\w$])') };
    });
    const touched = new Set<HTMLTableRowElement>();
    marked.set(pre, touched);
    const decorate = (row: HTMLTableRowElement, ln: number): void => {
      const o = origins[ln], lineOrigin = typeof o === 'number' ? o : -1;
      if (bp && o >= 0 && bp.dims.some(([x, y]) => o >= x && o < y)) { row.classList.add('cov-skip'); touched.add(row); }
      const parts: string[] = [...(tails.get(ln) ?? [])];
      const decoded: { name: string; full: string }[] = [];
      if (early && !renamed && o >= ip!.start && o < ip!.end) {
        let next = ln + 1;
        while (next < origins.length && !(origins[next] >= 0)) next++;
        for (const d of decodedInRow(sc.source, early, inView, o, origins[next] ?? sc.source.length)) {
          parts.push(cut(d.call, 40) + ' = ' + cut(d.value, 60));
          decoded.push({ name: d.call, full: d.value });
        }
      }
      const needInline = ip && o >= 0 && inRange(o);
      if (!needInline && !cs.length && !parts.length) return;
      const td = row.cells[1];
      if (!td) return;
      const raw = td.textContent || '';
      const hasConst = cs.some((c) => raw.includes(c.shown));
      if (!needInline && !hasConst && parts.length === 0) return;
      // 注释和字符串里的名字不算
      const text = (needInline || hasConst) ? withoutText(raw) : '';
      const used = new Set<string>();
      const shownConsts: InlineItem[] = (tails.get(ln) ?? []).map((t) => ({ name: '分支', full: t.replace(/^⑂ /, '') }));
      shownConsts.push(...decoded);
      if (hasConst) {
        for (const c of cs) {
          if (!c.at.test(text)) continue;
          used.add(c.shown);
          parts.push(c.shown + ' = ' + c.d.short + c.label);
          shownConsts.push({ name: c.shown + (c.shown !== c.original ? '（原名 ' + c.original + '）' : ''), full: c.d.full });
        }
      }
      if (needInline) for (const x of valuesIn(text, ip!, used, (shown) => (renamed ? originalOf(shown, lineOrigin) : undefined) ?? shown)) { parts.push(x.part); shownConsts.push(x.item); }
      if (shownConsts.length) inlineItemsOfTd.set(td, shownConsts); else inlineItemsOfTd.delete(td);
      if (parts.length) { td.setAttribute('data-inline', parts.join(', ')); placeInlineMarker(td); touched.add(row); }
    };
    plans.set(pre, { decorate });
    inlineMarks.again(pre);
  }
}
/**
 * 2026-12-01 用户：「点击黄色高亮显示的这些函数要用主题，然后前面的这些变量加粗，这样可以分清楚」。
 * 一行：变量名加粗（「（原名 …）」淡一点）＝ 值按代码栏配色；函数先按原样上色，格式化好了换成分行的写法
 */
export function constRow(c: InlineItem, onFull?: () => void): HTMLElement {
  const d = document.createElement('div');
  d.className = 'const-full-row';
  if (c.name === '分支') { d.textContent = '⑂ ' + c.full; return d; }
  const k = c.name.indexOf('（');
  const nm = document.createElement('b');
  nm.className = 'const-full-name';
  nm.textContent = k > 0 ? c.name.slice(0, k) : c.name;
  d.appendChild(nm);
  if (k > 0) { const o = document.createElement('span'); o.className = 'const-full-orig'; o.textContent = c.name.slice(k); d.appendChild(o); }
  d.appendChild(document.createTextNode(' = '));
  const val = document.createElement('span');
  val.className = 'const-full-val';
  showCodeValue(val, c.full, onFull);
  d.appendChild(val);
  // 2026-12-02 用户：点开行尾黄色的值，对象也要完整、不用省略号。断点时读到的是 V8 的预览；按对象句柄取完整写法（同一次暂停里有效）
  if (c.ref && session.manualPanel) {
    void session.manualPanel.fullObject(c.ref.objectId, c.ref.pauseId).then((t) => {
      if (t && val.isConnected) { showCodeValue(val, t, onFull); onFull?.(); }
    }).catch(() => { /* 取不到就留着预览 */ });
  }
  return d;
}
/**
 * 2026-12-01 用户：「对象改成一行就一个值，键加粗」。对象预览一行一个「键: 值」，键加粗，值按代码栏配色；
 * 长字符串折行时接着缩进（悬挂缩进），不和下一个键混在一起
 */
/** 一行：depth 层缩进（每层两格）；内容行折行时悬挂缩进两格，括号行与它所属的键对齐 */
function structRow(html: string, depth: number, brace: boolean): HTMLElement {
  const d = document.createElement('div');
  d.className = brace ? 'obj-brace' : 'obj-row';
  d.style.paddingLeft = (brace ? 2 * depth : 2 * depth + 2) + 'ch';
  d.style.textIndent = brace ? '0' : '-2ch';
  d.innerHTML = html;
  return d;
}
/**
 * 2026-12-02 用户：「悬停在上面时，对象的话能不能显示完整，不用省略号」。完整写法里有嵌套的对象和数组：
 * 每一层对象都一行一个键（键加粗），数组里有对象或数组时一行一个元素，只有简单值的数组留在一行。
 * 2026-12-02 用户：「对象里面的对象、数组这些显示的时候先收起来，点击才能查看」。最外层展开；里面的对象、数组（排得成多行的）
 * 先收成一行「▸ 键: {前几项, …}」，点一下展开（▾），再点收起；展开后里面的对象、数组同样先收着。
 * prefix 是这一层开头的「键: 」（HTML），suffix 是结尾的逗号；onResize 在展开、收起后调用（提示框重新摆放）。
 * 排不成多行（不是对象、简单数组）返回 false
 */
function structRows(text: string, depth: number, prefix: string, suffix: string, out: HTMLElement[], onResize?: () => void, collapsed = false): boolean {
  const st = parseStruct(text);
  if (!st || (st.kind === 'array' && !arrayNeedsRows(st))) return false;
  if (collapsed) { out.push(structNode(st, depth, prefix, suffix, onResize)); return true; }
  const [open, close] = st.kind === 'object' ? ['{', '}'] : ['[', ']'];
  out.push(structRow(prefix + esc((st.head ? st.head + ' ' : '') + open), depth, depth === 0 && prefix === ''));
  structChildren(st, depth, out, onResize);
  out.push(structRow(esc(close) + suffix, depth, true));
  return true;
}
/** 一层对象或数组的内容：一行一个键或元素，里面的对象、数组先收着 */
function structChildren(st: StructParts, depth: number, out: HTMLElement[], onResize?: () => void): void {
  const n = st.kind === 'object' ? st.entries.length : st.items.length;
  for (let i = 0; i < n; i++) {
    const comma = i < n - 1 || st.more ? ',' : '';
    const e = st.kind === 'object' ? st.entries[i] : null;
    const pre = e ? '<b class="obj-key">' + esc(e.key) + '</b>' + esc(e.sep) : '';
    const value = e ? e.value : (st as { items: string[] }).items[i];
    if (!structRows(value, depth + 1, pre, comma, out, onResize, true)) out.push(structRow(pre + highlightLines([value])[0] + comma, depth + 1, false));
  }
  if (st.more) out.push(structRow('…', depth + 1, false));
}
/** 收起的对象或数组：一行摘要，点一下展开成一行一个键（第一次展开时才排），再点收起 */
function structNode(st: StructParts, depth: number, prefix: string, suffix: string, onResize?: () => void): HTMLElement {
  const box = document.createElement('div');
  box.className = 'obj-node';
  const [open, close] = st.kind === 'object' ? ['{', '}'] : ['[', ']'];
  const collapsedHtml = '<span class="obj-toggle">▸</span>' + prefix + '<span class="obj-summary">' + highlightLines([structSummary(st)])[0] + '</span>' + suffix;
  const openHtml = '<span class="obj-toggle">▾</span>' + prefix + esc((st.head ? st.head + ' ' : '') + open);
  const head = structRow(collapsedHtml, depth, false);
  head.classList.add('obj-head');
  head.title = '点击展开';
  const kids = document.createElement('div');
  kids.className = 'obj-kids';
  kids.hidden = true;
  let built = false;
  // 按下时不挪动选区（悬停提示是按代码里的选区显示的）
  head.addEventListener('mousedown', (e) => e.preventDefault());
  head.addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = kids.hidden;
    if (opening && !built) {
      const rows: HTMLElement[] = [];
      structChildren(st, depth, rows, onResize);
      rows.push(structRow(esc(close) + suffix, depth, true));
      kids.replaceChildren(...rows);
      built = true;
    }
    kids.hidden = !opening;
    head.innerHTML = opening ? openHtml : collapsedHtml;
    head.title = opening ? '点击收起' : '点击展开';
    box.classList.toggle('open', opening);
    onResize?.();
  });
  box.append(head, kids);
  return box;
}
/** 值按代码栏配色显示；对象一行一个键；是函数时（完整的，没被截断）在沙箱里格式化后换成分行的写法 */
export function showCodeValue(el: HTMLElement, text: string, onFormatted?: () => void): void {
  const rows: HTMLElement[] = [];
  if (structRows(text, 0, '', '', rows, onFormatted)) { el.classList.add('obj-rows'); el.replaceChildren(...rows); return; }
  const show = (code: string) => { el.innerHTML = highlightLines(code.split('\n')).join('\n'); };
  const isFn = /^(async\s+)?function\b|^class\b|^\(?[\w$,\s]*\)?\s*=>/.test(text) && !text.endsWith('…');
  const hit = isFn ? fnFormatCache.get(text) : undefined;
  show(hit ?? text);
  if (!isFn || hit !== undefined) return;
  void callSandbox('format', { code: 'var __ob_fn__ = ' + text + ';' }).then((res: any) => {
    const c = String(res?.code ?? '');
    if (!c.startsWith('var __ob_fn__ = ')) { fnFormatCache.set(text, text); return; }
    const code = c.slice('var __ob_fn__ = '.length).replace(/;\s*$/, '');
    fnFormatCache.set(text, code);
    if (el.isConnected) { show(code); onFormatted?.(); }
  }).catch(() => { fnFormatCache.set(text, text); });
}
// 点行尾的定值说明：在这一行上方弹出完整的值（可选中复制）；点别处或 Esc 关闭
export const constPop = document.createElement('div');
