/**
 * 语法树的快速遍历（2026-12-17 用户：「找找让用户等待的地方哪里可以变快」）。
 *
 * Babel 的 traverse 给每个节点建路径、维护上下文：690 KB 的脚本走一遍 150～450 毫秒，还原视图要走二十几遍，一共 10 秒。
 * 多数遍数只关心少数几种节点：
 *  - 只看节点自己（不要父节点、作用域）的：walk / someNode，走一遍 15 毫秒左右；
 *  - 要路径的：traverseWhere，先用 walk 的走法找出访问函数会起作用的节点，一个都没有就不走，有就只进含有它们的子树。
 * 先后与 Babel 相同：父节点在前，子节点按 VISITOR_KEYS 的先后。
 */
import _traverse from '@babel/traverse';
import type { NodePath, TraverseOptions } from '@babel/traverse';
import * as t from '@babel/types';
import { installFastScopes } from './fast-scope.js';

const traverse = (typeof _traverse === 'function' ? _traverse : (_traverse as any).default) as typeof _traverse;
installFastScopes(traverse);
const KEYS = t.VISITOR_KEYS as Record<string, string[] | undefined>;

/**
 * 作用域建一次要把整棵树走一遍（690 KB：约 300 毫秒）。还原视图的好几步开始前都要按现在的树重新建；上一次建了以后树没有改过的，接着用。
 * 只对登记过的树（trackScopes）这样做，登记的一方每次改了树都要说一声（changed）；没登记的每次都重新建。
 */
interface Tracked { version: number; built: number; list: NodeList | null }
const tracked = new WeakMap<t.Node, Tracked>();
/** Program → 它的 File */
const fileOf = new WeakMap<t.Node, t.File>();
export function trackScopes(ast: t.File): { changed(): void } {
  const s: Tracked = { version: 0, built: -1, list: null };
  tracked.set(ast, s);
  fileOf.set(ast.program, ast);
  return { changed: () => { s.version++; } };
}

/**
 * 登记过的树，所有节点按先后排成一列（2026-12-30）。还原视图有几十步要在整棵树里找目标，690 KB 的脚本光是一遍遍走就占两成时间；
 * 树没有改过就看这一列，不重新走。
 * 改了树要知道：经 Babel 的路径换、删、插的自动记（下面的 CHANGES）；直接给节点的字段换上别的节点、增删数组里的项的，改完说一声（edited）。
 */
interface NodeList { edits: number; nodes: any[]; /** 父节点是第几个 */ up: number[] }
let edits = 0;
export function edited(): void { edits++; }
/** check：每次用之前都重新走一遍来比，不一样就报错（测试用） */
export const nodeLists = { check: false, made: 0, used: 0 };
const CHANGES = ['replaceWith', 'replaceWithMultiple', 'replaceWithSourceString', 'replaceExpressionWithStatements', 'replaceInline', 'remove', 'insertBefore', 'insertAfter',
  'unshiftContainer', 'pushContainer', 'ensureBlock', 'toComputedKey', 'arrowFunctionToExpression', 'splitExportDeclaration'];
{
  const proto = (traverse as any).pathClass.prototype;
  for (const name of CHANGES) {
    const had = proto[name];
    if (typeof had === 'function') proto[name] = function (this: unknown, ...args: unknown[]): unknown { edits++; return had.apply(this, args); };
  }
}
function arrange(file: t.File): NodeList {
  const nodes: any[] = [], up: number[] = [];
  const add = (n: any, parent: number): void => {
    const keys = KEYS[n.type];
    if (!keys) return;
    const me = nodes.length;
    nodes.push(n);
    up.push(parent);
    for (let i = 0; i < keys.length; i++) {
      const v = n[keys[i]];
      if (!v) continue;
      if (Array.isArray(v)) { for (let k = 0; k < v.length; k++) if (v[k]) add(v[k], me); } else add(v, me);
    }
  };
  add(file, -1);
  nodeLists.made++;
  return { edits, nodes, up };
}
/** root 是登记过的树（或者它的 Program）：节点的清单，和 root 自己是第几个 */
function listOf(root: any): (NodeList & { from: number }) | null {
  const whole = root.type === 'File', file = whole ? root as t.File : root.type === 'Program' ? fileOf.get(root) : undefined;
  const s = file && tracked.get(file);
  if (!s) return null;
  if (s.list?.edits !== edits) s.list = arrange(file);
  else if (nodeLists.check) {
    const now = arrange(file).nodes, had = s.list.nodes, i = now.findIndex((n, k) => n !== had[k]);
    if (i >= 0 || now.length !== had.length) throw new Error('节点的清单过时了：第 ' + i + ' 个应当是 ' + now[i]?.type + '，记着的是 ' + had[i]?.type + '（一共 ' + now.length + ' / ' + had.length + '）');
  }
  nodeLists.used++;
  const from = whole ? 0 : 1;
  return s.list!.nodes[from] === root ? { ...s.list!, from } : null;
}
/** 丢掉以前建的路径和作用域，下次遍历时按现在的树重新建 */
export function freshScopes(ast: t.File): void {
  const s = tracked.get(ast);
  if (s && s.built === s.version) return;
  (traverse as any).cache?.clear?.();
  if (s) s.built = s.version;
}

/** 看每个节点（连同 root 自己） */
export function walk(root: t.Node | null | undefined, visit: (n: any) => void): void {
  if (!root) return;
  const l = listOf(root);
  if (l) for (let i = l.from; i < l.nodes.length; i++) visit(l.nodes[i]); else each(root, visit);
}
function each(root: t.Node, visit: (n: any) => void): void {
  const keys = KEYS[root.type];
  if (!keys) return;
  visit(root);
  for (let i = 0; i < keys.length; i++) {
    const v = (root as any)[keys[i]];
    if (!v) continue;
    if (Array.isArray(v)) { for (let k = 0; k < v.length; k++) if (v[k]) each(v[k], visit); } else each(v, visit);
  }
}

/** 同 walk，连同父节点、父节点的父节点一起给 */
export function walkUp(root: t.Node, visit: (n: any, parent: any, grand: any) => void): void {
  const l = listOf(root);
  if (!l) { eachUp(root, visit, undefined, undefined); return; }
  const { nodes, up, from } = l;
  for (let i = from; i < nodes.length; i++) { const p = i > from ? up[i] : -1, g = p > from ? up[p] : -1; visit(nodes[i], p < 0 ? undefined : nodes[p], g < 0 ? undefined : nodes[g]); }
}
function eachUp(root: t.Node, visit: (n: any, parent: any, grand: any) => void, parent: t.Node | undefined, grand: t.Node | undefined): void {
  const keys = KEYS[root.type];
  if (!keys) return;
  visit(root, parent, grand);
  for (let i = 0; i < keys.length; i++) {
    const v = (root as any)[keys[i]];
    if (!v) continue;
    if (Array.isArray(v)) { for (let k = 0; k < v.length; k++) if (v[k]) eachUp(v[k], visit, root, parent); } else eachUp(v, visit, root, parent);
  }
}

/** 看符合的节点（先外后里，顺序同 traverse），连同它在原文里的位置：自己没有的（前面几步生成的），给外面最近一层有的；都没有给 null */
export function walkPlaced<T extends t.Node>(root: t.Node, wanted: (n: any) => n is T, visit: (n: T, at: t.Node | null) => void): void {
  const l = listOf(root);
  if (l) {
    const { nodes, up, from } = l;
    for (let i = from; i < nodes.length; i++) if (wanted(nodes[i])) { let k = i; while (k >= from && typeof nodes[k].start !== 'number') k = up[k]; visit(nodes[i], k >= from ? nodes[k] : null); }
    return;
  }
  const look = (n: any, outer: t.Node | null): void => {
    const at = typeof n.start === 'number' ? n : outer;
    if (wanted(n)) visit(n, at);
    for (const key of KEYS[n.type] ?? []) { const v = n[key]; if (Array.isArray(v)) { for (const c of v) if (c) look(c, at); } else if (v) look(v, at); }
  };
  look(root, null);
}

/** 有没有一个节点符合；找到就停 */
export function someNode(root: t.Node | null | undefined, test: (n: any) => boolean): boolean {
  if (!root) return false;
  const l = listOf(root);
  if (!l) return some(root, test);
  for (let i = l.from; i < l.nodes.length; i++) if (test(l.nodes[i])) return true;
  return false;
}
function some(root: t.Node, test: (n: any) => boolean): boolean {
  const keys = KEYS[root.type];
  if (!keys) return false;
  if (test(root)) return true;
  for (let i = 0; i < keys.length; i++) {
    const v = (root as any)[keys[i]];
    if (!v) continue;
    if (Array.isArray(v)) { for (let k = 0; k < v.length; k++) if (v[k] && some(v[k], test)) return true; } else if (some(v, test)) return true;
  }
  return false;
}

/**
 * 与 traverse(ast, visitor) 的结果相同，只是不进没用的子树。wanted(n)：访问函数在这个节点上可能起作用（拿不准就给 true）。
 * 走之前判断一次；走的时候新换上去的节点都进去看。所以 wanted 要在前面的改动之后仍然成立：
 * 一个节点原来不 wanted，不能因为访问函数改了它里面（或者别处）的东西就变成要处理的。
 * 一个 wanted 都没有时不走（返回 false），也就不会建作用域。
 */
export function traverseWhere(ast: t.File, wanted: (n: any) => boolean, visitor: TraverseOptions | Record<string, unknown>): boolean {
  const shouldSkip = skipDull(ast, wanted);
  if (!shouldSkip) return false;
  const opts: any = { ...(visitor as object), shouldSkip };
  // 路径记着最后一次遍历用的这个对象：不建作用域只管这一遍，以后删节点时照常更新作用域
  try { traverse(ast, opts); } finally { if (opts.noScope) opts.noScope = false; }
  return true;
}
/** traverseWhere 用的 shouldSkip（path.traverse 也能用）；一个 wanted 都没有：null */
export function skipDull(root: t.Node, wanted: (n: any) => boolean): ((p: NodePath) => boolean) | null {
  /** 进得去的节点下面、整棵都用不着看的子树 */
  const dull = new Set<t.Node>(), l = listOf(root);
  if (l) {
    const { nodes, up, from } = l, live = new Uint8Array(nodes.length);
    let any = false;
    for (let i = from; i < nodes.length; i++) if (wanted(nodes[i])) { any = true; for (let k = i; k >= from && !live[k]; k = up[k]) live[k] = 1; }
    if (!any) return null;
    for (let i = from + 1; i < nodes.length; i++) if (!live[i] && live[up[i]]) dull.add(nodes[i]);
    return (p) => dull.has(p.node);
  }
  const keep = (n: any): boolean => {
    const keys = KEYS[n.type];
    if (!keys) return false;
    let yes = wanted(n), skipped: t.Node[] | null = null;
    for (let i = 0; i < keys.length; i++) {
      const v = n[keys[i]];
      if (!v) continue;
      if (Array.isArray(v)) {
        for (let k = 0; k < v.length; k++) { const c = v[k]; if (c) { if (keep(c)) yes = true; else (skipped ??= []).push(c); } }
      } else if (keep(v)) yes = true; else (skipped ??= []).push(v);
    }
    if (yes && skipped) for (const c of skipped) dull.add(c);
    return yes;
  };
  return keep(root) ? (p) => dull.has(p.node) : null;
}

/** 轻路径上没有作用域：访问函数用到它时抛出这个，调用的地方改用 Babel 的路径 */
export class NeedScope extends Error {}
type Visit = (p: LightPath) => void;
type LightVisitor = Record<string, unknown>;
const compiled = new WeakMap<object, Record<string, { enter: Visit[]; exit: Visit[] }>>();
/** 访问函数的写法同 traverse（'A|B'、别名、{ enter, exit }），按节点类型排好 */
function compile(v: LightVisitor): Record<string, { enter: Visit[]; exit: Visit[] }> {
  const had = compiled.get(v);
  if (had) return had;
  const out: Record<string, { enter: Visit[]; exit: Visit[] }> = Object.create(null);
  for (const [names, fn] of Object.entries(v)) for (const name of names.split('|')) for (const type of (t.FLIPPED_ALIAS_KEYS as Record<string, string[] | undefined>)[name] ?? [name]) {
    const h = out[type] ??= { enter: [], exit: [] };
    if (typeof fn === 'function') h.enter.push(fn as Visit);
    else { const o = fn as { enter?: Visit; exit?: Visit }; if (o.enter) h.enter.push(o.enter); if (o.exit) h.exit.push(o.exit); }
  }
  compiled.set(v, out);
  return out;
}
/**
 * 只看不改的遍历用的轻路径：node、parent、parentPath、key、listKey、isXxx()、getFunctionParent()、traverse()、skip()，写法同 NodePath。
 * 没有作用域（scope 抛 NeedScope），不能换、不能删节点。建一个只是几个字段，整个脚本走一遍约是 Babel 的十分之一
 */
export class LightPath<T extends t.Node = t.Node> {
  skipped = false;
  constructor(readonly node: T, readonly parentPath: LightPath | null, readonly key: string | number | null, readonly listKey: string | null) {}
  get parent(): t.Node | undefined { return this.parentPath?.node; }
  get scope(): never { throw new NeedScope(); }
  getFunctionParent(): LightPath<t.Function> | null {
    for (let p = this.parentPath; p; p = p.parentPath) if (t.isFunction(p.node)) return p as LightPath<t.Function>;
    return null;
  }
  isReferencedIdentifier(): boolean { return t.isIdentifier(this.node) && t.isReferenced(this.node, this.parent as t.Node, this.parentPath?.parent); }
  skip(): void { this.skipped = true; }
  traverse(visitor: LightVisitor): void { under(this as LightPath, compile(visitor)); }
}
for (const type of t.TYPES) (LightPath.prototype as any)['is' + type] ??= function (this: LightPath, opts?: object): boolean { return (t as any)['is' + type](this.node, opts); };

function visitLight(node: t.Node, up: LightPath, key: string | number, listKey: string | null, h: Record<string, { enter: Visit[]; exit: Visit[] }>): void {
  const keys = KEYS[node.type];
  if (!keys) return;
  const f = h[node.type];
  if (!f && !keys.length) return;
  const p = new LightPath(node, up, key, listKey);
  if (f) for (const fn of f.enter) { fn(p); if (p.skipped) return; }
  under(p, h);
  if (f) for (const fn of f.exit) fn(p);
}
function under(p: LightPath, h: Record<string, { enter: Visit[]; exit: Visit[] }>): void {
  const n = p.node as any, keys = KEYS[n.type] ?? [];
  for (let i = 0; i < keys.length; i++) {
    const v = n[keys[i]];
    if (!v) continue;
    if (Array.isArray(v)) { for (let k = 0; k < v.length; k++) if (v[k]) visitLight(v[k], p, k, keys[i], h); } else visitLight(v, p, keys[i], null, h);
  }
}
/** 从整个脚本开始看（只看不改）。访问函数用到作用域时抛 NeedScope */
export function traverseLight(ast: t.File, visitor: LightVisitor): void { new LightPath(ast, null, null, null).traverse(visitor); }
/**
 * 从整个脚本到这几个节点的轻路径：只往包着它们的节点里走（按原文位置），不把整个脚本走一遍。
 * ast 是解析出来没改过的；位置对不上的（找不全）照旧整个走一遍
 */
export function lightPathsTo(ast: t.File, wanted: ReadonlySet<t.Node>): Map<t.Node, LightPath> {
  const out = new Map<t.Node, LightPath>(), spans = [...wanted].filter((n) => n.start != null && n.end != null).map((n) => [n.start!, n.end!] as const);
  const look = (p: LightPath, all: boolean): void => {
    const n = p.node as any;
    if (wanted.has(n)) out.set(n, p);
    const keys = KEYS[n.type] ?? [];
    const go = (c: any, key: string | number, listKey: string | null): void => {
      if (!c || (!all && c.start != null && c.end != null && !spans.some(([a, b]) => a >= c.start && b <= c.end))) return;
      look(new LightPath(c, p, key, listKey), all);
    };
    for (let i = 0; i < keys.length; i++) {
      const v = n[keys[i]];
      if (Array.isArray(v)) for (let k = 0; k < v.length; k++) go(v[k], k, keys[i]); else go(v, keys[i], null);
    }
  };
  look(new LightPath(ast, null, null, null), false);
  if (out.size < wanted.size) look(new LightPath(ast, null, null, null), true);
  return out;
}

/** 这个函数里（不含里面别的函数）用 var 声明的名字 */
const varsIn = new WeakMap<t.Node, Set<string>>();
function varNames(fn: t.Node): Set<string> {
  let names = varsIn.get(fn);
  if (names) return names;
  varsIn.set(fn, names = new Set());
  const add = names, look = (n: any): void => {
    if (n.type === 'VariableDeclaration' && n.kind === 'var') for (const k of Object.keys(t.getBindingIdentifiers(n))) add.add(k);
    for (const key of KEYS[n.type] ?? []) for (const c of Array.isArray(n[key]) ? n[key] : [n[key]]) if (c && !t.isFunction(c) && c.type !== 'StaticBlock') look(c);
  };
  for (const key of KEYS[fn.type] ?? []) for (const c of Array.isArray((fn as any)[key]) ? (fn as any)[key] : [(fn as any)[key]]) if (c && !t.isFunction(c)) look(c);
  return names;
}
const lexical = (list: t.Node[], name: string): boolean => list.some((s) => {
  const d: t.Node | null | undefined = t.isExportNamedDeclaration(s) || t.isExportDefaultDeclaration(s) ? s.declaration : s;
  return (t.isFunctionDeclaration(d) || t.isClassDeclaration(d)) ? d.id?.name === name : t.isVariableDeclaration(d) && d.kind !== 'var' && name in t.getBindingIdentifiers(d);
});
/** name 在 p 那里指的是不是 f 里面更内层的函数自己声明的（参数、变量、函数、类、catch 的参数）。f 是包着 p 的一个函数；和 Babel 的 scope.getBinding 一样按声明的范围找 */
export function boundInside(p: LightPath, name: string, f: t.Node): boolean {
  let inner = false;
  // 最外面那个内层函数以外、f 以内的块（声明属于 f）不算：先找到它
  let last: LightPath | null = null;
  for (let q: LightPath | null = p; q && q.node !== f; q = q.parentPath) if (t.isFunction(q.node)) last = q;
  if (!last) return false;
  for (let q: LightPath | null = p; q && !inner; q = q.parentPath) {
    const n = q.node;
    if (t.isFunction(n)) inner = n.params.some((x) => name in t.getBindingIdentifiers(x)) || (t.isFunctionExpression(n) && n.id?.name === name) || varNames(n).has(name);
    else if (t.isBlockStatement(n) || t.isStaticBlock(n)) inner = lexical(n.body, name);
    else if (t.isSwitchStatement(n)) inner = n.cases.some((c) => lexical(c.consequent, name));
    else if (t.isForStatement(n)) inner = !!n.init && lexical([n.init], name);
    else if (t.isForXStatement(n)) inner = lexical([n.left], name);
    else if (t.isCatchClause(n)) inner = !!n.param && name in t.getBindingIdentifiers(n.param);
    else if (t.isClass(n)) inner = n.id?.name === name;
    if (q === last) break;
  }
  return inner;
}
