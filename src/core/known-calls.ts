/**
 * 已经知道值的调用（混淆器的取字符串函数）换成那个值，位置还写原来那次调用的，别的位置不变。
 * 2027-01-02 码上爬第 12 题（jsjiami 包着的 JSVMP）：解释器的分发写成 if (表[f(0x209, 'Q&F*')](操作码, 29))，这些调用没换掉以前认不出解释器，也翻不了字节码
 */
import * as t from '@babel/types';
import { unpackSpans, type PackedSpans } from './packed-spans.js';

/** 那次调用在源码里的开头、值、结尾。不知道结尾的：从同一处开始的几次调用里，是最里面的那一次 */
export type KnownCalls = Iterable<readonly [start: number, value: string | number, end?: number]>;

/** 直接改 ast：不能给别处还要用的那一份 */
export function fillCalls(ast: t.File, known: KnownCalls): void {
  const left = new Map([...known].map((k) => [k[0], k] as const));
  if (!left.size) return;
  // 一层套一层几千层的代码也有，不递归。外面的先找到
  const spots: { at: any; key: string; i: number; n: any }[] = [], todo: any[] = [ast.program];
  while (todo.length) {
    const at = todo.pop();
    for (const key of t.VISITOR_KEYS[at.type] ?? []) {
      const c = at[key], many = Array.isArray(c);
      (many ? c : [c]).forEach((n: any, i: number) => {
        if (!n || typeof n.type !== 'string') return;
        if (n.type === 'CallExpression' && left.has(n.start)) spots.push({ at, key, i: many ? i : -1, n });
        todo.push(n);
      });
    }
  }
  // f(1).split('|')：外面那次调用从同一处开始，先看里面的
  for (const { at, key, i, n } of spots.reverse()) {
    const k = left.get(n.start);
    if (!k || (k[2] !== undefined && k[2] !== n.end)) continue;
    left.delete(n.start);
    const v = k[1], { start, end, loc } = n, lit = Object.assign(typeof v === 'string' ? t.stringLiteral(v) : v < 0 ? t.unaryExpression('-', t.numericLiteral(-v)) : t.numericLiteral(v), { start, end, loc });
    if (i >= 0) at[key][i] = lit; else at[key] = lit;
  }
}

/** 还原视图用的解码值（值写成字面量，见 replacement-safety.ts 的 literalTextOf）。真假、null 的用不上，不要 */
export function knownFrom(spans: PackedSpans): [start: number, value: string | number, end: number][] {
  return unpackSpans(spans).flatMap(({ start, end, text }): [number, string | number, number][] => {
    let v: unknown;
    try { v = JSON.parse(text); } catch { return []; }
    return typeof v === 'string' || typeof v === 'number' ? [[start, v, end]] : [];
  });
}
