/**
 * 在一份代码里找一个词的每一处（不分大小写，不跨行）。
 *
 * 2026-12-30：原来一行一行地转小写、找，nhsa 的 8.4 万行每改一个字要 60～100 毫秒。现在整份只转一次小写，在整份里找
 */
const none = new Int32Array(0);
/** 最近搜过的那一份和它的小写写法：在搜索框里一个字一个字地打时不用重新转 */
let last: { code: string; lower: string } | null = null;
/** 搜索框关了：不再占着内存 */
export function forgetFound(): void { last = null; }

/** 每一处的起点，从前到后；重叠的只算前面那一处 */
export function findText(code: string, query: string): Int32Array {
  if (!query || query.includes('\n')) return none;
  if (last?.code !== code) last = { code, lower: code.toLowerCase() };
  const { lower } = last, out: number[] = [];
  const scan = (hay: string, needle: string, base: number): void => {
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) out.push(base + i);
  };
  if (lower.length === code.length) scan(lower, query.toLowerCase(), 0);
  else {
    // 个别字符转小写后长度会变，位置就对不上了：有这种字符的行分大小写地找
    for (let from = 0; from <= code.length;) {
      const nl = code.indexOf('\n', from), to = nl < 0 ? code.length : nl, line = code.slice(from, to), low = line.toLowerCase();
      if (low.length === line.length) scan(low, query.toLowerCase(), from); else scan(line, query, from);
      from = to + 1;
    }
  }
  return out.length ? Int32Array.from(out) : none;
}

/** 排好序的 list 里第一个不小于 x 的下标（都小于 x 时是 list.length） */
export function firstAtLeast(list: ArrayLike<number>, x: number): number {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}
