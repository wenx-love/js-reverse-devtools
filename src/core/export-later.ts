/**
 * 2027-01-02：导出函数（function-export.ts）时，它依赖的变量声明以后又在哪里改过。只切声明的话，导出的代码算出来不对，还不报错：
 *   - var C = {}; C.host = "…", C.salt = "…"（obfuscator.io 的 transformObjectKeys 把写死的配置拆成这样）：201 份混淆样本里 20 份因为这个算错；
 *   - function F() {} F.prototype.up = function () {…}，或者 var p = F.prototype; p.up = …；
 *   - var T = []; for (…) T[i] = …（CRC 的表、S 盒）、L.push(…)、Object.assign(C, …)、abc.split("").forEach(function (c, i) { R[c] = i; })；
 *   - enc.setPublicKey(…)、C.init()：单独写成一句的方法调用，返回值没有用，多半就是为了改它；
 *   - 转字符串数组的那一句：还有没还原的解码调用时，数组要先转到位。
 * 分三种：set 给成员赋值的那个式子；part 整句（循环、if、立即执行的函数……）；decl 写在另一个变量的初值里，那个变量要一起切。
 * 一定执行过的才切：要导出的函数所在的那几层里的句子，中间只隔着马上执行的函数。写在别的函数里的说不准，写明是哪一行（unsure）
 */
import * as t from '@babel/types';
import type { NodePath, Binding } from '@babel/traverse';
import { rotatedTable } from './string-rotation.js';
import { SANDBOX_SAFE_GLOBALS } from './sandbox-decode.js';

/**
 * 导出后在 Node 里也有的标准内置对象：不算页面环境。window、document、navigator、location、crypto（随机数）这些仍算。
 * 沙箱核对时它们来自沙箱自己（与页面同一个 V8），结果不同会如实显示为不一致
 */
export const EXPORT_BUILTINS = new Set([
  ...SANDBOX_SAFE_GLOBALS,
  'Date', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'Promise', 'Proxy', 'Reflect', 'BigInt', 'Function',
  'EvalError', 'ReferenceError', 'URIError', 'AggregateError',
  'Int8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'DataView',
  'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'structuredClone',
]);

export const inside = (n: t.Node, outer: t.Node): boolean =>
  typeof n.start === 'number' && typeof n.end === 'number' && typeof outer.start === 'number' && typeof outer.end === 'number' && n.start >= outer.start && n.end <= outer.end;

/** 写死的条件的真假（true、!1、"a" === "b"）；看不出的 null */
function fixedTest(n: t.Node | null | undefined): boolean | null {
  if (t.isBooleanLiteral(n)) return n.value;
  if (t.isUnaryExpression(n, { operator: '!' }) && t.isNumericLiteral(n.argument)) return !n.argument.value;
  if (t.isBinaryExpression(n) && /^[!=]==?$/.test(n.operator) && ((t.isStringLiteral(n.left) && t.isStringLiteral(n.right)) || (t.isNumericLiteral(n.left) && t.isNumericLiteral(n.right)))) return (n.left.value === n.right.value) === (n.operator[0] === '=');
  return null;
}
/**
 * 2026-12-24 mashangpa 第 8 题的 OOOoOo：混淆器塞的死代码（if (false) { … new _0x4fb763(…) }）里用到页面上根本没有的名字，
 * 原来算「还缺页面里的 _0x4fb763」，能跑的代码也说不能单独运行、没有核对。写死的条件走不到的那一段不执行，里面用到的不算依赖
 */
export function neverRuns(p: NodePath): boolean {
  const up = p.parent;
  if (t.isIfStatement(up) || t.isConditionalExpression(up)) return p.key !== 'test' && fixedTest(up.test) === (p.key === 'alternate');
  return t.isLogicalExpression(up) && p.key === 'right' && up.operator !== '??' && fixedTest(up.left) === (up.operator === '||');
}

export function propKey(p: t.ObjectProperty | t.ObjectMethod): string | null {
  if (p.computed) return t.isStringLiteral(p.key) ? p.key.value : null;
  if (t.isIdentifier(p.key)) return p.key.name;
  if (t.isStringLiteral(p.key)) return p.key.value;
  if (t.isNumericLiteral(p.key)) return String(p.key.value);
  return null;
}
const memberName = (m: t.MemberExpression): string | null => (!m.computed && t.isIdentifier(m.property) ? m.property.name : m.computed && t.isStringLiteral(m.property) ? m.property.value : null);
/** obj.key、obj["key"] 的 key；不是静态成员读时 null */
export function staticMember(ref: NodePath): string | null {
  const m = ref.parentPath;
  return m && m.isMemberExpression() && m.node.object === ref.node ? memberName(m.node) : null;
}

/** for (var i = 0; …)、for (var k in o) 里声明的 */
export function loopHead(decl: NodePath): boolean {
  const st = decl.parentPath, loop = st?.parentPath;
  return !!loop && (loop.node.type === 'ForInStatement' || loop.node.type === 'ForOfStatement' || (loop.node.type === 'ForStatement' && loop.node.init === st!.node));
}

/** 当场就执行它给的函数的方法 */
const EACH = /^(?:forEach|map|filter|some|every|reduce|reduceRight|find|findIndex|flatMap|sort|replace|replaceAll|from|each)$/;
/** 写在这里就马上执行的函数：(function () {…})()、!function () {…}()、(function () {…}).call(x)、给 forEach 这些用的 */
export function atOnce(f: NodePath): boolean {
  if (!(f.isFunctionExpression() || f.isArrowFunctionExpression()) || f.node.async || (f.node as t.FunctionExpression).generator) return false;
  const p = f.parentPath;
  if (p?.isCallExpression() && f.listKey === 'arguments') return t.isMemberExpression(p.node.callee) && EACH.test(memberName(p.node.callee) ?? '');
  if (p?.isCallExpression() || p?.isNewExpression()) return f.key === 'callee';
  return !!p?.isMemberExpression() && p.key === 'callee' && p.parentPath!.isCallExpression() && /^(?:call|apply)$/.test(staticMember(f) ?? '');
}
/** ref 是不是一加载就执行到的（到 root 为止，中间没有隔着等别人来调用的函数） */
export function atLoad(ref: NodePath, root: NodePath): boolean {
  for (let q: NodePath | null = ref; q; q = q.parentPath) { if (q.isFunction() && !atOnce(q)) return false; if (q === root) break; }
  return true;
}

/** 看 type 的名字：一长串 p.isX() || p.isY()，TypeScript 每一步都把 NodePath 的联合类型重新收窄一遍，几分钟也查不完 */
const is = (p: NodePath | null | undefined, ...types: string[]): boolean => !!p && types.includes(p.node.type);
const byStart = (a: NodePath, b: NodePath): number => (a.node.start ?? 0) - (b.node.start ?? 0);
/** root 里头一次出现 b，就是给它赋新值（for (i = 0; …) 的 i），而且一定走得到：它原来是多少没有关系 */
export function freshIn(b: Binding, root: NodePath): boolean {
  const has = (p: NodePath): boolean => inside(p.node, root.node), gives = (p: NodePath): boolean => !p.isVariableDeclarator() || !!p.node.init || loopHead(p);
  const first = [b.path, ...b.constantViolations].filter((p) => has(p) && gives(p)).sort(byStart)[0];
  if (!first) return false;
  const loop = first.isForXStatement() ? first : first.isVariableDeclarator() && !first.node.init ? first.parentPath!.parentPath! : null;
  const from = loop ? (loop.node as t.ForInStatement).right : first.isVariableDeclarator() ? first.node.init! : first.isAssignmentExpression({ operator: '=' }) && t.isIdentifier(first.node.left) ? first.node.right : null;
  if (!from || b.referencePaths.some((r) => has(r) && (r.node.start ?? 0) < (from.end ?? 0))) return false;
  for (let q: NodePath = first; q !== root; q = q.parentPath!) {
    const p = q.parentPath;
    if (!p) return false;
    const key = q.key, runs = is(p, 'Program', 'BlockStatement', 'VariableDeclaration', 'ExpressionStatement', 'SequenceExpression', 'UnaryExpression', 'LabeledStatement', 'ForInStatement', 'ForOfStatement') || (is(p, 'AssignmentExpression') && key === 'right')
      || (is(p, 'ForStatement') && (key === 'init' || key === 'body')) || (is(p, 'WhileStatement', 'DoWhileStatement') && key === 'body') || (is(p, 'TryStatement') && key === 'block')
      || (t.isFunction(p.node) && (p === root || atOnce(p))) || (t.isFunction(q.node) && is(p, 'CallExpression', 'MemberExpression')) || (is(q, 'MemberExpression') && is(p, 'CallExpression'));
    if (!runs) return false;
  }
  return true;
}

/** 单独拿出来执行不了的：里面有它外面那个函数的 return、this、arguments、await，或者要跳到外面去 */
export function stuck(p: NodePath): boolean {
  let bad = false;
  const own = (q: NodePath, arrow: boolean): boolean => { const f = q.findParent((x) => x === p || (t.isFunction(x.node) && !(arrow && is(x, 'ArrowFunctionExpression')))); return !f || (f === p && !(t.isFunction(p.node) && !(arrow && is(p, 'ArrowFunctionExpression')))); };
  const no = (arrow: boolean) => (q: NodePath): void => { if (own(q, arrow)) { bad = true; q.stop(); } };
  const jump = (q: NodePath<t.BreakStatement | t.ContinueStatement>): void => {
    const label = q.node.label?.name, to = q.findParent((x) => (label ? t.isLabeledStatement(x.node) && x.node.label.name === label : t.isLoop(x.node) || (t.isBreakStatement(q.node) && is(x, 'SwitchStatement'))));
    if (!to || !inside(to.node, p.node)) { bad = true; q.stop(); }
  };
  p.traverse({
    ReturnStatement: no(false), AwaitExpression: no(false), YieldExpression: no(false), ThisExpression: no(true), Super: no(true), MetaProperty: no(true), BreakStatement: jump, ContinueStatement: jump,
    Identifier(q: NodePath<t.Identifier>) { if (q.node.name === 'arguments' && q.isReferencedIdentifier() && own(q, true)) { bad = true; q.stop(); } },
  } as any);
  return bad;
}

/** 光算一算的式子：不调用别的代码，也不读页面的全局变量（navigator.userAgent 这种，没用到的话不该写成「缺页面环境」） */
function plainData(p: NodePath): boolean {
  let ok = true;
  t.traverseFast(p.node, (x) => { if (t.isCallExpression(x) || t.isNewExpression(x) || t.isFunction(x) || t.isClass(x) || t.isTaggedTemplateExpression(x) || t.isAwaitExpression(x) || t.isYieldExpression(x) || t.isOptionalCallExpression(x) || t.isThisExpression(x)) ok = false; });
  const known = (q: NodePath): boolean => { const name = (q.node as t.Identifier).name; return !!q.scope.getBinding(name) || EXPORT_BUILTINS.has(name); };
  if (ok && p.isIdentifier()) return known(p);
  if (ok) p.traverse({ ReferencedIdentifier(q: NodePath) { if (!known(q)) { ok = false; q.stop(); } } } as any);
  return ok;
}
/** 名字对应的函数、写在这里的函数 */
function functionOf(p: NodePath): NodePath<t.Function> | null {
  if (p.isFunction()) return p as NodePath<t.Function>;
  const b = p.isIdentifier() ? p.scope.getBinding(p.node.name) : null;
  if (!b) return null;
  if (b.path.isFunctionDeclaration()) return b.path as NodePath<t.Function>;
  const init = b.path.isVariableDeclarator() && !b.constantViolations.length ? (b.path.get('init') as unknown as NodePath) : null;
  return init?.isFunction() ? (init as NodePath<t.Function>) : null;
}
/** 空的表、对象：要靠后面填 */
function isEmpty(n: t.Node | null | undefined): boolean {
  if (t.isArrayExpression(n)) return !n.elements.length;
  if (t.isObjectExpression(n)) return !n.properties.length;
  if (t.isCallExpression(n) && t.isMemberExpression(n.callee) && t.isIdentifier(n.callee.object, { name: 'Object' })) return memberName(n.callee) === 'create' && t.isNullLiteral(n.arguments[0]);
  return (t.isNewExpression(n) || t.isCallExpression(n)) && t.isIdentifier(n.callee) && /^(?:Array|Object|Map|Set|WeakMap|WeakSet|\w+Array|ArrayBuffer)$/.test(n.callee.name) && n.arguments.every((a) => !t.isArrayExpression(a) && !t.isStringLiteral(a));
}
/** 这个值另起的名字：var D = C、var p = F.prototype、var L = C.lib = {} 的 L */
function aliasOf(e: NodePath): Binding | null {
  for (let q = e; ; ) {
    const p = q.parentPath;
    if (p?.isVariableDeclarator()) return q.key === 'init' && t.isIdentifier(p.node.id) ? p.scope.getBinding(p.node.id.name) ?? null : null;
    if (!p || !((is(p, 'AssignmentExpression') && q.key === 'right') || is(p, 'LogicalExpression') || (is(p, 'ConditionalExpression') && q.key !== 'test') || (t.isSequenceExpression(p.node) && q.key === p.node.expressions.length - 1))) return null;
    q = p;
  }
}
/** [a[i], a[j]] = […]、({ x: C.a } = …)：m 是等号左边的一项，给这个赋值 */
function patternSet(m: NodePath): NodePath | null {
  let q = m;
  for (let p = q.parentPath; p && (is(p, 'ArrayPattern', 'ObjectPattern', 'RestElement') || (is(p, 'AssignmentPattern') && q.key === 'left') || (is(p, 'ObjectProperty') && q.key === 'value' && is(p.parentPath, 'ObjectPattern'))); p = q.parentPath) q = p;
  return q !== m && q.key === 'left' && is(q.parentPath, 'AssignmentExpression', 'ForInStatement', 'ForOfStatement') ? q.parentPath : null;
}
/** 改数组、表、集合里的东西的方法；只是读的方法 */
const MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear', 'append']);
const READS = new Set(['forEach', 'map', 'filter', 'reduce', 'reduceRight', 'some', 'every', 'find', 'findIndex', 'indexOf', 'lastIndexOf', 'includes', 'join', 'slice', 'concat', 'keys', 'values', 'entries', 'get', 'has', 'toString', 'valueOf', 'charAt', 'charCodeAt', 'split', 'replace', 'match', 'test', 'exec', 'then', 'catch', 'finally', 'hasOwnProperty', 'call', 'apply', 'bind', 'log', 'warn', 'error', 'info', 'debug']);

/** 改了 b 的一处。keys：哪几个成员（最里面那一层的名字）；open：看不出是里面的哪一项（T[i] = …、push）；to：赋的值 */
/** step：C.n++、delete C.k */
interface Change { at: NodePath; keys: string[]; open: boolean; what: string; to?: NodePath; call?: true; turn?: true; step?: true }
export interface Later {
  kind: 'set' | 'part' | 'decl';
  /** 改的是哪几个成员；bare：看不出是哪个，或者就是它自己里面的东西 */
  keys: Set<string>; bare: boolean;
  /** 只是数据：不管用没用到都带上 */
  always: boolean;
  /** 没有它一定不对：空的表靠它填满，成员靠它才有函数 */
  need: boolean;
  /** 只给成员添函数 */
  fn: boolean;
  path: NodePath;
  /** 写进说明里的：改了什么（C.list）、第几行 */
  what: string; line: number;
}
/** 写在别的函数里的。who：那个函数叫什么 */
export interface Unsure { keys: Set<string>; bare: boolean; what: string; line: number; at: NodePath; who: string }
/** 没有带进来的一处改动：改了什么、在右栏第几行、为什么没带 */
export interface ExportLeft { what: string; line: number; why: string }

/** 一句里要切的那一段：用逗号隔开的只要那一项，声明里的只要那一个变量，别的是整句 */
function segment(at: NodePath, st: NodePath): NodePath {
  if (!is(st, 'ExpressionStatement', 'ReturnStatement', 'VariableDeclaration')) return st;
  for (let e = at; ; e = e.parentPath!) {
    const p = e.parentPath!;
    if (p === st || is(e, 'VariableDeclarator')) return e;
    if (!t.isSequenceExpression(p.node)) continue;
    let q: NodePath = p;
    while (is(q.parentPath, 'SequenceExpression', 'UnaryExpression')) q = q.parentPath!;
    if (q.parentPath === st || (is(q.parentPath, 'VariableDeclarator') && e.key !== p.node.expressions.length - 1)) return e;
  }
}
/** 除了逗号、连着的赋值，没有别的条件：C.a = 1, C.b = C.c = 2 */
function plainly(at: NodePath, st: NodePath): boolean {
  for (let q = at.parentPath!; q !== st; q = q.parentPath!) if (!is(q, 'SequenceExpression', 'UnaryExpression', 'AssignmentExpression')) return false;
  return is(st, 'ExpressionStatement', 'ReturnStatement');
}
function nameOfFunction(f: NodePath): string {
  const n = f.node as any, p = f.parent as any;
  return n.id?.name ?? (t.isIdentifier(n.key) ? n.key.name : t.isVariableDeclarator(p) && t.isIdentifier(p.id) ? p.id.name : t.isObjectProperty(p) ? propKey(p) : t.isAssignmentExpression(p) ? (t.isIdentifier(p.left) ? p.left.name : t.isMemberExpression(p.left) ? memberName(p.left) : null) : null) ?? '';
}

export class LaterFinder {
  private readonly done = new Map<Binding, { list: Later[]; unsure: Unsure[] }>();
  /** 函数会不会改传给它的这个参数里的东西 */
  private readonly params = new Map<Binding, { keys: string[]; open: boolean } | null>();
  /** target：要导出的函数 */
  constructor(private readonly target: t.Node) {}

  /**
   * 这个式子在哪一句里：往外走到要导出的函数所在的那几层，中间只隔着马上执行的函数。隔着别的函数的给那个函数（fn）；
   * 走不到的死代码、要导出的函数自己里面的，给 null
   */
  place(e: NodePath): { st: NodePath } | { fn: NodePath } | null {
    for (let q = e; q.parentPath; q = q.parentPath) {
      const p = q.parentPath;
      if (q.node === this.target || neverRuns(q)) return null;
      if (t.isFunction(q.node) && !atOnce(q)) return { fn: q };
      if (t.isStatement(q.node) && (is(p, 'Program') || (is(p, 'BlockStatement', 'SwitchCase') && inside(this.target, p.node)))) return is(q, 'ClassDeclaration', 'ExportNamedDeclaration', 'ExportDefaultDeclaration') ? null : { st: q };
    }
    return null;
  }

  /** 会被改写的变量：改它的每一段。有一处说不准执行没执行的给 null */
  writes(b: Binding): NodePath[] | null {
    const out: NodePath[] = [];
    for (const v of loopHead(b.path) ? [b.path, ...b.constantViolations] : b.constantViolations) {
      if (v.isVariableDeclarator() && !v.node.init && !loopHead(v)) continue;
      if (inside(v.node, this.target)) return null;
      const w = this.place(v);
      if (!w) continue;
      if ('fn' in w) return null;
      const s = segment(v, w.st);
      if (inside(this.target, s.node)) return null;
      if (!out.includes(s)) out.push(s);
    }
    return out;
  }

  /** b 声明以后改它的各处 */
  of(b: Binding): { list: Later[]; unsure: Unsure[] } {
    const old = this.done.get(b);
    if (old) return old;
    const res: { list: Later[]; unsure: Unsure[] } = { list: [], unsure: [] }, by = new Map<t.Node, Later>();
    this.done.set(b, res);
    const all = this.changes(b, b.identifier.name, null, new Set()), init = b.path.isVariableDeclarator() ? b.path.node.init : null;
    // 哪些是空的、要靠后面填：它自己，或者它的成员（C.list = []）
    const empty = new Set<string>(all.filter((c) => c.to && isEmpty(c.to.node)).flatMap((c) => c.keys)), blank = isEmpty(init);
    if (t.isObjectExpression(init)) for (const p of init.properties) if (t.isObjectProperty(p) && isEmpty(p.value)) empty.add(propKey(p) ?? '');
    for (const c of all) {
      const w = this.place(c.at);
      if (!w) continue;
      const line = c.at.node.loc?.start.line ?? 0, bare = !c.keys.length;
      if ('fn' in w) { if (!c.call) res.unsure.push({ keys: new Set(c.keys), bare, what: c.what, line, at: c.at, who: nameOfFunction(w.fn) }); continue; }
      const seg = segment(c.at, w.st), set = (!!c.to || !!c.turn || !!c.step) && plainly(c.at, w.st), gives = !!c.to && !!functionOf(c.to);
      // 方法调用：单独写成一句的才算
      if (c.call && (seg !== c.at || !w.st.isExpressionStatement())) continue;
      const path = set ? c.at : seg, kind = set ? 'set' : seg.isVariableDeclarator() ? 'decl' : 'part';
      let x = by.get(path.node);
      if (!x) { x = { kind, keys: new Set(), bare: false, always: false, need: false, fn: true, path, what: c.what, line }; by.set(path.node, x); res.list.push(x); }
      // X.prototype = {…}：里面的几个
      const proto = c.to && c.keys[0] === 'prototype', subs = proto && t.isObjectExpression(c.to!.node) ? c.to!.node.properties.map((p) => (t.isSpreadElement(p) ? null : propKey(p as t.ObjectProperty))) : null;
      for (const k of subs ?? c.keys) if (k !== null) x.keys.add(k);
      if (!gives) x.fn = false;
      if (kind === 'part') {
        if (bare) x.bare = true;
        if (gives || (c.open && !c.call && (bare ? blank : c.keys.some((k) => empty.has(k))))) x.need = true;
      } else if (c.turn || bare || (c.to && plainData(c.to)) || (c.step && plainData(c.at)) || subs?.includes(null) || (proto && !subs)) x.always = true;
    }
    return res;
  }

  /** what、base：b 是别人的别名时，那个人的写法（C.lib）、最里面那一层的名字 */
  private changes(b: Binding, what: string, base: string | null, seen: Set<Binding>): Change[] {
    const out: Change[] = [];
    if (seen.has(b)) return out;
    seen.add(b);
    const follow = (d: Binding | null | undefined, w: string, k: string | null): void => { if (d && !d.constantViolations.length) for (const c of this.changes(d, w, k, seen)) out.push(c); };
    for (const ref of b.referencePaths) {
      let m: NodePath = ref, key = base, open = false, name = what, own = { key, name };
      while (m.parentPath?.isMemberExpression() && m.parentPath.node.object === m.node) {
        const k = staticMember(m);
        own = { key, name };
        if (k === null) open = true; else { key = k; open = false; name += '.' + k; }
        m = m.parentPath;
      }
      const p = m.parentPath, keys = key === null ? [] : [key];
      if (!p) continue;
      if (p.isCallExpression() && m.listKey === 'arguments') { this.passed(p, m, ref, b, { keys, name, key }, out, follow); continue; }
      if (m !== ref) {
        if (p.isAssignmentExpression() && m.key === 'left') { out.push({ at: p, keys, open, what: name, to: p.get('right') as unknown as NodePath }); follow(aliasOf(p), name, key); continue; }
        if (is(p, 'UpdateExpression') || t.isUnaryExpression(p.node, { operator: 'delete' }) || (is(p, 'ForInStatement', 'ForOfStatement') && m.key === 'left')) { out.push({ at: p, keys, open, what: name, step: true }); continue; }
        const set = patternSet(m);
        if (set) { out.push({ at: set, keys, open, what: name }); continue; }
        if (p.isCallExpression() && m.key === 'callee') {
          const how = memberName(m.node as t.MemberExpression), on = own.key === null ? [] : [own.key];
          if (how && MUTATORS.has(how)) out.push({ at: p, keys: on, open: true, what: own.name });
          else if (how && !READS.has(how)) out.push({ at: p, keys: on, open: true, what: name + '()', call: true });
          continue;
        }
      }
      follow(aliasOf(m), name, key);
    }
    return out;
  }

  /** 传给别的函数的：Object.assign(C, …)、[].push.apply(L, …)、(function (o) { o.k = 1; })(C)、extend(C, {…}) */
  private passed(p: NodePath<t.CallExpression>, m: NodePath, ref: NodePath, b: Binding, x: { keys: string[]; name: string; key: string | null }, out: Change[], follow: (d: Binding | null | undefined, w: string, k: string | null) => void): void {
    const c = p.node.callee, i = m.key as number;
    if (t.isMemberExpression(c)) {
      const how = memberName(c) ?? '', on = t.isIdentifier(c.object) ? c.object.name : '';
      if (i !== 0) return;
      if ((on === 'Object' && /^(?:assign|defineProperty|defineProperties|setPrototypeOf)$/.test(how)) || (on === 'Reflect' && /^(?:set|defineProperty|deleteProperty|setPrototypeOf)$/.test(how))) {
        const a = p.node.arguments.slice(1), lists = a.map((v) => (how === 'assign' || how === 'defineProperties' ? (t.isObjectExpression(v) ? v.properties.map((q) => (t.isSpreadElement(q) ? null : propKey(q as t.ObjectProperty))) : [null]) : v === a[0] ? [t.isStringLiteral(v) ? v.value : null] : []));
        const named = lists.flat(), sure = named.length > 0 && how !== 'setPrototypeOf' && !named.includes(null);
        out.push({ at: p, keys: sure ? (named as string[]) : x.keys, open: true, what: x.name });
      } else if (/^(?:call|apply)$/.test(how) && t.isMemberExpression(c.object) && MUTATORS.has(memberName(c.object) ?? '')) out.push({ at: p, keys: x.keys, open: true, what: x.name });
      return;
    }
    if (m === ref && rotatedTable(p) === b) { out.push({ at: p, keys: [], open: true, what: x.name, turn: true }); return; }
    const callee = p.get('callee') as unknown as NodePath, f = functionOf(callee), id = f?.node.params[i], param = f && t.isIdentifier(id) ? f.scope.getBinding(id.name) : null;
    if (!param || !f) return;
    // 立即执行的：改它的地方就在里面
    if (callee.isFunction()) { follow(param, x.name, x.key); return; }
    if (param.constantViolations.length) return;
    let r = this.params.get(param);
    if (r === undefined) {
      this.params.set(param, null);
      const l = this.changes(param, '', null, new Set()).filter((q) => !q.call);
      r = l.length ? { keys: [...new Set(l.flatMap((q) => q.keys))], open: l.some((q) => !q.keys.length) } : null;
      this.params.set(param, r);
    }
    if (r) out.push({ at: p, keys: r.open || !r.keys.length ? x.keys : r.keys, open: true, what: x.name });
  }
}

/** 整个列出来的：Object.keys(C)、for (k in C)、{ ...C } 连函数成员也看得到（all），JSON.stringify(C) 只看数据（data） */
export function listed(ref: NodePath): 'all' | 'data' | null {
  const p = ref.parentPath;
  if (is(p, 'SpreadElement') || (is(p, 'ForInStatement', 'ForOfStatement') && ref.key === 'right')) return 'all';
  if (!p?.isCallExpression() || ref.listKey !== 'arguments' || !t.isMemberExpression(p.node.callee) || !t.isIdentifier(p.node.callee.object)) return null;
  const on = p.node.callee.object.name, how = memberName(p.node.callee) ?? '';
  return on === 'JSON' && how === 'stringify' ? 'data' : (on === 'Object' || on === 'Reflect') && /^(?:keys|values|entries|ownKeys|getOwnPropertyNames|assign)$/.test(how) ? 'all' : null;
}

/** 没带进来的改动，写成几行 */
export function leftLines(left: readonly ExportLeft[] | undefined, most = 5): string[] {
  if (!left?.length) return [];
  return [...left.slice(0, most).map((x) => '第 ' + x.line + ' 行改了 ' + x.what + '：' + x.why), ...(left.length > most ? ['另外还有 ' + (left.length - most) + ' 处'] : [])];
}
