/**
 * 一个脚本里换成值的几处，按列存：原文里的起止，和值的写法（字面量）。
 * nhsa 的 app.js 有 6 万处。一处一个对象地在线程之间传，收的那一头要卡 0.1 秒多；这样存，传一次不到 1 毫秒
 */
import type { DecodedSpan } from './selection-eval.js';

/** at：起点、终点、写法写到 text 的哪里，三个一组，按起点从小到大；text：各处的写法接在一起 */
export interface PackedSpans { at: Int32Array; text: string }

const packed = new WeakMap<DecodedSpan[], PackedSpans>();
/** 已经是这种样子的原样返回；同一个数组只排一次 */
export function packSpans(list: DecodedSpan[] | PackedSpans): PackedSpans {
  if (!Array.isArray(list)) return list;
  let p = packed.get(list);
  if (!p) {
    const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end), at = new Int32Array(sorted.length * 3);
    let end = 0;
    sorted.forEach((d, i) => { at[3 * i] = d.start; at[3 * i + 1] = d.end; at[3 * i + 2] = end += d.text.length; });
    p = { at, text: sorted.map((d) => d.text).join('') };
    packed.set(list, p);
  }
  return p;
}

export const spanCount = (p: PackedSpans): number => p.at.length / 3;

/** 整个落在原文 [from, to) 里的几处 */
export function unpackSpans({ at, text }: PackedSpans, from = 0, to = Infinity): DecodedSpan[] {
  const n = at.length / 3, out: DecodedSpan[] = [];
  let lo = 0, hi = n;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (at[3 * mid] < from) lo = mid + 1; else hi = mid; }
  for (let i = lo; i < n && at[3 * i] < to; i++) if (at[3 * i + 1] <= to) out.push({ start: at[3 * i], end: at[3 * i + 1], text: text.slice(i ? at[3 * i - 1] : 0, at[3 * i + 2]) });
  return out;
}
