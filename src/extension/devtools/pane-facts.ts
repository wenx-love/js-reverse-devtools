/**
 * 代码栏显示一份代码要用的：每块开头的高亮状态、括号配对、作用域竖线、能折叠的行。都只取决于代码，要从头到尾扫一遍。
 *
 * 2026-12-30：原来每次显示都在面板主线程上扫（nhsa 8.4 万行，一栏 130 毫秒）。现在由生成这份代码的 Worker 顺带算好；
 * 没有带来的（没格式化的原文、从缓存恢复的、打包之前的原始源码）还是代码栏自己算，同一个函数
 */
import { findAllPairs, lineAt, lineStarts, scopeGuides } from '../../core/brace-scopes.js';
import { chunkStates } from './highlight.js';

export interface PaneFacts {
  /** 每块（CODE_CHUNK_ROWS 行）开头的高亮状态；行数少、不按块填的没有 */
  hl?: Uint8Array;
  /** 配对的 { }、( )、[ ]：[左, 右, …]，按左括号的位置排 */
  byOpen: Int32Array;
  /** 同样的几对：[右, 左, …]，按右括号的位置排 */
  byClose: Int32Array;
  /** 作用域竖线：[第一行, 最后一行, 列, 是哪个 { 的, …] */
  guides: Int32Array;
  /** 能折叠的行：[行, 折叠后藏到哪一行（含）, 收尾的那一行只有收尾符号、一起藏的 1 / 留着的 0, …]，一行一项 */
  folds: Int32Array;
}

/** 代码栏里一个制表符占几列（panel.css 的 tab-size） */
const TAB = 2;

/** colors 为 false：高亮状态不在这里算（代码栏自己算时，那一项在后台一块一块地算） */
export function paneFacts(code: string, colors = true): PaneFacts {
  const starts = lineStarts(code), { pairs, parens } = findAllPairs(code);
  const n = pairs.length + parens.opens.length, byOpen = new Int32Array(n * 2), byClose = new Int32Array(n * 2);
  // 两个位置拼成一个数来排：代码再长也在 53 位以内
  const M = code.length + 1, keys = new Float64Array(n);
  const put = (out: Int32Array, key: (k: number) => number): void => {
    for (let k = 0; k < n; k++) keys[k] = key(k);
    keys.sort();
    for (let k = 0; k < n; k++) { out[2 * k] = Math.floor(keys[k] / M); out[2 * k + 1] = keys[k] % M; }
  };
  const open = (k: number): number => (k < pairs.length ? pairs[k].open : parens.opens[k - pairs.length]);
  const close = (k: number): number => (k < pairs.length ? pairs[k].close : parens.closes[k - pairs.length]);
  put(byOpen, (k) => open(k) * M + close(k));
  put(byClose, (k) => close(k) * M + open(k));
  const guides = scopeGuides(code, pairs, starts, TAB).flatMap((g) => [g.fromLine, g.toLine, g.col, pairs[g.pair].open]);
  return { hl: colors ? chunkStates(code) : undefined, byOpen, byClose, guides: Int32Array.from(guides), folds: foldsOf(code, starts, byOpen) };
}

/** 能折叠的行：每行取它开始的、跨行最远的那一对 { } 或 [ ]；收尾行只有收尾符号时一起藏起来，否则（如 } else {）留着 */
function foldsOf(code: string, starts: number[], byOpen: Int32Array): Int32Array {
  const out: number[] = [];
  for (let k = 0; k < byOpen.length; k += 2) {
    const ch = code.charCodeAt(byOpen[k]);
    if (ch !== 123 && ch !== 91) continue;
    const from = lineAt(starts, byOpen[k]), last = lineAt(starts, byOpen[k + 1]);
    if (last <= from) continue;
    const closer = /^\s*[\]}][)\]};,]*\s*$/.test(code.slice(starts[last], last + 1 < starts.length ? starts[last + 1] - 1 : code.length));
    const end = closer ? last : last - 1, at = out.length - 3;
    if (end <= from) continue;
    // 按左括号的位置来的：同一行的几对挨着
    if (at >= 0 && out[at] === from) { if (out[at + 1] < end) out.splice(at, 3, from, end, closer ? 1 : 0); continue; }
    out.push(from, end, closer ? 1 : 0);
  }
  return Int32Array.from(out);
}
