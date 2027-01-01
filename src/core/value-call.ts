/**
 * 2027-01-01 JSVMP 升级第 5 步：一个值是调用谁算出来的，那个函数又用到了哪些代码。只看从字节码翻出来的代码（里面没有混淆的调用方式，名字都对得到声明）。
 *
 *   x = make(query, body)  →  make 在哪；make 里 return core(1, 0, 8, …) 的，接着找 core……到返回的不是一次调用为止
 * given：第一次调用传进去的变量里，也是这份代码里的函数算出来的（京东 h5st：signStr = this._$gs(key, body)）。
 * uses：从第一个函数（和 given 的函数）开始，沿名字找得到的代码（函数、类、对象、立即执行的函数）各在哪一段：里面认出的算法就是算它的时候用得到的。
 * 方法（this.make(…)）按名字找，整份代码里只有一个叫这个名字的才算。都是静态看的：经过参数传进来的函数、按算出来的名字取的属性找不到。
 */
import * as t from '@babel/types';
import type { Binding, NodePath } from '@babel/traverse';
import type { File } from '@babel/types';
import { traverse } from './transforms/_common.js';
import { isBrowserName } from './vm-verify.js';

/** 一步：调用写成什么、在哪，函数在哪、有几个参数 */
export interface CallStep { text: string; at: number; fn: { start: number; end: number; name: string } }
export interface ValueCall { start: number; steps: CallStep[]; given: (CallStep & { name: string })[]; uses: [number, number][] }

const MAX_STEPS = 6, MAX_PARTS = 600;
/** 子节点的路径。先经过 unknown：直接转，每一处类型检查要多花一秒多 */
function part<T extends t.Node = t.Node>(p: NodePath<any>, key: string): NodePath<T> { return p.get(key) as unknown as NodePath<T>; }

/** 名字指的是什么：声明时给的，没有的话唯一一次赋的值；又是一个名字的接着找 */
function valueOf(b: Binding | undefined, deep = 0): NodePath | null {
  const v = oneValue(b);
  return v?.isIdentifier() && deep < 5 ? valueOf(v.scope.getBinding(v.node.name), deep + 1) : v;
}
function oneValue(b: Binding | undefined): NodePath | null {
  if (!b || (b.kind as string) === 'param') return null;
  if (b.path.isFunctionDeclaration() || b.path.isClassDeclaration()) return b.constantViolations.length ? null : b.path;
  const init = b.path.isVariableDeclarator() && b.path.node.init ? part(b.path, 'init') : null, sets = b.constantViolations.filter((v) => !v.isVariableDeclarator() || !!v.node.init);
  if (init && !sets.length) return init;
  if (init || sets.length !== 1) return null;
  const s = sets[0];
  return s.isAssignmentExpression({ operator: '=' }) && t.isIdentifier(s.node.left) ? part(s, 'right') : s.isVariableDeclarator() ? part(s, 'init') : null;
}
const isFn = (p: NodePath | null | undefined): p is NodePath<t.Function> => !!p && p.isFunction();

/** 叫这个名字的方法：x.make = function、{ make: function }、{ key: "make", value: function }（编译出来的类）。有几个的不算 */
type Methods = Map<string, NodePath<t.Function> | null>;
function methodsOf(ast: File, names: Set<string>): Methods {
  const out: Methods = new Map(), take = (name: string | null, f: NodePath): void => { if (name && names.has(name) && isFn(f)) out.set(name, out.has(name) ? null : f); };
  const nameOf = (k: t.Node, computed: boolean): string | null => (t.isStringLiteral(k) ? k.value : t.isIdentifier(k) && !computed ? k.name : null);
  traverse(ast as any, {
    AssignmentExpression(p: NodePath<t.AssignmentExpression>) { const l = p.node.left; if (t.isMemberExpression(l)) take(nameOf(l.property, l.computed), part(p, 'right')); },
    ObjectProperty(p: NodePath<t.ObjectProperty>) {
      const k = nameOf(p.node.key, p.node.computed), up = p.parent as t.ObjectExpression, key = k === 'value' && up.type === 'ObjectExpression' ? up.properties.find((x) => t.isObjectProperty(x) && nameOf(x.key, x.computed) === 'key') : undefined;
      take(key && t.isStringLiteral((key as t.ObjectProperty).value) ? ((key as t.ObjectProperty).value as t.StringLiteral).value : k, part(p, 'value'));
    },
    Method(p: NodePath<t.Method>) { take(nameOf(p.node.key, !!p.node.computed), p as NodePath); },
  } as any);
  return out;
}
/** 调用的是哪个函数 */
const calleeName = (c: t.Node): string | null => (t.isIdentifier(c) ? c.name : t.isMemberExpression(c) ? (t.isStringLiteral(c.property) ? c.property.value : t.isIdentifier(c.property) && !c.computed ? c.property.name : null) : null);
/** 返回的是哪一次调用：每个 return 都是同一个函数的调用才算。不进里面的函数 */
function returned(fn: NodePath<t.Function>): NodePath<t.CallExpression> | null {
  const all: (NodePath | null)[] = [];
  if (!fn.get('body').isBlockStatement()) all.push(part(fn, 'body'));
  else fn.traverse({ Function(p) { p.skip(); }, ReturnStatement(p) { if (p.node.argument) all.push(part(p, 'argument')); } });
  let hit: NodePath<t.CallExpression> | null = null;
  for (let v of all) {
    // 先存进变量再返回的
    if (v?.isIdentifier()) v = valueOf(v.scope.getBinding(v.node.name));
    if (!v?.isCallExpression() || calleeName(v.node.callee) === null || (hit && calleeName(hit.node.callee) !== calleeName(v.node.callee))) return null;
    hit ??= v as NodePath<t.CallExpression>;
  }
  return hit;
}

export function valueCalls(ast: File, code: string, starts: number[]): ValueCall[] {
  const want = new Set(starts), found: NodePath<t.CallExpression>[] = [];
  // starts 可以是调用的开头，也可以是 x = make(…) 的开头
  const at = new Map<NodePath, number>(), take = (p: NodePath, v: NodePath): void => { const s = p.node.start; if (s == null || !want.has(s) || !v.isCallExpression()) return; want.delete(s); found.push(v); at.set(v, s); };
  traverse(ast as any, {
    AssignmentExpression(p: NodePath<t.AssignmentExpression>) { take(p as NodePath, part(p, 'right')); },
    VariableDeclarator(p: NodePath<t.VariableDeclarator>) { if (p.node.init) take(p as NodePath, part(p, 'init')); },
    CallExpression(p: NodePath<t.CallExpression>) { take(p as NodePath, p as NodePath); },
  } as any);
  const out: ValueCall[] = [], methods = new Map<string, NodePath<t.Function> | null>();
  const resolve = (c: NodePath<t.CallExpression>): NodePath | null => {
    const callee = c.node.callee, name = calleeName(callee);
    if (t.isIdentifier(callee)) return valueOf(c.scope.getBinding(callee.name));
    if (name === null || ['call', 'apply', 'bind'].includes(name)) return null;
    if (!methods.has(name)) methods.set(name, methodsOf(ast, new Set([name])).get(name) ?? null);
    return methods.get(name) ?? null;
  };
  for (const first of found) {
    const steps: CallStep[] = [], given: ValueCall['given'] = [], parts = new Map<t.Node, NodePath>();
    const stepOf = (c: NodePath<t.CallExpression>, v: NodePath<t.Function>): CallStep => ({ text: code.slice(c.node.start!, c.node.end!).replace(/\s+/g, ' ').slice(0, 200), at: c.node.start!, fn: { start: v.node.start!, end: v.node.end!, name: calleeName(c.node.callee) ?? '' } });
    for (let c: NodePath<t.CallExpression> | null = first; c && steps.length < MAX_STEPS;) {
      const v: NodePath | null = resolve(c);
      if (!isFn(v) || v.node.start == null || v.node.end == null || c.node.start == null || steps.some((s) => s.fn.start === v.node.start)) break;
      steps.push(stepOf(c, v));
      parts.set(v.node, v);
      c = returned(v);
    }
    if (!steps.length) continue;
    for (const a of first.node.arguments) {
      if (!t.isIdentifier(a) || given.length >= 8) continue;
      const c = valueOf(first.scope.getBinding(a.name)), v = c?.isCallExpression() ? resolve(c as NodePath<t.CallExpression>) : null;
      if (!c || !isFn(v) || v.node.start == null || v.node.end == null || c.node.start == null) continue;
      given.push({ name: a.name, ...stepOf(c as NodePath<t.CallExpression>, v) });
      parts.set(v.node, v);
    }
    // 沿名字接着找它们用到的
    for (const p of parts.values()) {
      if (parts.size > MAX_PARTS) break;
      p.traverse({ Identifier(q) {
        if (!q.isReferencedIdentifier()) return;
        const b = q.scope.getBinding(q.node.name), v = valueOf(b);
        if (!v || v.node.start == null || parts.has(v.node) || v.isLiteral() || v.isIdentifier()) return;
        // 已经在看着的一段里面
        if ([...parts.keys()].some((n) => n.start! <= v.node.start! && v.node.end! <= n.end!)) return;
        parts.set(v.node, v);
      } });
    }
    out.push({ start: at.get(first)!, steps, given, uses: [...parts.keys()].map((n): [number, number] => [n.start!, n.end!]) });
  }
  return out.sort((a, b) => starts.indexOf(a.start) - starts.indexOf(b.start));
}

// ── 值是别的脚本给的 ──
/**
 * 写进字段的值往回看，到一次调用为止：调用的函数不在这份代码里，是页面上别的脚本给的（京东：signed = psign._$sdnmd(param)，
 * psign = new window.ParamsSignMain(…)）。请求发出时它早就返回了，调用栈上看不到那个脚本。
 * names：它叫什么，全局变量、类的名字在前，方法名在后；known 为假：不知道是谁的方法（参数传进来的对象……），只有方法名
 */
export interface OutsideCall { at: number; text: string; names: string[]; known: boolean }

const WINDOWS = new Set(['window', 'self', 'globalThis', 'top', 'parent', 'frames']);
const keyOf = (k: t.Node, computed: boolean): string | null => (t.isStringLiteral(k) ? k.value : t.isIdentifier(k) && !computed ? k.name : null);
/** 全局变量、它里面的一项：window.byted_acrawler.sign → ['byted_acrawler', 'sign']；window 自己是 []；不是的为 null */
function globalNames(p: NodePath): string[] | null {
  if (p.isIdentifier()) return p.scope.getBinding(p.node.name) ? null : WINDOWS.has(p.node.name) ? [] : [p.node.name];
  if (!p.isMemberExpression()) return null;
  const up = globalNames(part(p, 'object')), k = keyOf(p.node.property, p.node.computed);
  return up && k !== null ? [...up, k] : null;
}
/** 这一处写入写进去的是哪个式子：{ h5st: v }、o.h5st = v、append("h5st", v)、"…&h5st=" + v */
function writtenAt(ast: File, spot: { start: number; end: number }, field: string): NodePath | null {
  const same = (k: string | null): boolean => k !== null && k.toLowerCase() === field.toLowerCase(), ends = new RegExp('(?:^|[?&])' + field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=$', 'i');
  const hits: NodePath[] = [], take = (p: NodePath): void => { if (p.node) hits.push(p); };
  traverse(ast as any, {
    enter(p: NodePath) { if (p.node.start != null && (p.node.end! < spot.start || p.node.start > spot.end)) p.skip(); },
    ObjectProperty(p: NodePath<t.ObjectProperty>) { if (same(keyOf(p.node.key, p.node.computed))) take(part(p, 'value')); },
    AssignmentExpression(p: NodePath<t.AssignmentExpression>) { if (t.isMemberExpression(p.node.left) && same(keyOf(p.node.left.property, p.node.left.computed))) take(part(p, 'right')); },
    CallExpression(p: NodePath<t.CallExpression>) { const i = p.node.arguments.findIndex((x) => t.isStringLiteral(x) && same(x.value)); if (i >= 0 && p.node.arguments[i + 1]) take(part(p, 'arguments.' + (i + 1))); },
    BinaryExpression(p: NodePath<t.BinaryExpression>) {
      if (p.node.operator !== '+' || p.parentPath.isBinaryExpression({ operator: '+' })) return;
      const parts: NodePath[] = [], flat = (x: NodePath): void => { if (x.isBinaryExpression({ operator: '+' })) { flat(part(x, 'left')); flat(part(x, 'right')); } else parts.push(x); };
      flat(p as NodePath);
      parts.forEach((x, i) => { if (x.isStringLiteral() && ends.test(x.node.value) && parts[i + 1]) take(parts[i + 1]); });
    },
    TemplateLiteral(p: NodePath<t.TemplateLiteral>) { p.node.quasis.forEach((x, i) => { if (ends.test(x.value.cooked ?? '') && p.node.expressions[i]) take(part(p, 'expressions.' + i)); }); },
  } as any);
  // 一处里套着几层的（外面的对象里又有一个）：最里面的最准
  return hits[hits.length - 1] ?? null;
}

export function outsideCalls(ast: File, code: string, spots: { start: number; end: number }[], field: string): OutsideCall[] {
  const out: OutsideCall[] = [], seen = new Set<t.Node>(), methods = new Map<string, NodePath<t.Function> | null>();
  const hit = (p: NodePath, names: string[], known = true): void => { if (out.length < 6 && !out.some((x) => x.names.join() === names.join())) out.push({ at: p.node.start ?? 0, text: code.slice(p.node.start ?? 0, p.node.end ?? 0).replace(/\s+/g, ' ').slice(0, 120), names, known }); };
  const method = (name: string): NodePath<t.Function> | null => { if (!methods.has(name)) methods.set(name, methodsOf(ast, new Set([name])).get(name) ?? null); return methods.get(name) ?? null; };
  /** 只在一处给 x.signer 赋过值的：那个值 */
  const field1 = (name: string): NodePath | null => { const all: NodePath[] = []; traverse(ast as any, { AssignmentExpression(p: NodePath<t.AssignmentExpression>) { const l = p.node.left; if (t.isMemberExpression(l) && keyOf(l.property, l.computed) === name) all.push(part(p, 'right')); }, ClassProperty(p: NodePath<t.ClassProperty>) { if (keyOf(p.node.key, !!p.node.computed) === name && p.node.value) all.push(part(p, 'value')); } } as any); return all.length === 1 ? all[0] : null; };
  const values = (b: Binding | undefined): NodePath[] => {
    if (!b || (b.kind as string) === 'param') return [];
    const l: NodePath[] = b.path.isVariableDeclarator() && b.path.node.init ? [part(b.path, 'init')] : [];
    for (const v of b.constantViolations.slice(0, 4)) if (v.isAssignmentExpression()) l.push(part(v, 'right')); else if (v.isVariableDeclarator() && v.node.init) l.push(part(v, 'init'));
    return l;
  };
  /** 这个对象是外面的什么造出来的、就是外面的哪个：new window.ParamsSignMain(…) → ['ParamsSignMain'] */
  const maker = (p: NodePath, deep: number): string[] | null => {
    if (deep > 5) return null;
    const g = globalNames(p);
    if (g?.length) return isBrowserName(g[0]) ? null : g;
    if (p.isAwaitExpression()) return maker(part(p, 'argument'), deep + 1);
    if (p.isNewExpression() || p.isCallExpression()) return maker(part(p, 'callee'), deep + 1);
    if (p.isLogicalExpression()) return maker(part(p, 'left'), deep + 1) ?? maker(part(p, 'right'), deep + 1);
    if (p.isIdentifier()) { for (const v of values(p.scope.getBinding(p.node.name))) { const m = maker(v, deep + 1); if (m) return m; } return null; }
    if (p.isMemberExpression()) { const k = keyOf(p.node.property, p.node.computed), v = k === null ? null : field1(k); return (v && maker(v, deep + 1)) ?? maker(part(p, 'object'), deep + 1); }
    return null;
  };
  /** 是一次调用的结果（不是 new 出来的、不是全局变量） */
  const result = (p: NodePath, deep: number): boolean => p.isCallExpression() || (p.isAwaitExpression() && result(part(p, 'argument'), deep + 1)) || (p.isIdentifier() && deep < 5 && values(p.scope.getBinding(p.node.name)).some((v) => result(v, deep + 1)));
  const inner = (fn: NodePath<t.Function>, deep: number): void => { if (!fn.get('body').isBlockStatement()) walk(part(fn, 'body'), deep + 1); else fn.traverse({ Function(p) { p.skip(); }, ReturnStatement(p) { if (p.node.argument) walk(part(p, 'argument'), deep + 1); } }); };
  const call = (p: NodePath<t.CallExpression | t.NewExpression>, deep: number): void => {
    const c = part(p, 'callee'), args = (): void => { ((part(p, 'arguments') as unknown as NodePath[])).forEach((x) => { walk(x, deep + 1); }); }, g = globalNames(c);
    // fn.call(this, …)、fn.apply(…)
    if (c.isMemberExpression() && ['call', 'apply'].includes(keyOf(c.node.property, c.node.computed) ?? '')) { const m = maker(part(c, 'object'), 0); if (m) { hit(p as NodePath, m); return; } }
    if (g?.length) { if (isBrowserName(g[0])) args(); else hit(p as NodePath, g); return; }
    if (c.isFunction()) { inner(c as NodePath<t.Function>, deep); return; }
    if (c.isIdentifier()) {
      const v = valueOf(c.scope.getBinding(c.node.name));
      if (isFn(v)) { inner(v, deep); return; }
      const m = maker(c, 0);
      if (m) hit(p as NodePath, m); else args();
      return;
    }
    if (!c.isMemberExpression()) { args(); return; }
    const name = keyOf(c.node.property, c.node.computed), o = part(c, 'object'), m = maker(o, 0), own = name === null ? null : method(name);
    // 字符串、数组、Promise 自带的方法，用在一次调用的结果上的：值在前面那个东西里（window.mk(q).toUpperCase()）
    const usual = name !== null && (name in String.prototype || name in Array.prototype || name in Promise.prototype || name in Number.prototype);
    if (m && name !== null && !(usual && result(o, 0))) { hit(p as NodePath, [...m, name]); return; }
    if (own) { inner(own, deep); return; }
    if (name !== null && !usual) hit(p as NodePath, [name], false);
    walk(o, deep + 1);
    args();
  };
  function walk(p: NodePath | null | undefined, deep: number): void {
    if (!p?.node || deep > 14 || seen.has(p.node)) return;
    seen.add(p.node);
    if (p.isFunction() || p.isLiteral() && !p.isTemplateLiteral()) return;
    if (p.isIdentifier()) {
      const b = p.scope.getBinding(p.node.name);
      if ((b?.kind as string) === 'param') {
        // X.then(function (signed) { … })、X(function (err, sign) { … })：值是 X 给的
        const fn = b!.scope.path, up = fn.parentPath;
        if (up?.isCallExpression() && up.node.arguments.includes(fn.node as any)) { const c = part(up, 'callee'); if (c.isMemberExpression() && ['then', 'catch', 'finally'].includes(keyOf(c.node.property, c.node.computed) ?? '')) walk(part(c, 'object'), deep + 1); else call(up as NodePath<t.CallExpression>, deep + 1); }
        return;
      }
      for (const v of values(b)) walk(v, deep + 1);
      return;
    }
    if (p.isMemberExpression()) { const k = keyOf(p.node.property, p.node.computed), v = k !== null && !globalNames(p) ? field1(k) : null; if (v) walk(v, deep + 1); walk(part(p, 'object'), deep + 1); return; }
    if (p.isCallExpression() || p.isNewExpression()) { call(p as NodePath<t.CallExpression>, deep); return; }
    for (const k of t.VISITOR_KEYS[p.node.type] ?? []) { const c = p.get(k) as unknown as NodePath | NodePath[]; for (const x of Array.isArray(c) ? c : [c]) if (x.node && !(p.isObjectProperty() && k === 'key')) walk(x, deep + 1); }
  }
  for (const s of spots) walk(writtenAt(ast, s, field), 0);
  return out;
}
