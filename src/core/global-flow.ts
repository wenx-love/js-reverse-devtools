/**
 * 全局对象（和内置功能）在一份脚本里流到了哪里：哪个变量、哪个属性、哪个函数的返回值可能就是 window、String.prototype、Reflect.set。
 *
 * 2026-12-26 功能缺口第 2 步，DeepSeek 第二次复核（R3-04～R3-11）：原来一种写法一种写法地认 window 的别名，解构、放进对象、数组、
 * 经函数返回、bind / apply、写在另一段 eval 里的都漏了。现在整份脚本算一遍：
 *   - 变量、参数、返回值各有一个「可能是什么」的集合；对象的属性按名字合在一起算（o.w = window 以后，任何 x.w 都可能是 window），
 *     数组的元素按是哪个写着的数组算；
 *   - String.prototype 这种内置对象跟着变量、参数、返回值走。放进属性以后不按名字合在一起（压缩过的代码里 .a、.e 到处都是，会什么都可能是），
 *     而是看清读的是哪个对象的这个属性（flow-objects.ts，2026-12-29 R4-01～R4-08）；
 *     全局对象经过属性以后只算「可能」（~），可以再到变量、参数里，不再从那里放进别的属性、返回值：{ element: window } 以后每个 .element 都算上，
 *     一站一站传下去也会什么都可能是；
 *   - 写死文字的 eval("…")、Function("…")、setTimeout("…")，和别的 eval 已经解出来的内容（attached），放在原来的作用域里一起算；
 *   - 属性名先按写法算；算不出一个准的，看它只可能是哪几个（参数、循环变量、函数返回的，flow-objects.ts 的 shape，R4-09～R4-11）；
 *     可能是内置功能的名字，再交给解释器（evaluate）；还算不出来、又写在全局对象上的，记成说不准。
 * 不看先后、不看执不执行：多算几个只会更保守。
 */
import * as t from '@babel/types';
import { parseCode } from './parser.js';
import { walk } from './quick-walk.js';
import { FlowObjects, isFn, type ClassPart, type Host, type Obj } from './flow-objects.js';
import {
  type Call, type Flow, type Invoke, type Item, type Place, type Src, type Store, type Target, ASKS, BUILTIN_NAMES, BUILTIN_ROOTS, BY_KEY, BY_OBJECT, FLOWS, Fn, GLOBAL_NAMES, INSTANCE, LISTS, Loc, METHODS, NAMED_KEY, NAMED_OBJECT, NOTHING, PICKS,
  RETURNS_GLOBAL, ROOTS_AND_GLOBALS, SAME, STATICS, Scope, bare, constantText, followed, isCall, isGlobal, isIndex, isMember, isRoot, member,
} from './flow-parts.js';
export { BUILTIN_NAMES, BUILTIN_ROOTS, GLOBAL_NAMES, Scope, constantText };

export interface Overrides {
  /** 换掉的内置功能，从全局对象开始的路径：["atob"]、["String", "prototype", "split"] */
  paths: string[][];
  /** 当成全局对象的属性写过的名字（window.k = …）：和脚本最外层的 var k 是同一个 */
  globals: Set<string>;
  /** 有说不准的写法时的说明；没有：空 */
  unsure: string;
}
/** 要解释器帮忙算的属性名：n 在 at 这个节点里面 */
export interface Ask { n: t.Node; at: t.Node }
export type Evaluate = (asks: Ask[], blocked: string[][]) => (string | null)[];
/** 一处 eval / Function 解出来的代码。kind：直接的 eval、在全局执行的 window.eval、造函数；called：造出来马上就调用了 */
export interface Attached { node: t.Node; codes: string[]; kind: 'eval' | 'global' | 'Function'; called: boolean }

/** fed：已经放进去算的 */
interface Inner { loc: Loc; fed: Set<any>; a: Obj }

export class GlobalFlow implements Host {
  private readonly root: Scope;
  readonly fields = new Map<string, Loc>();
  private readonly items = new Map<any, Loc>();
  private readonly isItems = new Set<Loc>();
  readonly fns = new Map<any, Fn>();
  /** 写死文字的 Function("…")、eval("…")：造出来的函数、执行的结果 */
  readonly made = new Map<any, { fn: Fn; called: boolean }>();
  private readonly sets: { name: string; sc: Scope; src: Src; loc: Loc | null }[] = [];
  private readonly spoiled: { name: string; sc: Scope }[] = [];
  private readonly names: { name: string; sc: Scope }[] = [];
  private readonly counts: { name: string; sc: Scope; add: Src | null }[] = [];
  readonly stores: Store[] = [];
  private readonly returns: { fn: Fn; src: Src }[] = [];
  readonly calls: Call[] = [];
  readonly callOf = new Map<any, Call>();
  private readonly looks: { kind: 'in' | 'list' | 'delete' | 'read'; o: any; key: any; computed: boolean; sc: Scope; at: any }[] = [];
  private readonly flows: Flow[] = [];
  private readonly queue: Item[] = [];
  /** 正在算哪一句 */
  private reading: Item | null = null;
  /** 数组里放过东西没有：读下标的都看着它 */
  private readonly anyItem = new Loc();
  private tired = false;
  // 给 flow-objects.ts 看的，见那里的 Host
  readonly defined: Store[] = [];
  readonly lostStores = new Map<string, Store[]>();
  readonly merges: { to: Src; from: Src }[] = [];
  readonly classes = new Map<any, ClassPart[]>();
  readonly refs = new Map<string, Scope[]>();
  readonly memberRefs = new Set<string>();
  blindCalls = false;
  private readonly objs = new FlowObjects(this);
  private done = { flows: 0, stores: 0, calls: 0 };
  private linked = { stores: 0, calls: 0 };
  private readonly itemAt = new Map<any, Item>();
  private readonly texts = new Map<any, string>();
  private readonly asked = new Set<any>();
  private readonly stars: Src[] = [];
  private readonly starOf = new Map<any, number>();
  private readonly fnCache = new Map<any, { version: number; out: Target[] }>();
  private readonly nameCache = new Map<string, Target[]>();
  private readonly memo = new Map<any, string[]>();
  private version = 0;
  private readonly topThis: ReadonlySet<string>;

  private written: { path: string[]; from: t.Node | null }[] = [];
  private touched: { name: string; from: t.Node | null }[] = [];
  private doubts: { what: string; key: any; sc: Scope; at: any }[] = [];

  /** outer：这段代码是外面一层 eval 解出来的，外面的流向和那个 eval 所在的作用域（在全局执行的给最外层的） */
  constructor(ast: t.File, private readonly outer: { flow: GlobalFlow; at: Scope } | null = null, private readonly evaluate?: Evaluate) {
    this.root = new Scope(null, null, true, null, null);
    this.topThis = outer ? new Set(outer.flow.thisOf(outer.at)) : new Set(['']);
    for (const s of ast.program.body) this.go(s, this.root);
    this.link();
    this.settle();
  }
  /** 别处已经解出来的代码，放在执行它的地方，接着算 */
  attach(list: Attached[]): void {
    for (const a of list) { const c = this.callOf.get(a.node); if (c) for (const code of a.codes) this.code(a.node, code, a.kind, '', c.sc, a.node, a.called); }
    this.link();
    this.settle();
  }

  // ---- 对外 ----
  /** 换掉了哪些内置功能。except：不算这一处 eval 自己里面的 */
  overrides(except: t.Node | null = null): Overrides {
    const paths = new Map<string, string[]>(), globals = new Set<string>();
    for (const w of this.written) if (!w.from || w.from !== except) paths.set(w.path.join('.'), w.path);
    for (const w of this.touched) if (!w.from || w.from !== except) globals.add(w.name);
    if (this.tired) return { paths: [...paths.values()], globals, unsure: '脚本太大，没有查清 eval、atob 这些有没有被改写过' };
    const d = this.doubts.find((x) => !x.sc.from || x.sc.from !== except);
    const tail = ' 上的属性，属性名看不出来，eval、atob 这些可能已经不是原来的';
    return { paths: [...paths.values()], globals, unsure: !d ? '' : d.sc.from ? '同一份代码里另一段 eval 会改写 ' + d.what + tail : '脚本改写了 ' + d.what + tail.replace('，eval', '（第 ' + ((d.sc.pos ?? d.at)?.loc?.start.line ?? '?') + ' 行），eval') };
  }
  /** 别的 eval 里有没有看 window 上有哪些属性、delete 的 */
  get crossed(): boolean { return this.looks.some((l) => l.sc.from && l.kind !== 'read') || this.calls.some((c) => c.sc.from && isMember(bare(c.n.callee)) && /^(?:keys|own|get|has|entries|values|property)/i.test(this.keyText(bare(c.n.callee).property, bare(c.n.callee).computed, c.sc) ?? 'keys')); }
  /** 一个调用所在的作用域：给它解出来的那段代码用 */
  scopeOf(call: t.Node, direct: boolean): Scope { return direct ? this.callOf.get(call)?.sc ?? this.root : this.root; }
  /**
   * 全局对象上多出（少了）names 里的名字以后，执行结果可能不同的地方。at：这份代码里的位置；
   * always：不管写在前面后面都算（delete：eval 声明的变量能删，直接声明的删不掉）
   */
  observers(names: Set<string>, fns: Set<string>): { at: t.Node; always: boolean }[] {
    const out: { at: t.Node; always: boolean }[] = [], add = (sc: Scope, at: any, always = false): void => { out.push({ at: sc.pos ?? at, always }); };
    const global = (n: any, sc: Scope): boolean => this.vals(n, sc).some(isGlobal);
    const hits = (n: any, computed: boolean, sc: Scope): boolean => { const k = this.keyText(n, computed, sc); return k === null || names.has(k); };
    for (const l of this.looks) {
      if (l.kind === 'delete' && !l.o) { if (names.has(l.key)) add(l.sc, l.at, true); continue; }
      if (l.kind === 'read' && !fns.size) continue;
      if (l.kind === 'list' ? global(l.o, l.sc) : l.kind === 'delete' ? (names.has(this.keyText(l.key, l.computed, l.sc) ?? '') || (hits(l.key, l.computed, l.sc) && global(l.o, l.sc))) : hits(l.key, l.computed, l.sc) && global(l.o, l.sc)) add(l.sc, l.at, l.kind === 'delete');
    }
    for (const c of this.calls) {
      const v = this.unwrap(c), k = isMember(v.f) ? this.keyText(v.f.property, v.f.computed, c.sc) : this.vals(v.f, c.sc).map((p) => p.slice(p.lastIndexOf('.') + 1)).find((p) => LISTS.has(p) || ASKS.has(p)) ?? null;
      if (k === null || (!LISTS.has(k) && !ASKS.has(k) && k !== 'deleteProperty')) continue;
      const all = [...(v.args ?? [v.more]), v.self].filter(Boolean);
      if (!(k === 'assign' || k === 'extend' ? all.slice(1, v.args ? v.args.length : 1) : all).some((a) => global(a, c.sc))) continue;
      if (LISTS.has(k)) add(c.sc, c.n);
      else if (!v.args || v.args.filter((a) => !global(a, c.sc)).some((a) => hits(a, true, c.sc))) add(c.sc, c.n, k === 'getOwnPropertyDescriptor' || k === 'deleteProperty');
    }
    return out;
  }

  // ---- 走一遍，记下每一处写、每一次调用 ----
  private declare(name: string, sc: Scope): Loc {
    let l = sc.vars.get(name);
    if (!l) { sc.vars.set(name, l = new Loc()); if (sc === this.root) this.seed(name, l); }
    return l;
  }
  /** 外面一层已经有的名字，带着外面的可能一起算 */
  private seed(name: string, l: Loc): void {
    const o = this.outer && this.outer.flow.find(name, this.outer.at);
    if (!o) return;
    o.vals.forEach((v) => l.vals.add(v));
    l.defs.push(...o.defs);
    if (o.other) l.other = true;
    if (o.open || o.of) l.open = true;
  }
  /** into：声明在哪个作用域里；sc：写在哪里（eval 里的 var 声明到外面去） */
  private declareAll(n: any, into: Scope, sc: Scope): void { for (const k of Object.keys(t.getBindingIdentifiers(n))) { this.declare(k, into); if (into === this.root) this.names.push({ name: k, sc }); } }

  private go(n: any, sc: Scope): void {
    if (!n) return;
    switch (n.type) {
      case 'Identifier': { const l = this.refs.get(n.name); if (l) l.push(sc); else this.refs.set(n.name, [sc]); return; }
      case 'StringLiteral': case 'NumericLiteral': return;
      case 'FunctionDeclaration': {
        if (n.id) {
          const l = this.declare(n.id.name, sc.home);
          if (sc !== sc.home && !sc.vars.has(n.id.name)) sc.vars.set(n.id.name, l);
          l.defs.push({ n, sc });
          this.put1(n, { name: n.id.name, sc });
          if (sc.home === this.root) this.names.push({ name: n.id.name, sc });
        }
        this.func(n, sc, false);
        return;
      }
      case 'FunctionExpression': case 'ArrowFunctionExpression': this.func(n, sc, false); return;
      case 'ClassDeclaration': case 'ClassExpression': this.klass(n, sc); return;
      case 'VariableDeclaration':
        for (const d of n.declarations) {
          this.declareAll(d.id, n.kind === 'var' ? sc.home : sc, sc);
          if (d.init) { this.assign(d.id, { n: d.init, sc }, sc, d); if (d.id.type === 'Identifier') this.put1(d.init, { name: d.id.name, sc }); }
          if (d.id.type !== 'Identifier') this.kids(d.id, sc);
          this.go(d.init, sc);
        }
        return;
      case 'ExpressionStatement': this.place(n.expression, sc); break;
      case 'AssignmentExpression': {
        const op = n.operator, left = bare(n.left);
        if (op === '=' || op === '||=' || op === '&&=' || op === '??=') this.assign(n.left, { n: n.right, sc }, sc, n, op === '||=' || op === '??=' || keepsOld(n));
        else if (bare(n.left)?.type === 'Identifier') { this.counts.push({ name: bare(n.left).name, sc, add: op === '+=' ? { n: n.right, sc } : null }); this.names.push({ name: bare(n.left).name, sc }); } else this.other(n.left, sc, n);
        // 赋值的左边不算拿来用
        if (op === '=' && left?.type === 'Identifier') { this.go(n.right, sc); return; }
        if (op === '=' && isMember(left)) { this.member(left, sc, true); this.go(n.right, sc); return; }
        break;
      }
      case 'UpdateExpression':
        if (bare(n.argument)?.type === 'Identifier') { this.counts.push({ name: bare(n.argument).name, sc, add: null }); this.names.push({ name: bare(n.argument).name, sc }); } else this.other(n.argument, sc, n);
        break;
      case 'UnaryExpression':
        if (n.operator === 'delete') {
          const x = bare(n.argument);
          if (isMember(x)) { this.other(x, sc, n); this.looks.push({ kind: 'delete', o: x.object, key: x.property, computed: x.computed, sc, at: n }); }
          else if (x?.type === 'Identifier') this.looks.push({ kind: 'delete', o: null, key: x.name, computed: false, sc, at: n });
        }
        break;
      case 'BinaryExpression':
        if (n.operator === 'instanceof' && bare(n.left)?.type === 'ThisExpression') { let f = sc.fn; while (f?.arrow) f = f.up; if (f) f.built = true; }
        if (n.operator === 'in') this.looks.push({ kind: 'in', o: n.right, key: n.left, computed: true, sc, at: n }); break;
      case 'MemberExpression': case 'OptionalMemberExpression': this.member(n, sc, false); return;
      case 'WithStatement': {
        const inner = new Scope(sc, sc.fn, false, sc.from, sc.pos);
        inner.withs = [...sc.withs, { n: n.object, sc }];
        this.go(n.object, sc); this.go(n.body, inner);
        return;
      }
      case 'ObjectExpression':
        for (const p of n.properties) {
          if (p.type === 'SpreadElement') { this.looks.push({ kind: 'list', o: p.argument, key: null, computed: false, sc, at: p }); this.go(p.argument, sc); continue; }
          if (p.computed) this.go(p.key, sc);
          const key = p.computed ? constantText(p.key) : p.key.name ?? constantText(p.key);
          if (p.type === 'ObjectMethod') { const f = this.func(p, sc, true); f.home = { n, sc }; if (key !== null) f.place = { key }; this.put(p.key, p.computed, p.kind === 'get' ? { n: { type: 'FlowLoc', loc: f.ret }, sc } : { n: p, sc }, sc); } else { this.put(p.key, p.computed, { n: p.value, sc }, sc); if (key !== null) this.put1(p.value, { key }); this.go(p.value, sc); const f = this.fns.get(bare(p.value)); if (f && !f.arrow) f.home = { n, sc }; }
        }
        return;
      case 'ArrayExpression': for (const e of n.elements) { if (e && FLOWS.has(bare(e).type)) this.flows.push({ loc: this.itemsOf(n), src: { n: e, sc }, queued: false }); this.go(e, sc); } return;
      case 'ReturnStatement': if (n.argument && sc.fn) this.returns.push({ fn: sc.fn, src: { n: n.argument, sc } }); break;
      case 'ForInStatement': case 'ForOfStatement': {
        const inner = new Scope(sc, sc.fn, false, sc.from, sc.pos), decl = n.left.type === 'VariableDeclaration';
        const target = decl ? n.left.declarations[0].id : n.left;
        if (decl) this.declareAll(target, n.left.kind === 'var' ? sc.home : inner, sc);
        if (n.type === 'ForOfStatement') this.assign(target, { n: member(n.right, { type: 'Identifier', name: '' }, true), sc }, inner, n);
        else { this.looks.push({ kind: 'list', o: n.right, key: null, computed: false, sc, at: n }); this.assign(target, { n: { type: 'FlowKeys', of: n.right }, sc }, inner, { type: 'VariableDeclarator' }); }
        this.other(target, inner, n, n.type === 'ForOfStatement');
        this.go(n.right, sc); if (!decl) this.go(n.left, sc); this.go(n.body, inner);
        return;
      }
      case 'CatchClause': {
        const inner = new Scope(sc, sc.fn, false, sc.from, sc.pos);
        if (n.param) for (const k of Object.keys(t.getBindingIdentifiers(n.param))) { const l = this.declare(k, inner); l.other = l.open = true; }
        this.go(n.body, inner);
        return;
      }
      case 'BlockStatement': case 'ForStatement': case 'SwitchStatement': this.kids(n, new Scope(sc, sc.fn, false, sc.from, sc.pos)); return;
      case 'CallExpression': case 'OptionalCallExpression': case 'NewExpression': {
        const c: Call = { n, sc, version: -1, as: null, queued: false, synth: null, bag: null, noted: false };
        this.calls.push(c); this.callOf.set(n, c);
        this.text(n, sc);
        this.callee(n.callee, n, sc);
        for (const a of n.arguments) { this.put1(a, { call: n }); this.go(a, sc); }
        return;
      }
      default:
    }
    this.kids(n, sc);
  }
  private member(n: any, sc: Scope, called: boolean): void {
    const k = n.computed ? constantText(n.property) : n.property.name ?? null;
    if (n.computed && k === null) { this.looks.push({ kind: 'read', o: n.object, key: n.property, computed: true, sc, at: n }); this.go(n.property, sc); }
    if (!called && k !== null) this.memberRefs.add(k);
    this.go(n.object, sc);
  }
  /** 被调用的那个：f(…)、o.f(…)、f.call(…) 不算把 f 拿到别处用 */
  private callee(callee: any, call: any, sc: Scope): void {
    const f = bare(callee);
    if (f?.type === 'Identifier') return;
    if (!isMember(f)) { this.put1(f, { run: true }); this.go(callee, sc); return; }
    const k = f.computed ? constantText(f.property) : f.property.name ?? null, o = bare(f.object);
    if (k === null && call.arguments.length) this.blindCalls = true;
    if ((k === 'call' || k === 'apply') && (o?.type === 'Identifier' || isMember(o) || isFn(o))) { if (f.computed) this.go(f.property, sc); this.callee(o, call, sc); } else this.member(f, sc, true);
  }
  /** 函数写在哪里，第一次的算数 */
  private readonly places = new Map<any, Place>();
  private put1(n: any, p: Place): void { const x = bare(n); if (!isFn(x)) return; const f = this.fns.get(x); if (f) f.place ??= p; else if (!this.places.has(x)) this.places.set(x, p); }
  private place(n: any, sc: Scope): void {
    const x = bare(n);
    if (x?.type === 'SequenceExpression') { for (const y of x.expressions) this.place(y, sc); return; }
    if (x?.type !== 'AssignmentExpression' || x.operator !== '=') return;
    const l = bare(x.left), k = isMember(l) ? (l.computed ? constantText(l.property) : l.property.name ?? null) : null;
    if (l?.type === 'Identifier') this.put1(x.right, { name: l.name, sc }); else if (k !== null) this.put1(x.right, { key: k });
  }
  private kids(n: any, sc: Scope): void {
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (!v) continue; if (Array.isArray(v)) { for (const x of v) if (x) this.go(x, sc); } else this.go(v, sc); }
  }
  /** 会改掉这个地方，但是写不成「等于某个表达式」 */
  private other(target: any, sc: Scope, at: any, valued = false): void {
    const x = bare(target);
    if (x?.type === 'Identifier') { this.spoiled.push({ name: x.name, sc }); if (!valued) this.names.push({ name: x.name, sc }); } else if (isMember(x)) { if (!valued) this.stores.push({ o: x.object, key: x.property, computed: x.computed, sc, at, value: null, keeps: false, global: false, queued: false }); } else if (x) for (const k of Object.keys(t.getBindingIdentifiers(x))) this.spoiled.push({ name: k, sc });
  }
  private assign(target: any, src: Src, sc: Scope, at: any, keeps = false): void {
    const x = bare(target);
    if (!x) return;
    if (x.type === 'Identifier') {
      if (at.type !== 'VariableDeclarator') for (const w of sc.withs) this.stores.push({ o: w.n, key: { type: 'Identifier', name: x.name }, computed: false, sc: w.sc, at, value: src, keeps, global: false, queued: false });
      this.sets.push({ name: x.name, sc, src, loc: null }); if (at.type !== 'VariableDeclarator') this.names.push({ name: x.name, sc }); return; }
    if (isMember(x)) { this.stores.push({ o: x.object, key: x.property, computed: x.computed, sc, at, value: src, keeps, global: false, queued: false }); return; }
    if (x.type === 'AssignmentPattern') { this.assign(x.left, src, sc, at); this.assign(x.left, { n: x.right, sc }, sc, at); return; }
    if (x.type === 'ArrayPattern') { x.elements.forEach((e: any, i: number) => { if (e) this.assign(e.type === 'RestElement' ? e.argument : e, e.type === 'RestElement' ? { n: { type: 'ArrayExpression', elements: [] }, sc } : { n: member(src.n, { type: 'NumericLiteral', value: i }, true), sc: src.sc }, sc, at); }); return; }
    if (x.type === 'ObjectPattern') for (const p of x.properties) if (p.type === 'RestElement') this.assign(p.argument, { n: NOTHING, sc }, sc, at); else { const k = p.computed ? constantText(p.key) : p.key.name ?? null; if (k !== null) this.memberRefs.add(k); this.assign(p.value, { n: member(src.n, p.key, p.computed), sc: src.sc }, sc, at); }
  }
  /** 对象字面量、类里写的属性 */
  private readonly puts: { key: any; computed: boolean; src: Src; sc: Scope }[] = [];
  private put(key: any, computed: boolean, src: Src, sc: Scope): void { if (FLOWS.has(bare(src.n)?.type) || INSTANCE[bare(src.n)?.type] === 'Function') this.puts.push({ key, computed, src, sc }); }
  /** maybe：只是几种来源里的一种（var o = window; o = o[k]; return o），返回以后当成别的对象 */
  private feed(loc: Loc, src: Src, maybe = false): void {
    loc.defs.push(src);
    loc.readers?.forEach((r) => this.enqueue(r));
    if (FLOWS.has(bare(src.n)?.type)) this.flows.push({ loc, src, maybe, queued: false });
  }
  private func(n: any, sc: Scope, method: boolean): Fn {
    const f = new Fn(n.type === 'ArrowFunctionExpression', method, sc.fn), inner = new Scope(sc, f, true, sc.from, sc.pos);
    this.fns.set(n, f);
    f.node = n;
    f.place = this.places.get(n) ?? null;
    if (n.type === 'FunctionExpression' && n.id) { const l = this.declare(n.id.name, inner); l.defs.push({ n, sc }); }
    n.params.forEach((p: any, i: number) => {
      const target = p.type === 'TSParameterProperty' ? p.parameter : p, left = target.type === 'AssignmentPattern' ? target.left : target;
      if (target.type === 'RestElement') {
        f.rest = i;
        for (const k of Object.keys(t.getBindingIdentifiers(target))) { const l = this.declare(k, inner); l.other = l.open = true; if (target.argument.type === 'Identifier') { l.open = false; l.of = f; f.params[i] = l; } }
        return;
      }
      let loc: Loc;
      if (left.type === 'Identifier') { loc = this.declare(left.name, inner); if (GLOBAL_NAMES.has(left.name)) loc.vals.add(''); } else { loc = new Loc(); for (const k of Object.keys(t.getBindingIdentifiers(left))) this.declare(k, inner); this.assign(left, { n: { type: 'FlowLoc', loc }, sc: inner }, inner, { type: 'VariableDeclarator' }); this.kids(left, inner); }
      loc.other = true;
      loc.of = f;
      if (target.type === 'AssignmentPattern') { this.feed(loc, { n: target.right, sc: inner }); this.go(target.right, inner); }
      f.params[i] = loc;
    });
    if (n.body.type === 'BlockStatement') this.kids(n.body, inner); else { this.returns.push({ fn: f, src: { n: n.body, sc: inner } }); this.go(n.body, inner); }
    return f;
  }
  private klass(n: any, sc: Scope): void {
    const inner = new Scope(sc, sc.fn, false, sc.from, sc.pos);
    if (n.id) { const l = this.declare(n.id.name, sc); l.defs.push({ n, sc }); if (sc === this.root) this.names.push({ name: n.id.name, sc }); }
    this.go(n.superClass, sc);
    const own = new Scope(inner, new Fn(false, true, sc.fn), true, sc.from, sc.pos), parts: ClassPart[] = [], inst: Src = { n: this.objs.inst(n, sc), sc };
    own.fn!.home = inst;
    this.classes.set(n, parts);
    for (const m of n.body.body) {
      if (m.computed) this.go(m.key, inner);
      if (m.type === 'ClassMethod' || m.type === 'ClassPrivateMethod') {
        const f = this.func(m, inner, true), key = m.computed ? constantText(m.key) : m.key.name ?? null;
        f.home = m.static ? { n, sc } : inst;
        if (key !== null && m.kind !== 'constructor') f.place = { key };
        if (m.type === 'ClassMethod' && m.kind !== 'set' && m.kind !== 'constructor') parts.push({ key: m.key, computed: m.computed, src: { n: m.kind === 'get' ? { type: 'FlowLoc', loc: f.ret } : m, sc: inner }, fixed: m.static });
        if (m.kind === 'constructor') this.fns.set(n, f);
        else if (m.type === 'ClassMethod') this.put(m.key, m.computed, m.kind === 'get' ? { n: { type: 'FlowLoc', loc: f.ret }, sc: inner } : { n: m, sc: inner }, inner);
      } else if (m.type === 'StaticBlock') this.kids(m, own);
      else if (m.value) { if (m.key.type !== 'PrivateName') { parts.push({ key: m.key, computed: m.computed, src: { n: m.value, sc: own }, fixed: !!m.static });  this.put(m.key, m.computed, { n: m.value, sc: own }, own); } this.go(m.value, own); }
    }
  }

  /** eval("…")、Function("…")、setTimeout("…")：写死的文字，和别处已经解出来的，当成写在这里的代码 */
  private depth = 0;
  private text(n: any, sc: Scope): void {
    const c = bare(n.callee);
    let kind: 'eval' | 'global' | 'Function' | null = null;
    if (c?.type === 'Identifier') kind = c.name === 'eval' ? 'eval' : c.name === 'Function' ? 'Function' : /^(?:setTimeout|setInterval|execScript)$/.test(c.name) ? 'global' : null;
    else if (isMember(c)) { const k = c.computed ? constantText(c.property) : c.property.name; kind = k === 'eval' || k === 'setTimeout' || k === 'setInterval' || k === 'execScript' ? 'global' : k === 'constructor' || k === 'Function' ? 'Function' : null; } else if (c?.type === 'SequenceExpression' && bare(c.expressions[c.expressions.length - 1])?.name === 'eval') kind = 'global';
    if (!kind || !n.arguments.length || this.depth > 3) return;
    const args = (kind === 'Function' ? n.arguments : n.arguments.slice(0, 1)).map(constantText) as (string | null)[];
    if (args.some((a) => a === null)) return;
    this.code(n, args[args.length - 1]!, kind, args.slice(0, -1).join(','), sc, sc.from);
  }
  private code(n: any, text: string, kind: 'eval' | 'global' | 'Function', params: string, sc: Scope, from: t.Node | null, called = false): void {
    let file: any;
    try { file = parseCode(kind === 'Function' ? '(function (' + params + '\n) {' + text + '\n})' : text); } catch { return; }
    const body = file.program.body, pos = sc.pos ?? n;
    this.depth++;
    if (kind === 'Function') {
      const f = bare(body[0]?.expression);
      if (f?.type === 'FunctionExpression') { this.func(f, new Scope(this.root, null, false, from, pos), false); const fn = this.fns.get(f)!; if (called) fn.self.vals.add(''); this.made.set(n, { fn, called }); }
    } else {
      const inner = kind === 'eval' ? new Scope(sc, sc.fn, false, from, pos) : new Scope(this.root, null, false, from, pos);
      const result = new Fn(true, true, null), last = body[body.length - 1];
      for (const s of body) this.go(s, inner);
      if (last?.type === 'ExpressionStatement') this.feed(result.ret, { n: last.expression, sc: inner });
      this.made.set(n, { fn: result, called: true });
    }
    this.depth--;
  }

  // ---- 名字找到变量 ----
  private find(name: string, sc: Scope): Loc | null {
    for (let s: Scope | null = sc; s; s = s.up) { const l = s.vars.get(name); if (l) return l; }
    return this.outer ? this.outer.flow.find(name, this.outer.at) : null;
  }
  read(l: Loc): Loc { if (this.reading) (l.readers ??= new Set()).add(this.reading); else l.asked = true; return l; }
  resolve(name: string, sc: Scope): { loc: Loc; global: boolean } { const r = this.locate(name, sc); this.read(r.loc); return r; }
  locate(name: string, sc: Scope): { loc: Loc; global: boolean } {
    for (let s: Scope | null = sc; s; s = s.up) { const l = s.vars.get(name); if (l) return { loc: l, global: s === s.root }; }
    // 外面几层的表达式（defs）带着自己的作用域：在它自己的那一层里找
    return sc.root === this.root ? { loc: this.declare(name, this.root), global: true } : { loc: this.outer?.flow.find(name, sc) ?? new Loc(), global: true };
  }
  private rootVar(k: string): Loc { return this.read(this.declare(k, this.root)); }
  /** 属性 k 里放过内置对象 */
  private lose(k: string): void { const l = this.field(k); l.lost = this.stale = true; l.readers?.forEach((r) => this.enqueue(r)); }
  private field(k: string): Loc { let l = this.fields.get(k); if (!l) this.fields.set(k, l = new Loc(true)); return l; }
  /** 一个写着的数组（对象）里下标、算不出来的属性名放着的东西 */
  private itemsOf(node: any): Loc { let l = this.items.get(node); if (!l) { this.items.set(node, l = new Loc()); this.isItems.add(l); } return l; }
  /** 问过「是哪个对象」的表达式，和用到它的语句。谁调用了谁、谁等于谁变了（stale），这一轮算完以后重新找一遍，结果变了的才重算 */
  private readonly asks = new Map<any, { sc: Scope; list: Obj[]; by: Set<Item> }>();
  /** 用到「某个对象的某个属性」的语句：每一轮都重算 */
  private readonly askers = new Set<Item>();
  private stale = false;
  private quiet<T>(f: () => T): T { const r = this.reading; this.reading = null; try { return f(); } finally { this.reading = r; } }
  private look(n: any, sc: Scope): Obj[] {
    let a = this.asks.get(n);
    if (!a) this.asks.set(n, a = { sc, list: this.quiet(() => this.objs.find(n, sc).list), by: new Set() });
    if (this.reading) a.by.add(this.reading);
    return a.list;
  }
  private again(): void {
    this.objs.forget();
    for (const [n, a] of this.asks) {
      const list = this.objs.find(n, a.sc).list;
      if (list.length === a.list.length && list.every((o, i) => o.n === a.list[i].n && o.mix === a.list[i].mix)) continue;
      a.list = list;
      for (const r of a.by) this.enqueue(r);
    }
    for (const r of this.askers) this.enqueue(r);
    for (const m of this.inner) for (const r of m.values()) this.fill(r);
  }
  private valuesOf(o: any, k: string | null, sc: Scope): Src[] { if (this.reading) this.askers.add(this.reading); return this.quiet(() => this.objs.values(o, k, sc)); }
  /** 一个对象的各个属性合起来可能是什么 */
  private readonly inner = [new Map<any, Inner>(), new Map<any, Inner>()];
  private innerOf(a: Obj): Loc {
    const m = this.inner[a.mix ? 1 : 0];
    let r = m.get(a.n);
    if (!r) { m.set(a.n, r = { loc: new Loc(), fed: new Set(), a }); this.fill(r); }
    return r.loc;
  }
  private fill(r: Inner): void {
    for (const s of this.quiet(() => this.objs.inside(r.a))) if (FLOWS.has(bare(s.n)?.type) && !r.fed.has(s.n)) { r.fed.add(s.n); this.enqueue({ loc: r.loc, src: s, queued: false } as Flow); }
  }
  /** 往 o[看不出来] 里放了东西 */
  private hold(o: any, sc: Scope, v: string[]): void { if (v.length) for (const a of this.look(o, sc)) this.pour(this.itemsOf(a.n), v); }
  /** o[看不出来] 可能是什么 */
  private held(o: any, sc: Scope, add: (v: string) => void): void {
    const some = this.read(this.anyItem).vals.size > 0;
    for (const a of this.look(o, sc)) {
      const l = some ? this.items.get(a.n) : undefined;
      if (l) this.read(l).vals.forEach(add);
      // 写着的数组，元素已经在 items 里
      if (a.n.type !== 'ArrayExpression' || a.n.synth || a.mix) this.read(this.innerOf(a)).vals.forEach((v) => add(v === '' ? '~' : v));
    }
  }

  private link(): void {
    for (const s of this.sets) { s.loc = this.resolve(s.name, s.sc).loc; this.feed(s.loc, s.src); }
    const spoiled = new Set(this.spoiled.map((s) => this.resolve(s.name, s.sc).loc));
    for (const l of spoiled) { l.other = true; l.readers?.forEach((r) => this.enqueue(r)); }
    const stores = this.stores.slice(this.linked.stores), calls = this.calls.slice(this.linked.calls);
    this.linked = { stores: this.stores.length, calls: this.calls.length };
    for (const c of this.counts) { const l = this.resolve(c.name, c.sc).loc; l.counted = true; if (c.add) l.adds.push(c.add); }
    for (const p of this.puts) { const k = this.keyText(p.key, p.computed, p.sc); if (k !== null) this.feed(this.field(k), p.src); }
    for (const s of stores) this.itemAt.set(s.at, s);
    for (const c of calls) this.itemAt.set(c.n, c);
    for (const s of stores) if (s.value) { const k = this.keyText(s.key, s.computed, s.sc); if (k !== null && !isIndex(k)) this.field(k).defs.push(s.value); }
    for (const r of this.returns) {
      const x = bare(r.src.n), last = x?.type === 'SequenceExpression' ? bare(x.expressions[x.expressions.length - 1]) : x, l = last?.type === 'Identifier' ? this.resolve(last.name, r.src.sc).loc : null, i = l ? r.fn.params.indexOf(l) : -1;
      if (i < 0) { this.feed(r.fn.ret, r.src, !!l && l.defs.length > 1); continue; }
      // return a，a 是第一个参数：看调用的时候传了什么；函数里又给 a 赋的值另外算
      r.fn.same.add(i);
      r.fn.ret.defs.push(r.src);
      for (const d of l!.defs) this.feed(r.fn.ret, d, true);
    }
    // 立即调用的函数：参数就是那几个实参
    for (const c of calls) {
      const v = this.unwrap(c), f = this.fns.get(v.f);
      if (!f || !v.args || (v.f.type !== 'ArrowFunctionExpression' && (v.f.type !== 'FunctionExpression' || v.f.id))) continue;
      f.params.forEach((p, i) => { p.other = spoiled.has(p); if (v.args![i]) p.defs.push({ n: v.args![i], sc: c.sc }); });
    }
    // window.k = … 写得明明白白的先登记好
    for (const s of stores) if (s.value && !s.computed && bare(s.o)?.type === 'Identifier' && GLOBAL_NAMES.has(bare(s.o).name)) { const r = this.resolve(bare(s.o).name, s.sc); if (r.global && !r.loc.defs.length) this.toGlobal(s, this.declare(s.key.name, this.root)); }
    this.version++;
    for (const c of calls) if (c.n.type === 'NewExpression') for (const f of this.fnsOf(this.unwrap(c).f, c.sc)) f.fn.built = true;
    for (const list of [this.sets, this.spoiled, this.counts, this.puts, this.returns]) list.length = 0;
  }

  // ---- 算文字 ----
  keyText(n: any, computed: boolean, sc: Scope): string | null { return computed ? this.textOf(n, sc) : n?.type === 'Identifier' ? n.name : n?.type === 'PrivateName' ? '#' : constantText(n); }
  textOf(n: any, sc: Scope, depth = 0): string | null {
    const x = bare(n);
    if (!x || depth > 8) return null;
    if (x.type === 'FlowAt') return this.textOf(x.n, x.sc, depth);
    const known = this.texts.get(x) ?? constantText(x);
    if (known !== null && known !== undefined) return known;
    const go = (y: any): string | null => this.textOf(y, sc, depth + 1);
    if (x.type === 'TemplateLiteral') { let s = ''; for (let i = 0; i < x.quasis.length; i++) { s += x.quasis[i].value.cooked ?? ''; if (i < x.expressions.length) { const e = go(x.expressions[i]); if (e === null) return null; s += e; } } return s; }
    if (x.type === 'BinaryExpression' && x.operator === '+') { const a = go(x.left), b = a === null ? null : go(x.right); return b === null ? null : a + b; }
    if (x.type === 'SequenceExpression') return go(x.expressions[x.expressions.length - 1]);
    if (x.type === 'AssignmentExpression' && x.operator === '=') return go(x.right);
    if (x.type === 'Identifier') { if (sc.withs.length) return null; const l = this.resolve(x.name, sc).loc; return l.defs.length === 1 && !l.other && !l.counted ? this.textOf(l.defs[0].n, l.defs[0].sc, depth + 1) : null; }
    if (isMember(x)) { const v = this.inLiteral(x, sc); return v ? go(v) : null; }
    return null;
  }
  /** [a, b][1]、({ k: v }).k：直接写着的那一个 */
  inLiteral(x: any, sc: Scope): any {
    const o = bare(x.object), k = o?.type === 'ArrayExpression' || o?.type === 'ObjectExpression' ? this.keyText(x.property, x.computed, sc) : null;
    if (k === null) return null;
    if (o.type === 'ArrayExpression') { const e = isIndex(k) && !o.elements.some((y: any) => y?.type === 'SpreadElement') ? o.elements[+k] : null; return e ?? null; }
    const same = o.properties.filter((p: any) => p.type === 'ObjectProperty' && this.keyText(p.key, p.computed, sc) === k);
    return same.length === 1 && o.properties.every((p: any) => p.type === 'ObjectProperty') ? same[0].value : null;
  }
  /** 一定是数字 */
  numeric(n: any, sc: Scope, depth = 0): boolean {
    const x = bare(n);
    if (!x || depth > 6) return false;
    if (x.type === 'FlowAt') return this.numeric(x.n, x.sc, depth);
    if (x.type === 'NumericLiteral' || x.type === 'UpdateExpression') return true;
    if (x.type === 'UnaryExpression') return x.operator === '-' || x.operator === '+' || x.operator === '~';
    if (x.type === 'BinaryExpression') return x.operator === '+' ? this.numeric(x.left, sc, depth + 1) && this.numeric(x.right, sc, depth + 1) : /^(?:[-*/%|&^]|\*\*|<<|>>>?)$/.test(x.operator);
    if (x.type === 'AssignmentExpression') return x.operator === '=' ? this.numeric(x.right, sc, depth + 1) : !/^(?:\+|\|\||&&|\?\?)=$/.test(x.operator);
    if (x.type === 'ConditionalExpression') return this.numeric(x.consequent, sc, depth + 1) && this.numeric(x.alternate, sc, depth + 1);
    if (x.type !== 'Identifier') return false;
    const l = this.resolve(x.name, sc).loc;
    return l.defs.length > 0 && !l.other && [...l.defs, ...l.adds].every((d) => this.numeric(d.n, d.sc, depth + 1));
  }
  /** 属性名里已知的几段文字拼得成 names 里的某一个吗："jsonp" + n、c + "_" + time 都拼不成 eval */
  private couldBe(n: any, sc: Scope, names: Iterable<string>): boolean {
    let re: RegExp;
    try { re = new RegExp('^(?:' + this.objs.shapeOf(n, sc) + ')$'); } catch { return true; }
    for (const k of names) if (re.test(k)) return true;
    return false;
  }

  // ---- 一个表达式可能是什么 ----
  private thisOf(sc: Scope): ReadonlySet<string> {
    let f = sc.fn;
    while (f?.arrow && !f.member) f = f.up;
    return f ? this.read(f.self).vals : sc.root === this.root ? this.topThis : this.outer!.flow.topThis;
  }
  vals(n: any, sc: Scope, out: string[] = []): string[] {
    const x = bare(n);
    if (!x) return out;
    const add = (v: string): void => { if (!out.includes(v)) out.push(v); };
    switch (x.type) {
      case 'FlowLoc': this.read(x.loc).vals.forEach(add); return out;
      case 'FlowAt': return this.vals(x.n, x.sc, out);
      case 'ThisExpression': this.thisOf(sc).forEach(add); return out;
      case 'Identifier': {
        if (x.name === 'undefined') return out;
        for (const w of this.objs.throughWith(x, sc)) this.vals(w.n, w.sc, out);
        const r = this.resolve(x.name, sc);
        r.loc.vals.forEach(add);
        // 最外层自己声明过 var parent = …：按它的值算
        if (r.global) { if (GLOBAL_NAMES.has(x.name) && (x.name === 'window' || x.name === 'globalThis' || !r.loc.defs.length)) add(''); else if (BUILTIN_ROOTS.has(x.name)) add(x.name); }
        return out;
      }
      case 'AssignmentExpression': if (x.operator !== '=') this.vals(x.left, sc, out); return this.vals(x.right, sc, out);
      case 'LogicalExpression': if (x.operator !== '&&') this.vals(x.left, sc, out); return this.vals(x.right, sc, out);
      case 'ConditionalExpression': this.vals(x.consequent, sc, out); return this.vals(x.alternate, sc, out);
      case 'SequenceExpression': return this.vals(x.expressions[x.expressions.length - 1], sc, out);
      case 'AwaitExpression': case 'YieldExpression': return this.vals(x.argument, sc, out);
      case 'MemberExpression': case 'OptionalMemberExpression': case 'CallExpression': case 'OptionalCallExpression': case 'NewExpression': {
        // a.b().c().d()：一轮里每个只算一次，不然每多一层就多算一倍。这一轮里别处又变了的，下一轮会再算
        let had = this.memo.get(x);
        if (!had) {
          this.memo.set(x, had = []);
          const mine = had, put = (v: string): void => { if (!mine.includes(v)) mine.push(v); };
          if (isMember(x)) this.ofMember(x, sc, mine, put); else this.ofCall(x, sc, mine, put);
        }
        had.forEach(add);
        return out;
      }
      default: return out;
    }
  }
  private ofMember(x: any, sc: Scope, out: string[], add: (v: string) => void): void {
    const direct = this.inLiteral(x, sc);
    if (direct) { this.vals(direct, sc, out); return; }
    if (bare(x.object)?.type === 'Identifier' && x.object.name === 'arguments' && sc.fn) { let f: Fn | null = sc.fn; while (f?.arrow) f = f.up; if (f) this.read(f.args).vals.forEach(add); return; }
    const k = this.keyText(x.property, x.computed, sc), os = this.vals(x.object, sc);
    if (k === 'defaultView') { add(''); return; }
    if (k === null || isIndex(k)) {
      this.held(x.object, sc, add);
      if (k === null && os.some(isGlobal)) { let i = this.starOf.get(x); if (i === undefined) { i = this.stars.push({ n: x.property, sc }) - 1; this.starOf.set(x, i); } add('?' + i); }
      return;
    }
    for (const p of os) {
      if (isGlobal(p)) { if (GLOBAL_NAMES.has(k)) add(p); else if (BUILTIN_ROOTS.has(k)) add(k); this.rootVar(k).vals.forEach((v) => add(v === '' ? p : v)); continue; }
      if (k === '__proto__') { add(p.endsWith('.prototype') ? 'Object.prototype' : 'Function.prototype'); continue; }
      if (k === 'constructor') { add(p.endsWith('.prototype') ? p.slice(0, -10) : 'Function'); continue; }
      if (p[0] === '?' ? p.split('.').length < 3 : followed(p, k)) add(p + '.' + k);
    }
    // 内置对象不从同名的属性里拿：看清是哪个对象的
    if (this.read(this.field(k)).lost) for (const s of this.valuesOf(x.object, k, sc)) this.vals(s.n, s.sc).forEach(add);
    if (k === 'constructor' || k === '__proto__') for (const r of this.instance(x.object, sc)) add(k === 'constructor' ? r : r + '.prototype');
    if (os.length !== 1 || os[0] !== '') this.read(this.field(k)).vals.forEach((v) => add(v === '' ? '~' : v));
  }
  /** 写死的字符串、数组、函数（变量里的也算）：是哪个内置类型 */
  private instance(n: any, sc: Scope, depth = 0): string[] {
    const x = bare(n), r = INSTANCE[x?.type];
    if (r) return [r];
    return x?.type === 'Identifier' && depth < 4 ? this.resolve(x.name, sc).loc.defs.slice(0, 10).flatMap((d) => this.instance(d.n, d.sc, depth + 1)) : [];
  }
  private ofCall(x: any, sc: Scope, out: string[], add: (v: string) => void): void {
    const c = this.callOf.get(x);
    if (!c) return;
    const v = this.unwrap(c), key = isMember(v.f) ? this.keyText(v.f.property, v.f.computed, sc) : null, first = v.args?.[0];
    if (key === 'bind') { if ((v.args?.length ?? 0) < 2) this.vals(v.f.object, sc, out); return; }
    if (key === 'valueOf') this.vals(v.self, sc, out);
    if (key !== null && PICKS.has(key)) this.held(v.self, sc, add);
    for (const p of this.vals(v.f, sc)) {
      if (SAME.has(p) && first) this.vals(first, sc, out);
      else if ((p === 'Object.getPrototypeOf' || p === 'Reflect.getPrototypeOf') && first) this.ofMember(member(first, { type: 'Identifier', name: '__proto__' }, false), sc, out, add);
      else if (p === 'Reflect.get' && first && v.args![1]) this.ofMember(member(first, v.args![1], true), sc, out, add);
    }
    if (x.type === 'NewExpression') { if (v.f.type === 'Identifier' && v.f.name === 'Proxy' && first) this.vals(first, sc, out); return; }
    // Function("return this")()、f.constructor("return this")()、(0, eval)("this")
    const maker = isCall(v.f) ? v.f.arguments : v.f.type === 'SequenceExpression' || (v.f.type === 'Identifier' && v.f.name === 'eval') || key === 'eval' ? x.arguments : null;
    if (maker?.length) { const last = this.textOf(maker[maker.length - 1], sc); if (last !== null && RETURNS_GLOBAL.test(last) && (!isCall(v.f) || /return/.test(last))) add(''); }
    const made = this.made.get(x);
    if (made?.called) this.read(made.fn.ret).vals.forEach(add);
    // o.get() 里 get 只是按名字找到的：返回的是内置对象时，看清是哪个对象的 get
    let own: Set<Fn | undefined> | null = null;
    const sure = (f: Fn): boolean => (own ??= new Set(this.valuesOf(v.f.object, key, sc).flatMap((s) => this.look(s.n, s.sc)).map((o) => this.fns.get(o.n)))).has(f);
    for (const f of this.fnsOf(v.f, sc)) {
      this.read(f.fn.ret).vals.forEach((p) => { if (key === null || !isRoot(p) || sure(f.fn)) add(p); });
      for (const i of f.fn.same) if (v.args?.[i - f.skip]) this.vals(v.args[i - f.skip], sc, out);
    }
  }
  // ---- 调用 ----
  unwrap(c: Call): Invoke {
    if (c.as && c.version === this.version) return c.as;
    const sc = c.sc, open = (list: any[]): any[] | null => {
      const out: any[] = [];
      for (const a of list) { if (a.type !== 'SpreadElement') { out.push(a); continue; } const inner = this.array(a.argument, sc); if (!inner) return null; out.push(...inner); }
      return out;
    };
    let f = bare(c.n.callee), args = open(c.n.arguments), more: any = args ? null : c.n.arguments.find((a: any) => a.type === 'SpreadElement')!.argument, given = false;
    let self: any = isMember(f) ? f.object : null;
    for (let i = 0; i < 4; i++) {
      const k = isMember(f) ? this.keyText(f.property, f.computed, sc) : null;
      if (k === 'call' && args) { self = args[0] ?? null; args = args.slice(1); f = bare(f.object); given = true; continue; }
      if (k === 'apply' && args) {
        // Reflect.apply(f, this, [...])
        if (args.length >= 3 && bare(f.object)?.type === 'Identifier' && this.vals(f.object, sc).includes('Reflect')) { const [g, s, list] = args; f = bare(g); self = s; more = list; args = this.array(list, sc); given = true; continue; }
        const list = args[1];
        self = args[0] ?? null; f = bare(f.object); args = list ? this.array(list, sc) : []; more = list; given = true;
        continue;
      }
      if (isCall(f) && isMember(bare(f.callee)) && this.keyText(bare(f.callee).property, bare(f.callee).computed, sc) === 'bind') {
        const bound = open(f.arguments);
        self = bound?.[0] ?? null; args = bound && args ? [...bound.slice(1), ...args] : null; more ??= f.arguments[f.arguments.length - 1]; f = bare(bare(f.callee).object); given = true;
        continue;
      }
      break;
    }
    c.version = this.version;
    return (c.as = { f, self, given, args, more });
  }
  /** f(...list)、f.apply(o, list) 里 list 可能是哪几个数组：每一种的全部参数 */
  private spreads(c: Call, v: Invoke): any[][] {
    const at = v.given ? -1 : c.n.arguments.findIndex((a: any) => a.type === 'SpreadElement');
    return this.objs.find(v.more, c.sc, true).list.filter((a) => a.n.type === 'ArrayExpression' && !a.mix).slice(0, 20)
      .map((a) => [...(at > 0 ? c.n.arguments.slice(0, at) : []), ...a.n.elements.filter(Boolean).map((e: any) => ({ type: 'FlowAt', n: e.type === 'SpreadElement' ? e.argument : e, sc: a.sc }))]);
  }
  /** 一个写死的数组的内容；看不出来：null */
  private array(n: any, sc: Scope): any[] | null {
    const x = bare(n);
    if (x?.type === 'ArrayExpression') return x.elements.every((e: any) => e && e.type !== 'SpreadElement') ? x.elements : null;
    if (x?.type === 'Identifier') { const l = this.resolve(x.name, sc).loc, d = l.defs[0]; if (l.defs.length === 1 && !l.other && d.sc === sc && bare(d.n)?.type === 'ArrayExpression') return this.array(d.n, sc); }
    return null;
  }
  private byName(k: string): Target[] {
    let r = this.nameCache.get(k);
    if (!r) { this.nameCache.set(k, []); r = (this.fields.get(k)?.defs ?? []).slice(0, 40).flatMap((s) => this.fnsOf(s.n, s.sc)); this.nameCache.set(k, r); }
    return r;
  }
  fnsOf(n: any, sc: Scope, seen = new Set<any>()): Target[] {
    const x = bare(n);
    if (!x || seen.has(x) || seen.size > 60) return [];
    const top = seen.size === 0, had = this.fnCache.get(x);
    if (had && had.version === this.version) return had.out;
    seen.add(x);
    const go = (y: any, s = sc): Target[] => this.fnsOf(y, s, seen);
    let out: Target[] = [];
    const own = this.fns.get(x) ?? (x.type.startsWith('Class') || /Function|Method/.test(x.type) ? this.outer?.flow.fns.get(x) : undefined);
    if (own) out = [{ fn: own, skip: 0 }];
    else if (x.type === 'FlowAt') out = go(x.n, x.sc);
    else if (x.type === 'Identifier') out = [...this.objs.throughWith(x, sc), ...this.resolve(x.name, sc).loc.defs].flatMap((d) => go(d.n, d.sc));
    else if (isMember(x)) {
      const d = this.inLiteral(x, sc), k = this.keyText(x.property, x.computed, sc);
      if (d) out = go(d);
      else if (k !== null && !isIndex(k)) { out = this.byName(k); if (this.vals(x.object, sc).some(isGlobal)) out = [...out, ...this.rootVar(k).defs.flatMap((s) => go(s.n, s.sc))]; }
    } else if (x.type === 'AssignmentExpression') out = go(x.right);
    else if (x.type === 'LogicalExpression') out = [...go(x.left), ...go(x.right)];
    else if (x.type === 'ConditionalExpression') out = [...go(x.consequent), ...go(x.alternate)];
    else if (x.type === 'SequenceExpression') out = go(x.expressions[x.expressions.length - 1]);
    else if (isCall(x) && x.type !== 'NewExpression') {
      const made = this.made.get(x), c = this.callOf.get(x);
      if (made && !made.called) out = [{ fn: made.fn, skip: 0 }];
      else if (c) {
        const v = this.unwrap(c);
        if (isMember(v.f) && this.keyText(v.f.property, v.f.computed, sc) === 'bind') out = go(v.f.object).map((f) => ({ fn: f.fn, skip: f.skip + Math.max(0, (v.args?.length ?? 1) - 1) }));
        else out = go(v.f).flatMap((f) => f.fn.ret.defs.flatMap((d) => go(d.n, d.sc)));
      }
    } else if (x.type === 'NewExpression') { const made = this.made.get(x); if (made) out = [{ fn: made.fn, skip: 0 }]; }
    if (out.length > 1) out = out.filter((f, i) => out.findIndex((g) => g.fn === f.fn && g.skip === f.skip) === i).slice(0, 64);
    // 半路上的结果可能因为绕回来少算了，只存从头问的
    if (top) this.fnCache.set(x, { version: this.version, out });
    return out;
  }

  // ---- 反复算到不再变 ----
  /** 多了几种可能；真多了的，用到它的语句重新排队 */
  private pour(into: Loc, from: Iterable<string>): void {
    let more = false;
    for (const v of from) if (into.narrow === true && isRoot(v)) { if (!into.lost) into.lost = more = true; } else if (v[0] !== '?' && !into.vals.has(v) && !(v === '~' && (into.narrow || into.vals.has('')))) { into.vals.add(v); more = true; if (into.asked && !isGlobal(v)) this.stale = true; }
    if (!more) return;
    into.readers?.forEach((r) => this.enqueue(r));
    if (!this.anyItem.vals.size && this.isItems.has(into)) { this.anyItem.vals.add(''); this.anyItem.readers?.forEach((r) => this.enqueue(r)); }
  }
  private enqueue(r: Item): void { if (!r.queued) { r.queued = true; this.queue.push(r); } }
  private solve(): void {
    this.nameCache.clear();
    // 第一次全算，以后只算新加的和受影响的（已经在队里）
    const add = (list: Item[], from: number): void => { for (let i = from; i < list.length; i++) this.enqueue(list[i]); };
    add(this.flows, this.done.flows); add(this.stores, this.done.stores); add(this.calls, this.done.calls);
    this.done = { flows: this.flows.length, stores: this.stores.length, calls: this.calls.length };
    let left = (this.flows.length + this.stores.length + this.calls.length) * 30 + 100_000;
    for (let i = 0, round = 0; ; i++) {
      if (i >= this.queue.length) {
        // 算完一轮：「是哪个对象」可能变了，问过的重新问
        if (!this.stale || ++round > 6) break;
        this.stale = false; i = -1; this.queue.length = 0; this.memo.clear(); this.reading = null;
        this.again();
        if (!this.queue.length) break;
        continue;
      }
      if (--left < 0) { this.tired = true; break; }
      const it = this.queue[i] as any;
      it.queued = false;
      this.reading = it;
      this.memo.clear();
      if (it.loc) { const v = this.vals(it.src.n, it.src.sc); this.pour(it.loc, it.maybe ? v.filter((p) => !isGlobal(p)) : v); } else if ('value' in it) { if (it.value) this.store(it); } else this.invoke(it);
      if (i > 50_000) { this.queue.splice(0, i + 1); i = -1; }
    }
    this.queue.length = 0;
    this.reading = null;
    this.memo.clear();
  }
  /** o.k = v */
  private store(s: Store): void {
    const v = this.vals(s.value!.n, s.value!.sc), key = this.keyText(s.key, s.computed, s.sc);
    if (v.length) if (key === null || isIndex(key)) this.hold(s.o, s.sc, v); else {
      this.pour(this.field(key), v);
      if (v.some(isRoot)) { const l = this.lostStores.get(key); if (!l?.includes(s)) { if (l) l.push(s); else this.lostStores.set(key, [s]); this.lose(key); } }
    }
    if (key === null || (s.global && !v.length) || !this.vals(s.o, s.sc).some(isGlobal)) return;
    const l = this.declare(key, this.root);
    if (!s.global) this.toGlobal(s, l);
    this.pour(l, v);
  }
  /** window.k = v：最外层的 k 多了一个来源 */
  private toGlobal(s: Store, l: Loc): void { s.global = true; l.defs.push(s.value!); this.version++; this.stale = true; this.nameCache.clear(); l.readers?.forEach((r) => this.enqueue(r)); }
  private called(fn: Fn, call: Call, skip: number, bind: boolean): void {
    const had = fn.callers?.get(call);
    if (fn.crowded || (had && had.skip === skip)) return;
    if (had || (fn.callers?.size ?? 0) >= 40) fn.crowded = true; else (fn.callers ??= new Map()).set(call, { call, skip, bind });
    if (fn.asked) this.stale = true;
  }
  /** Object.defineProperty(o, k, { value: v }) 当成 o[k] = v；Object.assign(o, p) 里的也到了 o 里；描述符的 value */
  private note(c: Call, args: any[]): void {
    const paths = this.vals(this.unwrap(c).f, c.sc), sc = c.sc;
    if (paths.includes('Object.getOwnPropertyDescriptor') || paths.includes('Reflect.getOwnPropertyDescriptor')) { c.noted = true; this.lose('value'); return; }
    if (paths.includes('Object.assign')) { c.noted = true; for (const a of args.slice(1)) this.merges.push({ to: { n: args[0], sc }, from: { n: a, sc } }); for (const k of this.lostStores.keys()) this.lose(k); return; }
    if (args.length < 3 || !paths.some((p) => BY_KEY.has(p) && p !== 'Reflect.deleteProperty')) return;
    c.noted = true;
    const s: Store = { o: args[0], key: args[1], computed: true, sc, at: c.n, value: { n: paths.includes('Reflect.set') ? args[2] : member(args[2], { type: 'Identifier', name: 'value' }, false), sc }, keeps: false, global: false, queued: false };
    this.defined.push(s);
    this.enqueue(s);
  }
  private invoke(c: Call): void {
    const v = this.unwrap(c), sc = c.sc, made = c.n.type === 'NewExpression', key = isMember(v.f) ? this.keyText(v.f.property, v.f.computed, sc) : null;
    const bind = key === 'bind', targets = this.fnsOf(bind ? v.f.object : v.f, sc), args = bind ? v.args?.slice(1) ?? null : v.args, self = bind ? v.args?.[0] : v.self;
    if (targets.length) {
      const values = args?.map((a) => this.vals(a, sc)), inside: string[] = [];
      if (!args) this.held(v.more, sc, (p) => { inside.push(p); });
      const rest = args ? [] : [...this.vals(v.more, sc), ...inside, ...(bare(v.more)?.name === 'arguments' && sc.fn ? this.read(sc.fn.args).vals : [])];
      const own: Iterable<string> = made ? [] : !self || bare(self)?.type === 'NullLiteral' || bare(self)?.name === 'undefined' ? [''] : this.vals(self, sc);
      for (const { fn, skip } of targets) {
        this.called(fn, c, skip, bind);
        if (values) values.forEach((a, i) => { if (!a.length) return; this.pour(fn.args, a); const p = fn.params[i + skip]; if (p) this.pour(p, bare(args![i])?.type === 'Identifier' ? a.filter((v) => v !== '~') : a); });
        else { this.pour(fn.args, rest); for (const p of fn.params) if (p) this.pour(p, rest); }
        if (!fn.arrow && !fn.member && !made) this.pour(fn.self, fn.built ? [...own].filter((p) => !isGlobal(p)) : own);
      }
      return;
    }
    if (args && args.length > 1 && !c.noted) this.note(c, args);
    if ((key === 'push' || key === 'unshift' || key === 'set') && args) for (const a of args) this.hold(self, sc, this.vals(a, sc));
    // [window].forEach(function (w) {…})、each(window, function (w) {…})：不知道怎么调用的回调，参数可能就是它们
    if (args?.some((a) => { const y = bare(a)?.type; return y === 'FunctionExpression' || y === 'ArrowFunctionExpression' || y === 'Identifier'; })) {
      const given = new Set<string>();
      if (key !== null && key !== 'then') this.held(self, sc, (p) => given.add(p));
      for (const a of args) this.vals(a, sc).forEach((p) => given.add(p));
      const list = [...given];
      if (list.length) for (const a of args) for (const { fn } of this.fnsOf(a, sc)) for (const p of fn.params) if (p) this.pour(p, list);
    }
  }

  /** 这个名字是最外层的吗（eval 里的函数声明同时放在它自己的块里） */
  private atTop(name: string, sc: Scope): boolean { const r = this.resolve(name, sc); return r.global || r.loc === this.root.vars.get(name); }

  // ---- 改写了什么 ----
  /** 上一次请解释器算属性名的时候，知道多少处改写 */
  private blocked = -1;
  private settle(): void {
    const { evaluate } = this;
    for (let i = 0; i < 8; i++) {
      this.solve();
      this.record();
      const paths = new Map(this.written.map((w) => [w.path.join('.'), w.path]));
      // 算完名字又发现新的改写：原来算的可能用到了它，重新算
      if (this.texts.size && this.blocked >= 0 && paths.size > this.blocked && i < 6) { this.texts.clear(); this.asked.clear(); this.version++; this.blocked = -1; this.record(); }
      const asks = !evaluate ? [] : this.doubts.filter((d) => d.key && !d.sc.pos && !bare(d.key).type.startsWith('Flow') && !this.asked.has(bare(d.key)));
      if (!asks.length) return;
      this.blocked = paths.size;
      const got = evaluate!(asks.map((d) => ({ n: bare(d.key), at: d.at })), [...paths.values()]);
      let more = false;
      asks.forEach((d, k) => { this.asked.add(bare(d.key)); const s = got[k]; if (s !== null) { this.texts.set(bare(d.key), s); more = true; const it = this.itemAt.get(d.at); if (it) this.enqueue(it); } });
      if (!more) return;
      this.version++;
    }
  }
  private record(): void {
    this.objs.forget();
    this.record1();
  }
  private record1(): void {
    this.written = []; this.touched = []; this.doubts = [];
    const add = (path: string[], from: t.Node | null): void => {
      if (path.length === 1) this.touched.push({ name: path[0], from });
      if (path.length === 1 ? BUILTIN_NAMES.has(path[0]) : BUILTIN_ROOTS.has(path[0])) this.written.push({ path, from });
    };
    for (const x of this.names) if (BUILTIN_NAMES.has(x.name) && this.atTop(x.name, x.sc)) add([x.name], x.sc.from);
    /** 写 o[key]；k 已经算好的名字，null 是看不出来 */
    const touch = (o: any, key: any, k: string | null, sc: Scope, at: any, keeps = false, ksc = sc): void => {
      let known = false;
      const doubt = (what: string, node: any, s: Scope): void => { this.doubts.push({ what, key: node, sc: s, at }); };
      for (const p of this.vals(o, sc)) {
        if (isGlobal(p)) {
          known = true;
          if (k !== null) add([k], sc.from); else if (!keeps && (!key || this.couldBe(key, ksc, BUILTIN_NAMES))) doubt('window', key, ksc);
          continue;
        }
        if (p[0] === '?') {
          // window[看不出来].k = …
          const [id, ...rest] = p.slice(1).split('.'), star = this.stars[+id], deep = rest[0] === 'prototype';
          if (keeps || rest.length > 1 || (rest.length === 1 && !deep) || (k !== null && !(deep ? METHODS : STATICS).has(k) && !BUILTIN_NAMES.has(k))) continue;
          if (this.couldBe(star.n, star.sc, ROOTS_AND_GLOBALS)) doubt('window', star.n, star.sc);
          continue;
        }
        const segs = p.split('.');
        if (k !== null) add([...segs, k], sc.from); else if (!keeps && (segs.length === 1 || (segs.length === 2 && segs[1] === 'prototype')) && (!key || this.couldBe(key, ksc, segs.length === 1 ? STATICS : METHODS))) doubt(p, key, ksc);
      }
      // 不知道是谁的对象，名字正好是 eval、atob：当成写在全局对象上
      if (!known && k !== null && BUILTIN_NAMES.has(k) && !this.ordinary(o, sc)) add([k], sc.from);
    };
    for (const s of this.stores) touch(s.o, s.key, this.keyText(s.key, s.computed, s.sc), s.sc, s.at, s.keeps);

    /** 一个对象里有哪些属性（后来加上去的、合并进来的也算），都写到 o 上 */
    const spread = (o: any, from: any, sc: Scope, osc: Scope, at: any, seen = new Set<any>()): void => {
      const { list, partial } = this.objs.find(from, sc, true);
      if (partial) touch(o, null, null, osc, at);
      for (const a of list) {
        if (seen.has(a.n)) continue;
        seen.add(a.n);
        const { keys, from: more } = this.objs.keysIn(a);
        for (const q of keys) touch(o, q.key, this.keyText(q.key, q.computed, q.sc), osc, q.at && (q.computed || !/^Object/.test(q.at.type)) ? q.at : at, false, q.sc);
        for (const s of more) spread(o, s.n, s.sc, osc, at, seen);
      }
    };
    for (const c of this.calls) {
      if (c.n.type === 'NewExpression') continue;
      const v = this.unwrap(c), sc = c.sc, paths = this.vals(v.f, sc), args = v.args && bare(v.args[0])?.type === 'BooleanLiteral' ? v.args.slice(1) : v.args;
      const key = isMember(v.f) ? this.keyText(v.f.property, v.f.computed, sc) : v.f.type === 'Identifier' ? v.f.name : null;
      const byKey = paths.some((p) => BY_KEY.has(p)), byObject = paths.some((p) => BY_OBJECT.has(p));
      if (key === '__defineGetter__' || key === '__defineSetter__' || paths.some((p) => /\.__define[GS]etter__$/.test(p))) { if (args?.[0]) touch(v.self ?? { type: 'ThisExpression' }, args[0], this.textOf(args[0], sc), sc, c.n); else if (!args) touch(v.self, null, null, sc, c.n); continue; }
      if (key === 'bind') {
        // Object.defineProperty.bind(Object, window)
        const inner = this.vals(v.f.object, sc);
        if (args && args.length > 1 && inner.some((p) => BY_KEY.has(p) || BY_OBJECT.has(p))) touch(args[1], null, null, sc, c.n);
        continue;
      }
      if (!byKey && !byObject && this.fnsOf(v.f, sc).length) continue;
      const named = key !== null && !byKey && !byObject;
      const lists = args ? [args] : byKey || byObject || (named && (NAMED_KEY.has(key!) || NAMED_OBJECT.has(key!))) ? this.spreads(c, v) : [];
      const inside = (): string[] => { const out = this.vals(v.more, sc).slice(); this.held(v.more, sc, (p) => { out.push(p); }); return out; };
      if (byKey || (named && NAMED_KEY.has(key!) && (key !== 'set' || !args || args.length > 2))) {
        for (const l of lists) if (l[1]) touch(l[0], l[1], this.textOf(l[1], sc), sc, c.n);
        if (!args && !lists.length && inside().some(isGlobal)) this.doubts.push({ what: 'window', key: null, sc, at: c.n });
        continue;
      }
      if (byObject || (named && NAMED_OBJECT.has(key!))) {
        for (const l of lists) if (this.vals(l[0], sc).length) for (const a of l.slice(1)) spread(l[0], a, sc, sc, c.n);
        // Object.assign(window, ...看不出来的)
        if (!args) { const to = v.given ? null : c.n.arguments[0]; if (to && to.type !== 'SpreadElement' ? this.objs.find(v.more, sc, true).partial && this.vals(to, sc).length : !lists.length && inside().some(isGlobal)) this.doubts.push({ what: 'window', key: null, sc, at: c.n }); }
        continue;
      }
      // 不知道是什么函数，后面的参数正好是 "eval"：d(o, "eval", …)
      if (args && (key === null || v.given || v.f.type === 'Identifier') && !paths.some((p) => !isGlobal(p))) for (const a of args.slice(1)) { const s = this.textOf(a, sc); if (s !== null && BUILTIN_NAMES.has(s)) add([s], sc.from); }
    }
  }
  /** 看得出来是脚本自己造的对象、函数：lodash.escape = …、var o = {}; o.eval = … */
  private ordinary(n: any, sc: Scope, depth = 0): boolean {
    const x = bare(n);
    if (!x || depth > 6) return false;
    if (INSTANCE[x.type] || x.type === 'NewExpression') return true;
    if (x.type !== 'Identifier') return false;
    const l = this.resolve(x.name, sc).loc;
    return l.defs.length > 0 && !l.other && !l.vals.size && l.defs.every((d) => this.ordinary(d.n, d.sc, depth + 1));
  }
}

/** o[k] = o[k] || {}：已经有的不动 */
function keepsOld(n: any): boolean {
  let v = bare(n.right);
  while (v?.type === 'AssignmentExpression' && v.operator === '=') v = bare(v.right);
  return v?.type === 'LogicalExpression' && (v.operator === '||' || v.operator === '??') && t.isNodesEquivalent(bare(v.left), bare(n.left));
}

/** 脚本里任何地方声明了和内置功能同名的变量、函数、形参：给 eval 里面那一层用，那一层看不到外面的声明 */
export function shadowedIn(program: t.Node): string[][] {
  const out = new Set<string>(), add = (n: t.Node): void => { for (const k of Object.keys(t.getBindingIdentifiers(n))) if (BUILTIN_NAMES.has(k)) out.add(k); };
  walk(program, (n) => {
    if ((n.type === 'VariableDeclarator' || n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') && n.id) add(n.id);
    if (t.isFunction(n)) n.params.forEach((p) => add(p as t.Node));
    if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier') add(n.left);
  });
  return [...out].map((k) => [k]);
}
