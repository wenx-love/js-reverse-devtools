/**
 * 记录加密调用时不值得停下来看的函数。2026-12-30 用户（码上爬第 10 题：点「记录加密调用」再翻页，开发者工具一直闪；剑鱼标讯：翻页后数据出不来）。
 * 在第 10 题上真的点一次「下一页」，页面停了 155 次，一半以上停在两种函数上，它们的返回值和加密都没有关系：
 *   table：混淆器自己的字符串解码。拿编号减一个数去字符串表里取（v(0x13c) → 'md5'），第一次还要把 Base64、RC4 的初始化做一遍。这里面的循环、异或
 *     和页面自己写的加密长得一样，按写法会挑进来（剑鱼的 d、t 就是），可它解的是代码里的字符串，不是请求里的值；
 *   pass：只转手的函数。function (f, a, b) { return f(a, b); }、function (a, b) { return a + b; }：混淆器把每一次调用、每一个运算都包成这样一个。
 *     它返回的就是里面那个函数返回的，真正算出值的是那一个。
 * 只看写法，不看名字。拿不准的不算：真正的包装（return sha256(x)）、查表之外还做别的事的，照常记
 */
import * as t from '@babel/types';
import type { File } from '@babel/types';
import { walk } from './quick-walk.js';

export type PlainKind = 'table' | 'pass';

/**
 * 字符串表里至少几个字符串、占几成。表直接写成数组的（老版本的混淆器）要多一些：页面自己也会写 KEYS[i] 这样从几个密钥里挑一个的，那种要记
 */
const TABLE_MIN = 3;
const BARE_TABLE_MIN = 10;
const TABLE_SHARE = 0.8;

const bare = (n: t.Node): t.Node => { let x = n; while (t.isParenthesizedExpression(x)) x = x.expression; return x; };
const paramNames = (f: t.Function): Set<string> => new Set(f.params.flatMap((p) => { const q = t.isAssignmentPattern(p) ? p.left : t.isRestElement(p) ? p.argument : p; return t.isIdentifier(q) ? [q.name] : []; }));
/** 函数体只有一句 return：返回的那个表达式 */
function onlyReturn(f: t.Function): t.Node | null {
  if ((f as any).async || (f as any).generator) return null;
  if (!t.isBlockStatement(f.body)) return bare(f.body);
  const s = f.body.body;
  return s.length === 1 && t.isReturnStatement(s[0]) && s[0].argument ? bare(s[0].argument) : null;
}
const isNumber = (n: t.Node): boolean => t.isNumericLiteral(n) || (t.isUnaryExpression(n) && /^[-+]$/.test(n.operator) && isNumber(bare(n.argument)));
const isParam = (n: t.Node, own: ReadonlySet<string>): boolean => t.isIdentifier(n) && own.has(n.name);

function passes(f: t.Function): boolean {
  const e = f.params.length ? onlyReturn(f) : null;
  if (!e) return false;
  const own = paramNames(f);
  if (t.isCallExpression(e)) return isParam(bare(e.callee), own) && e.arguments.every((a) => isParam(t.isSpreadElement(a) ? bare(a.argument) : bare(a), own));
  return (t.isBinaryExpression(e) || t.isLogicalExpression(e)) && isParam(bare(e.left), own) && isParam(bare(e.right), own);
}

const stringTable = (n: t.Node | null | undefined): boolean => t.isArrayExpression(n) && n.elements.length >= TABLE_MIN && n.elements.filter((x) => t.isStringLiteral(x)).length >= n.elements.length * TABLE_SHARE;

interface Fn { node: t.Function; up: Fn | null; name: string; own: Set<string>; /** 参数减过一个数的 */ shifted: Set<string>; /** 按一个名字当下标读的：T[p] */ reads: { table: string; by: string; less: boolean }[]; vars: Map<string, t.Node>; /** 里面写着的字符串表有几个字符串 */ tables: number; /** 把外面那个函数换成了它：v = function (…) {…} 写在 function v 里 */ replaces: Fn | null }

const kindsBy = new WeakMap<File, Map<t.Node, PlainKind>>();
/** 这份脚本里不值得停下来看的函数。语法树是解析出来没改过的 */
export function plainFunctions(ast: File): Map<t.Node, PlainKind> {
  let out = kindsBy.get(ast);
  if (!out) { try { out = find(ast); } catch { out = new Map(); } kindsBy.set(ast, out); }
  return out;
}

function find(ast: File): Map<t.Node, PlainKind> {
  const out = new Map<t.Node, PlainKind>(), fns: Fn[] = [], byNode = new Map<t.Node, Fn>(), top = new Map<string, t.Node>();
  /** 名字 → 叫这个名字的函数（函数声明、var f = function） */
  const named = new Map<string, Fn[]>(), alias: { name: string; of: string }[] = [];
  const names = new Map<t.Node, string>();
  let cur: Fn | null = null;
  // 先外后里地走：在哪个函数里按范围认
  walk(ast, (n: t.Node) => {
    if (n.start == null || n.end == null) return;
    while (cur && n.start >= cur.node.end!) cur = cur.up;
    const vars = cur ? cur.vars : top;
    if (t.isFunction(n)) {
      const f: Fn = { node: n, up: cur, name: t.isFunctionDeclaration(n) && n.id ? n.id.name : names.get(n) ?? '', own: paramNames(n), shifted: new Set(), reads: [], vars: new Map(), tables: 0, replaces: null };
      const at = byNode.get(n);
      if (at?.replaces) f.replaces = at.replaces;
      byNode.set(n, f);
      fns.push(f);
      if (f.name) named.set(f.name, [...(named.get(f.name) ?? []), f]);
      cur = f;
    } else if (t.isVariableDeclarator(n)) {
      if (!t.isIdentifier(n.id) || !n.init) return;
      const v = bare(n.init);
      vars.set(n.id.name, v);
      if (t.isFunction(v)) names.set(v, n.id.name);
      else if (t.isIdentifier(v)) alias.push({ name: n.id.name, of: v.name });
    } else if (t.isAssignmentExpression(n)) {
      const l = bare(n.left as t.Node), r = bare(n.right);
      if (!t.isIdentifier(l) || !cur) return;
      if (cur.own.has(l.name) && ((n.operator === '-=' && isNumber(r)) || (n.operator === '=' && t.isBinaryExpression(r) && /^[-+]$/.test(r.operator) && t.isIdentifier(bare(r.left)) && (bare(r.left) as t.Identifier).name === l.name && isNumber(bare(r.right))))) cur.shifted.add(l.name);
      else if (n.operator === '=' && t.isFunction(r) && l.name === cur.name) byNode.set(r, { replaces: cur } as Fn);
    } else if (t.isMemberExpression(n)) {
      const o = bare(n.object), at = bare(n.property);
      // 2026-12-31 码上爬第 9 题（压缩过的）：减数写在下标里，t[n-=332]、t[n-332]
      const less = t.isBinaryExpression(at) && /^[-+]$/.test(at.operator) && isNumber(bare(at.right)), p = t.isAssignmentExpression(at) || less ? bare(at.left as t.Node) : at;
      if (cur && n.computed && t.isIdentifier(o) && t.isIdentifier(p) && cur.own.has(p.name)) cur.reads.push({ table: o.name, by: p.name, less });
    } else if (cur && stringTable(n)) cur.tables = Math.max(cur.tables, (n as t.ArrayExpression).elements.length);
  });
  const mark = (f: Fn): void => { for (const x of fns) if (x.node.start! >= f.node.start! && x.node.end! <= f.node.end!) out.set(x.node, 'table'); };
  /** 这个名字的函数就是取字符串表的：没有参数，里面写着表 */
  const tableOf = (name: string): Fn | undefined => (named.get(name) ?? []).find((f) => f.tables && !f.node.params.length);
  const decoders = new Set<string>();
  for (const f of fns) {
    const read = f.reads.find((r) => {
      if (!r.less && !f.shifted.has(r.by)) return false;
      let v: t.Node | undefined;
      for (let s: Fn | null = f; s && !v; s = s.up) v = s.vars.get(r.table);
      v ??= top.get(r.table);
      if (stringTable(v)) return (v as t.ArrayExpression).elements.length >= BARE_TABLE_MIN;
      // T[i-1] 页面自己也这样写：函数没有换掉自己的，表也要大一些
      return t.isCallExpression(v) && !v.arguments.length && t.isIdentifier(v.callee) && (tableOf(v.callee.name)?.tables ?? 0) >= (r.less && !f.replaces ? BARE_TABLE_MIN : TABLE_MIN);
    });
    if (!read) continue;
    const root = f.replaces ?? f;
    mark(root);
    if (root.name) decoders.add(root.name);
    for (let s: Fn | null = f; s; s = s.up) { const v = s.vars.get(read.table); if (t.isCallExpression(v) && t.isIdentifier(v.callee)) { const g = tableOf(v.callee.name); if (g) mark(g); } }
  }
  // 混淆器给解码函数包的一层：function (a, b) { return v(b - 0x12, a); }
  for (let round = 0; decoders.size && round < 3; round++) {
    const had = decoders.size;
    for (const a of alias) if (decoders.has(a.of)) decoders.add(a.name);
    for (const f of fns) {
      const e = out.has(f.node) ? null : onlyReturn(f.node);
      if (!e || !t.isCallExpression(e) || !e.arguments.length || !t.isIdentifier(e.callee) || !decoders.has(e.callee.name)) continue;
      const off = (n: t.Node): boolean => t.isBinaryExpression(n) && /^[-+]$/.test(n.operator) && isParam(bare(n.left), f.own) && isNumber(bare(n.right));
      const args = e.arguments.map((a) => bare(a));
      if (!args.some(off) || !args.every((a) => off(a) || isParam(a, f.own) || isNumber(a))) continue;
      out.set(f.node, 'table');
      if (f.name) decoders.add(f.name);
    }
    if (decoders.size === had) break;
  }
  for (const f of fns) if (!out.has(f.node) && passes(f.node)) out.set(f.node, 'pass');
  return out;
}
