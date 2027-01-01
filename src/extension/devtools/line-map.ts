/**
 * 行映射（代码栏第几行 → 原文里的偏移，没有对应的是 -1）里查一行
 */
import { firstAtLeast } from './find-text.js';

/**
 * 按原文偏移排好的写法：偏移 × 2^21 + 行号，从小到大。2026-12-30：原来每次把几万行全看一遍，
 * 断点停一次要查几百次（每条分支、每个断点、两栏互相定位）。映射生成以后不会再改，排一次一直用
 */
const LINES = 2 ** 21;
const sorted = new WeakMap<number[], Float64Array>();

/** 不晚于 offset 的最近一行（下标；同一个偏移有几行时取最前面的）；没有映射、都比 offset 晚时为 -1 */
export function lineForOffset(origins: number[] | undefined, offset: number): number {
  if (!origins) return -1;
  if (origins.length > 1000 && origins.length < LINES) {
    let keys = sorted.get(origins);
    if (!keys) {
      keys = new Float64Array(origins.length);
      for (let i = 0; i < origins.length; i++) keys[i] = origins[i] >= 0 ? origins[i] * LINES + i : -1;
      sorted.set(origins, keys.sort());
    }
    const last = firstAtLeast(keys, (Math.floor(offset) + 1) * LINES) - 1;
    return last < 0 || keys[last] < 0 ? -1 : keys[firstAtLeast(keys, Math.floor(keys[last] / LINES) * LINES)] % LINES;
  }
  let best = -1;
  let bestOff = -1;
  for (let i = 0; i < origins.length; i++) {
    const o = origins[i];
    if (o >= 0 && o <= offset && o > bestOff) { best = i; bestOff = o; }
  }
  return best;
}
