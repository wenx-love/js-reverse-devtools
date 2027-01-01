/**
 * 重算摘要时，几个脚本里的字面量和拼法先试哪些（纯函数）。
 *
 * 2026-12-31 mashangpa 第 9 题：m 写在 pagination9.js 里，附近只有 6 个字面量，密钥 "xxxooo" 就在里面；统计脚本 hm.js 里也有一处写 m 的（参数恰好同名），
 * 附近有 280 个。合在一起排的时候统计脚本的在前，像普通单词的又排到最后，密钥排到二百多位，没轮到就到时间了。
 */
export interface NearGroup<S, P> {
  /** 这个脚本里有写这个字段的地方 */
  writer: boolean;
  salts: readonly S[];
  shapes: readonly P[];
}
/** 一个脚本里这么多个以内的算少：几十个很快就试完，密钥多半就在里面 */
const FEW = 40;
const dull = (t: string): number => Number(/^[a-z]+$/i.test(t) || t.length < 4);

/**
 * 有写入位置、字面量又少的脚本在前（越少越前），别的照给出的先后；同一批里长一些、不像普通单词的在前（更像密钥、盐）。
 * 同样的字面量只留最前的一个。group：它是第几个脚本里的
 */
export function orderNear<S extends { text: string }, P extends { texts: string[] }>(groups: readonly NearGroup<S, P>[], max: { salts: number; shapes: number }): { salts: { item: S; group: number }[]; shapes: { item: P; group: number }[] } {
  const few = groups.map((g, i) => ({ g, i })).filter(({ g }) => g.writer && g.salts.length <= FEW).sort((a, b) => a.g.salts.length - b.g.salts.length || a.i - b.i);
  const rest = groups.map((g, i) => ({ g, i })).filter(({ g }) => !few.some((x) => x.g === g));
  const all = (list: { g: NearGroup<S, P>; i: number }[]): { item: S; group: number }[] => list.flatMap(({ g, i }) => g.salts.map((item) => ({ item, group: i }))).sort((a, b) => dull(a.item.text) - dull(b.item.text));
  const firsts = <T>(list: T[], key: (x: T) => string, n: number): T[] => { const seen = new Set<string>(); return list.filter((x) => { const k = key(x); if (seen.has(k) || seen.size >= n) return false; seen.add(k); return true; }); };
  return {
    salts: firsts([...few.flatMap((x) => all([x])), ...all(rest)], (x) => x.item.text, max.salts),
    shapes: firsts([...few, ...rest].flatMap(({ g, i }) => g.shapes.map((item) => ({ item, group: i }))), (x) => JSON.stringify(x.item.texts), max.shapes),
  };
}
