/**
 * 附在代码行上的标记：选中的词、搜索结果、断点处的值、沙箱值的虚线。只标看得见附近的块，别的块滚到附近时再标。
 *
 * 2026-12-30 实测（nhsa 的 app.js，两栏各 8.4 万行）：断点停一次，这几种标记在全部行上清、找、标，占主线程一秒多，
 * 而看得见的只有几十行。每种标记说好一块怎么标（chunkMarks），代码栏在一块刚填上、靠近了可见区、换成带颜色的写法时来叫（markChunk）
 */
/** 标一块；文字节点被它拆开了返回 true */
type Mark = (pre: HTMLPreElement, chunk: HTMLElement) => boolean | void;

export interface ChunkMarks {
  /** 要标的内容变了：看得见附近的重新标，别的等靠近时 */
  again(...pres: HTMLPreElement[]): void;
  /** 马上就要用到这一块上的标记（要滚过去）：不管远近，还没标就标上 */
  now(pre: HTMLPreElement, chunk: HTMLElement): void;
  /** 这种标记把这一块拆开的文字节点又合上了：别的标记重新标 */
  moved(pre: HTMLPreElement, chunk: HTMLElement): void;
}

interface Kind { put(pre: HTMLPreElement, chunk: HTMLElement, changed: boolean): void; gone?(pre: HTMLPreElement): void }
const all: Kind[] = [];

/** 靠近可见区、行也填上了的块（cv-off、ph 见 code-panes.ts 的 watchChunks） */
const nearby = (chunk: Element): boolean => !chunk.classList.contains('cv-off') && !chunk.classList.contains('ph');
export const chunksOf = (pre: HTMLElement): HTMLElement[] => Array.from(pre.getElementsByClassName('code-chunk')) as HTMLElement[];
/** 一块里的行 */
export const rowsOf = (chunk: Element): HTMLCollectionOf<HTMLTableRowElement> | [] => (chunk.firstElementChild as HTMLTableElement | null)?.tBodies?.[0]?.rows ?? [];

/**
 * 一种标记。splits：标的时候要拆开文字节点（搜索结果）：先标它，拆开了别的就重新标。
 * gone：这一栏要整个换成别的代码了，按上一份代码记着的都不算了
 */
export function chunkMarks(mark: Mark, { splits = false, gone }: { splits?: boolean; gone?(pre: HTMLPreElement): void } = {}): ChunkMarks {
  let done = new WeakMap<HTMLElement, WeakSet<Element>>();
  const put = (pre: HTMLPreElement, chunk: HTMLElement, changed: boolean, force = false): void => {
    let set = done.get(pre);
    if (!set) { set = new WeakSet(); done.set(pre, set); }
    if (changed) set.delete(chunk);
    if (set.has(chunk) || !(force || nearby(chunk))) return;
    set.add(chunk);
    if (mark(pre, chunk)) moved(pre, chunk);
  };
  const kind: Kind = { put, gone };
  const moved = (pre: HTMLPreElement, chunk: HTMLElement): void => { for (const other of all) if (other !== kind) other.put(pre, chunk, true); };
  if (splits) all.unshift(kind); else all.push(kind);
  return {
    again(...pres) { for (const pre of pres) { done.delete(pre); for (const c of chunksOf(pre)) put(pre, c, false); } },
    now: (pre, chunk) => put(pre, chunk, false, true),
    moved,
  };
}

/** 代码栏的一块刚填上、靠近了可见区；changed：换过文字节点了，原来标在上面的作废 */
export function markChunk(pre: HTMLPreElement, chunk: HTMLElement, changed = false): void {
  for (const kind of all) kind.put(pre, chunk, changed);
}
/** 这一栏要整个换成别的代码了 */
export function dropMarks(pre: HTMLPreElement): void {
  for (const kind of all) kind.gone?.(pre);
}

/**
 * 用 CSS Custom Highlight 标的（不改 DOM）。find 找出一块里要标的几段；用 StaticRange：
 * 活动的 Range 注册了几万个时，文档里任何节点变动浏览器都要逐个调整它们（2026-11-30 nhsa 实测，换 200 行要 0.37 秒）
 */
export function highlightMarks(name: string, find: (pre: HTMLPreElement, chunk: HTMLElement) => AbstractRange[]): ChunkMarks & { clear(): void } {
  const had = new Map<HTMLElement, Map<Element, AbstractRange[]>>();
  const registry = (): any => (globalThis as any).CSS?.highlights;
  const remove = (ranges: AbstractRange[] | undefined): void => { const layer = registry()?.get(name); if (layer) for (const r of ranges ?? []) layer.delete(r); };
  const marks = chunkMarks((pre, chunk) => {
    const reg = registry(), Ctor = (globalThis as any).Highlight;
    if (!reg || !Ctor) return;
    let of = had.get(pre), layer = reg.get(name);
    if (!of) { of = new Map(); had.set(pre, of); }
    remove(of.get(chunk));
    const got = find(pre, chunk);
    of.set(chunk, got);
    if (!got.length) return;
    if (!layer) { layer = new Ctor(); reg.set(name, layer); }
    for (const r of got) layer.add(r);
  }, { gone(pre) { for (const ranges of had.get(pre)?.values() ?? []) remove(ranges); had.delete(pre); } });
  return { ...marks, clear() { registry()?.delete(name); had.clear(); } };
}

/** 一个格子里的文字节点，和它们接起来的文字 */
export function textOf(cell: Element): { nodes: Text[]; text: string } {
  const nodes: Text[] = [], w = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) nodes.push(n);
  return { nodes, text: nodes.map((n) => n.data).join('') };
}

/** 接起来的文字里 [from, to) 是哪一段（高亮会把一处分在几个节点里） */
export function rangeIn(nodes: Text[], from: number, to: number): AbstractRange | null {
  let at = 0, a: Text | null = null, ao = 0;
  for (const n of nodes) {
    const len = n.data.length;
    if (!a && from < at + len) { a = n; ao = from - at; }
    if (a && to <= at + len) return new StaticRange({ startContainer: a, startOffset: ao, endContainer: n, endOffset: to - at });
    at += len;
  }
  return null;
}
