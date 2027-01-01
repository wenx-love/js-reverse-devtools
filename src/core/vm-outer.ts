/**
 * 2027-01-01 JSVMP 升级：解释器用到的外层变量是什么（处理函数表、常量表、别名、辅助函数、类的方法）。
 *
 * 只认源码里看得出来的：一个变量只在声明它的那一层赋过一次值，就把初值算出来；之后在同一层改过内容的
 * （H[3] = function…、H.push(…)、字符串数组的轮转），照先后补上。里面的函数还会给它赋值的，值不知道。
 * 算的时候用的是抽象执行机，不执行页面的代码；碰到页面环境就停，当作不知道。
 */
import * as t from '@babel/types';
import { Unit, Unsupported, type Layout } from './vm-code.js';
import { Fail, H, Machine, Ref, Res, type V } from './vm-machine.js';

interface Write { kind: 'init' | 'fn' | 'set' | 'update' | 'param' | 'loop'; node: t.Node; value: t.Expression | null; same: boolean }

const FNS = (n: any): n is t.Function => t.isFunction(n);
/** 会改数组、对象内容的方法 */
const MUTATE = new Set(['push', 'unshift', 'splice', 'pop', 'shift', 'sort', 'reverse', 'fill', 'set', 'add']);

/** 各层变量在哪赋值：同一份脚本的几个解释器共用 */
const shared = new WeakMap<Unit, Map<t.Node, Map<string, Write[]>>>();

/** 一组方法：同组的别的方法、构造函数、类存在哪个变量里 */
export interface Group { methods: Map<string, t.Function>; ctor: t.Function | null; owner: { layout: Layout; slot: number } | null }

/** 改成员、把变量整个传给立即执行的函数的地方（找分发的地方时顺便记下，见 vm-find.ts 的 sites） */
export const edits = new WeakMap<Unit, t.Node[]>();

export class Outer {
  private readonly writesBy: Map<t.Node, Map<string, Write[]>>;
  /** 分发字节码的循环：里面也改数组（栈、状态），但那是在执行程序，不是在填初值 */
  readonly dispatch = new Set<t.Node>();
  private runs(s: t.Node): boolean { for (const d of this.dispatch) for (let p: t.Node | null = d; p; p = this.unit.parentOf(p)) { if (p === s) return true; if (FNS(p)) { const q = this.unit.parentOf(p); if (!(t.isCallExpression(q) && q.callee === p)) break; } } return false; }
  /** 已经执行过的改内容的语句：一条只执行一次 */
  private readonly done = new Set<t.Node>();
  constructor(readonly unit: Unit) { let w = shared.get(unit); if (!w) shared.set(unit, w = new Map()); this.writesBy = w; }

  /** 声明这一格变量的作用域 */
  private ownerOf(layout: Layout, slot: number): t.Node { return layout.at[slot]; }

  /** 一个作用域里声明的名字，各在哪些地方赋值 */
  writes(scopeNode: t.Node): Map<string, Write[]> {
    let m = this.writesBy.get(scopeNode);
    if (m) return m;
    this.writesBy.set(scopeNode, m = new Map());
    const scope = this.unit.scopeOf(scopeNode), names = scope.names;
    const mine = (at: t.Node, name: string): boolean => names.has(name) && this.unit.resolve(this.unit.scopeAround(at), name)?.scope === scope;
    const add = (name: string, w: Write): void => { const l = m!.get(name); if (l) l.push(w); else m!.set(name, [w]); };
    const home = t.isProgram(scopeNode) || FNS(scopeNode) ? scopeNode : this.unit.enclosingFunction(scopeNode);
    /** n 是不是直接写在声明那一层（不在里面的函数里） */
    const same = (n: t.Node): boolean => this.unit.enclosingFunction(n) === home;
    const ids = (p: t.Node, at: t.Node, kind: Write['kind'], value: t.Expression | null): void => {
      for (const k of Object.keys(t.getBindingIdentifiers(p as any, false, true))) if (mine(at, k)) add(k, { kind, node: at, value: t.isIdentifier(p) ? value : null, same: same(at) });
    };
    if (FNS(scopeNode)) for (const p of scopeNode.params) for (const k of Object.keys(t.getBindingIdentifiers(p as any))) add(k, { kind: 'param', node: p, value: null, same: true });
    const stack: any[] = [scopeNode];
    while (stack.length) {
      const n = stack.pop();
      switch (n.type) {
        case 'VariableDeclarator': if (n.init) ids(n.id, n, 'init', n.init); break;
        case 'FunctionDeclaration': if (n.id && n !== scopeNode && mine(n, n.id.name)) add(n.id.name, { kind: 'fn', node: n, value: null, same: same(n) }); break;
        case 'ClassDeclaration': if (n.id && mine(n, n.id.name)) add(n.id.name, { kind: 'init', node: n, value: n, same: same(n) }); break;
        case 'AssignmentExpression': if (!t.isMemberExpression(n.left)) { for (const k of t.isIdentifier(n.left) ? [n.left.name] : Object.keys(t.getBindingIdentifiers(n.left, false, true))) if (mine(n, k)) add(k, { kind: n.operator === '=' ? 'set' : 'update', node: n, value: t.isIdentifier(n.left) && n.operator === '=' ? n.right : null, same: same(n) }); } break;
        case 'UpdateExpression': if (t.isIdentifier(n.argument) && mine(n, n.argument.name)) add(n.argument.name, { kind: 'update', node: n, value: null, same: same(n) }); break;
        case 'ForInStatement': case 'ForOfStatement': { const l = t.isVariableDeclaration(n.left) ? n.left.declarations[0].id : n.left; for (const k of t.isIdentifier(l) ? [l.name] : []) if (mine(n.body, k)) add(k, { kind: 'loop', node: n, value: null, same: same(n) }); break; }
        default:
      }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) { for (const e of v) if (e) stack.push(e); } else if (v) stack.push(v); }
    }
    return m;
  }

  /** 声明这一格变量的名字节点（改名以后这个节点上就是新名字） */
  declOf(layout: Layout, slot: number): t.Identifier | null {
    const at = this.ownerOf(layout, slot), name = layout.names[slot];
    let hit: t.Identifier | null = null;
    const ids = (p: any): void => { const b = p ? t.getBindingIdentifiers(p)[name] : undefined; if (b && !hit) hit = b as t.Identifier; };
    if (FNS(at)) { for (const p of at.params) ids(p); if (!hit && t.isFunctionExpression(at) && at.id?.name === name) hit = at.id; }
    if (t.isCatchClause(at)) ids(at.param);
    const go = (n: any): void => {
      if (hit || !n || typeof n.type !== 'string') return;
      if (n.type === 'VariableDeclarator') ids(n.id);
      if ((n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') && n.id?.name === name) hit = n.id;
      if (FNS(n) && n !== at) return;
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
    };
    if (!hit) go(at);
    return hit;
  }

  /** 这一格只赋过一次值：给出初值的表达式；函数声明给函数 */
  constant(layout: Layout, slot: number): { expr: t.Expression | null; fn: t.Function | null; node: t.Node } | null {
    const at = this.ownerOf(layout, slot), name = layout.names[slot];
    // 函数表达式自己的名字
    if (t.isFunctionExpression(at) && at.id?.name === name && !this.writes(at).has(name)) return { expr: null, fn: at, node: at };
    const ws = this.writes(at).get(name) ?? [];
    const fns = ws.filter((w) => w.kind === 'fn');
    if (fns.length && ws.length === fns.length) { const f = fns[fns.length - 1].node as t.FunctionDeclaration; return { expr: null, fn: f, node: f }; }
    if (ws.length !== 1) return null;
    const w = ws[0];
    if (!w.value || !w.same || (w.kind !== 'init' && w.kind !== 'set')) return null;
    // 在循环、条件里赋的值，不一定执行到。(function (Op) {…})(Op || (Op = {})) 里的一定会：执行到这里时它还没有值
    const or = this.unit.parentOf(w.node);
    if (!this.straight(t.isLogicalExpression(or, { operator: '||' }) && or.right === w.node && t.isIdentifier(or.left, { name }) ? or : w.node, at)) return null;
    return { expr: w.value, fn: null, node: w.node };
  }
  /** 一定会执行到的语句里（不在 if、循环、try、条件表达式里） */
  private straight(n: t.Node, scopeNode: t.Node): boolean {
    for (let p = this.unit.parentOf(n), from: t.Node = n; p && p !== scopeNode; from = p, p = this.unit.parentOf(p)) {
      // for (var h = new Uint16Array(32768), g = 0; …)：第一格只执行一次
      if (t.isForStatement(p) && p.init === from) continue;
      if (t.isIfStatement(p) || t.isLoop(p) || t.isTryStatement(p) || t.isConditionalExpression(p) || t.isLogicalExpression(p) || t.isSwitchStatement(p)) return false;
      if (FNS(p)) return p === scopeNode;
    }
    return true;
  }

  private late: Map<string, Set<string>> | null = null;
  /** 里面的函数会改这个变量的哪些成员（* 是说不清哪个）：这些成员的值不能按初值算 */
  lateMembers(layout: Layout, slot: number): Set<string> | null {
    if (!this.late) {
      const late = this.late = new Map<string, Set<string>>();
      const note = (m: t.Node): void => {
        let x: t.Node = m, key = '*';
        while (t.isMemberExpression(x)) { key = !x.computed && t.isIdentifier(x.property) ? x.property.name : t.isStringLiteral(x.property) || t.isNumericLiteral(x.property) ? String(x.property.value) : '*'; x = x.object; }
        if (!t.isIdentifier(x) || x === m) return;
        const r = this.unit.resolve(this.unit.scopeAround(m), x.name);
        if (!r) return;
        const at = r.scope.node, home = t.isProgram(at) || FNS(at) ? at : this.unit.enclosingFunction(at);
        if (this.unit.enclosingFunction(m) === home) return;
        const k = r.scope.layout.id + ':' + r.slot, l = late.get(k);
        if (l) l.add(key); else late.set(k, new Set([key]));
      };
      const stack: any[] = [this.unit.ast.program];
      while (stack.length) {
        const n = stack.pop();
        if (n.type === 'AssignmentExpression') note(n.left); else if (n.type === 'UpdateExpression' || (n.type === 'UnaryExpression' && n.operator === 'delete')) note(n.argument);
        for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) { for (const e of v) if (e) stack.push(e); } else if (v) stack.push(v); }
      }
    }
    return this.late.get(layout.id + ':' + slot) ?? null;
  }

  /** 可能改变量内容的地方，按变量整理好：不用为每个变量把那一层的语句都走一遍（大脚本的时间一半花在这上面） */
  private spots: Map<unknown, Map<string, t.Node[]>> | null = null;
  private spotsOf(scope: unknown, name: string): t.Node[] | null {
    const all = edits.get(this.unit);
    if (!all) return null;
    if (!this.spots) {
      const m = this.spots = new Map<unknown, Map<string, t.Node[]>>();
      for (const e of all as any[]) {
        const call = e.type === 'CallExpression';
        for (let n of call ? [e.callee, ...e.arguments] : e.type === 'AssignmentExpression' ? [e.left] : []) {
          if (n.type === 'LogicalExpression') n = n.left;
          while (n.type === 'MemberExpression') n = n.object;
          const sc = n.type === 'Identifier' ? this.unit.resolve(this.unit.scopeAround(e), n.name)?.scope : null;
          if (!sc) continue;
          const by = m.get(sc) ?? new Map<string, t.Node[]>(), l = by.get(n.name);
          if (l) l.push(e); else by.set(n.name, [e]);
          m.set(sc, by);
        }
      }
    }
    return this.spots.get(scope)?.get(name) ?? [];
  }
  /**
   * 一个语句拆成依次执行的几段（2027-01-01）。压缩过的代码把 H[0] = …; H[1] = …; run(…) 用逗号连成一句，或者挪进后面 for 的第一格、return、if 里：
   * 整句一起执行会碰到启动的那次调用，算不下去，表就丢了
   */
  private parts(s: t.Node): t.Node[] {
    const flat = (e: t.Node | null | undefined): t.Node[] => (!e ? [] : t.isSequenceExpression(e) ? e.expressions.flatMap(flat) : [e]);
    const lead = (e: t.Node | null | undefined): t.Node[] => (t.isSequenceExpression(e) ? flat(e).slice(0, -1) : []);
    if (t.isExpressionStatement(s)) return t.isSequenceExpression(s.expression) ? flat(s.expression) : [s];
    if (t.isReturnStatement(s) || t.isThrowStatement(s)) return [...lead(s.argument), s];
    if (t.isIfStatement(s)) return [...lead(s.test), s];
    if (t.isSwitchStatement(s)) return [...lead(s.discriminant), s];
    if (t.isForStatement(s) && s.init && !t.isVariableDeclaration(s.init)) return [...flat(s.init), s];
    return [s];
  }
  /** 有一段用到了别的段里给变量的值（i = 0, H[i++] = …, H[i++] = …）：要连着一起执行 */
  private linked(ps: t.Node[], name: string): boolean {
    const sets: Set<string>[] = [], uses: Set<string>[] = [];
    for (const p of ps) {
      const a = new Set<string>(), b = new Set<string>();
      const go = (n: any): void => {
        if (!n || typeof n.type !== 'string' || FNS(n)) return;
        const to = n.type === 'AssignmentExpression' ? n.left : n.type === 'UpdateExpression' ? n.argument : null;
        if (to?.type === 'Identifier' && to.name !== name) a.add(to.name);
        if (n.type === 'Identifier') b.add(n.name);
        for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
      };
      go(p);
      sets.push(a); uses.push(b);
    }
    return sets.some((a, i) => [...a].some((x) => uses.some((b, j) => j !== i && b.has(x))));
  }
  /** 声明那一层里，改了 name 的内容的语句（按源码的先后）。一组是要一起执行的：一个语句，或者拆出来的几段 */
  private definers(scopeNode: t.Node, name: string, after: t.Node | null): t.Node[][] {
    const body: t.Statement[] = t.isProgram(scopeNode) || t.isBlockStatement(scopeNode) ? scopeNode.body : FNS(scopeNode) && t.isBlockStatement(scopeNode.body) ? scopeNode.body.body : [];
    const rootOf = (n: any): string | null => { while (t.isMemberExpression(n)) n = n.object; return t.isIdentifier(n) ? n.name : null; };
    const scope = this.unit.scopeOf(scopeNode);
    const isIt = (n: t.Node, at: t.Node): boolean => t.isIdentifier(n, { name }) && this.unit.resolve(this.unit.scopeAround(at), name)?.scope === scope;
    const touches = (s: t.Node, but: ReadonlySet<t.Node>): boolean => {
      let hit = false;
      const go = (n: any): void => {
        if (hit || !n || typeof n.type !== 'string' || but.has(n)) return;
        if (t.isAssignmentExpression(n) && t.isMemberExpression(n.left) && rootOf(n.left) === name && isIt(t.identifier(name), n)) { hit = true; return; }
        if (t.isCallExpression(n)) {
          const c = n.callee as any;
          if (t.isMemberExpression(c) && isIt(c.object, n) && t.isIdentifier(c.property) && !c.computed && MUTATE.has(c.property.name)) { hit = true; return; }
          // (function (a, n) { … a.push(a.shift()) … })(表, 数)：整个表传进去的；Object.assign(表, …)
          const iife = FNS(c) || (t.isMemberExpression(c) && FNS(c.object)) || (t.isMemberExpression(c) && t.isIdentifier(c.object, { name: 'Object' }));
          // 传进去的可以是它的成员：!function (e) { e.HmacMD5 = … }(表.exports)
          if (iife && n.arguments.some((a) => t.isIdentifier(a) ? isIt(a, n) : t.isLogicalExpression(a) ? isIt(a.left, n) : t.isMemberExpression(a) && rootOf(a) === name && isIt(t.identifier(name), n))) { hit = true; return; }
          if (FNS(c)) { go(c.body); return; }
        }
        if (FNS(n) || t.isClass(n)) return;
        for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
      };
      go(s);
      return hit;
    };
    // 函数声明提到最前面，从头找；变量从声明那里往后找
    const from = after?.end ?? 0;
    const none: ReadonlySet<t.Node> = new Set();
    // 有整理好的：只看里面有这种地方的语句
    const spots = body.length > 8 ? this.spotsOf(scope, name) : null, box = t.isProgram(scopeNode) || t.isBlockStatement(scopeNode) ? scopeNode : (scopeNode as t.Function).body, tops = spots && new Set<t.Node>();
    for (const e of spots ?? []) for (let p: t.Node | null = e; p; p = this.unit.parentOf(p)) if (this.unit.parentOf(p) === box) { tops!.add(p); break; }
    return body.filter((s) => (!tops || tops.has(s)) && !t.isFunctionDeclaration(s) && (s.end ?? 0) >= from && touches(s, none) && !(t.isVariableDeclaration(s) && s.declarations.length === 1 && s.declarations[0] === after)).flatMap((s) => {
      const ps = this.parts(s);
      if (ps.length < 2) return [[s]];
      // 拆出来的各段以外（循环体、if 的两边）也改它的：还是整句一起执行
      const head = new Set(ps.filter((p) => p !== s));
      if (head.size < ps.length && touches(s, head)) return [[s]];
      const mine = [...head].filter((p) => touches(p, none)), lead = [...head].slice(0, [...head].indexOf(mine[mine.length - 1]) + 1);
      return this.linked(lead, name) ? [lead] : mine.map((p) => [p]);
    });
  }
  /** var Op = ((x) => {…})(Op || {})：执行到这里时 Op 还没有值，传进去的就是 {} */
  private fresh(e: t.Expression, name: string): t.Expression {
    const own = (a: t.Node): a is t.LogicalExpression => t.isLogicalExpression(a, { operator: '||' }) && t.isIdentifier(a.left, { name });
    return t.isCallExpression(e) && FNS(e.callee) && e.arguments.some(own) ? t.callExpression(e.callee, e.arguments.map((a) => (own(a) ? a.right : a))) : e;
  }

  /** 赋过几次值，每次都一样（var glb = typeof window === 'undefined' ? global : window 写了两遍） */
  private repeated(m: Machine, layout: Layout, slot: number): { v: V } | null {
    const at = this.ownerOf(layout, slot), ws = this.writes(at).get(layout.names[slot]);
    if (!ws || ws.length < 2 || ws.length > 4 || !ws.every((w) => w.value && w.same && (w.kind === 'init' || w.kind === 'set') && this.straight(w.node, at))) return null;
    const env = m.outerEnv(layout);
    let got: { v: V } | null = null;
    try {
      for (const w of ws) {
        const v = m.evalBase(this.unit.snippet(w.value!, this.unit.scopeAround(w.value!)), env);
        if (v instanceof Res || (got && !(Object.is(got.v, v) || (got.v instanceof Ref && v instanceof Ref && got.v.id === v.id)))) return null;
        got = { v };
      }
    } catch (e) { if (e instanceof Fail || e instanceof Unsupported) return null; throw e; }
    return got;
  }

  /** 这一格的值；不知道的返回 null */
  value(m: Machine, layout: Layout, slot: number): { v: V } | null {
    const c = this.constant(layout, slot);
    if (!c) return this.repeated(m, layout, slot);
    const at = this.ownerOf(layout, slot), name = layout.names[slot];
    const env = m.outerEnv(layout);
    try {
      let v: V;
      if (c.fn) {
        const h = new H('fn');
        h.code = this.unit.codeOf(c.fn); h.env = m.outerEnv(h.code.layout.up!);
        v = m.newBase(h);
      } else {
        // 类声明是语句：执行完从变量里取
        if (t.isClassDeclaration(c.expr as t.Node)) { m.evalBase(this.unit.snippet(c.expr as any, this.unit.scopeAround(c.node)), env, undefined, slot); v = m.base.get(env)!.list![slot]; }
        else v = m.evalBase(this.unit.snippet(this.fresh(c.expr!, name), this.unit.scopeAround(c.expr!)), env);
      }
      if (!(v instanceof Ref)) return v instanceof Res ? null : { v };
      const all = this.definers(at, name, c.fn ? null : c.node);
      if (all.some((g) => g.some((s) => this.runs(s)))) return null;
      if (all.some((g) => g.some((s) => !this.done.has(s)))) {
        // 先放进去：改内容的语句要读到它
        m.base.get(env)!.list![slot] = v;
        try {
          for (const g of all) { const ps = g.filter((s) => !this.done.has(s)); if (!ps.length) continue; for (const s of ps) this.done.add(s); m.evalBase(this.unit.snippet((ps.length > 1 ? t.sequenceExpression(ps as t.Expression[]) : ps[0]) as t.Statement | t.Expression, this.unit.scopeAround(ps[0])), env, m.globalRef, slot); }
          // 声明就写在那条语句里的（for 的第一格）：执行完以后是另一个数组了
          const now = m.base.get(env)!.list![slot];
          if (now instanceof Ref) v = now;
        } catch (e) { delete m.base.get(env)!.list![slot]; if (e instanceof Fail || e instanceof Unsupported) return c.fn ? { v } : null; throw e; }
      }
      return { v };
    } catch (e) {
      if (e instanceof Fail || e instanceof Unsupported) return null;
      throw e;
    }
  }

  // ---- this 的成员 ----
  /** 方法写在哪一组里：类、原型的赋值、对象字面量。给出同组里叫 name 的方法、构造函数里 this.name = … 的初值 */
  groupOf(fn: t.Function): Group | null {
    const p = this.unit.parentOf(fn);
    /** 类、构造函数存在哪个变量里：原型上别的成员从它那里取 */
    const held = (name: string | undefined, at: t.Node): Group['owner'] => { const r = name ? this.unit.resolve(this.unit.scopeAround(at), name) : null; return r ? { layout: r.scope.layout, slot: r.slot } : null; };
    const methods = new Map<string, t.Function>();
    if (p && t.isClassBody(p)) {
      let ctor: t.Function | null = null;
      for (const x of p.body) if (t.isClassMethod(x) && !x.static) { if (x.kind === 'constructor') ctor = x; else if (t.isIdentifier(x.key)) methods.set(x.key.name, x); } else if (t.isClassPrivateMethod(x)) methods.set('#' + x.key.id.name, x);
      const k = this.unit.parentOf(p) as t.Class | null, v = k ? this.unit.parentOf(k) : null;
      return { methods, ctor: ctor ?? (k ? this.unit.emptyCtor(k) : null), owner: k ? held(t.isClassDeclaration(k) ? k.id?.name : t.isVariableDeclarator(v) && t.isIdentifier(v.id) ? v.id.name : undefined, k) : null };
    }
    const obj = t.isObjectExpression(p) ? p : p && t.isObjectProperty(p) ? this.unit.parentOf(p) : null;
    if (obj && t.isObjectExpression(obj)) {
      for (const x of obj.properties) { const k = !t.isSpreadElement(x) && !x.computed ? (t.isIdentifier(x.key) ? x.key.name : t.isStringLiteral(x.key) ? x.key.value : null) : null; if (k === null) continue; if (t.isObjectMethod(x)) methods.set(k, x); else if (t.isObjectProperty(x) && FNS(x.value)) methods.set(k, x.value); }
      // X.prototype = { … }：构造函数是 X
      const a = this.unit.parentOf(obj);
      const own = a && t.isAssignmentExpression(a) && t.isMemberExpression(a.left) && t.isIdentifier(a.left.property, { name: 'prototype' }) && t.isIdentifier(a.left.object) ? a.left.object.name : null;
      return { methods, ctor: own ? this.fnNamed(own, a!) : null, owner: own ? held(own, a!) : null };
    }
    // X.prototype.run = function：同一层里别的 X.prototype.y = function
    if (p && t.isAssignmentExpression(p) && t.isMemberExpression(p.left)) {
      const o = p.left.object;
      const base = t.isMemberExpression(o) && t.isIdentifier(o.property, { name: 'prototype' }) && t.isIdentifier(o.object) ? o.object.name : t.isIdentifier(o) ? o.name : null;
      if (!base) return null;
      const proto = t.isMemberExpression(o);
      const home = this.unit.enclosingFunction(p);
      const body = t.isProgram(home) ? home.body : t.isBlockStatement(home.body) ? home.body.body : [];
      const go = (e: any): void => {
        if (t.isSequenceExpression(e)) { e.expressions.forEach(go); return; }
        if (!t.isAssignmentExpression(e)) return;
        let l: any = e;
        const keys: string[] = [];
        while (t.isAssignmentExpression(l)) {
          const m = l.left;
          if (t.isMemberExpression(m) && !m.computed && t.isIdentifier(m.property)) { const q = m.object; if (proto ? t.isMemberExpression(q) && t.isIdentifier(q.property, { name: 'prototype' }) && t.isIdentifier(q.object, { name: base }) : t.isIdentifier(q, { name: base })) keys.push(m.property.name); }
          l = l.right;
        }
        if (FNS(l)) for (const k of keys) methods.set(k, l);
      };
      for (const s of body) if (t.isExpressionStatement(s)) go(s.expression);
      return { methods, ctor: proto ? this.fnNamed(base, p) : null, owner: proto ? held(base, p) : null };
    }
    return null;
  }
  private fnNamed(name: string, at: t.Node): t.Function | null {
    const r = this.unit.resolve(this.unit.scopeAround(at), name);
    if (!r) return null;
    const c = this.constant(r.scope.layout, r.slot);
    return c ? c.fn ?? (c.expr && FNS(c.expr) ? c.expr : null) : null;
  }
  /** 构造函数里 this.name = 表达式（只赋一次的）：表达式 */
  fieldInit(group: Group, name: string): t.Expression | null {
    const f = this.fieldsOf(group).get(name);
    return f && f.found.length === 1 && f.other === 0 ? f.found[0] : null;
  }
  private readonly fieldsBy = new Map<t.Node, Map<string, { found: t.Expression[]; other: number }>>();
  /** 一组方法里给 this 的各个成员赋值的地方：整组只走一遍 */
  private fieldsOf(group: Group): Map<string, { found: t.Expression[]; other: number }> {
    const key = group.ctor ?? [...group.methods.values()][0], was = key && this.fieldsBy.get(key);
    if (was) return was;
    const all = new Map<string, { found: t.Expression[]; other: number }>();
    const at = (name: string): { found: t.Expression[]; other: number } => { let x = all.get(name); if (!x) all.set(name, x = { found: [], other: 0 }); return x; };
    const scan = (f: t.Function, ctor: boolean): void => {
      const go = (n: any): void => {
        if (!n || typeof n.type !== 'string') return;
        const m = n.type === 'AssignmentExpression' ? n.left : n.type === 'UpdateExpression' ? n.argument : null;
        if (m?.type === 'MemberExpression' && m.object.type === 'ThisExpression') { const k = m.computed ? (n.type === 'AssignmentExpression' && m.property.type === 'StringLiteral' ? m.property.value : null) : m.property.type === 'Identifier' ? m.property.name : null; if (k !== null) { if (ctor && n.operator === '=') at(k).found.push(n.right); else at(k).other++; } }
        if (FNS(n) && n !== f && !t.isArrowFunctionExpression(n)) return;
        for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
      };
      go(f.body);
    };
    if (group.ctor) {
      scan(group.ctor, true);
      const p = this.unit.parentOf(group.ctor);
      if (p && t.isClassBody(p)) for (const x of p.body) if (t.isClassProperty(x) && !x.static && t.isIdentifier(x.key) && x.value) at(x.key.name).found.push(x.value);
    }
    for (const f of group.methods.values()) scan(f, false);
    if (key) this.fieldsBy.set(key, all);
    return all;
  }
}
