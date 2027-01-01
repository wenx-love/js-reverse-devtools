/**
 * 混淆器自动塞进来的死分支（obfuscator.io 的 deadCodeInjection）：if ('abcde' === 'fghij') { 从别处抄来的代码 } else { 原来的代码 }。
 * 2026-12-30 用户（码上爬第 10 题，「反正就是一直在闪」）：每秒一次的定时器里，有个函数只是拼一句话，却混着一段抄来的 MD5：记录加密调用时被当成做计算的函数挑中了。
 *
 * 两边的字符串多半藏在字符串表里，光看比较分不出哪一支是死的。可是混淆器抄的时候把里面的名字全换成新的，抄来的代码引用的外面的变量、函数，就成了整份脚本里都没有声明过的
 * _0x…：只有一支里有这样的名字、名字又只在这一支里出现，它就是抄来的那一支。两支都有的、都没有的分不出，不算
 */
import * as t from '@babel/types';
import type { File } from '@babel/types';
import { walkUp } from './quick-walk.js';

export interface Span { start: number; end: number }
type Fork = t.IfStatement | t.ConditionalExpression;

/** 混淆器起的名字：_0x209c86、a0_0x554b */
const MADE = /^(?:[A-Za-z]\w*)?_0x[0-9a-f]{3,}$/i;
const EQUAL = new Set(['===', '==', '!==', '!=']);
const bare = (n: t.Node): t.Node => { let x = n; while (t.isParenthesizedExpression(x)) x = x.expression; return x; };

/** 真假看代码就知道的：true、!0、![]、'ab' === 'cd' */
function known(n0: t.Node): boolean | null {
  const n = bare(n0);
  if (t.isBooleanLiteral(n)) return n.value;
  if (t.isNumericLiteral(n)) return n.value !== 0;
  if (t.isArrayExpression(n) && !n.elements.length) return true;
  if (t.isUnaryExpression(n, { operator: '!' })) { const v = known(n.argument); return v === null ? null : !v; }
  if (!t.isBinaryExpression(n) || !EQUAL.has(n.operator)) return null;
  const a = bare(n.left), b = bare(n.right);
  return t.isStringLiteral(a) && t.isStringLiteral(b) ? (a.value === b.value) === n.operator.startsWith('=') : null;
}
/** 每次都是同一个值的：字符串、数字，拿它们查字符串表（v(0x138)、v(0x138, 'k3$s')），从对象上取（o.x、o[v(0x31a)]） */
function fixed(n0: t.Node, depth = 0): boolean {
  const n = bare(n0);
  if (depth > 12) return false;
  if (t.isStringLiteral(n) || t.isNumericLiteral(n)) return true;
  if (t.isUnaryExpression(n)) return fixed(n.argument, depth + 1);
  if (t.isBinaryExpression(n)) return fixed(n.left, depth + 1) && fixed(n.right, depth + 1);
  if (t.isMemberExpression(n)) return t.isIdentifier(bare(n.object)) && (!n.computed || fixed(n.property, depth + 1));
  return t.isCallExpression(n) && n.arguments.length > 0 && n.arguments.every((a) => fixed(a, depth + 1)) && (t.isIdentifier(n.callee) || (t.isMemberExpression(n.callee) && fixed(n.callee, depth + 1)));
}
/** 拿两个固定的值比：a === b，或者把比较也包成了函数的 o.x(a, b) */
function compares(n0: t.Node): boolean {
  const n = bare(n0);
  if (t.isUnaryExpression(n, { operator: '!' })) return compares(n.argument);
  return ((t.isBinaryExpression(n) && EQUAL.has(n.operator)) || (t.isCallExpression(n) && n.arguments.length >= 2)) && fixed(n);
}

const spansBy = new WeakMap<File, Span[]>();
/** 这份脚本里永远不会执行的分支，按位置排好，不重叠。语法树是解析出来没改过的 */
export function deadBranches(ast: File): Span[] {
  let out = spansBy.get(ast);
  if (!out) { try { out = find(ast); } catch { out = []; } spansBy.set(ast, out); }
  return out;
}
/** 这个位置在不在里面 */
export function inSpans(list: readonly Span[], at: number | null | undefined): boolean {
  if (at == null) return false;
  let lo = 0, hi = list.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (list[m].end <= at) lo = m + 1; else hi = m; }
  return lo < list.length && list[lo].start <= at;
}

function find(ast: File): Span[] {
  const forks: Fork[] = [], uses: { name: string; at: number; gone: boolean }[] = [], had = new Set<string>();
  walkUp(ast, (n, up, grand) => {
    if (n.type === 'Identifier') {
      if (n.start == null || !MADE.test(n.name)) return;
      if (up && t.isReferenced(n, up, grand)) uses.push({ name: n.name, at: n.start, gone: false }); else had.add(n.name);
    } else if ((n.type === 'IfStatement' || n.type === 'ConditionalExpression') && n.start != null) forks.push(n);
  });
  // 没有声明过的，按位置排
  const loose = uses.filter((u) => !had.has(u.name)).sort((a, b) => a.at - b.at), span = new Map<string, Span>();
  for (const u of loose) { const s = span.get(u.name); if (s) s.end = u.at; else span.set(u.name, { start: u.at, end: u.at }); }
  const within = (b: t.Node): typeof loose => {
    let lo = 0, hi = loose.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (loose[m].at < b.start!) lo = m + 1; else hi = m; }
    const list: typeof loose = [];
    for (; lo < loose.length && loose[lo].at < b.end!; lo++) if (!loose[lo].gone) list.push(loose[lo]);
    return list;
  };
  const dead: Span[] = [];
  // 从里往外看：里面认出来的死分支里的名字，不算在外面那一支头上
  for (const f of forks.reverse()) {
    const v = known(f.test);
    let b: t.Node | null | undefined = v === null ? null : v ? f.alternate : f.consequent;
    if (v === null && f.alternate && loose.length && compares(f.test)) {
      const own = (x: t.Node, l: typeof loose): boolean => l.some((u) => { const s = span.get(u.name)!; return s.start >= x.start! && s.end < x.end!; });
      const yes = within(f.consequent), no = within(f.alternate);
      if (yes.length && !no.length && own(f.consequent, yes)) b = f.consequent;
      else if (no.length && !yes.length && own(f.alternate, no)) b = f.alternate;
    }
    if (b?.start == null || b.end == null) continue;
    for (const u of within(b)) u.gone = true;
    dead.push({ start: b.start, end: b.end });
  }
  dead.sort((a, b) => a.start - b.start || b.end - a.end);
  return dead.filter((s, i) => !dead.slice(0, i).some((o) => o.end >= s.end));
}
