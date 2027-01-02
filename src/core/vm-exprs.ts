/**
 * 2027-01-01 JSVMP 升级第 4 步，后一半：一块块按先后排好的残余运算（vm-lift.ts 给的）→ 能读的语句，交给 vm-structure.ts 还原成 if / while / try。
 *
 * ── 保证 ──
 *   看得见的事（调用、写属性、写变量、读属性和它们的先后、抛出）次数和先后都不变。一个运算只有在不改变先后时才写进用它的那个式子里，
 *   不行的先存进临时变量。没有副作用又没人用的去掉；程序自己读属性没人用的留成一句（getter、null 会抛）。
 *
 * ── 做法 ──
 *   1. 整理：边上的赋值变成块里的赋值（每个值早就算好了，排着写和同时写一样；条件的边上有赋值的，中间加一块）。
 *   2. 反复做到没有变化：去掉没人读的赋值；两边只算一个值的分叉合成 c ? a : b、a && b、a || b；只有一个来路的块接起来；
 *      同一块里刚写进变量又读出来的，直接用那个值。
 *   3. 认更新：i++、o[k] += v（取和写是同一个 o、k）；o.k(…) 的 this 就是 o。
 *   4. 一个值用几次的：这时有个变量正好装着它就读那个变量（「哪个变量装着哪个值」跨块算），没有才用临时变量。
 *   5. 每块从头走：算出来、还没写出去的排成一队，队里的先后就是求值的先后；一个运算来取它要的值时，取走的和被越过的不冲突才行，
 *      冲突的先写成「临时变量 = …」。冲突看各自读写哪些变量、读写属性、会不会抛、是不是调用。
 *
 * 类型不清楚的加减乘除可能调用对象的 valueOf，不让它越过调用和写属性；两边都是基本类型的随便挪。
 */
import * as t from '@babel/types';
import { calc, Res, Var, type Finder, type Prim, type V } from './vm-machine.js';
import type { FlowBlock, FlowGraph, TryRegion } from './vm-structure.js';

export interface Move { to: Var; v: V }
/** 走这条边时同时做的赋值 */
export interface Edge { to: number; moves: Move[] }
export interface LBlock {
  id: number;
  /** 求值的先后；每个运算只在一块里 */
  ops: Res[];
  end: { k: 'goto'; to: Edge } | { k: 'if'; cond: V; yes: Edge; no: Edge } | { k: 'ret'; v: V } | { k: 'throw'; v: V };
  /** 这一块里抛出的去哪一块 */
  handler: number | null;
  /** 处理异常的块：进来时装着异常的变量 */
  exc: Var | null;
  /** if (a)、return a、边上的赋值这样没有自己的运算的，从字节码的哪里开始；它里面各条指令，先后排 */
  last?: number;
  cells?: number[];
}
export interface LFunc { entry: number; blocks: Map<number, LBlock> }
/** 值 → 写出来叫什么、从哪条指令起 */
export type Named = Map<Res, { name: string; from: number }>;
export interface ExprCtx {
  closure(r: Res): t.Expression;
  nameOf(v: Var): string;
  fresh(base: string): string;
  paramName(i: number): string;
  global(name: string): t.Expression;
  /** 脚本里有没有叫这个名字的局部变量：有的话，直接写名字可能是另一个东西，globalThis.X 就照原样写 */
  local?(name: string): boolean;
  /** 把对象变成「for in 走到的键」的清单；不给就在用的地方写一个立刻执行的函数 */
  keys?(o: t.Expression): t.Expression;
  /** 沿原型找有成员 k 的那一层（vm-machine.ts 的 Finder） */
  owner?(o: t.Expression, k: t.Expression, how: Finder): t.Expression;
}

/** 每句话最早的字节码位置 */
export const addressOf = new WeakMap<t.Node, number>();

// ── 内部的运算 ──

type Val = Prim | Op;
/** 一段只在条件成立时才算的：先做 ops，结果是 v */
interface Seq { ops: Op[]; v: Val; cov?: Var }
class Op {
  uses = 0;
  /** 在哪一块（或者哪段 Seq）里 */
  home: object | null = null;
  /** 每个操作数：这时哪个变量装着它 */
  cov: (Var | undefined)[] | null = null;
  temp: string | null = null;
  entry: Entry | null = null;
  /** cond、and、or：条件是 a[0] */
  yes: Seq | null = null;
  no: Seq | null = null;
  /** call：它的函数是这个 get 读的，this 就是那个对象；set：写的就是这个 get 读的那一处（o[k] op= v） */
  link: Op | null = null;
  /** get：被上面那样连着；bin、num：里面有被连着的 get */
  holds: Op | null = null;
  /** set 当式子用时的值：新的（++o[k]、o[k] += v）、旧的（o[k]++） */
  mode: 'none' | 'new' | 'old' = 'none';
  node: N | null = null;
  /** get：先存下来的 o 和 k，只给连着它的那个用（别的路上没有存过，不能记在 o、k 自己身上） */
  saved: N[] | null = null;
  constructor(readonly op: string, public a: Val[], public x: any, public pc: number, public num: boolean, readonly res: Res | null) {}
}
type End = { k: 'goto'; to: number } | { k: 'if'; cond: Val; yes: number; no: number; cov?: Var } | { k: 'ret'; v: Val; cov?: Var } | { k: 'throw'; v: Val; cov?: Var };
interface Blk { id: number; ops: Op[]; end: End; handler: number | null; exc: Var | null; last: number }

/** 随便挪、随便重复写 */
const FREE = new Set(['arg', 'this', 'arguments', 'arglen', 'builtin', 'globalThis']);
/** 没人用就去掉 */
const DROP = new Set([...FREE, 'bin', 'un', 'num', 'restargs', 'array', 'typed', 'object', 'regex', 'closure', 'keysin', 'getv', 'glob', 'typeofglob']);
const NO_VALUE = new Set(['setv', 'setglob', 'set']);
const COMPARE = new Set(['<', '>', '<=', '>=', '==', '===', '!=', '!==', 'instanceof', 'in']);
const ASSIGNABLE = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>']);
/** 结果一定是基本类型（不会再调用 valueOf） */
const PRIMITIVE = new Set(['bin', 'un', 'num', 'typeofglob', 'arglen', 'in', 'delete', 'upd']);
const ALLOCATES = new Set(['array', 'typed', 'object', 'regex', 'closure', 'keysin', 'restargs', 'builtin', 'globalThis', 'arguments']);

const COMPARES = new Set(['<', '>', '<=', '>=', '==', '!=', '===', '!==']);
const isOp = (v: Val | undefined): v is Op => v instanceof Op;
const outer = (v: Var): boolean => v.shared || !v.own;
/** c && true 当条件、或者再接 && 的时候就是 c */
const bare = (o: Op): Op => (o.op === 'and' && !!o.yes && !o.yes.ops.length && o.yes.v === true && isOp(o.a[0]) ? bare(o.a[0]) : o);
const isPrimVal = (v: Val): boolean => !isOp(v) || v.num || PRIMITIVE.has(v.op);
function isBool(v: Val): boolean {
  if (!isOp(v)) return typeof v === 'boolean';
  if (v.op === 'and' || v.op === 'or') return isBool(v.a[0]) && isBool((v.yes ?? v.no)!.v);
  if (v.op === 'cond') return isBool(v.yes!.v) && isBool(v.no!.v);
  return (v.op === 'bin' && COMPARE.has(v.x)) || (v.op === 'un' && v.x === '!') || v.op === 'in' || v.op === 'delete';
}
/** 一定已经是数字（或大整数）：再做一次 ToNumeric 还是它 */
function isNumeric(v: Val): boolean {
  if (!isOp(v)) return typeof v === 'number' || typeof v === 'bigint';
  return v.num || v.op === 'num' || v.op === 'upd' || v.op === 'arglen' || (v.op === 'un' && (v.x === '-' || v.x === '+' || v.x === '~')) || (v.op === 'bin' && !COMPARE.has(v.x) && (v.x !== '+' || (isNumeric(v.a[0]) && isNumeric(v.a[1]))));
}
const sameVal = (a: Val, b: Val): boolean => (isOp(a) || isOp(b) ? a === b : Object.is(a, b));
const seqs = (o: Op): Seq[] => (o.yes || o.no ? [o.yes, o.no].filter((s): s is Seq => s !== null) : []);
/** 一段运算，连里面的 Seq，照先后 */
function eachOp(ops: Op[], f: (o: Op, home: object) => void, home: object): void { for (const o of ops) { for (const s of seqs(o)) eachOp(s.ops, f, s); f(o, home); } }

// ── 副作用 ──

const HEAP_R = 1, HEAP_W = 2, GLOB_R = 4, GLOB_W = 8, CALL = 16, THROW = 32, WEAK = 64;
/** 看得见的事：调用、写东西 */
const ACTS = CALL | HEAP_W | GLOB_W;
interface Eff { bits: number; rv: Var[]; wv: Var[] }
const NONE: Eff = { bits: 0, rv: [], wv: [] };
const join = (a: Eff, b: Eff): Eff => (b === NONE || (!b.bits && !b.rv.length && !b.wv.length) ? a : a === NONE ? b : { bits: a.bits | b.bits, rv: b.rv.length ? [...new Set([...a.rv, ...b.rv])] : a.rv, wv: b.wv.length ? [...new Set([...a.wv, ...b.wv])] : a.wv });

/** 这个运算自己做的事（操作数已经算好） */
function effOf(o: Op): Eff {
  const bits = (b: number): Eff => ({ bits: b, rv: [], wv: [] });
  switch (o.op) {
    case 'getv': return { bits: 0, rv: [o.x], wv: [] };
    case 'setv': return { bits: 0, rv: [], wv: [o.x] };
    // 先转成数字：装着对象的会调用它的 valueOf
    case 'upd': return { bits: WEAK, rv: [o.x.v], wv: [o.x.v] };
    case 'glob': case 'typeofglob': return bits(GLOB_R);
    case 'setglob': return bits(GLOB_W);
    case 'get': { const r = o.a[0]; return bits(HEAP_R | (o.x === 'lit' || (isOp(r) ? ALLOCATES.has(r.op) : r !== null && r !== undefined) ? 0 : THROW)); }
    case 'in': return bits(HEAP_R | THROW);
    case 'set': case 'delete': return bits(HEAP_W | HEAP_R | THROW);
    case 'call': case 'new': case 'spread': case 'ownerof': return bits(CALL | THROW);
    case 'keysin': return bits(HEAP_R);
    case 'bin': return o.x === 'instanceof' ? bits(HEAP_R | WEAK) : o.x === '===' || o.x === '!==' || (isPrimVal(o.a[0]) && isPrimVal(o.a[1])) || ((o.x === '==' || o.x === '!=') && o.a.some((v) => v === null || v === undefined)) ? NONE : bits(WEAK);
    case 'un': return o.x === '!' || o.x === 'typeof' || isPrimVal(o.a[0]) ? NONE : bits(WEAK);
    case 'num': return isPrimVal(o.a[0]) ? NONE : bits(WEAK);
    default: return NONE;
  }
}

/** 先后不能换。caught：抛出以后还在这个函数里，写过的变量看得见 */
function clash(a: Eff, b: Eff, caught: boolean): boolean {
  const one = (x: Eff, y: Eff): boolean => {
    if (x.bits & CALL && y.bits) return true;
    if (x.bits & (HEAP_W | GLOB_W) && y.bits & (THROW | WEAK)) return true;
    if (x.bits & HEAP_W && y.bits & (HEAP_R | HEAP_W)) return true;
    if (x.bits & GLOB_W && y.bits & (GLOB_R | GLOB_W)) return true;
    for (const v of x.wv) {
      if (y.rv.includes(v) || y.wv.includes(v)) return true;
      if (y.bits & THROW && (caught || outer(v))) return true;
      if (y.bits & (CALL | WEAK) && outer(v)) return true;
    }
    if (y.bits & CALL) for (const v of x.rv) if (outer(v)) return true;
    return false;
  };
  return !!(a.bits & b.bits & THROW) || one(a, b) || one(b, a);
}

// ── 式子 ──

/** 式子的一个节点；k 大多就是运算名，另有 lit、tmp、var、seq、updm、bad */
interface N { k: string; kids: N[]; x: any; eff: Eff; depth: number; size: number; pc: number; op: Op | null }
/** pc：里面最先求值的那个运算在字节码的哪里（代码打乱过的，位置小的不一定先执行） */
function mk(k: string, kids: N[], x: any, own: Eff, op: Op | null): N {
  // 后面几段不一定求值的，只看第一段；它没有自己的运算（a && …），就是判断它的那条跳转
  let eff = own, depth = 0, size = 1, pc = -1;
  const maybe = k === 'cond' || k === 'and' || k === 'or';
  for (const [i, c] of kids.entries()) { eff = join(eff, c.eff); depth = Math.max(depth, c.depth); size += c.size; if (pc < 0 && (!maybe || i === 0)) pc = c.pc; }
  return { k, kids, x, eff, depth: depth + 1, size, pc: pc < 0 ? op?.pc ?? -1 : pc, op };
}
const lit = (v: Prim): N => mk('lit', [], v, NONE, null);

interface Entry { op: Op; node: N }
/** 一个操作数：直接能写的，或者队里的一项 */
type Spec = { n: N } | { e: Entry };
/** 更深、更大的式子拆开写 */
const MAX_DEPTH = 60, MAX_SIZE = 500;

/** 从头走一段运算，攒出语句 */
class Builder {
  readonly out: N[] = [];
  private queue: Entry[] = [];
  /** 只是试一试（能不能写成一个式子）：写出过语句就不行 */
  dirty = false;
  constructor(private readonly owner: Lowering, private readonly caught: boolean, private readonly dry: boolean) {}

  private resolve(v: Val, cov: Var | undefined): Spec {
    if (!isOp(v)) return { n: lit(v) };
    if (FREE.has(v.op)) return { n: mk(v.op, [], v.x, NONE, null) };
    if (v.temp !== null) return { n: mk('tmp', [], v.temp, NONE, null) };
    if (cov) return { n: mk('var', [], cov, { bits: 0, rv: [cov], wv: [] }, null) };
    if (v.entry && this.queue.includes(v.entry)) return { e: v.entry };
    // 试的时候：外面算好的值，当成一个名字
    if (this.dry) return { n: mk('tmp', [], '?', NONE, null) };
    throw new Error('用到的值没有算过：' + v.op);
  }

  /** 队里的一项先写成「临时变量 = …」；它前面和它冲突的先写 */
  private flush(e: Entry): void {
    const at = this.queue.indexOf(e);
    for (const d of this.queue.slice(0, at)) if (clash(d.node.eff, e.node.eff, this.caught)) this.flush(d);
    const g = e.op.link === null && e.op.holds ? e.op.holds : e.op;
    if (g.holds === g && g.node) this.steady(g);
    this.queue.splice(this.queue.indexOf(e), 1);
    e.op.entry = null;
    this.toTemp(e.op, e.node);
  }
  /** ...[a(), b]：到最后一个有看得见的事的为止，各项先存下来。别的展开（...g()）没法先存，照原样 */
  private unpack(e: Entry): void {
    const arr = e.node.kids[0], kids = [...arr.kids];
    let last = kids.length - 1;
    while (last >= 0 && !(kids[last].eff.bits & ACTS)) last--;
    if (arr.k !== 'array' || last < 0 || kids.slice(0, last + 1).some((c) => c.k === 'spread')) return;
    const at = this.queue.indexOf(e);
    this.queue.splice(at, 1);
    for (let i = 0; i <= last; i++) {
      const c = kids[i];
      if (c.k === 'lit' || c.k === 'tmp' || FREE.has(c.k)) continue;
      const name = this.dry ? '?' : this.owner.newTemp();
      this.emit(mk('settmp', [c], name, NONE, null));
      kids[i] = mk('tmp', [], name, NONE, null);
    }
    e.node = mk('spread', [mk('array', kids, arr.x, NONE, arr.op)], e.node.x, effOf(e.op), e.op);
    e.op.node = e.node;
    this.queue.push(e);
  }
  /** o.k 已经读了、后面还要再用到 o（和 k）：把 o、k 存下来 */
  private steady(g: Op): void {
    const n = g.node!;
    n.kids.forEach((c, i) => {
      if (c.k === 'lit' || c.k === 'tmp' || FREE.has(c.k)) return;
      this.dirty = true;
      const name = this.dry ? '?' : this.owner.newTemp();
      this.out.push(mk('settmp', [c], name, NONE, null));
      n.kids[i] = mk('tmp', [], name, NONE, null);
    });
    g.saved = [...n.kids];
    g.holds = null;
  }
  private toTemp(op: Op, n: N): void {
    this.dirty = true;
    op.temp = this.dry ? '?' : this.owner.newTemp();
    this.out.push(mk('settmp', [n], op.temp, NONE, null));
  }

  /** 取走操作数，按 JS 求值的先后 */
  private take(list: { v: Val; cov?: Var }[]): N[] {
    const specs = list.map((x) => this.resolve(x.v, x.cov));
    for (;;) {
      const taken = specs.filter((s): s is { e: Entry } => 'e' in s).map((s) => s.e), pos = new Map(this.queue.map((e, i) => [e, i] as const));
      let bad: Entry | null = null;
      for (let i = 0; i < taken.length && !bad; i++) {
        const c = taken[i], p = pos.get(c)!;
        for (let q = p + 1; q < this.queue.length && !bad; q++) { const r = this.queue[q]; if (!taken.includes(r) && clash(c.node.eff, r.node.eff, this.caught)) bad = c; }
        for (let j = i + 1; j < taken.length && !bad; j++) { const d = taken[j]; if (pos.get(d)! < p && clash(c.node.eff, d.node.eff, this.caught)) bad = d; }
      }
      // 直接读变量的那些是现在才读的：写在左边就提前了，右边取来的不能写过它
      for (let i = 0; i < specs.length && !bad; i++) { const a = specs[i]; if ('n' in a && a.n.eff !== NONE) for (let j = i + 1; j < specs.length && !bad; j++) { const b = specs[j]; if ('e' in b && clash(a.n.eff, b.e.node.eff, this.caught)) bad = b.e; } }
      if (!bad) break;
      const e = bad;
      this.flush(e);
      // 写它的时候可能连带写了别的
      specs.forEach((s, i) => { if ('e' in s && s.e.op.temp !== null) specs[i] = { n: mk('tmp', [], s.e.op.temp, NONE, null) }; });
    }
    return specs.map((s) => { if ('n' in s) return s.n; this.queue.splice(this.queue.indexOf(s.e), 1); s.e.op.entry = null; return s.e.node; });
  }

  private emit(n: N): void {
    this.dirty = true;
    for (const e of [...this.queue]) if (this.queue.includes(e) && clash(e.node.eff, n.eff, this.caught)) this.flush(e);
    this.out.push(n);
  }

  /** 有结果的：只用一次、就在这一段里的排队；否则存进临时变量 */
  private give(o: Op, n: N): void {
    const u = this.owner.plainUses(o);
    if (u.count === 1 && u.here && n.depth <= MAX_DEPTH && n.size <= MAX_SIZE) { o.node = n; o.entry = { op: o, node: n }; this.queue.push(o.entry); return; }
    for (const e of [...this.queue]) if (this.queue.includes(e) && clash(e.node.eff, n.eff, this.caught)) this.flush(e);
    if (o.holds === o) { o.node = n; this.steady(o); }
    this.toTemp(o, n);
  }

  private side(s: Seq): N {
    const b = new Builder(this.owner, this.caught, this.dry), v = b.seq(s);
    if (b.dirty) this.dirty = true;
    return b.out.length ? mk('seq', [...b.out, v], null, NONE, null) : v;
  }
  seq(s: Seq): N { for (const o of s.ops) this.step(o); return this.last(s.v, s.cov); }
  /** 最后要的那个值；队里剩下的先写掉 */
  last(v: Val, cov: Var | undefined): N {
    const [n] = this.take([{ v, cov }]);
    while (this.queue.length) this.flush(this.queue[0]);
    return n;
  }

  step(o: Op): void {
    if (FREE.has(o.op)) return;
    const arg = (i: number): { v: Val; cov?: Var } => ({ v: o.a[i], cov: o.cov?.[i] }), all = (from = 0): { v: Val; cov?: Var }[] => o.a.slice(from).map((_v, i) => arg(i + from));
    const u = this.owner.plainUses(o);
    if (!NO_VALUE.has(o.op) && u.count === 0 && this.owner.droppable(o)) return;
    // 试的时候：一个变量读几次，各处都写它的名字就行
    if (this.dry && o.op === 'getv' && u.count > 1) { o.temp = '?'; return; }
    switch (o.op) {
      case 'setv': { const [n] = this.take([arg(0)]); this.emit(mk('setv', [n], o.x, effOf(o), o)); return; }
      case 'setglob': { const [n] = this.take([arg(0)]); this.emit(mk('setglob', [n], o.x, effOf(o), o)); return; }
      case 'set': this.store(o); return;
      case 'cond': { const [c] = this.take([arg(0)]), y = this.side(o.yes!), z = this.side(o.no!); this.result(o, mk('cond', [c, y, z], null, NONE, o), u.count); return; }
      case 'and': case 'or': { const [c] = this.take([arg(0)]); this.result(o, mk(o.op, [c, this.side((o.yes ?? o.no)!)], null, NONE, o), u.count); return; }
      case 'call': {
        if (o.link) {
          const [f, ...args] = this.take([arg(0), ...all(2)]);
          if (f.k === 'get' && f.op === o.link) { o.link.holds = null; this.result(o, mk('method', [f, ...args], null, effOf(o), o), u.count); return; }
          // 函数先存下来了：this 也存下来了
          const self = o.link.saved ? o.link.saved[0] : this.take([arg(1)])[0];
          this.result(o, mk('call', [f, self, ...args], null, effOf(o), o), u.count);
          return;
        }
        // this 是 undefined 的不用写，也不用求
        // f.call(o, g())：f 不是函数的话，还没算 g() 就抛了，解释器是先算好参数再调用。参数里有看得见的事的，先算好
        const fn = o.a[0], sure = isOp(fn) && (fn.op === 'builtin' || fn.op === 'closure' || (fn.op === 'get' && fn.a[0] !== undefined && sameVal(fn.a[0], o.a[1])));
        if (!sure && o.a[1] !== undefined && o.a[1] !== null) for (const v of o.a.slice(1)) { const e = isOp(v) ? v.entry : null; if (e && this.queue.includes(e) && e.node.eff.bits & ACTS) { if (e.op.op === 'spread') this.unpack(e); else this.flush(e); } }
        const plain = o.a[1] === undefined, got = this.take(plain ? [arg(0), ...all(2)] : all());
        if (plain) got.splice(1, 0, lit(undefined));
        this.result(o, mk('call', got, null, effOf(o), o), u.count);
        return;
      }
      default: {
        const kids = this.take(all());
        this.result(o, mk(o.op, kids, o.x, effOf(o), o), u.count);
      }
    }
  }
  private result(o: Op, n: N, count: number): void { if (count === 0) this.emit(n); else this.give(o, n); }

  private store(o: Op): void {
    const arg = (i: number): { v: Val; cov?: Var } => ({ v: o.a[i], cov: o.cov?.[i] });
    const g = o.link, b = o.a[2];
    if (g && isOp(b) && b.entry && g.holds === g && this.queue.includes(b.entry)) {
      const [n] = this.take([arg(2)]), left = n.k === 'bin' ? n.kids[0] : null, inner = left && (left.k === 'num' || (left.k === 'un' && left.x === '+')) ? left.kids[0] : left;
      if (n.k === 'bin' && inner === g.node) {
        g.holds = null;
        const u = mk('updm', [g.node!.kids[0], g.node!.kids[1], n.kids[1]], { op: n.x, numeric: inner !== left || g.num, old: o.mode === 'old' }, effOf(o), o);
        if (o.mode === 'none') this.emit(u); else this.result(o, u, this.owner.plainUses(o).count);
        return;
      }
      // 读的那一下已经单独写出去了
      const at = g.saved ?? this.take([arg(0), arg(1)]);
      if (o.mode === 'new') { this.toTemp(o, n); this.emit(mk('set', [...at, mk('tmp', [], o.temp, NONE, null)], null, effOf(o), o)); return; }
      const [x, k] = at;
      this.emit(mk('set', [x, k, n], null, effOf(o), o));
      return;
    }
    const kids = g?.saved ? [...g.saved, ...this.take([arg(2)])] : this.take([arg(0), arg(1), arg(2)]);
    if (o.mode === 'new') { const v = kids[2]; if (v.k !== 'tmp') { this.toTemp(o, v); kids[2] = mk('tmp', [], o.temp, NONE, null); } else o.temp = v.x; }
    this.emit(mk('set', kids, null, effOf(o), o));
  }
}

// ── 整个函数 ──

interface Holds {
  /** 哪个变量装着 v */
  holder(now: Uint32Array, v: Val | undefined): Var | undefined;
  /** x 装着哪个值（but 除外） */
  value(now: Uint32Array, x: Var, but: Op): Op | undefined;
  has(now: Uint32Array, x: Var, r: Op): boolean;
}

class Lowering {
  private blocks = new Map<number, Blk>();
  private readonly temps: string[] = [];
  private readonly names = new Map<Var, string>();
  /** 只在边上写过的变量：前一半为了接上栈加的 */
  private readonly joins = new Set<Var>();
  private entry: number;

  constructor(private readonly f: LFunc, private readonly ctx: ExprCtx) { this.entry = f.entry; }

  newTemp(): string { const n = this.ctx.fresh('t'); this.temps.push(n); return n; }
  private nameOf(v: Var): string { let n = this.names.get(v); if (n === undefined) this.names.set(v, n = this.ctx.nameOf(v)); return n; }

  run(): { graph: FlowGraph; declare: string[]; named: Named; dropped: Set<Res> } {
    this.read();
    this.numbers();
    this.updates();
    // 同一个变量连着读几次的先认成一个值：下面看得出「刚读过它的属性」
    this.forward();
    for (let i = 0; i < 40; i++) {
      this.sweep();
      this.thread();
      // 先去掉没人读的，再合并：结果没人要的 c ? f() : g() 留成 if
      const changed = [this.constants(), this.deadStores(), this.fold(), this.chain(), this.forward(), this.copies(), this.literals(), this.numbers()];
      if (!changed.includes(true)) break;
    }
    this.sweep();
    this.early();
    this.count();
    for (const b of this.blocks.values()) this.links(b.ops, b);
    this.carriers();
    return { ...this.write(), named: this.namesOf(), dropped: this.dropped };
  }

  // ── 整理 ──

  private read(): void {
    const ops = new Map<Res, Op>(), written = new Set<Var>();
    for (const b of this.f.blocks.values()) for (const r of b.ops) ops.set(r, new Op(r.op, [], r.x, r.pc, r.num, r));
    const val = (v: V): Val => {
      if (!(v instanceof Res)) return v as Prim;
      let o = ops.get(v);
      if (!o) { if (!FREE.has(v.op)) throw new Error('运算不在任何一块里：' + v.op); ops.set(v, o = new Op(v.op, [], v.x, v.pc, v.num, v)); }
      return o;
    };
    this.first = ops;
    for (const [r, o] of ops) {
      o.a = r.a.map(val);
      if (r.op === 'object') { const p = r.x?.proto as V | undefined, has = r.x && 'proto' in r.x && p !== undefined; o.x = { keys: r.x?.keys ?? [], proto: has }; if (has) o.a.unshift(val(p!)); }
      if (r.op === 'setv') written.add(r.x);
    }
    const setv = (m: Move, pc: number): Op => new Op('setv', [val(m.v)], m.to, pc, false, null);
    for (const b of this.f.blocks.values()) {
      const list = b.ops.map((r) => ops.get(r)!), e = b.end, pc = b.last ?? b.ops[b.ops.length - 1]?.pc ?? -1;
      const edge = (x: Edge, at: number): number => {
        if (!x.moves.length) return x.to;
        // 条件的边上有赋值：中间加一块。字节码里没有哪条指令是它，位置写 -1
        this.blocks.set(b.id + at, { id: b.id + at, ops: x.moves.map((m) => setv(m, -1)), end: { k: 'goto', to: x.to }, handler: b.handler, exc: null, last: pc });
        return b.id + at;
      };
      const end: End = e.k === 'goto' ? { k: 'goto', to: e.to.to } : e.k === 'if' ? { k: 'if', cond: val(e.cond), yes: edge(e.yes, 0.25), no: edge(e.no, 0.5) } : { k: e.k, v: val(e.v) };
      if (e.k === 'goto') list.push(...e.to.moves.map((m) => setv(m, pc)));
      for (const x of e.k === 'goto' ? [e.to] : e.k === 'if' ? [e.yes, e.no] : []) for (const m of x.moves) this.joins.add(m.to);
      this.blocks.set(b.id, { id: b.id, ops: list, end, handler: b.handler, exc: b.exc, last: pc });
    }
    // 参数和装它的变量同名（见 paramVars）：不用写 a = a
    const first = this.blocks.get(this.entry)!;
    first.ops = first.ops.filter((o) => { const v = o.a[0]; return !(o.op === 'setv' && isOp(v) && v.op === 'arg' && this.nameOf(o.x) === this.ctx.paramName(v.x)); });
    for (const v of written) this.joins.delete(v);
    for (const b of this.blocks.values()) if (b.exc) this.joins.delete(b.exc);
    this.reach();
  }

  private succ(b: Blk): number[] { return b.end.k === 'goto' ? [b.end.to] : b.end.k === 'if' ? [b.end.yes, b.end.no] : []; }
  /** 空的块（只是跳到别处）不绕过去：if 的一边什么也不做的，才看得出是 x = x && … */
  private thread(): void {
    let changed = false;
    const real = (id: number): number => { const seen = new Set<number>(); for (let b = this.blocks.get(id)!; !b.ops.length && !b.exc && b.end.k === 'goto' && !seen.has(b.id) && b.end.to !== b.id; b = this.blocks.get(id)!) { seen.add(b.id); id = b.end.to; } return id; };
    for (const b of this.blocks.values()) {
      if (b.end.k === 'goto') { const to = real(b.end.to); if (to !== b.end.to) { b.end = { k: 'goto', to }; changed = true; } } else if (b.end.k === 'if') { const yes = real(b.end.yes), no = real(b.end.no); if (yes !== b.end.yes || no !== b.end.no) { b.end = { k: 'if', cond: b.end.cond, yes, no }; changed = true; } }
    }
    if (changed) this.reach();
  }
  /** 去掉走不到的块 */
  private reach(): void {
    const seen = new Set<number>(), stack = [this.entry];
    while (stack.length) { const id = stack.pop()!; if (seen.has(id)) continue; seen.add(id); const b = this.blocks.get(id); if (!b) throw new Error('没有块 ' + id); stack.push(...this.succ(b)); if (b.handler !== null) stack.push(b.handler); }
    for (const id of [...this.blocks.keys()]) if (!seen.has(id)) this.blocks.delete(id);
  }
  /** 逆后序：算一个值的块总在用它的块前面 */
  private ordered(): Blk[] {
    const seen = new Set<number>([this.entry]), out: Blk[] = [], next = (id: number): number[] => { const b = this.blocks.get(id)!; return [...this.succ(b), ...(b.handler === null ? [] : [b.handler])]; };
    const stack = [{ id: this.entry, to: next(this.entry), i: 0 }];
    while (stack.length) {
      const f = stack[stack.length - 1];
      if (f.i === f.to.length) { out.push(this.blocks.get(f.id)!); stack.pop(); continue; }
      const id = f.to[f.i++];
      if (!seen.has(id)) { seen.add(id); stack.push({ id, to: next(id), i: 0 }); }
    }
    return out.reverse();
  }
  /** 几条边进来；处理异常的块、入口另加一条 */
  private entries(): Map<number, number> {
    const n = new Map<number, number>([[this.entry, 1]]), add = (id: number): void => { n.set(id, (n.get(id) ?? 0) + 1); };
    for (const b of this.blocks.values()) { this.succ(b).forEach(add); if (b.handler !== null) { add(b.handler); add(b.handler); } }
    return n;
  }

  /** num(num(x)) 就是 num(x)；if (!c) 换一下两边 */
  private numbers(): boolean {
    const alias = new Map<Op, Val>();
    for (const b of this.blocks.values()) eachOp(b.ops, (o) => { if (o.op === 'num' && isNumeric(o.a[0])) alias.set(o, o.a[0]); else if ((o.op === 'and' || o.op === 'cond') && isOp(o.a[0])) o.a[0] = bare(o.a[0]); }, b);
    if (alias.size) this.rewrite(alias);
    for (const b of this.blocks.values()) {
      while (b.end.k === 'if' && isOp(b.end.cond) && b.end.cond.op === 'un' && b.end.cond.x === '!') b.end = { k: 'if', cond: b.end.cond.a[0], yes: b.end.no, no: b.end.yes };
      if (b.end.k === 'if' && isOp(b.end.cond) && bare(b.end.cond) !== b.end.cond) b.end = { ...b.end, cond: bare(b.end.cond) };
    }
    return alias.size > 0;
  }
  /**
   * 一定是哪边的判断当场定下来，走不到的那边去掉：
   *   - 两边都是写死的值（循环的第一圈单独走过一遍的，开头就是 if (0 < 64)）。加减乘除照原样写着；
   *   - 刚读过 x 的属性，再问 x != null：读得到就不是空的；
   *   - 先问有没有这个全局变量、没有就抛 ReferenceError，接着读它：直接写名字，没有的时候抛的就是这个错
   */
  private constants(): boolean {
    const alias = new Map<Op, Val>();
    for (const b of this.blocks.values()) {
      const read = new Set<Op>();
      for (const o of b.ops) {
        if (o.op === 'bin' && /^[!=]==?$/.test(o.x)) {
          const [x, y] = o.a, v = isOp(x) && (y === null || y === undefined) ? x : isOp(y) && (x === null || x === undefined) ? y : null;
          if (v && read.has(v)) { alias.set(o, o.x[0] === '!'); continue; }
        }
        if ((o.op === 'get' || o.op === 'set') && isOp(o.a[0])) read.add(o.a[0]);
      }
    }
    // 条件已经定了的 c ? a : b、c && a、c || b：只留走得到的那边
    const settle = (ops: Op[]): void => {
      for (let i = 0; i < ops.length; i++) {
        const o = ops[i], c = alias.has(o.a[0] as Op) ? alias.get(o.a[0] as Op) : o.a[0];
        for (const s of seqs(o)) settle(s.ops);
        if ((o.op !== 'cond' && o.op !== 'and' && o.op !== 'or') || isOp(c)) continue;
        const s = o.op === 'cond' ? (c ? o.yes : o.no) : o.op === 'and' ? (c ? o.yes : null) : c ? null : o.no;
        ops.splice(i, 1, ...(s?.ops ?? []));
        alias.set(o, s ? s.v : c as Val);
        i += (s?.ops.length ?? 0) - 1;
      }
    };
    const named = this.globals();
    for (const b of this.blocks.values()) eachOp(b.ops, (o) => {
      if (o.op === 'bin' && COMPARES.has(o.x) && !isOp(o.a[0]) && !isOp(o.a[1])) alias.set(o, calc(o.x, o.a[0], o.a[1]));
      else if (o.op === 'un' && o.x === '!' && !isOp(o.a[0])) alias.set(o, !o.a[0]);
    }, b);
    for (const b of this.blocks.values()) settle(b.ops);
    if (alias.size) this.rewrite(alias);
    let cut = false;
    for (const b of this.blocks.values()) if (b.end.k === 'if' && !isOp(b.end.cond)) { b.end = { k: 'goto', to: b.end.cond ? b.end.yes : b.end.no }; cut = true; }
    if (cut) this.reach();
    return alias.size > 0 || cut || named;
  }
  /** if (!("X" in globalThis)) throw new ReferenceError("X is not defined"); …globalThis.X… → …X… */
  private globals(): boolean {
    let changed = false;
    const gone = new Set<Op>();
    const entries = this.entries(), isGlobal = (v: Val): boolean => isOp(v) && (v.op === 'globalThis' || (v.op === 'glob' && v.x === 'globalThis'));
    const plain = (o: Op): boolean => FREE.has(o.op) || isGlobal(o) || (o.op === 'glob' && o.x === 'ReferenceError') || (o.op === 'getv' && !outer(o.x));
    for (const b of this.blocks.values()) {
      if (b.end.k !== 'if' || !isOp(b.end.cond)) continue;
      const not = b.end.cond.op === 'un' && b.end.cond.x === '!', c = not ? b.end.cond.a[0] : b.end.cond;
      if (!isOp(c) || c.op !== 'in' || typeof c.a[0] !== 'string' || !isGlobal(c.a[1])) continue;
      const name = c.a[0], [has, none] = not ? [b.end.no, b.end.yes] : [b.end.yes, b.end.no], bad = this.blocks.get(none)!, ok = this.blocks.get(has)!;
      // 没有的那边：只是抛出同样的错
      const e = bad.end.k === 'throw' ? bad.end.v : null;
      if (!isOp(e) || e.op !== 'new' || e.a[1] !== name + ' is not defined' || !isOp(e.a[0]) || e.a[0].x !== 'ReferenceError' || bad.ops.some((o) => o !== e && !plain(o)) || bad.handler !== b.handler) continue;
      // 有的那边：第一件事就是读它（前面没有别的动作），而且只从这里来
      if (has === none || entries.get(has) !== 1 || ok.handler !== b.handler || ok.exc || !/^[A-Za-z_$][\w$]*$/.test(name) || this.ctx.local?.(name)) continue;
      const first = ok.ops.find((o) => !plain(o));
      if (!first || !((first.op === 'get' && isGlobal(first.a[0]) && first.a[1] === name) || (first.op === 'glob' && first.x === name))) continue;
      if (first.op === 'get') Object.assign(first, { op: 'glob', a: [], x: name });
      // 问的那一步也不要了（答案只用在这里的）
      if (b.end.cond.uses === 1) { gone.add(b.end.cond); if (c.uses === 1) gone.add(c); }
      b.end = { k: 'goto', to: has };
      changed = true;
    }
    if (gone.size) for (const b of this.blocks.values()) b.ops = b.ops.filter((o) => !gone.has(o));
    if (changed) this.reach();
    return changed;
  }
  /** 读进来时各个值对应的运算；后来换成了什么 */
  private first = new Map<Res, Op>();
  private readonly became = new Map<Op, Val>();
  /** 没有人读、没有写出来的赋值：页面里变量那时装着它，翻出来的代码里还是以前的 */
  private readonly dropped = new Set<Res>();
  /** 把一些运算的结果换成别的值 */
  private rewrite(alias: Map<Op, Val>): void {
    for (const [o, v] of alias) this.became.set(o, v);
    const real = (v: Val): Val => { while (isOp(v) && alias.has(v)) v = alias.get(v)!; return v; };
    for (const b of this.blocks.values()) {
      eachOp(b.ops, (o) => { o.a = o.a.map(real); for (const q of seqs(o)) { q.v = real(q.v); q.ops = q.ops.filter((z) => !alias.has(z)); } }, b);
      b.ops = b.ops.filter((o) => !alias.has(o));
      if (b.end.k === 'if') b.end.cond = real(b.end.cond); else if (b.end.k !== 'goto') b.end.v = real(b.end.v);
    }
  }

  private endVal(e: End): Val | undefined { return e.k === 'if' ? e.cond : e.k === 'goto' ? undefined : e.v; }
  private count(): void {
    const use = (v: Val | undefined): void => { if (isOp(v)) v.uses++; };
    for (const b of this.blocks.values()) eachOp(b.ops, (o, home) => { o.uses = 0; o.home = home; }, b);
    for (const b of this.blocks.values()) {
      eachOp(b.ops, (o) => { o.a.forEach((v, i) => { if (!(o.link && (o.op === 'call' ? i === 1 : i < 2))) use(v); }); for (const s of seqs(o)) use(s.v); }, b);
      use(this.endVal(b.end));
    }
  }

  droppable(o: Op): boolean {
    if (o.op === 'get') return o.x === 'lit';
    if (o.op === 'array') return !o.a.some((v) => isOp(v) && v.op === 'spread');
    if (o.op === 'cond' || o.op === 'and' || o.op === 'or') return seqs(o).every((s) => s.ops.every((q) => this.droppable(q)));
    // f + ''、-o：操作数可能是对象的，会调用它的 toString / valueOf（有的脚本故意这样写），没人用也留着
    if (o.op === 'bin' || o.op === 'un' || o.op === 'num') return !(effOf(o).bits & WEAK);
    return DROP.has(o.op);
  }
  /** 去掉没人用的 */
  private sweep(): void {
    this.count();
    const clean = (ops: Op[]): void => {
      for (let i = ops.length - 1; i >= 0; i--) {
        const o = ops[i];
        if (!o.uses && !NO_VALUE.has(o.op) && this.droppable(o)) {
          ops.splice(i, 1);
          const release = (q: Op): void => { for (const v of q.a) if (isOp(v)) v.uses--; for (const s of seqs(q)) { if (isOp(s.v)) s.v.uses--; s.ops.forEach(release); } };
          release(o);
        } else for (const s of seqs(o)) clean(s.ops);
      }
    };
    // 用它的都在后面或者别的块里：多走几遍到没有变化
    for (let n = -1, left = this.size(); left !== n;) { n = left; for (const b of this.blocks.values()) clean(b.ops); left = this.size(); }
  }
  private size(): number { let n = 0; for (const b of this.blocks.values()) eachOp(b.ops, () => { n++; }, b); return n; }

  // ── 变量：没人读的赋值、刚写又读 ──

  private reads(o: Op, f: (v: Var) => void): void { if (o.op === 'getv') f(o.x); else if (o.op === 'upd') f(o.x.v); for (const s of seqs(o)) s.ops.forEach((q) => this.reads(q, f)); }
  /** 每块开头要用到哪些变量（只管不和别的函数共用的） */
  private live(): Map<number, Set<Var>> {
    const into = new Map<number, Set<Var>>([...this.blocks.keys()].map((id) => [id, new Set<Var>()] as const)), order = [...this.blocks.values()].sort((a, b) => b.id - a.id);
    for (let changed = true; changed;) {
      changed = false;
      for (const b of order) {
        const s = this.liveAfter(b, into), had = into.get(b.id)!;
        for (let i = b.ops.length - 1; i >= 0; i--) this.back(b.ops[i], s, b, into);
        if (b.exc) s.delete(b.exc);
        if (s.size !== had.size || [...s].some((v) => !had.has(v))) { into.set(b.id, s); changed = true; }
      }
    }
    return into;
  }
  private liveAfter(b: Blk, into: Map<number, Set<Var>>): Set<Var> { const s = new Set<Var>(); for (const id of this.succ(b)) for (const v of into.get(id)!) s.add(v); if (b.handler !== null) for (const v of into.get(b.handler)!) s.add(v); return s; }
  private back(o: Op, s: Set<Var>, b: Blk, into: Map<number, Set<Var>>): void {
    // 这一块里随时可能抛到 handler：那里要读的变量，赋值不算盖住
    if (o.op === 'setv' && !(b.handler !== null && into.get(b.handler)!.has(o.x))) s.delete(o.x);
    this.reads(o, (v) => { s.add(v); });
  }

  /** 去掉写了没人读的。程序自己的变量：值只再用一次的才去掉（去掉以后写进用它的式子里），用几次的留着当名字 */
  private deadStores(): boolean {
    const into = this.live();
    let changed = false;
    this.count();
    for (const b of this.blocks.values()) {
      const s = this.liveAfter(b, into);
      for (let i = b.ops.length - 1; i >= 0; i--) {
        const o = b.ops[i];
        if (o.op === 'setv' && o.x.own && !o.x.shared && !s.has(o.x) && !this.grows(b, o)) {
          const v = o.a[0];
          if (!isOp(v) || FREE.has(v.op) || this.joins.has(o.x) || v.uses === 1 || (v.uses === 2 && v.home === b && this.usedIn(b, v, o) && !this.calledAs(b, v)) || b.ops.some((q) => q !== o && q.op === 'setv' && q.a[0] === v && !this.joins.has(q.x))) { b.ops.splice(i, 1); if (o.res) this.dropped.add(o.res); if (isOp(v)) v.uses--; changed = true; continue; }
        }
        this.back(o, s, b, into);
      }
    }
    return changed;
  }
  /** out += a; out += b：一直往上加的，一句句留着，不合成一长串。起点得是进这一块之前的值（寄存器里临时算的不算） */
  private grows(b: Blk, o: Op): boolean {
    for (let v = o.a[0]; isOp(v) && v.op === 'bin' && v.x === '+';) {
      const l = v.a[0];
      if (!isOp(l)) return false;
      if (l.op === 'getv' && l.x === o.x) return true;
      if (!b.ops.some((q) => q.op === 'setv' && q.x === o.x && q.a[0] === l)) return false;
      v = l;
    }
    return false;
  }
  /** r = f(); o.z = r; x = r：x 早点写，r 就不用临时变量了。中间没有碰过 x、处理异常的块也不读它才行 */
  private early(): void {
    const into = [...this.blocks.values()].some((b) => b.handler !== null) ? this.live() : null;
    for (const b of this.blocks.values()) {
      // touched：每个变量在哪几处读过、写过，从前到后。往前挪了一句以后，只忘掉挪到的地方后面的，前面的还要记得
      const place = new Map<Op, number>(), touched = new Map<Var, number[]>();
      const touch = (v: Var, at: number): void => { const l = touched.get(v); if (!l) touched.set(v, [at]); else if (l[l.length - 1] !== at) l.push(at); };
      for (let l = 0; l < b.ops.length; l++) {
        const o = b.ops[l], r = o.a[0], i = o.op === 'setv' && isOp(r) && !FREE.has(r.op) ? place.get(r) : undefined;
        // 排在已经挨着它写的几个后面
        let to = (i ?? l) + 1;
        while (to < l && b.ops[to].op === 'setv' && b.ops[to].a[0] === r) to++;
        if (to < l && !outer(o.x) && (touched.get(o.x)?.at(-1) ?? -1) < to && !(b.handler !== null && into!.get(b.handler)!.has(o.x))) {
          b.ops.splice(l, 1);
          b.ops.splice(to, 0, o);
          // 位置变了，从那里重新记
          for (const [q, at] of place) if (at >= to) place.delete(q);
          for (const at of touched.values()) while (at.length && at[at.length - 1] >= to) at.pop();
          l = to - 1;
          continue;
        }
        place.set(o, l);
        if (o.op === 'setv') touch(o.x, l);
        this.reads(o, (v) => { touch(v, l); });
      }
    }
  }
  /** 存进变量、只调用一次的函数：留着名字。一大段函数写在 f(…, function (s) { … }(q)) 里没法看 */
  private calledAs(b: Blk, v: Op): boolean { return v.op === 'closure' && b.ops.some((o) => o.op === 'call' && o.a[0] === v); }
  /** v 在这一块里（不在条件里面）除了 but 还有人用 */
  private usedIn(b: Blk, v: Op, but: Op): boolean { return b.ops.some((o) => o !== but && o.a.includes(v)) || this.endVal(b.end) === v; }

  /** 同一块里：变量刚写的值、刚读的值，再读时直接用 */
  private forward(): boolean {
    const alias = new Map<Op, Val>(), times = new Map<Var, number>();
    for (const b of this.blocks.values()) eachOp(b.ops, (o) => { if (o.op === 'getv') times.set(o.x, (times.get(o.x) ?? 0) + 1); }, b);
    /** 长的字符串（字母表、密钥）读几次的，留在变量里，不每处抄一遍 */
    const long = (x: Var, v: Val | undefined): boolean => typeof v === 'string' && v.length > 24 && times.get(x)! > 1;
    let changed = false;
    const real = (v: Val): Val => { while (isOp(v) && alias.has(v)) v = alias.get(v)!; return v; };
    const walk = (ops: Op[], cur: Map<Var, Val>): void => {
      for (let i = 0; i < ops.length; i++) {
        const o = ops[i];
        o.a = o.a.map(real);
        for (const s of seqs(o)) { walk(s.ops, new Map(cur)); s.v = real(s.v); }
        if (o.op === 'getv') {
          const had = cur.get(o.x);
          if (cur.has(o.x) && had !== o && !long(o.x, had)) { alias.set(o, had!); ops.splice(i--, 1); changed = true; } else if (!cur.has(o.x)) cur.set(o.x, o);
        } else if (o.op === 'setv') {
          // 本来就装着这个值
          if (cur.has(o.x) && sameVal(cur.get(o.x)!, o.a[0])) { ops.splice(i--, 1); changed = true; } else cur.set(o.x, o.a[0]);
        } else if (o.op === 'upd') { if (o.x.old) cur.delete(o.x.v); else cur.set(o.x.v, o); }
        if (this.calls(o)) for (const v of [...cur.keys()]) if (outer(v)) cur.delete(v);
      }
    };
    for (const b of this.blocks.values()) walk(b.ops, new Map());
    for (const [o, v] of alias) this.became.set(o, v);
    if (alias.size) for (const b of this.blocks.values()) { eachOp(b.ops, (o) => { o.a = o.a.map(real); for (const s of seqs(o)) s.v = real(s.v); }, b); if (b.end.k === 'if') b.end.cond = real(b.end.cond); else if (b.end.k !== 'goto') b.end.v = real(b.end.v); }
    return changed;
  }
  private calls(o: Op): boolean { return o.op === 'call' || o.op === 'new' || o.op === 'spread' || seqs(o).some((s) => s.ops.some((q) => this.calls(q))); }

  /** s 给刚造出来的 o 加一个普通的属性：o.k = v；Object.defineProperty(o, k, { value: v, 另外三个都是 true }) 是一回事 */
  private adds(s: Op, o: Op): { k: Val; v: Val; done(): void } | null {
    if (s.op === 'set') return s.a[0] === o && !(o.op === 'object' && o.x.proto) ? { k: s.a[1], v: s.a[2], done: () => {} } : null;
    const f = s.a[0], d = s.a[4];
    if (s.op !== 'call' || s.uses || s.a.length !== 5 || s.a[2] !== o || !isOp(f) || !isOp(d) || d.op !== 'object' || d.x.proto || d.x.keys.length !== 4) return null;
    const from = f.op === 'get' && f.a[1] === 'defineProperty' && isOp(f.a[0]) && (f.a[0].op === 'builtin' || f.a[0].op === 'glob') ? f.a[0].x + '.defineProperty' : f.op === 'builtin' ? f.x : '';
    const of = (n: string): Val => { const i = (d.x.keys as string[]).indexOf(n); return i < 0 ? undefined : d.a[i]; };
    if (from !== 'Object.defineProperty' || of('writable') !== true || of('enumerable') !== true || of('configurable') !== true || !d.x.keys.includes('value')) return null;
    // 取 defineProperty 的那一步也不要了
    return { k: s.a[3], v: of('value'), done: () => { if (f.op === 'get' && f.uses === 1) f.x = 'lit'; } };
  }
  /** o = {}; o.a = 1; o.b = f()：还没有别人碰过 o，写成 { a: 1, b: f() }；数组挨着往后放的也一样 */
  private literals(): boolean {
    let changed = false;
    for (const b of this.blocks.values()) {
      for (let i = 0; i < b.ops.length; i++) {
        const o = b.ops[i];
        if ((o.op !== 'object' && o.op !== 'array') || o.a.some((v) => isOp(v) && v.op === 'spread')) continue;
        let at = i;
        for (let j = i + 1; j < b.ops.length; j++) {
          const s = b.ops[j], put = this.adds(s, o), k = put?.k, v = put?.v;
          // new Array(16) 再一格格填的：还是 undefined 的那一格
          const slot = put && v !== o && o.op === 'array' && (typeof k === 'number' || (typeof k === 'string' && /^\d+$/.test(k))) ? Number(k) : -1;
          if (slot >= 0 && slot < o.a.length && o.a[slot] === undefined && Number.isInteger(slot)) {
            o.a = o.a.map((x, q) => (q === slot ? v : x));
            put!.done();
            b.ops.splice(j--, 1);
            at = j;
            changed = true;
          } else if (put && v !== o && (o.op === 'array' ? k === o.a.length || k === String(o.a.length) : (typeof k === 'string' || typeof k === 'number') && String(k) !== '__proto__' && !(o.x.keys as string[]).some((q) => q.replace(/^[gs]et (?=.)/, '') === String(k)))) {
            if (o.op === 'object') o.x = { ...o.x, keys: [...o.x.keys, String(k)] };
            o.a = [...o.a, v];
            put.done();
            b.ops.splice(j--, 1);
            at = j;
            changed = true;
          } else if (s.a.includes(o) || seqs(s).some((q) => q.v === o || q.ops.some((z) => this.mentions(z, o)))) break;
        }
        if (at > i) { b.ops.splice(i, 1); b.ops.splice(at, 0, o); i--; }
      }
    }
    return changed;
  }
  private mentions(o: Op, x: Op): boolean { return o.a.includes(x) || seqs(o).some((s) => s.v === x || s.ops.some((q) => this.mentions(q, x))); }

  // ── 分叉合成式子、块接起来 ──

  private fold(): boolean {
    let any = false;
    for (let again = true; again;) {
      again = false;
      const entries = this.entries(), touched = new Set<number>();
      let live: Map<number, Set<Var>> | null = null;
      for (const a of [...this.blocks.values()].sort((x, y) => y.id - x.id)) {
        if (a.end.k !== 'if') continue;
        const { cond, yes, no } = a.end;
        // 这一遍里动过的留到下一遍：用了几次、几个来路都要重新数
        if (touched.has(a.id) || touched.has(yes) || touched.has(no)) { again = true; continue; }
        if (!isOp(cond) || yes === no) { a.end = { k: 'goto', to: yes === no || cond ? yes : no }; touched.add(a.id).add(yes).add(no); any = again = true; continue; }
        if (!this.diamond(a, cond, yes, no, entries, () => live ??= this.live())) continue;
        touched.add(a.id).add(yes).add(no);
        if (a.end.k as string === 'goto') touched.add((a.end as unknown as { to: number }).to);
        any = again = true;
      }
      if (again) { this.reach(); this.count(); }
    }
    return any;
  }

  private diamond(a: Blk, cond: Op, yes: number, no: number, entries: Map<number, number>, live: () => Map<number, Set<Var>>): boolean {
    /** 一边：只从 a 来、做完就走的块 */
    const side = (id: number): Blk | null => { const b = this.blocks.get(id)!; return entries.get(id) === 1 && b.handler === a.handler && !b.exc && b.end.k === 'goto' && b !== a ? b : null; };
    let y = side(yes), n = side(no);
    const ty = y && y.end.k === 'goto' ? y.end.to : null, tn = n && n.end.k === 'goto' ? n.end.to : null;
    // 一边直接过去：那边变量还是原来的值
    if (y && ty === no) n = null; else if (n && tn === yes) y = null; else if (!y || !n || ty !== tn) return false;
    const to = (y ? ty : tn)!;
    if (to === y?.id || to === n?.id || to === a.id) return false;
    // 各自的赋值挪到最后（值早就算好了；之后这一块里没有再读它，处理异常的块也不读），写的是同样的变量
    const caught = a.handler === null ? null : live().get(a.handler)!;
    const split = (b: Blk): { ops: Op[]; sets: Map<Var, Val> } | null => {
      const ops: Op[] = [], sets = new Map<Var, Val>();
      for (const o of b.ops) {
        if (o.op !== 'setv') {
          if (NO_VALUE.has(o.op) || o.op === 'upd') return null;
          let again = false;
          this.reads(o, (v) => { if (sets.has(v)) again = true; });
          if (again) return null;
          ops.push(o);
        } else if (outer(o.x) || sets.has(o.x) || caught?.has(o.x)) return null; else sets.set(o.x, o.a[0]);
      }
      return { ops, sets };
    };
    /** 直接过去的那边：另一边写的变量，在 a 里最后是什么值。程序自己的变量只认「值就是条件」的（x = x || y），别的留成 if */
    const keep = (o: { sets: Map<Var, Val> } | null): { ops: Op[]; sets: Map<Var, Val> } | null => {
      if (!o || o.sets.size !== 1) return null;
      const [v] = o.sets.keys();
      for (let i = a.ops.length - 1; i >= 0; i--) {
        const q = a.ops[i], w = q.op === 'setv' && q.x === v ? q.a[0] : q.op === 'getv' && q.x === v ? q : undefined;
        if (w !== undefined) return this.joins.has(v) || w === cond || (cond.op === 'un' && cond.x === '!' && cond.a[0] === w) ? { ops: [], sets: new Map([[v, w]]) } : null;
        if (q.op === 'upd' && q.x.v === v) return null;
      }
      return null;
    };
    const py = y ? split(y) : null, pn = n ? split(n) : null, p = y ? py : keep(pn), q = n ? pn : keep(py);
    if (!p || !q || p.sets.size !== q.sets.size || [...p.sets.keys()].some((v) => !q.sets.has(v))) return false;
    const differ = [...p.sets.keys()].filter((v) => !sameVal(p.sets.get(v)!, q.sets.get(v)!));
    if (!differ.length && !p.ops.length && !q.ops.length) {
      // 两边一样：不用分
      for (const [w, x] of p.sets) a.ops.push(new Op('setv', [x], w, -1, false, null));
      a.end = { k: 'goto', to };
      if (y) this.blocks.delete(y.id);
      if (n) this.blocks.delete(n.id);
      return true;
    }
    if (differ.length !== 1) return false;
    const v = differ[0], s1: Seq = { ops: p.ops, v: p.sets.get(v)! }, s2: Seq = { ops: q.ops, v: q.sets.get(v)! };
    if (!this.nice(s1, a) || !this.nice(s2, a)) return false;
    const value = this.choose(cond, s1, s2, a);
    a.ops.push(new Op('setv', [value], v, (y ?? n)!.ops[(y ?? n)!.ops.length - 1]?.pc ?? -1, false, null));
    for (const [w, x] of p.sets) if (w !== v) a.ops.push(new Op('setv', [x], w, -1, false, null));
    a.end = { k: 'goto', to };
    if (y) this.blocks.delete(y.id);
    if (n) this.blocks.delete(n.id);
    return true;
  }
  /** c ? a : b，能简单的写简单 */
  private choose(c: Op, yes: Seq, no: Seq, a: Blk): Val {
    const put = (o: Op): Op => { a.ops.push(o); return o; }, just = (s: Seq, v: Val): boolean => !s.ops.length && sameVal(s.v, v), at = a.last >= 0 ? a.last : c.pc;
    const make = (op: string, y: Seq | null, n: Seq | null): Op => { const o = new Op(op, [op === 'or' ? c : bare(c)], null, at, false, null); o.yes = y; o.no = n; return put(o); };
    if (just(no, c)) return make('and', yes, null);
    if (just(yes, c)) return make('or', null, no);
    while (c.op === 'un' && c.x === '!' && isOp(c.a[0])) { c = c.a[0]; [yes, no] = [no, yes]; }
    const bool = isBool(c);
    if (just(yes, true) && just(no, false)) return bool ? c : put(new Op('un', [put(new Op('un', [c], '!', c.pc, false, null))], '!', c.pc, false, null));
    if (just(yes, false) && just(no, true)) return put(new Op('un', [c], '!', c.pc, false, null));
    if (just(no, c) || (bool && just(no, false))) return make('and', yes, null);
    if (just(yes, c) || (bool && just(yes, true))) return make('or', null, no);
    return make('cond', yes, no);
  }
  /** 能写成一个式子：里面算的都只在里面用，也不用拆成几句 */
  private nice(s: Seq, a: Blk): boolean {
    const inside = new Map<Op, number>(), use = (v: Val): void => { if (isOp(v)) inside.set(v, (inside.get(v) ?? 0) + 1); };
    eachOp(s.ops, (o) => { o.a.forEach(use); for (const q of seqs(o)) use(q.v); }, s);
    use(s.v);
    for (const o of s.ops) if (!FREE.has(o.op) && (o.uses !== (inside.get(o) ?? 0) || (o.uses !== 1 && o.op !== 'getv'))) return false;
    for (const o of s.ops) { o.home = s; for (const q of seqs(o)) for (const z of q.ops) z.home = q; }
    const b = new Builder(this, a.handler !== null, true), n = b.seq(s);
    eachOp(s.ops, (o) => { o.entry = null; o.temp = null; o.node = null; }, s);
    return !b.dirty && n.size <= 120;
  }

  /** 只有一个来路的接到前一块后面 */
  private chain(): boolean {
    let changed = false;
    const entries = this.entries();
    for (const a of [...this.blocks.values()]) {
      if (!this.blocks.has(a.id)) continue;
      while (a.end.k === 'goto') {
        const b = this.blocks.get(a.end.to)!;
        if (b === a || b.id === this.entry || entries.get(b.id) !== 1 || b.handler !== a.handler || b.exc) break;
        a.ops.push(...b.ops);
        a.end = b.end; if (b.last >= 0) a.last = b.last;
        this.blocks.delete(b.id);
        changed = true;
      }
    }
    return changed;
  }

  // ── 更新、方法调用 ──

  /** x++、++x 当值用的（当一句话用的，写的时候再认）。在「刚写又读」之前做：那时取、算、写还连着 */
  private updates(): void {
    this.count();
    const alias = new Map<Op, Val>(), gone = new Set<Op>();
    for (const b of this.blocks.values()) {
      const place = new Map<Op, number>(b.ops.map((o, i) => [o, i] as const));
      for (let l = 0; l < b.ops.length; l++) {
        const s = b.ops[l], sum = s.op === 'setv' ? s.a[0] : null;
        if (!isOp(sum) || sum.op !== 'bin' || (sum.x !== '+' && sum.x !== '-') || sum.a[1] !== 1) continue;
        const m = sum.a[0];
        if (!isOp(m)) continue;
        const g = (m.op === 'num' || (m.op === 'un' && m.x === '+')) && isOp(m.a[0]) ? m.a[0] : m;
        if (g.op !== 'getv' || g.x !== s.x || (m === g && !g.num) || (m !== g && g.uses !== 1)) continue;
        const i = place.get(g), x = s.x as Var;
        if (i === undefined || !place.has(m) || !place.has(sum) || gone.has(g) || gone.has(m) || gone.has(sum)) continue;
        // 中间没有别的写它，也没有调用、写属性（转成数字的那一下要挪到写的地方）
        if (b.ops.slice(i + 1, l).some((o) => (o.op === 'setv' && o.x === x) || (o.op === 'upd' && o.x.v === x) || o.op === 'set' || o.op === 'delete' || this.calls(o))) continue;
        const old = m.uses > 1;
        if (old ? sum.uses !== 1 : sum.uses !== 2) continue;
        // 新的值在别的块里用：写成 x++ 一句，那边读 x 就行
        if (!old && !b.ops.slice(l + 1).some((o) => o.a.includes(sum)) && this.endVal(b.end) !== sum) continue;
        const keep = old ? m : sum;
        // 结果要在写完以后才用
        if (b.ops.slice(i, l).some((o) => o !== m && o !== sum && o.a.includes(keep))) continue;
        const u = new Op('upd', [], { v: x, dir: sum.x === '+' ? '++' : '--', old }, g.pc, true, null);
        b.ops[l] = u;
        alias.set(keep, u);
        for (const o of [g, m, sum]) gone.add(o);
      }
    }
    if (!gone.size) return;
    this.rewrite(alias);
    for (const b of this.blocks.values()) b.ops = b.ops.filter((o) => !gone.has(o));
  }
  private replace(from: Op, to: Op, but: Op): void {
    const r = (v: Val): Val => (v === from ? to : v);
    for (const b of this.blocks.values()) {
      eachOp(b.ops, (o) => { if (o === but) return; o.a = o.a.map(r); for (const s of seqs(o)) s.v = r(s.v); }, b);
      if (b.end.k === 'if') b.end.cond = r(b.end.cond); else if (b.end.k !== 'goto') b.end.v = r(b.end.v);
    }
  }

  /** 连起来以后，this、o、k 不再另外求值：用的次数减掉。先数过一遍再来 */
  private links(ops: Op[], home: object): void {
    for (const o of ops) for (const s of seqs(o)) this.links(s.ops, s);
    const less = (v: Val): void => { if (isOp(v)) v.uses--; };
    for (let l = 0; l < ops.length; l++) {
      const o = ops[l];
      if (o.op === 'call') {
        const f = o.a[0];
        if (isOp(f) && f.op === 'get' && f.uses === 1 && f.home === home && f.a[0] !== undefined && sameVal(f.a[0], o.a[1])) { o.link = f; f.holds = f; less(o.a[1]); }
      } else if (o.op === 'set') {
        const b = o.a[2];
        if (!isOp(b) || b.op !== 'bin' || !ASSIGNABLE.has(b.x) || b.home !== home) continue;
        const m = b.a[0];
        if (!isOp(m)) continue;
        const wrapped = (m.op === 'num' || (m.op === 'un' && m.x === '+')) && isOp(m.a[0]), g = wrapped ? m.a[0] as Op : m;
        if (g.op !== 'get' || (g.uses !== 1 && g !== m) || !sameVal(g.a[0], o.a[0]) || !sameVal(g.a[1], o.a[1]) || g.home !== home || m.home !== home) continue;
        const step = (b.x === '+' || b.x === '-') && b.a[1] === 1;
        // +o[k] + v 不是 ++ 的：不能写成 o[k] += v
        if (wrapped && !step) continue;
        const i = ops.indexOf(g), later = (v: Op): boolean => !ops.slice(i, l).some((q) => q !== b && q !== m && q.a.includes(v));
        if (m.uses > 1) {
          // 旧的值还要用：o[k]++。取、加、写连着才行
          if (!step || !(wrapped || g.num) || b.uses !== 1 || !later(m) || ops.slice(i + 1, l).some((q) => q !== m && q !== b && !FREE.has(q.op))) continue;
          o.uses = m.uses - 1;
          m.uses = 1;
          this.replace(m, o, b);
          o.mode = 'old';
        } else if (b.uses > 1) {
          if (!later(b)) continue;
          o.uses = b.uses - 1;
          b.uses = 1;
          this.replace(b, o, o);
          o.mode = 'new';
        }
        o.link = g;
        g.holds = g;
        b.holds = g;
        m.holds = g;
        less(o.a[0]);
        less(o.a[1]);
      }
    }
  }

  // ── 哪个变量装着哪个值 ──

  /** 这个值除了「读变量就行」的，还用几次；here：都在算它的那一段里 */
  plainUses(o: Op): { count: number; here: boolean; covered: boolean } { return this.need.get(o) ?? { count: o.uses, here: true, covered: false }; }
  private need = new Map<Op, { count: number; here: boolean; covered: boolean }>();

  /**
   * 「变量 x 现在装着值 r」，跨块算：写进去、读出来时成立；x 再写、r 重新算、（外面也用得到的）有调用时不再成立；几条路汇合时都成立才算。
   * want：只管这些值。visit：每个运算做之前看一眼；at：每块结尾看一眼
   */
  private facts(want: (r: Op) => boolean, visit: (o: Op, now: Uint32Array, holds: Holds) => void, at: (b: Blk, now: Uint32Array, holds: Holds) => void, seqAt: (q: Seq, now: Uint32Array, holds: Holds) => void): void {
    const pairs: { x: Var; r: Op }[] = [], byVar = new Map<Var, number[]>(), byOp = new Map<Op, number[]>(), index = new Map<Var, Map<Op, number>>();
    const pair = (x: Var, r: Op): void => { let m = index.get(x); if (!m) index.set(x, m = new Map()); if (m.has(r)) return; const i = pairs.push({ x, r }) - 1; m.set(r, i); (byVar.get(x) ?? byVar.set(x, []).get(x)!).push(i); (byOp.get(r) ?? byOp.set(r, []).get(r)!).push(i); };
    for (const b of this.blocks.values()) eachOp(b.ops, (o) => {
      if (o.op === 'getv' && want(o)) pair(o.x, o);
      if (o.op === 'setv' && isOp(o.a[0]) && !FREE.has(o.a[0].op) && want(o.a[0])) pair(o.x, o.a[0]);
      if (o.op === 'upd' && !o.x.old && want(o)) pair(o.x.v, o);
    }, b);
    const words = (pairs.length + 31) >> 5, loose: number[] = [];
    pairs.forEach((p, i) => { if (outer(p.x)) loose.push(i); });
    const on = (s: Uint32Array, i: number): boolean => (s[i >> 5] & (1 << (i & 31))) !== 0;
    const clear = (s: Uint32Array, l: number[] | undefined): void => { if (l) for (const i of l) s[i >> 5] &= ~(1 << (i & 31)); };
    const add = (s: Uint32Array, x: Var, r: Op): void => { const i = index.get(x)?.get(r); if (i !== undefined) s[i >> 5] |= 1 << (i & 31); };
    const holds: Holds = {
      holder: (s, v) => { if (isOp(v)) for (const i of byOp.get(v) ?? []) if (on(s, i)) return pairs[i].x; return undefined; },
      value: (s, x, but) => { for (const i of byVar.get(x) ?? []) if (on(s, i) && pairs[i].r !== but) return pairs[i].r; return undefined; },
      has: (s, x, r) => { const i = index.get(x)?.get(r); return i !== undefined && on(s, i); },
    };
    /** 做完一个运算以后 */
    const pass = (s: Uint32Array, o: Op, mark: boolean): void => {
      if (mark) visit(o, s, holds);
      for (const q of seqs(o)) { const c = s.slice(); for (const z of q.ops) pass(c, z, mark); if (mark) seqAt(q, c, holds); }
      if (this.calls(o)) clear(s, loose);
      clear(s, byOp.get(o));
      for (const q of seqs(o)) eachOp(q.ops, (z) => { clear(s, byOp.get(z)); if (z.op === 'setv') clear(s, byVar.get(z.x)); if (z.op === 'upd') clear(s, byVar.get(z.x.v)); }, q);
      if (o.op === 'getv') add(s, o.x, o);
      else if (o.op === 'setv') { clear(s, byVar.get(o.x)); if (isOp(o.a[0])) add(s, o.x, o.a[0]); } else if (o.op === 'upd') { clear(s, byVar.get(o.x.v)); if (!o.x.old) add(s, o.x.v, o); }
    };
    const into = new Map<number, Uint32Array | null>([...this.blocks.keys()].map((id) => [id, null] as const)), order = this.ordered();
    into.set(this.entry, new Uint32Array(words));
    for (const b of order) if (b.handler !== null) into.set(b.handler, new Uint32Array(words));
    for (let changed = pairs.length > 0; changed;) {
      changed = false;
      for (const b of order) {
        const start = into.get(b.id);
        if (!start) continue;
        const s = start.slice();
        for (const o of b.ops) pass(s, o, false);
        for (const id of this.succ(b)) {
          const had = into.get(id);
          if (!had) { into.set(id, s.slice()); changed = true; continue; }
          for (let i = 0; i < words; i++) { const x = (had[i] & s[i]) >>> 0; if (x !== had[i]) { had[i] = x; changed = true; } }
        }
      }
    }
    for (const b of order) { const s = (into.get(b.id) ?? new Uint32Array(words)).slice(); for (const o of b.ops) pass(s, o, true); at(b, s, holds); }
  }

  /** 跨块：读一个变量，它装着哪个值已经知道的，直接用那个值；本来就装着这个值的，不用再写 */
  private copies(): boolean {
    const alias = new Map<Op, Val>(), gone = new Set<Op>();
    this.facts(() => true, (o, s, h) => {
      if (o.op === 'getv') { const r = h.value(s, o.x, o); if (r) alias.set(o, r); } else if (o.op === 'setv' && isOp(o.a[0]) && h.has(s, o.x, o.a[0])) gone.add(o);
    }, () => undefined, () => undefined);
    if (gone.size) for (const b of this.blocks.values()) b.ops = b.ops.filter((o) => !gone.has(o));
    if (alias.size) this.rewrite(alias);
    return alias.size + gone.size > 0;
  }

  private carriers(): void {
    const sites = new Map<Op, number>(), far = new Set<Op>();
    const note = (v: Val | undefined, home: object): void => { if (isOp(v) && !FREE.has(v.op)) { sites.set(v, (sites.get(v) ?? 0) + 1); if (v.home !== home) far.add(v); } };
    for (const b of this.blocks.values()) {
      eachOp(b.ops, (o, home) => { o.a.forEach((v, i) => { if (!(o.link && (o.op === 'call' ? i === 1 : i < 2))) note(v, home); }); for (const s of seqs(o)) note(s.v, s); }, b);
      note(this.endVal(b.end), b);
    }
    // 只管用几次的、在别处用的
    this.facts((r) => far.has(r) || (sites.get(r) ?? 0) > 1, (o, s, h) => { o.cov = o.a.map((v) => h.holder(s, v)); }, (b, s, h) => { if (b.end.k !== 'goto') b.end.cov = h.holder(s, this.endVal(b.end)); }, (q, s, h) => { q.cov = h.holder(s, q.v); });
    // ++x 的新值：同一块里第一个用它的直接写 ++x，别处读 x
    for (const b of this.blocks.values()) b.ops.forEach((u, i) => {
      if (u.op !== 'upd' || u.x.old) return;
      for (const o of b.ops.slice(i + 1)) { const k = o.a.indexOf(u); if (k >= 0) { if (o.cov) o.cov[k] = undefined; return; } if (this.mentions(o, u)) return; }
      if (b.end.k !== 'goto' && this.endVal(b.end) === u) b.end.cov = undefined;
    });
    // 还要自己写的次数
    const left = new Map<Op, { count: number; here: boolean; covered: boolean }>();
    const tally = (v: Val | undefined, cov: Var | undefined, home: object): void => { if (!isOp(v) || FREE.has(v.op)) return; let n = left.get(v); if (!n) left.set(v, n = { count: 0, here: true, covered: false }); if (cov) { n.covered = true; return; } n.count++; if (v.home !== home) n.here = false; };
    for (const b of this.blocks.values()) {
      eachOp(b.ops, (o, home) => { o.a.forEach((v, i) => { if (!(o.link && (o.op === 'call' ? i === 1 : i < 2))) tally(v, o.cov?.[i], home); }); for (const s of seqs(o)) tally(s.v, s.cov, s); }, b);
      if (b.end.k !== 'goto') tally(this.endVal(b.end), b.end.cov, b);
    }
    this.need = left;
  }

  // ── 写出来 ──

  private write(): { graph: FlowGraph; declare: string[] } {
    const blocks = new Map<number, FlowBlock>(), params = new Map<number, string | null>(), wrote = new Set<Var>();
    for (const b of this.blocks.values()) eachOp(b.ops, (o) => { if (o.op === 'setv') wrote.add(o.x); else if (o.op === 'upd') wrote.add(o.x.v); }, b);
    for (const b of this.blocks.values()) for (const v of this.varsOf(b)) this.nameOf(v);
    for (const b of this.ordered()) {
      const w = new Builder(this, b.handler !== null, false);
      for (const o of b.ops) w.step(o);
      let end: FlowBlock['end'];
      const tail: t.Statement[] = [];
      if (b.end.k === 'goto') { w.last(undefined, undefined); end = { kind: 'goto', to: b.end.to }; } else {
        const n = w.last(this.endVal(b.end)!, b.end.cov), e = this.gen(n), pc = n.pc >= 0 ? n.pc : b.last;
        if (b.end.k === 'if') { end = { kind: 'if', test: e, then: b.end.yes, else: b.end.no }; if (pc >= 0) addressOf.set(e, pc); }
        else { const s = b.end.k === 'ret' ? (n.k === 'lit' && n.x === undefined ? t.returnStatement() : t.returnStatement(e)) : t.throwStatement(e); if (pc >= 0) addressOf.set(s, pc); tail.push(s); end = { kind: 'exit' }; }
      }
      blocks.set(b.id, { id: b.id, body: [...w.out.map((n) => this.statement(n)), ...tail], end });
    }
    // 异常变量：里面的函数也用它的，catch 的参数另取名字（每次进 catch 是新的一份，虚拟机里只有一份）
    const handlers = new Set([...this.blocks.values()].flatMap((b) => (b.handler === null ? [] : [b.handler])));
    for (const h of handlers) {
      const b = this.blocks.get(h)!, v = b.exc;
      if (!v) { params.set(h, null); continue; }
      if (!outer(v)) { params.set(h, this.nameOf(v)); continue; }
      const p = this.ctx.fresh('err');
      params.set(h, p);
      wrote.add(v);
      blocks.get(h)!.body.unshift(t.expressionStatement(t.assignmentExpression('=', t.identifier(this.nameOf(v)), t.identifier(p))));
    }
    const own = new Set([...handlers].flatMap((h) => params.get(h) ?? []));
    const declare = [...new Set([...[...wrote].filter((v) => v.own).map((v) => this.nameOf(v)), ...this.temps])].filter((n) => !own.has(n));
    return { graph: { entry: this.entry, blocks, tries: this.regions(handlers, params), fresh: (x) => this.ctx.fresh(x) }, declare };
  }
  /**
   * 各个值在写出来的代码里叫什么，只给说得准的：先存下来的临时变量；汇合处的变量，代码里还照样读着它的；只赋过一次值的变量（from：赋值的那条指令）。
   * 两条路合成一个式子的、后来又改过的，那时变量里不一定是它
   */
  private namesOf(): Named {
    const out: Named = new Map(), live = new Set<Op>(), writes = new Map<Var, number>(), stored = new Map<Op, { name: string; from: number }>(), each = (f: (o: Op) => void): void => { for (const b of this.blocks.values()) eachOp(b.ops, f, b); };
    each((o) => { live.add(o); const x: Var | null = o.op === 'setv' ? o.x : o.op === 'upd' ? o.x.v : null; if (x) writes.set(x, (writes.get(x) ?? 0) + 1); });
    each((o) => { const v = o.op === 'setv' ? o.a[0] : undefined; if (isOp(v) && o.pc >= 0 && writes.get(o.x) === 1 && !stored.has(v)) stored.set(v, { name: this.nameOf(o.x), from: o.pc }); });
    for (const [r, was] of this.first) {
      let o: Val = was;
      for (let n = 0; isOp(o) && this.became.has(o) && n < 60; n++) o = this.became.get(o)!;
      if (!isOp(o)) continue;
      if (o.temp !== null) out.set(r, { name: o.temp, from: o.pc });
      else if (o.op === 'getv' && live.has(o)) { if (o.x === r.phi || (writes.get(o.x) ?? 0) <= 1) out.set(r, { name: this.nameOf(o.x), from: -1 }); } else { const x = stored.get(o); if (x) out.set(r, x); }
    }
    return out;
  }
  private varsOf(b: Blk): Var[] { const out: Var[] = b.exc ? [b.exc] : []; eachOp(b.ops, (o) => { if (o.op === 'getv' || o.op === 'setv') out.push(o.x); else if (o.op === 'upd') out.push(o.x.v); }, b); return out; }

  /** 抛到 h 的块，和「抛到的那一块自己又抛到 h」的：里层的块也算在外层里 */
  private regions(handlers: Set<number>, params: Map<number, string | null>): TryRegion[] {
    const chain = (b: Blk): number[] => { const out: number[] = []; for (let h = b.handler; h !== null && !out.includes(h); h = this.blocks.get(h)!.handler) out.push(h); return out; };
    const blocks = new Map<number, number[]>([...handlers].map((h) => [h, []] as const));
    for (const b of this.blocks.values()) for (const h of chain(b)) blocks.get(h)!.push(b.id);
    const depth = (h: number): number => chain(this.blocks.get(h)!).length;
    return [...handlers].sort((a, b) => depth(a) - depth(b) || blocks.get(b)!.length - blocks.get(a)!.length).map((h) => ({ blocks: blocks.get(h)!, handler: h, param: params.get(h)!, finalizer: null }));
  }

  private id(name: string): t.Identifier { return t.identifier(name); }
  private literal(v: Prim): t.Expression {
    if (v === undefined) return this.taken('undefined') ? t.unaryExpression('void', t.numericLiteral(0)) : this.id('undefined');
    if (v === null) return t.nullLiteral();
    if (typeof v === 'string') return t.stringLiteral(v);
    if (typeof v === 'boolean') return t.booleanLiteral(v);
    if (typeof v === 'bigint') return v < 0n ? t.unaryExpression('-', t.bigIntLiteral(String(-v))) : t.bigIntLiteral(String(v));
    if (v !== v) return this.taken('NaN') ? t.binaryExpression('/', t.numericLiteral(0), t.numericLiteral(0)) : this.id('NaN');
    if (v < 0 || Object.is(v, -0)) return t.unaryExpression('-', this.literal(-v));
    if (v === Infinity) return this.taken('Infinity') ? t.binaryExpression('/', t.numericLiteral(1), t.numericLiteral(0)) : this.id('Infinity');
    return t.numericLiteral(v);
  }
  private taken(name: string): boolean { for (const n of this.names.values()) if (n === name) return true; return false; }

  private member(o: t.Expression, k: N): t.MemberExpression {
    if (k.k === 'lit' && typeof k.x === 'string') {
      if (/^[A-Za-z_$][\w$]*$/.test(k.x)) return t.memberExpression(o, this.id(k.x));
      if (/^(?:0|[1-9]\d{0,8})$/.test(k.x)) return t.memberExpression(o, t.numericLiteral(Number(k.x)), true);
    }
    return t.memberExpression(o, this.gen(k), true);
  }
  private builtin(path: string): t.Expression { const [a, ...rest] = path.split('.'); return rest.reduce<t.Expression>((o, k) => t.memberExpression(o, this.id(k)), a === 'globalThis' ? this.id('globalThis') : this.ctx.global(a)); }
  private arg(n: N): t.Expression | t.SpreadElement { return n.k === 'spread' ? t.spreadElement(this.gen(n.kids[0])) : this.gen(n); }
  /** f(...[a, b]) 就是 f(a, b)：解释器把参数收进数组再 apply */
  private args(list: N[]): (t.Expression | t.SpreadElement)[] { return list.flatMap((n) => (n.k === 'spread' && n.kids[0].k === 'array' ? this.args(n.kids[0].kids) : [this.arg(n)])); }

  private gen(n: N): t.Expression {
    const g = (i: number): t.Expression => this.gen(n.kids[i]);
    switch (n.k) {
      case 'lit': return this.literal(n.x);
      case 'tmp': return this.id(n.x);
      case 'var': case 'getv': return this.id(this.nameOf(n.x));
      case 'arg': return this.id(this.ctx.paramName(n.x));
      case 'this': return t.thisExpression();
      case 'arguments': return this.id('arguments');
      case 'arglen': return t.memberExpression(this.id('arguments'), this.id('length'));
      case 'globalThis': return this.id('globalThis');
      case 'builtin': return this.builtin(n.x);
      case 'glob': return this.ctx.global(n.x);
      case 'typeofglob': return t.unaryExpression('typeof', this.ctx.global(n.x));
      case 'bin': return n.x === '**' && (n.kids[0].k === 'un' || (n.kids[0].k === 'lit' && typeof n.kids[0].x === 'number' && n.kids[0].x < 0)) ? t.binaryExpression('**', t.parenthesizedExpression(g(0)), g(1)) : t.binaryExpression(n.x, g(0), g(1));
      case 'un': return t.unaryExpression(n.x, g(0));
      case 'num': return n.kids[0].k === 'num' || n.kids[0].op?.num || (n.kids[0].k === 'bin' && n.kids[0].x !== '+' && !COMPARE.has(n.kids[0].x)) ? g(0) : t.unaryExpression('+', g(0));
      case 'restargs': return t.callExpression(t.memberExpression(t.memberExpression(t.memberExpression(this.ctx.global('Array'), this.id('prototype')), this.id('slice')), this.id('call')), n.x ? [this.id('arguments'), t.numericLiteral(n.x)] : [this.id('arguments')]);
      case 'array': return t.arrayExpression(this.args(n.kids));
      case 'typed': return t.newExpression(this.ctx.global(n.x), [t.arrayExpression(this.args(n.kids))]);
      case 'object': return this.object(n);
      case 'regex': return t.regExpLiteral((n.x as RegExp).source, (n.x as RegExp).flags);
      case 'closure': return this.ctx.closure(n.op!.res!);
      case 'keysin': {
        if (this.ctx.keys) return this.ctx.keys(g(0));
        const o = this.id('o'), r = this.id('r'), k = this.id('k');
        return t.callExpression(t.functionExpression(null, [o], t.blockStatement([t.variableDeclaration('var', [t.variableDeclarator(r, t.arrayExpression([])), t.variableDeclarator(k)]), t.forInStatement(k, o, t.expressionStatement(t.callExpression(t.memberExpression(r, this.id('push')), [k]))), t.returnStatement(r)])), [g(0)]);
      }
      case 'ownerof': if (!this.ctx.owner) throw new Error('没有给找成员的函数'); return this.ctx.owner(g(0), g(1), n.x as Finder);
      case 'get': return this.member(g(0), n.kids[1]);
      case 'in': return t.binaryExpression('in', g(0), g(1));
      case 'delete': return t.unaryExpression('delete', this.member(g(0), n.kids[1]));
      case 'method': return t.callExpression(this.gen(n.kids[0]), this.args(n.kids.slice(1)));
      case 'call': return this.call(n);
      case 'new': return t.newExpression(g(0), this.args(n.kids.slice(1)));
      case 'cond': return t.conditionalExpression(g(0), g(1), g(2));
      case 'and': return t.logicalExpression('&&', g(0), g(1));
      case 'or': return t.logicalExpression('||', g(0), g(1));
      case 'upd': return t.updateExpression(n.x.dir, this.id(this.nameOf(n.x.v)), !n.x.old);
      case 'seq': return t.sequenceExpression(n.kids.map((c) => (c.k === 'settmp' || NO_VALUE.has(c.k) ? this.effect(c) : this.gen(c))));
      case 'updm': case 'settmp': case 'setv': case 'setglob': case 'set': return this.effect(n);
      default: throw new Error('不认识的运算：' + n.k);
    }
  }

  private call(n: N): t.Expression {
    const [f, self] = n.kids, args = this.args(n.kids.slice(2));
    // this 是 null 的和不写一样（不是严格模式的函数都变成全局对象，内置函数不看它）
    if (self.k === 'lit' && (self.x === undefined || self.x === null)) {
      const e = this.gen(f), bare = t.isMemberExpression(e) || t.isIdentifier(e, { name: 'eval' });
      return t.callExpression(bare ? t.sequenceExpression([t.numericLiteral(0), e]) : e, args);
    }
    // Math.sin(x)：解释器先取出函数、再带着 Math 调用；带的就是它自己所在的那个
    const own = f.k === 'builtin' ? /^([A-Z]\w*)\.(?!prototype\b)\w+$/.exec(f.x) : null;
    if (own && self.k === 'builtin' && self.x === own[1]) return t.callExpression(this.gen(f), args);
    // 'abc'.slice(1)：字符串自己的方法
    const m = f.k === 'builtin' ? /^String\.prototype\.(\w+)$/.exec(f.x) : null;
    if (m && ((self.k === 'lit' && typeof self.x === 'string') || (self.k === 'un' && self.x === 'typeof') || self.k === 'typeofglob')) return t.callExpression(t.memberExpression(this.gen(self), this.id(m[1])), args);
    return t.callExpression(t.memberExpression(this.gen(f), this.id('call')), [this.gen(self), ...args]);
  }

  private object(n: N): t.Expression {
    const { keys, proto } = n.x as { keys: string[]; proto: boolean }, props: (t.ObjectProperty | t.ObjectMethod)[] = [], rest: { key: string; kind: 'get' | 'set'; f: t.Expression }[] = [];
    const keyOf = (k: string): { key: t.Expression; computed: boolean } => (k === '__proto__' ? { key: t.stringLiteral(k), computed: true } : { key: /^[A-Za-z_$][\w$]*$/.test(k) ? this.id(k) : /^(?:0|[1-9]\d{0,8})$/.test(k) ? t.numericLiteral(Number(k)) : t.stringLiteral(k), computed: false });
    let i = 0;
    if (proto) props.push(t.objectProperty(this.id('__proto__'), this.gen(n.kids[i++])));
    for (const k of keys) {
      const v = this.gen(n.kids[i++]), a = /^(get|set) (.*)$/s.exec(k);
      if (!a) { const q = keyOf(k); props.push(t.objectProperty(q.key, v, q.computed)); continue; }
      const q = keyOf(a[2]), kind = a[1] as 'get' | 'set';
      if (!rest.length && t.isFunctionExpression(v) && !v.id && !v.async && !v.generator && v.params.length === (kind === 'set' ? 1 : 0)) props.push(t.objectMethod(kind, q.key, v.params as any, v.body, q.computed));
      else rest.push({ key: a[2], kind, f: v });
    }
    // 写不成 get k() {…} 的
    return rest.reduce<t.Expression>((o, x) => t.callExpression(t.memberExpression(this.ctx.global('Object'), this.id('defineProperty')), [o, t.stringLiteral(x.key), t.objectExpression([t.objectProperty(this.id(x.kind), x.f), t.objectProperty(this.id('enumerable'), t.booleanLiteral(true)), t.objectProperty(this.id('configurable'), t.booleanLiteral(true))])]), t.objectExpression(props));
  }

  /** 写变量、写属性：能写成 op=、++ 的写成那样 */
  private effect(n: N): t.Expression {
    switch (n.k) {
      case 'settmp': return t.assignmentExpression('=', this.id(n.x), this.gen(n.kids[0]));
      case 'setglob': { const g = this.ctx.global(n.x); return t.assignmentExpression('=', g as t.LVal, this.gen(n.kids[0])); }
      case 'setv': {
        const v = n.kids[0], x = this.id(this.nameOf(n.x)), own = (c: N): boolean => (c.k === 'var' || c.k === 'getv') && c.x === n.x;
        if (v.k === 'bin' && ASSIGNABLE.has(v.x)) {
          const [a, b] = v.kids, one = b.k === 'lit' && b.x === 1 && (v.x === '+' || v.x === '-'), inner = a.k === 'num' || (a.k === 'un' && a.x === '+') ? a.kids[0] : a;
          if (one && own(inner) && (inner !== a || inner.op?.num)) return t.updateExpression(v.x === '+' ? '++' : '--', x, false);
          if (own(a)) return t.assignmentExpression(v.x + '=', x, this.gen(b));
        }
        return t.assignmentExpression('=', x, this.gen(v));
      }
      case 'updm': {
        const at = this.member(this.gen(n.kids[0]), n.kids[1]), v = n.kids[2];
        if (n.x.numeric && v.k === 'lit' && v.x === 1 && (n.x.op === '+' || n.x.op === '-')) return t.updateExpression(n.x.op === '+' ? '++' : '--', at, n.op!.mode === 'new');
        return t.assignmentExpression(n.x.op + '=', at, this.gen(v));
      }
      case 'set': return t.assignmentExpression('=', this.member(this.gen(n.kids[0]), n.kids[1]), this.gen(n.kids[2]));
      default: return this.gen(n);
    }
  }
  private statement(n: N): t.Statement { const s = t.expressionStatement(this.effect(n)); if (n.pc >= 0) addressOf.set(s, n.pc); return s; }
}

/**
 * 哪些参数一进来就存进了一个变量，以后只用那个变量：两个取同一个名字就行（让 ctx.paramName(i) 返回 ctx.nameOf(变量)），toFlow 会去掉那句赋值。
 * 用了 arguments、又改过那个变量的不算：非严格模式里改参数会连 arguments 一起改
 */
export function paramVars(f: LFunc): Map<number, Var> {
  const out = new Map<number, Var>(), entry = f.blocks.get(f.entry)!, all = [...f.blocks.values()], ops = all.flatMap((b) => b.ops);
  const writes = new Map<Var, number>(), uses = new Map<number, number>(), args = ops.some((r) => r.op === 'arguments' || r.op === 'restargs');
  const use = (v: V): void => { if (v instanceof Res && v.op === 'arg') uses.set(v.x, (uses.get(v.x) ?? 0) + 1); };
  for (const r of ops) { if (r.op === 'setv') writes.set(r.x, (writes.get(r.x) ?? 0) + 1); r.a.forEach(use); }
  for (const b of all) { const e = b.end; if (e.k === 'if') use(e.cond); else if (e.k !== 'goto') use(e.v); for (const x of e.k === 'goto' ? [e.to] : e.k === 'if' ? [e.yes, e.no] : []) for (const m of x.moves) { use(m.v); writes.set(m.to, (writes.get(m.to) ?? 0) + 1); } }
  // 入口那一块只进来一次，存之前没有读过、写过它
  if (all.some((b) => { const e = b.end; return (e.k === 'goto' && e.to.to === f.entry) || (e.k === 'if' && (e.yes.to === f.entry || e.no.to === f.entry)); })) return out;
  const seen = new Set<Var>();
  for (const r of entry.ops) {
    const v = r.a[0];
    if (r.op === 'setv' && r.x.own && !seen.has(r.x) && v instanceof Res && v.op === 'arg' && uses.get(v.x) === 1 && !out.has(v.x) && !(args && writes.get(r.x)! > 1)) out.set(v.x, r.x);
    if (r.op === 'setv' || r.op === 'getv') seen.add(r.x);
    if (r.op === 'call' || r.op === 'new') break;
  }
  return out;
}

export function toFlow(f: LFunc, ctx: ExprCtx): { graph: FlowGraph; declare: string[]; named: Named; dropped: Set<Res> } { return new Lowering(f, ctx).run(); }
