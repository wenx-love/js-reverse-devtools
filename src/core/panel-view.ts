/**
 * 还原视图从生成它的线程交给面板时的样子：几万条转换记录、几万处已替换的调用按列存，换过值的整份源码不再传一遍。
 * 2026-12-30 nhsa 的 app.js：原来收一次要 0.23 秒，再排成报告的一行行又是 30 毫秒；报告一次只看得见几十行
 */
import type { CdpPosition } from './capture-plan.js';
import type { RestoredView, RestoredViewChange } from './restored-view.js';

export interface PackedChanges {
  /** 出现过的「哪种来源、哪条规则」 */
  rules: { kind: RestoredViewChange['kind']; rule: RestoredViewChange['rule'] }[];
  /** 六个一组：第几种规则、行、列、位置准不准（1 / 0）、原文写到 text 的哪里、换成的写到哪里 */
  at: Int32Array;
  text: string;
}
const COLS = 6;

export function packChanges(list: Omit<RestoredViewChange, 'dispatch'>[]): PackedChanges {
  const rules: PackedChanges['rules'] = [], seen = new Map<string, number>(), at = new Int32Array(list.length * COLS), parts: string[] = [];
  let end = 0;
  list.forEach((c, i) => {
    const key = c.kind + ' ' + c.rule, original = String(c.original), replaced = String(c.replaced);
    let r = seen.get(key);
    if (r === undefined) { r = rules.push({ kind: c.kind, rule: c.rule }) - 1; seen.set(key, r); }
    parts.push(original, replaced);
    at.set([r, c.line, c.column, c.exact === false ? 0 : 1, end + original.length, end += original.length + replaced.length], i * COLS);
  });
  return { rules, at, text: parts.join('') };
}
export const changeCount = (p: PackedChanges | undefined): number => (p ? p.at.length / COLS : 0);
/** 第 i 条；原文、换成的比 max 个字符长的，截短了加省略号 */
export function changeAt({ rules, at, text }: PackedChanges, i: number, max = Infinity): Omit<RestoredViewChange, 'dispatch'> {
  const k = i * COLS, part = (from: number, to: number): string => (to - from > max ? text.slice(from, from + max - 3) + '...' : text.slice(from, to));
  return { ...rules[at[k]], line: at[k + 1], column: at[k + 2], exact: at[k + 3] === 1, original: part(i ? at[k - 1] : 0, at[k + 4]), replaced: part(at[k + 4], at[k + 5]) };
}
export const unpackChanges = (p: PackedChanges | undefined): Omit<RestoredViewChange, 'dispatch'>[] => Array.from({ length: changeCount(p) }, (_, i) => changeAt(p!, i));
export function countRule({ rules, at }: PackedChanges, rule: RestoredViewChange['rule']): number {
  const of = new Set(rules.flatMap((r, i) => (r.rule === rule ? [i] : [])));
  let n = 0;
  if (of.size) for (let k = 0; k < at.length; k += COLS) if (of.has(at[k])) n++;
  return n;
}

/** 解码值换上去的结果（verified-replacer.ts 的 ApplyResult）里面板要写出来的 */
export interface AppliedSummary {
  /** 换了几处，前面几处是什么 */
  applied: number;
  first: { position: CdpPosition; original: string; replaced: string }[];
  /** 没有换的有几处，各个原因出现了几次，前面几处是什么 */
  rejected: number;
  reasons: Record<string, number>;
  firstRejected: { position: CdpPosition; callText: string; why: string }[];
}
export type PanelView = Omit<RestoredView, 'runtime' | 'changes'> & { runtime: AppliedSummary; changes: PackedChanges };

export function packView({ runtime, changes, ...view }: RestoredView): PanelView {
  const reasons: Record<string, number> = {};
  for (const r of runtime.rejected) for (const x of r.reasons) reasons[x.code] = (reasons[x.code] ?? 0) + 1;
  return {
    ...view,
    runtime: {
      applied: runtime.applied.length, first: runtime.applied.slice(0, 10).map(({ position, original, replaced }) => ({ position, original, replaced })),
      rejected: runtime.rejected.length, reasons, firstRejected: runtime.rejected.slice(0, 5).map((r) => ({ position: r.position, callText: r.callText, why: r.reasons[0]?.message || r.reasons[0]?.code || '' })),
    },
    changes: packChanges(changes),
  };
}
