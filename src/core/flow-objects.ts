/**
 * 一个表达式可能是哪几个写着的对象、它们的某个属性里放着什么；一段属性名只可能是哪几个。给 global-flow.ts 用。
 *
 * 2026-12-29 DeepSeek 第三次复核（R4-01～R4-11）：
 *   - 漏认：属性按名字合在一起算，所以 String 这种内置对象不让进属性（压缩过的代码里 .a 到处都是）。o = { B: String }; o.B.prototype.replace = …
 *     就看不到了。这里只在有内置对象被挡下的那个名字上，去看读的到底是哪个对象；
 *   - 误报：window[k] = … 里 k 是参数、循环变量、函数返回的，原来一律「看不出来」。这里把每一种来源都找出来，拼成一条正则，拼不成 eval 的就没有关系。
 * 每问一次只有固定的力气（fuel），用完了算「还有看不到的」（partial）。
 */
import { parseCode } from './parser.js';
import { type Call, type Caller, type Fn, type Invoke, type Loc, type Scope, type Src, type Store, type Target, METHODS, SAME, bare, escaped, isIndex, isMember, member } from './flow-parts.js';

/** mix：经内置功能拿出来的，放在第几个、叫什么都说不准了 */
export interface Obj extends Src { mix?: boolean }
interface Found { list: Obj[]; partial: boolean }
/** 别处往一个对象上写过的：o.k = v、合并进来的对象、push 的元素；vague：splice 这些，说不清 */
interface Written { stores: Store[]; from: Src[]; more: Src[]; vague: boolean }
/** 主流程里的东西 */
export interface Host {
  readonly fns: Map<any, Fn>;
  readonly fields: Map<string, Loc>;
  readonly made: Map<any, { fn: Fn; called: boolean }>;
  readonly callOf: Map<any, Call>;
  readonly calls: Call[];
  readonly stores: Store[];
  /** Object.defineProperty(o, k, { value }) 写成的 o[k] = value */
  readonly defined: Store[];
  /** 值里有内置对象的 o.k = v，按 k 分 */
  readonly lostStores: Map<string, Store[]>;
  /** Object.assign(to, from) */
  readonly merges: { to: Src; from: Src }[];
  readonly classes: Map<any, ClassPart[]>;
  /** 变量名、属性名在哪里被当成值用过（不是拿来调用） */
  readonly refs: Map<string, Scope[]>;
  readonly memberRefs: Set<string>;
  /** 有 o[看不出来](…) 这样的调用：说不清调用了谁 */
  blindCalls: boolean;
  locate(name: string, sc: Scope): { loc: Loc; global: boolean };
  resolve(name: string, sc: Scope): { loc: Loc; global: boolean };
  read(l: Loc): Loc;
  vals(n: any, sc: Scope): string[];
  keyText(n: any, computed: boolean, sc: Scope): string | null;
  textOf(n: any, sc: Scope): string | null;
  numeric(n: any, sc: Scope): boolean;
  inLiteral(x: any, sc: Scope): any;
  unwrap(c: Call): Invoke;
  fnsOf(n: any, sc: Scope): Target[];
}
/** 类里写的一个成员 */
export interface ClassPart { key: any; computed: boolean; src: Src; fixed: boolean }

export const ANY = '[^]*';
const NUMBER = '(?:-?[\\d.]+(?:e[-+]?\\d+)?|NaN|-?Infinity)';
/** 随便哪一个：o[?] */
const SOME = { type: 'Identifier', name: '' }, UNDEFINED = { type: 'Identifier', name: 'undefined' }, COUNT = { type: 'UnaryExpression', operator: '+', argument: SOME };
/** 自己没有属性的内置对象 */
const EMPTY = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Number', 'Boolean', 'Date', 'RegExp', 'Error', 'ArrayBuffer', 'Uint8Array', 'String', 'Array']);
/** 每个元素叫一次的：第一个参数是元素，第二个是下标，第三个是数组自己 */
const EACH = new Set(['forEach', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap']);
/** 写死的字符串上直接算得出来的 */
const FOLD = new Set(['slice', 'substring', 'substr', 'charAt', 'toLowerCase', 'toUpperCase', 'trim', 'concat', 'repeat', 'padStart', 'padEnd', 'replace']);
/** 往数组里加东西的；加了什么、放在哪里说不清的 */
const GROWS = new Set(['push', 'unshift']), SHUFFLES = new Set(['splice', 'fill', 'copyWithin']);
export const isFn = (n: any): boolean => /^(?:Function|ArrowFunction|Class|ObjectMethod$)/.test(n?.type ?? '');
const outerFn = (sc: Scope): Fn | null => { let f = sc.fn; while (f?.arrow && !f.member) f = f.up; return f; };

export class FlowObjects {
  /** 找的时候碰到了看不到的来源 */
  private partial = false;
  private fuel = 0;
  private active = false;
  /** 一轮算完了，在看结果：哪个对象上写过什么（index）、谁调用了谁这时才查得全 */
  private settled = false;
  private index: Map<any, Written> | null = null;
  private building = false;
  private readonly insts = new Map<any, any>();
  /** 数组里不是文字、数字的元素：几千个字符串的表不用每次都看一遍 */
  private readonly lively = new Map<any, any[]>();
  private live(x: any): any[] {
    if (x.elements.length < 20) return x.elements;
    let l = this.lively.get(x);
    if (!l) this.lively.set(x, l = x.elements.filter((e: any) => e && !/^(?:String|Numeric)Literal$/.test(e.type)) as any[]);
    return l;
  }
  private readonly busy = new Set<Loc>();
  private readonly through = new Map<any, Src[]>();
  /** 这一轮里问过的：算的时候问的、看结果的时候问的 */
  private readonly cache = [new Map<any, Found>(), new Map<any, Found>()];
  constructor(private readonly h: Host) {}

  /** 谁调用了谁、谁等于谁变了 */
  forget(): void { this.index = null; for (const c of this.cache) c.clear(); }
  /** 可能是哪几个写着的对象、数组、函数。settled：看结果的时候问的，这时 partial（还可能是看不到的）才算数 */
  find(n: any, sc: Scope, settled = false): Found {
    const cache = this.cache[settled ? 1 : 0];
    let r = this.active ? undefined : cache.get(n);
    if (!r) { r = this.ask(settled ? 200 : 60, () => this.objects(n, sc), settled); if (!this.active) cache.set(n, r); }
    return r;
  }
  /** o 的属性 k（null：随便哪个）里放着的 */
  values(o: any, k: string | null, sc: Scope): Src[] { return this.find(o, sc).list.flatMap((a) => this.ask(60, () => this.own(a, k)).list); }
  /** 只可能是哪几个名字：一段正则 */
  shapeOf(n: any, sc: Scope): string { return this.ask(400, () => [this.shape(n, sc, 0)], true).list[0]; }
  /** 一个对象自己有哪些属性；from：别的对象合并进来的 */
  keysIn(a: Obj): { keys: { key: any; computed: boolean; sc: Scope; at: any }[]; from: Src[] } { return this.ask(200, () => [this.keys(a)], true).list[0]; }
  /** 对象里放着的：读 o[看不出来] 用 */
  inside(a: Obj): Src[] {
    return this.ask(80, () => a.mix || a.n.within ? this.deep(a) : this.own(a, null)).list.slice(0, 500);
  }
  private ask<T>(fuel: number, f: () => T[], settled = false): { list: T[]; partial: boolean } {
    const was = this.partial, top = !this.active;
    if (top) { this.active = true; this.fuel = fuel; this.settled = settled; }
    this.partial = false;
    try { const list = f(); return { list, partial: this.partial }; } finally { this.partial = was; if (top) this.active = false; }
  }
  /** 问一件事，看它自己有没有看不到的来源 */
  private sure<T>(f: () => T): { got: T; sure: boolean } { const was = this.partial; this.partial = false; const got = f(), sure = !this.partial; this.partial = was; return { got, sure }; }

  // ---- 是哪几个对象 ----
  private objects(n: any, sc: Scope, seen: Set<any> = new Set()): Obj[] {
    const x = bare(n);
    if (!x || seen.has(x)) return [];
    if (--this.fuel < 0) { this.partial = true; return []; }
    seen.add(x);
    switch (x.type) {
      case 'FlowAt': return this.objects(x.n, x.sc, seen);
      case 'FlowLoc': return this.each(seen, x.loc.of ? this.sources(x.loc) : x.loc.defs);
      case 'FlowAny': return x.list.flatMap((y: any) => this.objects(y, sc, seen));
      case 'FlowInst': case 'ArrayExpression': case 'ObjectExpression': return [{ n: x, sc }];
      case 'Identifier': {
        if (x.name === 'undefined') return [];
        if (x.name === 'arguments') { const f = outerFn(sc); if (f) return this.lists(f, 0); }
        return [...this.each(seen, this.throughWith(x, sc)), ...this.each(seen, this.sources(this.h.resolve(x.name, sc).loc))];
      }
      case 'ThisExpression': {
        const f = outerFn(sc);
        this.partial = true;
        if (!f) return [];
        if (f.home) return this.objects(f.home.n, f.home.sc, seen);
        const out: Obj[] = f.node ? [{ n: this.inst(f.node, sc), sc }] : [];
        for (const c of this.callers(f)) { const v = this.h.unwrap(c.call); if (c.call.n.type !== 'NewExpression' && v.self && !c.bind) out.push(...this.objects(v.self, c.call.sc, seen)); }
        return out;
      }
      case 'AssignmentExpression': return x.operator === '=' ? this.objects(x.right, sc, seen) : x.operator.length === 3 && !/[*<>]/.test(x.operator) ? [...this.objects(x.left, sc, seen), ...this.objects(x.right, sc, seen)] : [];
      case 'LogicalExpression': return [...this.objects(x.left, sc, seen), ...this.objects(x.right, sc, seen)];
      case 'ConditionalExpression': return [...this.objects(x.consequent, sc, seen), ...this.objects(x.alternate, sc, seen)];
      case 'SequenceExpression': return this.objects(x.expressions[x.expressions.length - 1], sc, seen);
      case 'AwaitExpression': case 'YieldExpression': this.partial = true; return this.objects(x.argument, sc, seen);
      case 'MemberExpression': case 'OptionalMemberExpression': {
        const lit = this.h.inLiteral(x, sc);
        if (lit) return this.objects(lit, sc, seen);
        const k = this.h.keyText(x.property, x.computed, sc), { got, sure } = this.sure(() => this.prop(x.object, k, sc));
        if (!sure) this.partial = true;
        // 说不清是谁的属性：叫这个名字的都算
        const named = (!sure || !this.settled || this.building) && k !== null && !isIndex(k) ? (this.h.fields.get(k)?.defs ?? []).slice(0, 40) : [];
        return [...this.each(seen, got), ...this.each(seen, named)];
      }
      case 'CallExpression': case 'OptionalCallExpression': case 'NewExpression': return this.result(x, sc, seen);
      default:
        if (isFn(x)) return [{ n: x, sc }];
        // 数字、字符串、相加：不是对象
        if (!/Literal$|^(?:Unary|Binary|Update)Expression$|^FlowKeys$/.test(x.type)) this.partial = true;
        return [];
    }
  }
  private each(seen: Set<any>, l: Src[]): Obj[] { const out: Obj[] = []; for (const s of l) { if (s.n?.type === 'StringLiteral' || s.n?.type === 'NumericLiteral') continue; if (this.fuel < 0) { this.partial = true; break; } out.push(...this.objects(s.n, s.sc, seen)); } return out; }
  /** 一次调用返回的 */
  private result(x: any, sc: Scope, seen: Set<any>): Obj[] {
    const c = this.h.callOf.get(x), made = this.h.made.get(x);
    if (made?.called) return this.each(seen, made.fn.ret.defs);
    if (!c) { this.partial = true; return []; }
    const v = this.h.unwrap(c), key = isMember(v.f) ? this.h.keyText(v.f.property, v.f.computed, sc) : null;
    if (x.type === 'NewExpression') {
      const { got, sure } = this.sure(() => this.objects(v.f, sc).filter((o) => isFn(o.n)));
      if (got.length) { if (!sure) this.partial = true; return got.flatMap((o) => [{ n: this.inst(o.n, o.sc), sc: o.sc }, ...this.each(seen, this.h.fns.get(o.n)?.ret.defs ?? [])]); }
    }
    const synth = this.synth(c, v, key);
    if (synth) return this.objects(synth, sc, seen);
    if (key === 'bind') return this.objects(v.f.object, sc, seen);
    const targets = x.type === 'NewExpression' ? [] : this.h.fnsOf(v.f, sc), out = targets.flatMap((f) => {
      if (f.fn.node?.async || f.fn.node?.generator) this.partial = true;
      return [...this.each(seen, f.fn.ret.defs), ...[...f.fn.same].flatMap((i) => v.args?.[i - f.skip] ? this.objects(v.args[i - f.skip], sc, seen) : [])];
    });
    if (targets.length && !(key !== null && METHODS.has(key))) return out;
    // 不知道是什么函数：传进去的都可能在返回的东西里
    this.partial = true;
    if (v.args?.length && !c.bag) c.bag = { type: 'ArrayExpression', elements: v.args, loose: true, synth: true };
    if (c.bag) out.push({ n: c.bag, sc, mix: true });
    return [...out, ...[...(v.args ?? [v.more]), v.self].filter(Boolean).flatMap((y) => this.objects(y, sc, seen)).filter((o) => !isFn(o.n)).map((o) => ({ ...o, mix: true }))];
  }
  /** 内置功能返回的东西，写成一个对象 */
  private synth(c: Call, v: Invoke, key: string | null): any {
    if (c.synth) return c.synth;
    if (!v.args) return null;
    const first = v.args[0], some = member(first ?? UNDEFINED, SOME, true), make = (n: any): any => (c.synth = { ...n, synth: true });
    const array = (...elements: any[]): any => ({ type: 'ArrayExpression', elements, loose: true, synth: true }), object = (properties: any[], within: any[] = []): any => ({ type: 'ObjectExpression', properties, within });
    if (c.n.type === 'NewExpression' || (v.f.type === 'Identifier' && (v.f.name === 'Array' || v.f.name === 'RegExp' || v.f.name === 'Error'))) {
      if (v.f.type !== 'Identifier' || !EMPTY.has(v.f.name) || this.h.resolve(v.f.name, c.sc).loc.defs.length) return null;
      return make(v.f.name === 'Array' ? { ...array(...v.args) } : object([], v.args));
    }
    for (const p of this.h.vals(v.f, c.sc)) {
      if (SAME.has(p)) return make({ type: 'FlowAny', list: p === 'Object.assign' ? v.args : v.args.slice(0, 1) });
      switch (p) {
        case 'Object.keys': case 'Object.getOwnPropertyNames': case 'Reflect.ownKeys': return make(array({ type: 'FlowKeys', of: first }));
        case 'Object.values': return make(array(some));
        case 'Object.entries': return make(array({ type: 'ArrayExpression', elements: [{ type: 'FlowKeys', of: first }, some], synth: true }));
        case 'Object.create': return make(object(first ? [{ type: 'SpreadElement', argument: first }] : []));
        case 'Object.getOwnPropertyDescriptor': case 'Reflect.getOwnPropertyDescriptor':
          return first && v.args[1] ? make(object([{ type: 'ObjectProperty', key: { type: 'Identifier', name: 'value' }, value: member(first, v.args[1], true), computed: false }])) : null;
      }
    }
    if (key === 'parse' && first && this.h.vals(v.f.object, c.sc).includes('JSON')) {
      const s = this.h.textOf(first, c.sc);
      if (s !== null && s.length < 200_000 && /^\s*[[{]/.test(s)) try { JSON.parse(s); return make((parseCode('(' + s + ')') as any).program.body[0].expression); } catch { return null; }
    }
    return null;
  }
  /** new 出来的：同一个类的算同一个 */
  inst(node: any, sc: Scope): any { let i = this.insts.get(node); if (!i) this.insts.set(node, i = { type: 'FlowInst', node, sc }); return i; }
  /** with (o) 里面的 x 可能是 o.x */
  throughWith(x: any, sc: Scope): Src[] {
    if (!sc.withs.length || !x.name) return [];
    let l = this.through.get(x);
    if (!l) this.through.set(x, l = sc.withs.map((w) => ({ n: member(w.n, { type: 'Identifier', name: x.name }, false), sc: w.sc })));
    return l;
  }

  // ---- 变量、参数的来源 ----
  private sources(l: Loc): Src[] {
    if (l.of) return [...l.defs, ...this.given(l)];
    if (l.open || !l.defs.length) this.partial = true;
    return l.defs;
  }
  private callers(f: Fn): Caller[] {
    f.asked = true;
    // 一次调用也没有看到的：是别处在调用
    if (f.crowded || (this.settled && ((!f.callers && !(f.place && 'call' in f.place)) || !this.closed(f)))) this.partial = true;
    return f.callers ? [...f.callers.values()] : [];
  }
  /** 每次调用给这个参数传了什么 */
  private given(l: Loc): Src[] {
    const f = l.of!, i = f.params.indexOf(l), out: Src[] = [];
    if (i === f.rest) return this.lists(f, i);
    for (const c of this.callers(f)) {
      const v = this.h.unwrap(c.call), args = c.bind ? v.args?.slice(1) : v.args, j = i - c.skip, sc = c.call.sc;
      if (!args) { this.partial = true; if (v.more) out.push({ n: member(v.more, SOME, true), sc }); } else if (j >= 0) out.push({ n: args[j] ?? UNDEFINED, sc });
    }
    return f.place && 'call' in f.place ? [...out, ...this.fed(f, i, f.place.call)] : out;
  }
  /** 从第 from 个开始的参数，写成数组：rest 参数、arguments */
  private lists(f: Fn, from: number): Obj[] {
    const out: Obj[] = [];
    if (f.place && 'call' in f.place) this.partial = true;
    for (const c of this.callers(f)) {
      const v = this.h.unwrap(c.call), args = c.bind ? v.args?.slice(1) : v.args;
      if (!args || c.skip || c.bind) { this.partial = true; if (v.more) out.push(...this.objects(v.more, c.call.sc)); }
      if (!args) continue;
      const had = c.lists?.get(from), n = had && had.args === args ? had.n : { type: 'ArrayExpression', elements: args.slice(Math.max(0, from - c.skip)), synth: true, args };
      (c.lists ??= new Map()).set(from, n === had?.n ? had! : { args, n });
      out.push({ n, sc: c.call.sc });
    }
    return out;
  }
  /** 当成参数传给 forEach 这些的函数，它的第 i 个参数 */
  private fed(f: Fn, i: number, call: any): Src[] {
    const c = this.h.callOf.get(call)!, v = this.h.unwrap(c), sc = c.sc, key = isMember(v.f) ? this.h.keyText(v.f.property, v.f.computed, sc) : null;
    const item: Src = { n: member(v.self, SOME, true), sc }, count: Src = { n: COUNT, sc }, all: Src = { n: v.self, sc };
    if (key !== null && bare(v.args?.[0]) === f.node && !this.h.fnsOf(v.f, sc).length) {
      if (EACH.has(key) && i < 3) return [[item], [count], [all]][i];
      if (/^reduce(?:Right)?$/.test(key) && i < 4) return [[v.args![1] ? { n: v.args![1], sc } : item, ...f.ret.defs], [item], [count], [all]][i];
    }
    this.partial = true;
    return [];
  }
  /** 会在哪些地方调用它，都看得到吗 */
  private closed(f: Fn): boolean {
    const p = f.place, used = (name: string, sc: Scope): boolean => { const l = this.h.locate(name, sc).loc; return (this.h.refs.get(name) ?? []).some((s) => this.h.locate(name, s).loc === l); };
    if (!p || 'run' in p || 'call' in p) return !!p;
    return !this.h.blindCalls && ('name' in p ? !used(p.name, p.sc) : !this.h.memberRefs.has(p.key));
  }

  // ---- 对象的属性 ----
  private prop(o: any, k: string | null, sc: Scope): Src[] {
    const list = this.objects(o, sc);
    if (!list.length) this.partial = true;
    return list.flatMap((a) => this.own(a, k));
  }
  private own(a: Obj, k: string | null): Src[] {
    if (--this.fuel < 0) { this.partial = true; return []; }
    const x = a.n, out: Src[] = [], all = k === null || (!!a.mix && isIndex(k)), put = (n: any, sc = a.sc): void => { if (n) out.push({ n, sc }); };
    if (x.type === 'ArrayExpression') {
      const loose = all || (isIndex(k!) && (x.loose || x.elements.some((e: any) => e?.type === 'SpreadElement')));
      if (loose) for (const e of this.settled ? x.elements : this.live(x)) if (e?.type === 'SpreadElement') out.push(...this.prop(e.argument, null, a.sc)); else put(e);
      if (!loose && isIndex(k!)) put(x.elements[+k!]);
    } else if (x.type === 'ObjectExpression') {
      for (const p of x.properties) {
        if (p.type === 'SpreadElement') { for (const b of this.objects(p.argument, a.sc)) out.push(...this.own(b, k)); continue; }
        const pk = all ? null : this.h.keyText(p.key, p.computed, a.sc);
        if ((!all && pk !== null && pk !== k) || p.kind === 'set') continue;
        put(p.type !== 'ObjectMethod' ? p.value : p.kind === 'get' ? { type: 'FlowLoc', loc: this.h.fns.get(p)!.ret } : p);
      }
      if (all && x.within) out.push(...this.deep(a));
    } else {
      const cls = x.type === 'FlowInst' ? x.node : x, fixed = cls === x;
      for (const m of this.h.classes.get(cls) ?? []) { const mk = this.h.keyText(m.key, m.computed, m.src.sc); if (m.fixed === fixed && (all || mk === null || mk === k)) out.push(m.src); }
      if (cls.superClass) for (const s of this.objects(cls.superClass, x.sc ?? a.sc)) if (isFn(s.n)) out.push(...this.own({ n: fixed ? s.n : this.inst(s.n, s.sc), sc: s.sc }, k));
    }
    if (this.settled && !this.building) {
      const on = this.written(x);
      if (on.vague) this.partial = true;
      for (const s of on.stores) { const sk = this.h.keyText(s.key, s.computed, s.sc); if (all || sk === null || sk === k) { if (s.value) out.push(s.value); else this.partial = true; } }
      for (const s of on.from) out.push(...this.prop(s.n, k, s.sc));
      if (all || isIndex(k!)) out.push(...on.more);
    } else if (k !== null) {
      for (const s of (this.h.lostStores.get(k) ?? []).slice(0, 40)) if (s.value && this.objects(s.o, s.sc).some((b) => b.n === x)) out.push(s.value);
      for (const m of this.h.merges.slice(0, 40)) if (this.objects(m.to.n, m.to.sc).some((b) => b.n === x)) for (const b of this.objects(m.from.n, m.from.sc)) if (b.n !== x) out.push(...this.own(b, k));
    }
    return out;
  }
  /** 里面放着的东西，一层层都算：new Map([["k", v]]) 里的 v */
  private deep(a: Obj, depth = 0): Src[] {
    const l = a.n.within?.length ? a.n.within.map((n: any) => ({ n, sc: a.sc })) : this.own({ n: a.n, sc: a.sc }, null);
    return depth > 3 ? l : l.flatMap((s: Src) => [s, ...this.objects(s.n, s.sc).filter((o) => !isFn(o.n)).flatMap((o) => this.deep(o, depth + 1))]);
  }
  /** 别处往这个对象上写过什么。第一次问的时候把整份脚本的都查好 */
  private written(x: any): Written {
    const none: Written = { stores: [], from: [], more: [], vague: false };
    if (!this.index) {
      const index = this.index = new Map<any, Written>(), left = this.fuel, was = this.partial;
      const on = (o: any, sc: Scope, f: (r: Written) => void): void => { this.fuel = 60; for (const a of this.objects(o, sc)) { let r = index.get(a.n); if (!r) index.set(a.n, r = { stores: [], from: [], more: [], vague: false }); f(r); } };
      this.building = true;
      for (const s of [...this.h.stores, ...this.h.defined]) on(s.o, s.sc, (r) => { r.stores.push(s); });
      for (const m of this.h.merges) on(m.to.n, m.to.sc, (r) => { r.from.push(m.from); });
      for (const c of this.h.calls) {
        const f = bare(c.n.callee), k = isMember(f) ? this.h.keyText(f.property, f.computed, c.sc) : null;
        if (k === null || !(GROWS.has(k) || SHUFFLES.has(k))) continue;
        const v = this.h.unwrap(c);
        on(v.self, c.sc, (r) => { if (GROWS.has(k) && v.args) for (const n of v.args) r.more.push({ n, sc: c.sc }); else r.vague = true; });
      }
      this.building = false; this.fuel = left; this.partial = was;
    }
    return this.index.get(x) ?? none;
  }
  private keys(a: Obj): { keys: { key: any; computed: boolean; sc: Scope; at: any }[]; from: Src[] } {
    const x = a.n, keys: { key: any; computed: boolean; sc: Scope; at: any }[] = [], on = this.written(x), from: Src[] = [...on.from];
    if (x.type === 'ObjectExpression') for (const p of x.properties) if (p.type === 'SpreadElement') from.push({ n: p.argument, sc: a.sc }); else keys.push({ key: p.key, computed: p.computed, sc: a.sc, at: p });
    if (x.type === 'FlowInst') {
      for (const m of this.h.classes.get(x.node) ?? []) if (!m.fixed && !isFn(m.src.n)) keys.push({ key: m.key, computed: m.computed, sc: m.src.sc, at: null });
      if (x.node.superClass) for (const s of this.objects(x.node.superClass, x.sc)) if (isFn(s.n)) from.push({ n: this.inst(s.n, s.sc), sc: s.sc });
    }
    for (const s of on.stores) keys.push({ key: s.key, computed: s.computed, sc: s.sc, at: s.at });
    return { keys, from };
  }

  // ---- 只可能是哪几个名字 ----
  private any(l: Src[], depth: number): string {
    const out = new Set<string>();
    for (const s of l) { const p = this.shape(s.n, s.sc, depth + 1); if (p === ANY) return ANY; out.add(p); }
    return out.size === 1 ? [...out][0] : out.size ? '(?:' + [...out].join('|') + ')' : 'undefined';
  }
  private shape(n: any, sc: Scope, depth: number): string {
    const x = bare(n);
    if (!x || depth > 12 || --this.fuel < 0) return ANY;
    if (x.type === 'FlowAt') return this.shape(x.n, x.sc, depth);
    const known = this.h.textOf(x, sc), go = (y: any): string => this.shape(y, sc, depth + 1), any = (...l: any[]): string => this.any(l.map((y) => ({ n: y, sc })), depth);
    if (known !== null) return escaped(known);
    if (this.h.numeric(x, sc)) return NUMBER;
    switch (x.type) {
      case 'BinaryExpression': return x.operator === '+' ? go(x.left) + go(x.right) : '(?:true|false)';
      case 'TemplateLiteral': return x.quasis.map((q: any, i: number) => escaped(q.value.cooked ?? '') + (x.expressions[i] ? go(x.expressions[i]) : '')).join('');
      case 'LogicalExpression': return any(x.left, x.right);
      case 'ConditionalExpression': return any(x.consequent, x.alternate);
      case 'SequenceExpression': return go(x.expressions[x.expressions.length - 1]);
      case 'AssignmentExpression': return x.operator === '=' ? go(x.right) : ANY;
      case 'BooleanLiteral': return String(x.value);
      case 'NullLiteral': return 'null';
      case 'UnaryExpression': return x.operator === '!' ? '(?:true|false)' : x.operator === 'typeof' ? '(?:undefined|object|boolean|number|bigint|string|symbol|function)' : ANY;
      case 'FlowKeys': return this.names(x.of, sc);
      case 'Identifier': {
        if (x.name === 'undefined') return 'undefined';
        const l = this.h.resolve(x.name, sc).loc;
        if (this.busy.has(l) || sc.withs.length) return ANY;
        this.busy.add(l);
        try {
          const { got, sure } = this.sure(() => this.sources(l));
          if (!sure) return ANY;
          const p = this.any(got, depth);
          return !l.counted || p === ANY ? p : '(?:' + p + '|' + NUMBER + ')(?:' + (l.adds.length ? this.any(l.adds, depth) : '') + ')*';
        } finally { this.busy.delete(l); }
      }
      case 'MemberExpression': case 'OptionalMemberExpression': {
        const { got, sure } = this.sure(() => this.prop(x.object, this.h.keyText(x.property, x.computed, sc), sc));
        return sure ? this.any(got, depth) : ANY;
      }
      case 'CallExpression': case 'OptionalCallExpression': return this.returned(x, sc, depth);
      default: return ANY;
    }
  }
  /** 调用返回的文字 */
  private returned(x: any, sc: Scope, depth: number): string {
    const c = this.h.callOf.get(x), made = this.h.made.get(x);
    if (made?.called) return made.fn.ret.defs.length ? this.any(made.fn.ret.defs, depth) : ANY;
    if (!c) return ANY;
    const v = this.h.unwrap(c), key = isMember(v.f) ? this.h.keyText(v.f.property, v.f.computed, sc) : null;
    const { got, sure } = this.sure(() => this.objects(v.f, sc)), fns = got.map((o) => this.h.fns.get(o.n));
    if (sure && fns.length) return fns.some((f) => !f || f.node?.async || f.node?.generator) ? ANY : this.any([...fns.flatMap((f) => f!.ret.defs), { n: UNDEFINED, sc }], depth);
    // 脚本自己也有叫 slice、join 的：可能换掉了原来的
    if (!v.args || (key !== null && this.h.fields.get(key)?.defs.length)) return ANY;
    if (v.f.type === 'Identifier' && v.f.name === 'String' && v.args.length && !this.h.resolve('String', sc).loc.defs.length) return this.any([{ n: v.args[0], sc }], depth);
    if (key === null) return ANY;
    const base = this.h.textOf(v.self, sc);
    if (base !== null && FOLD.has(key)) {
      const args = v.args.map((a) => { const y = bare(a), s = this.h.textOf(y, sc); return y.type === 'NumericLiteral' ? y.value : s; });
      if (args.every((a) => a !== null)) try { const r = (base as any)[key](...args); if (typeof r === 'string' && r.length < 10_000) return escaped(r); } catch { return ANY; }
    }
    if (key === 'join') {
      const sep = v.args.length ? this.h.textOf(v.args[0], sc) : ',', { got: lists, sure: known } = this.sure(() => this.objects(v.self, sc));
      if (sep === null || !known || !lists.length || lists.some((a) => a.mix || a.n.type !== 'ArrayExpression' || a.n.loose || a.n.elements.some((e: any) => !e || e.type === 'SpreadElement') || this.changed(a.n))) return ANY;
      return '(?:' + lists.map((a) => a.n.elements.map((e: any) => this.shape(e, a.sc, depth + 1)).join(escaped(sep))).join('|') + ')';
    }
    return ANY;
  }
  private changed(x: any): boolean { const w = this.written(x); return w.vague || w.stores.length + w.more.length + w.from.length > 0; }
  /** 一个对象的属性名只可能是哪几个：for (k in o)、Object.keys(o) */
  private names(n: any, sc: Scope, depth = 0): string {
    const { got, sure } = this.sure(() => this.objects(n, sc)), out = new Set<string>();
    if (!sure || depth > 4) return ANY;
    for (const a of got) {
      const { keys, from } = this.keys(a);
      if (a.n.type === 'ArrayExpression') out.add('\\d+');
      for (const k of keys) { const s = this.h.keyText(k.key, k.computed, k.sc); out.add(s !== null ? escaped(s) : this.shape(k.key, k.sc, 1)); }
      for (const f of from) out.add(this.names(f.n, f.sc, depth + 1));
    }
    return out.has(ANY) ? ANY : out.size ? '(?:' + [...out].join('|') + ')' : 'undefined';
  }
}
