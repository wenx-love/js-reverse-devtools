/**
 * 2027-01-01 JSVMP 升级第 4 步的前半段：沿着已知的字节码把程序走一遍，切成一块块（基本块）。
 *
 * 用的还是抽象执行机（vm-machine.ts），这次字节码、指令指针、栈的高度都知道：取指、分发、挪指针当场算掉，留下来的就是字节码原来的程序。
 * 每次回到分发的地方，把机器「知道的部分」写成一个键：键相同就是程序里的同一个位置，几条路在这里汇合。
 *   - 虚拟机的作用域、寄存器：各格是程序的变量，读写都留着（闭包、循环改了也对）；
 *   - 操作数栈、累加器：值直接带着往下走，几条路汇合时不一样的才变成变量；
 *   - 异常：在可能抛异常的运算那里模拟抛一次，看解释器把它送到哪，就知道 try 的范围和处理代码；
 *   - 造出来的函数：带着当时的作用域，另走一遍。
 *
 * 一边走一边发现「这里其实还有别的路进来」「这个值其实不固定」：记下来从头再走，直到走完一遍什么也没发现，那一遍留下的就是结果。
 * 走不下去的（跳到算不出来的位置、作用域流到了程序里）抛 Fail，由外面写明原因。
 */
import * as t from '@babel/types';
import { Unsupported, type Code, type Layout, type Unit } from './vm-code.js';
import { Again, Fail, Machine, Ref, Res, Slot, State, Var, VarTable, calc, isPrim, type Finder, type Frame, type H, type Stop, type V } from './vm-machine.js';
import { Outer } from './vm-outer.js';
import type { Session } from './vm-find.js';
import type { VmModel } from './vm-types.js';
import type { Edge, LBlock, LFunc, Move } from './vm-exprs.js';
import type { VmFrame } from './vm-places.js';

/** 翻出来的一个函数 */
/** 某个值现在放在解释器的哪里（页面里读得到的写法）；变量表：里面各格是程序的变量。deep：在操作数栈上从顶往下数第几个，不在栈上是 -1。
 * skip：变量表里这几格现在放的是别的（装着变量的小盒子），不是程序的变量。
 * rel：在栈上的，离栈指针（没有指针的是数组的长度）几格，path 写的是那个数组：几层函数共用一个栈的，第几格要看外面压了多少 */
export type Held = readonly [path: string, v: Res | VarTable, deep: number, skip?: ReadonlySet<string>, rel?: number];
/**
 * 执行一条指令时经过页面里能停的哪几处（through，先后排），vm-places.ts 用。能用的是前 sure 处、又不在 bad 里的：一定经过、只经过一次、
 * 看得见的事还没有做、指针对得上。开始执行它时，栈上、局部变量里放着哪些值（held），各个作用域在哪（tables），参数、this 在哪（fixed）。
 * 后两样一般整个函数都一样，几条指令共用一份
 */
export interface Step { through: t.Node[]; sure: number; bad: Set<t.Node> | null; held: Held[]; tables: Held[]; fixed: Held[] }
/** 参数表 */
export const ALL_ARGS = new Res(-9, 'arguments', [], undefined, null);
/**
 * 页面里能停的一处：在那里怎么读指令指针、字节码（读不到是 null），指针比这条指令的位置多几格；走到那里时，栈顶往下哪几个（lost，一位一个）、
 * 哪几个局部变量（gone）已经被这条指令改过了。同一处总是一样的，头几次逐个核对过就不再看（checks）
 */
export interface Spotted { pc: string; off: number; code: string | null; /** 栈指针（栈的长度）到这里已经变了几格 */ shift: number; lost: number; gone: Set<string>; checks: number }
export interface Lifted {
  /** 字节码位置 → 停在那条指令上时要用的。从几条路走到、固定的值不同的，有好几份 */
  steps: Map<number, Step[]>;
  /** 有别处跳过来的位置；执行完一定顺着走到下一条的指令 */
  jumps: Set<number>;
  falls: Set<number>;
  /** 哪个解释器执行它、这份字节码是什么（几个函数共用一份的是同一个值） */
  point: t.Node | null;
  code: V;
  func: LFunc;
  /** 第几个参数直接就是哪个变量 */
  params: Map<number, Var>;
  /** 里面造的函数：造函数的那个运算 → 翻出来的；翻不出来的写原因 */
  inner: Map<Res, Lifted | { failed: string }>;
  /** 造这个函数时带进来的值（外面那个函数里算的）；reads：在这个函数里读它们的运算，用到的才放进开头 */
  caps: Map<Var, Res>;
  reads: Res[];
  /** 带进来的值里，它自己或者它里面的函数真用到的 */
  need: Set<Var>;
  /** 中途新建的作用域：各个变量每次进来都是新的 */
  scopes: Map<Res, VarTable>;
  /** 走过的字节码位置 */
  cells: Set<number>;
  notes: Set<string>;
  /** 在这个函数里声明的变量：作用域里的（里面的函数第一次用到的也会加进表里）、别的 */
  tables: Set<VarTable>;
  own: Set<Var>;
  /** 改 arguments 等于改参数（解释器这样实现的） */
  aliased: boolean;
  /** 从字节码的哪里开始 */
  entry: number;
  /** 在循环里（能走回自己）的块 */
  cyclic: Set<number>;
}

/** 一个解释器在「全知道」时要用到的：分发的地方、各个东西在哪 */
interface Point { node: t.Node; /** 解释器函数在源码里的位置（翻完以后函数体会被换掉，先记下） */ frame: VmFrame; pc: string; /** 字节码放在哪个变量里；写死的表给它有几格 */ code: string | number | null; stack: { arr: string; ptr: string | null; dir: 1 | -1; top: number } | null; scopes: string[]; soft: string[]; /** 程序的变量就是解释器的局部变量，而且里面的函数也在用：层:格 */ shared: Set<string>; /** 指令指针、栈、作用域放在哪几个变量里：层:格。里面的函数提到了也不是程序的变量 */ inner: Set<string>; live: (layout: Layout, slot: number) => boolean }

const parsed = new Map<string, { root: string; rest: (string | number)[] }>();
const segs = (path: string): { root: string; rest: (string | number)[] } => {
  let x = parsed.get(path);
  if (x) return x;
  const m = /^([^.[]+)(.*)$/s.exec(path)!;
  parsed.set(path, x = { root: m[1], rest: [...m[2].matchAll(/\.([^.[\]]+)|\[([^[\]]+)\]/g)].map((x) => (x[1] !== undefined ? x[1] : /^\d+$/.test(x[2]) ? Number(x[2]) : x[2])) });
  return x;
};
const member = (k: string): string => (t.isValidIdentifier(k, false) ? '.' + k : '[' + JSON.stringify(k) + ']');
/** s[0][0] → s；scope.up.up.vars → scope.vars：沿外层作用域走的那几步去掉 */
function trunk(path: string): string {
  const { root, rest } = segs(path);
  const out: (string | number)[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i + 1] === rest[i]) { while (rest[i + 1] === rest[i]) i++; continue; }
    out.push(rest[i]);
  }
  return root + out.map((x) => (typeof x === 'number' ? '[' + x + ']' : '.' + x)).join('');
}

/** 一份状态里「值不固定」的位置 */
interface Spot { id: string; v: Prim0 | Res; set(st: State, v: V): void }
type Prim0 = Exclude<V, Ref | Res>;
interface Seen { base: string; where: string; spots: Spot[]; /** 固定的值 */ soft: Map<string, string>; hard: [string, string][]; /** 还没写成残余的程序对象 */ lazy: string[]; /** 用得到的对象 */ ids: Map<number, number> }

interface Node { key: string; /** 键的编号：每一遍都一样 */ kid: number; where: string; point: Point | null; pc: number; block: number; /** 几条路进来；各处的异常经过同一块垫的，算一条 */ ways: number; byExc: boolean; joined: boolean; soft: Map<string, string>; hard: [string, string][]; ins: State; reads: Res[]; /** 处理代码：接住的那个异常（每处各不相同：处理代码里可能又抛、又接） */ got: Res | null; /** 几条路来的都是同一个值的那几格 */ same: Map<string, V>; /** 换成变量的那几格：读它的运算 */ phis: Map<string, Res>; /** 顺着走过去的，没有登记；src：从哪个登记过的走下来的 */ light: boolean; src: Node | null }

/** 什么时候算都一样的残余运算：当常数看 */
const FREE = new Set(['this', 'arguments', 'arglen', 'arg', 'builtin', 'globalThis', 'below']);
/** 外面那个函数留在栈上的值：里面用不到，用到了就是翻错了 */
const BELOW = new Res(-8, 'below', [], undefined, null);
/** 值固定的写成一串，不固定的给 null */
/** 长字符串在键里只写编号 */
const longs = new Map<string, number>();
const short = (s: string): string => { if (s.length <= 80) return s; let n = longs.get(s); if (n === undefined) longs.set(s, n = longs.size + 1); return '长' + n; };
const fixed = (v: unknown): string | null => (v instanceof Res ? (v.op === 'getv' && v.x.of ? '%带进来的' + v.x.id : FREE.has(v.op) ? '%' + v.op + ':' + String(v.x ?? '') : null) : v instanceof Ref || v instanceof Slot ? null : typeof v + ':' + (Object.is(v, -0) ? '-0' : short(String(v))));
const same = (a: unknown, b: unknown): boolean => a === b || (fixed(a) !== null && fixed(a) === fixed(b));
/** 执行时可能抛异常的 */
const THROWS = new Set(['call', 'ownerof', 'new', 'get', 'set', 'delete', 'glob', 'setglob', 'in', 'keysin', 'spread']);
/** 走不下去的那一边（yes：条件成立的那边）是「对象正好是 0」：对象 === 0 ? 函数.apply(作用域, …) : 对象[名字].apply(对象, …)，程序真的对数字 0 调用方法时名字被当成了函数 */
const noReceiver = (c: Res, yes: boolean): boolean => c.op === 'bin' && (c.x === (yes ? '===' : '!==') || c.x === (yes ? '==' : '!=')) && c.a.some((x) => x === 0) && c.a.some((x) => x instanceof Res);
/** 这一段里已经做过看得见的事 */
const ACTING = new Set(['call', 'new', 'set', 'setglob', 'delete', 'vmcall', 'spread', 'setv']);
const acted = (st: State): boolean => { for (let o = st.out; o; o = o.prev) if (ACTING.has(o.r.op)) return true; return false; };
const throws = (r: Res): boolean => THROWS.has(r.op) || (r.op === 'bin' && r.x === 'instanceof');
const MAX_NODES = 60000;
/** 同一个字节码位置最多分成几份（栈上的固定值不同就会分开） */
const MAX_SAME = 48;

export class World {
  readonly m: Machine;
  readonly outer: Outer;
  readonly unit: Unit;
  readonly points = new Map<t.Node, Point>();
  private readonly outside = new Map<string, Var>();
  /** 解释器给自己造的函数做的记号（f._env = …）：凭它认是不是自己的函数 */
  readonly markers = new Set<string>();
  deadline = Infinity;
  /** 翻完了几个函数 */
  onLift: ((n: number) => void) | null = null;
  private lifted = 0;
  /** 走到过的解释器函数 */
  ran = new Set<t.Node>();
  /** 对数字 0 调用方法时原来的会抛错，翻出来的不会（见 noReceiver）：核对时这种不比 */
  zeroThis = false;
  /** 这样读到的对象，原型是外面一层作用域 */
  readonly chained = new Set<string>();
  /** 能停的各处 → 在那里怎么认出是哪条指令；怎么也认不出的是 null */
  readonly spotted = new Map<t.Node, Spotted | null>();
  /** 各个分发的地方：指令指针、字节码怎么读 */
  readAt(p: t.Node): { frame: VmFrame; pc: string; code: string | null; top: string } { const x = this.points.get(p)!; return { top: x.stack ? (x.stack.ptr !== null ? this.page(x.stack.ptr) : this.page(x.stack.arr) + '.length') : '', frame: x.frame, pc: this.page(x.pc), code: typeof x.code === 'string' ? this.page(x.code) : null }; }
  /** 解释器函数里、分发的循环外面：走到那里时这条指令已经做完了。写在它里面的处理函数不算 */
  after(x: t.Node, point: t.Node): boolean { const a = x.start ?? -1, b = x.end ?? -1; return t.isLoop(point) && x !== point && !(a >= (point.start ?? 0) && b <= (point.end ?? 0)) && this.unit.enclosingFunction(x) === this.unit.enclosingFunction(point); }
  /** 从解释器里面看，这个名字指的是不是这个外层变量 */
  sees(p: t.Node, v: Var): boolean { const r = this.unit.resolve(this.unit.scopeAround(p), v.name); return !!r && this.outside.get(r.scope.layout.id + ':' + r.slot) === v; }
  /** 换回源码里的名字：几个解释器用同样的变量名时，识别阶段给它们编过号 */
  page(path: string): string { const { root } = segs(path), h = this.ses.roots.get(root); return h ? h.layout.names[h.slot] + path.slice(root.length) : path; }
  /** 每个作用域的变量表：按「哪个函数、在字节码哪里、第几个」认同一个作用域 */
  private readonly tables = new Map<string, VarTable>();
  private fnIds = 0;
  /** 脚本自己挂到全局对象上的解释器函数（window.x = function …）：名字 → 函数 */
  private readonly globals = new Map<string, Ref>();
  /** left = f：left 是全局对象的成员的话，记下 */
  globalFn(left: t.MemberExpression, key: string, f: t.Function): void {
    if (this.globals.has(key)) return;
    try {
      const scope = this.unit.scopeAround(left), o = this.m.evalBase(this.unit.snippet(left.object as t.Expression, scope), this.m.outerEnv(scope.layout));
      if (!(o instanceof Ref) || this.m.h(new State(), o).cls !== 'glob') return;
      const code = this.unit.codeOf(f), h = Object.assign(this.m.blank('fn'), { code, env: this.m.outerEnv(code.layout.up!) });
      if (t.isValidIdentifier(key)) h.name = new Var(++this.m.varIds, 'globalThis.' + key, false);
      this.globals.set(key, this.m.newBase(h));
    } catch (e) { if (!(e instanceof Fail) && !(e instanceof Unsupported)) throw e; }
  }
  private readonly sigs = new Map<string, number>();
  /** 内容 → 编号 */
  sigOf(s: string): number { let n = this.sigs.get(s); if (n === undefined) this.sigs.set(s, n = this.sigs.size + 1); return n; }
  /** 大块的固定数据：内容 → 底层的那一份 */
  readonly data = new Map<string, Ref>();
  /** 认出来是操作数栈的数组 */
  readonly stacks = new Set<number>();
  /** 正在翻的函数一层层套到多深；最外面的那个 */
  private depth = 0;
  root = 0;

  /** values：从网页读到的数据，占位的名字 → 值（见 vm-given.ts） */
  constructor(readonly ses: Session, models: VmModel[], private readonly values: Map<string, unknown> | null = null) {
    this.unit = ses.unit;
    this.outer = new Outer(ses.unit);
    for (const x of ses.outer.dispatch) this.outer.dispatch.add(x);
    this.m = new Machine(ses.unit, { fuel: 1e9, outer: (l, s) => ({ v: this.variable(l, s) as V }), global: (name) => { const v = this.globals.get(name); return v ? { v } : this.values?.has(name) ? { v: this.m.freeze(this.values.get(name)) } : null; } });
    this.m.stopThrows = true;
    this.mark();
    this.m.entries = new Set();
    for (const model of models) {
      const site = model.probe.site, node = site.loop ?? site.fn, k = model.stack, sym = ses.m;
      if (!site.loop) this.m.entries.add(site.fn);
      // 里面另外的解释器（每个函数自带一个）：它们用到的就是程序里闭包共用的变量
      const inner = models.map((x) => x.probe.site.fn).filter((f) => { if (f === site.fn) return false; for (let p = this.unit.parentOf(f); p; p = this.unit.parentOf(p)) if (p === site.fn) return true; return false; });
      const shared = new Set(inner.flatMap((f) => [...this.outerRefs(f)]));
      const inside = new Set(sym.cells().map((c) => /^(.+?)[.[]/.exec(c.x)?.[1]).filter((x): x is string => !!x));
      // 分发的循环外面（catch 里、返回之前）先读它的值：没有哪条指令用到也要留着
      const after = site.loop ? this.readAfter(site.fn, site.loop) : new Set<string>(), nested = new Set<string>();
      const made = (n: any): void => { if (!n || typeof n.type !== 'string') return; if (t.isFunction(n)) { for (const x of this.outerRefs(n)) nested.add(x); return; } for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(made); else made(v); } };
      if (site.loop) made(site.loop);
      // 放着指令指针、栈的那个对象（vm、d）不是作用域：d[0][0][0] 里作用域是 d[0]
      const holders = [model.pc.x, k?.arr.x, k?.ptr.x].filter((x): x is string => !!x);
      const scopes = [...new Set(model.scopes.map((r) => { const p = trunk(r), rest = segs(r).rest; return holders.some((h) => h !== p && h.startsWith(p) && /^[.[]/.test(h.slice(p.length))) && rest.length ? p + (typeof rest[0] === 'number' ? '[' + rest[0] + ']' : '.' + rest[0]) : p; }))];
      const home: any = t.isFunction(node) ? node : this.unit.enclosingFunction(node) ?? this.unit.ast.program;
      this.points.set(node, {
        node, frame: { start: home.start ?? 0, body: (t.isFunction(home) ? home.body.start : home.start) ?? 0, end: home.end ?? 0 }, pc: model.pc.x, code: model.program.op === 'table' && typeof model.program.x === 'number' ? model.program.x : model.program.op === 'cell' ? String(model.program.x) : null, scopes,
        soft: model.locals.filter((x) => !scopes.includes(x)),
        shared,
        inner: new Set([model.pc.x, k?.arr.x, k?.ptr.x, ...scopes].filter((x): x is string => !!x).map((x) => { const at = ses.roots.get(segs(x).root); return at ? at.layout.id + ':' + at.slot : ''; })),
        stack: k ? { arr: k.arr.x, ptr: k.method ? null : k.ptr.x, dir: k.dir, top: k.top } : null,
        // 解释器自己的临时变量：推含义的时候没有哪条指令先读后写，回到分发的地方就没用了
        live: (layout, slot) => {
          const list = sym.base.get(sym.outerEnv(layout))?.list, c = list && slot in list ? list[slot] : undefined;
          if (!site.loop || shared.has(layout.id + ':' + slot)) return true;
          // 读的是它的成员（k[0]）：也是有人用
          if (c instanceof Res && model.temps.has(c.x) && !inside.has(c.x)) return false;
          // 指令里造的函数用到的参数（解释器自己不用它）：一直留着
          return c !== undefined || after.has(layout.id + ':' + slot) || this.unit.usedInside(layout, slot, site.loop) || (nested.has(layout.id + ':' + slot) && !this.writesTo(site.loop, layout, slot));
        },
      });
    }
  }

  private readonly refs = new Map<t.Node, Set<string>>();
  private readonly selfWrites = new Map<string, boolean>();
  /** 函数 f 的代码里给这一格变量赋过值 */
  writesTo(f: t.Node, layout: Layout, slot: number): boolean {
    const key = (f.start ?? 0) + ':' + layout.id + ':' + slot, was = this.selfWrites.get(key);
    if (was !== undefined) return was;
    let hit = false;
    const go = (n: any): void => { if (hit || !n || typeof n.type !== 'string') return; const at = n.type === 'AssignmentExpression' ? n.left : n.type === 'UpdateExpression' ? n.argument : null; if (at && t.isIdentifier(at, { name: layout.names[slot] })) { const r = this.unit.resolve(this.unit.scopeAround(n), at.name); if (r && r.scope.layout === layout && r.slot === slot) { hit = true; return; } } for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); } };
    go(f);
    this.selfWrites.set(key, hit);
    return hit;
  }
  /** 出了循环以后（catch、循环后面的语句，外面还有循环的绕回前面），先读后写的变量 */
  private readAfter(fn: t.Node, loop: t.Node): Set<string> {
    const first = new Map<string, boolean>(), u = this.unit;
    const note = (n: t.Identifier, read: boolean): void => { const r = u.resolve(u.scopeAround(n), n.name); if (!r) return; const k = r.scope.layout.id + ':' + r.slot; if (!first.has(k)) first.set(k, read); };
    const go = (n: any): void => {
      if (!n || typeof n.type !== 'string' || n === loop) return;
      if (n.type === 'Identifier') { const p = u.parentOf(n); if ((t.isMemberExpression(p) && p.property === n && !p.computed) || (t.isObjectProperty(p) && p.key === n && !p.computed && p.value !== n) || t.isLabeledStatement(p) || t.isBreakStatement(p) || t.isContinueStatement(p)) return; note(n, true); return; }
      if (n.type === 'AssignmentExpression' && t.isIdentifier(n.left)) { go(n.right); note(n.left, n.operator !== '='); return; }
      if (n.type === 'VariableDeclarator') { go(n.init); if (t.isIdentifier(n.id) && n.init) note(n.id, false); return; }
      // 进 catch 时 e 才有值：之前的用不到
      if (n.type === 'CatchClause') { if (n.param) for (const x of Object.values(t.getBindingIdentifiers(n.param))) note(x as t.Identifier, false); go(n.body); return; }
      if (t.isFunction(n)) { for (const x of this.outerRefs(n)) if (!first.has(x)) first.set(x, true); return; }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
    };
    // 从循环往外，一层层看它后面的
    for (let p: t.Node = loop, up = u.parentOf(p); up && p !== fn; p = up, up = u.parentOf(p)!) {
      const keys = t.VISITOR_KEYS[up.type] ?? [];
      const kids = keys.flatMap((k) => { const v = (up as any)[k]; return Array.isArray(v) ? v.filter(Boolean) : v ? [v] : []; }) as t.Node[], i = kids.indexOf(p);
      kids.slice(i + 1).forEach(go);
      if (t.isLoop(up)) kids.slice(0, i).forEach(go);
    }
    return new Set([...first].filter(([, read]) => read).map(([k]) => k));
  }
  /** 一个函数用到了外面的哪些变量 */
  outerRefs(f: t.Node): Set<string> {
    let out = this.refs.get(f);
    if (out) return out;
    this.refs.set(f, out = new Set());
    const inside = (n: t.Node | null): boolean => { for (let p = n; p; p = this.unit.parentOf(p)) if (p === f) return true; return false; };
    const go = (n: any): void => {
      if (!n || typeof n.type !== 'string') return;
      if (n.type === 'Identifier') {
        const p = this.unit.parentOf(n);
        if ((t.isMemberExpression(p) && p.property === n && !p.computed) || (t.isObjectProperty(p) && p.key === n && !p.computed && p.value !== n)) return;
        const r = this.unit.resolve(this.unit.scopeAround(n), n.name);
        if (r && !inside(r.scope.node)) out!.add(r.scope.layout.id + ':' + r.slot);
        return;
      }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
    };
    go(f);
    return out;
  }
  private mark(): void {
    const fnVars = new Set<string>(), found: [string, string][] = [];
    const go = (n: any): void => {
      if (!n || typeof n.type !== 'string') return;
      if (n.type === 'VariableDeclarator' && t.isIdentifier(n.id) && t.isFunction(n.init)) fnVars.add(n.id.name);
      if (n.type === 'AssignmentExpression') {
        if (t.isIdentifier(n.left) && t.isFunction(n.right)) fnVars.add(n.left.name);
        if (t.isMemberExpression(n.left) && t.isIdentifier(n.left.object)) { const k = n.left.property; if (!n.left.computed && t.isIdentifier(k)) found.push([n.left.object.name, k.name]); else if (t.isStringLiteral(k)) found.push([n.left.object.name, k.value]); }
      }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
    };
    go(this.unit.ast.program);
    for (const [x, k] of found) if (fnVars.has(x) && !['prototype', 'name', 'length', 'toString', 'constructor'].includes(k)) this.markers.add(k);
  }

  /** 外层变量：写死的用真的；值不知道的，当成脚本里的变量，按名字读写 */
  private variable(layout: Layout, slot: number): V | Slot {
    const v = this.outsideVar(layout, slot);
    const got = this.outer.value(this.m, layout, slot) ?? this.secret(layout, slot);
    // 算出来是 undefined 的多半是还没看全：按名字读总是对的
    if (!got || got.v === undefined || got.v === null) return new Slot(v);
    if (got.v instanceof Ref) { const h = this.m.base.get(got.v.id); if (h && !h.name && h.cls !== 'glob' && h.cls !== 'nat') { h.name = v; if (h.code) this.fnOf.set(v, h.code.node); h.late = this.outer.lateMembers(layout, slot); } }
    return got.v;
  }
  /** 外层变量里放的是哪个函数 */
  private readonly fnOf = new Map<Var, t.Node>();
  isHelper(v: Var): boolean { const f = this.fnOf.get(v); return !!f && this.helpers().has(f); }
  /** 解释器函数，和它调用的辅助函数 */
  private team: Set<t.Node> | null = null;
  private helpers(): Set<t.Node> {
    if (this.team) return this.team;
    const out = this.team = new Set<t.Node>(), todo: t.Node[] = [...this.points.keys()].map((n) => (t.isFunction(n) ? n : this.unit.enclosingFunction(n)));
    while (todo.length) {
      const f = todo.pop()!;
      if (!t.isFunction(f) || out.has(f)) continue;
      out.add(f);
      this.names(f, null, (n) => { const r = this.unit.resolve(this.unit.scopeAround(n), n.name), c = r && this.outer.constant(r.scope.layout, r.slot), g = c && (c.fn ?? c.expr); if (g && t.isFunction(g)) todo.push(g); });
    }
    return out;
  }
  /** 一段里用到的变量名（不算属性名）；only：只看叫这个名字的 */
  private names(root: t.Node, only: string | null, f: (n: t.Identifier) => void): void {
    const go = (n: any): void => { if (!n || typeof n.type !== 'string') return; if (n.type === 'Identifier') { if (only !== null && n.name !== only) return; const p = this.unit.parentOf(n); if (!((t.isMemberExpression(p) && p.property === n && !p.computed) || (t.isObjectProperty(p) && p.key === n && !p.computed && p.value !== n))) f(n); return; } for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); } };
    go(root);
  }
  /** 外层的变量，赋过好几次值，但只有解释器自己在用（现在在第几层 try）：是它的内部状态，从初值算起 */
  private secret(layout: Layout, slot: number): { v: V } | null {
    const name = layout.names[slot], ws = this.outer.writes(layout.at[slot]).get(name) ?? [], init = ws.filter((w) => w.kind === 'init');
    if (ws.length < 2 || init.length !== 1 || !t.isExpression(init[0].value) || !isPlain(init[0].value)) return null;
    const team = this.helpers(), at = this.unit.resolve(this.unit.scopeAround(init[0].node), name);
    let only = at?.scope.layout === layout;
    this.names(this.unit.ast.program, name, (n) => { if (!only) return; const p = this.unit.parentOf(n); if (t.isVariableDeclarator(p) && p.id === n) return; const r = this.unit.resolve(this.unit.scopeAround(n), name); if (!r || r.scope.layout !== layout || r.slot !== slot) return; let inside = false; for (let q: t.Node | null = n; q && !inside; q = this.unit.parentOf(q)) inside = team.has(q); if (!inside) only = false; });
    if (!only) return null;
    try { const v = this.m.evalBase(this.unit.snippet(init[0].value, this.unit.scopeAround(init[0].node)), this.m.outerEnv(layout)); return v instanceof Res ? null : { v }; } catch (e) { if (e instanceof Fail || e instanceof Unsupported) return null; throw e; }
  }
  outsideVar(layout: Layout, slot: number): Var {
    const k = layout.id + ':' + slot;
    let v = this.outside.get(k);
    if (!v) { v = new Var(++this.m.varIds, layout.names[slot], false); v.shared = true; this.outside.set(k, v); }
    return v;
  }
  table(by: number, key: string): VarTable { let x = this.tables.get(by + '@' + key); if (!x) { this.tables.set(by + '@' + key, x = new VarTable()); x.by = by; } return x; }

  /** 翻一个表达式（调用解释器的那一处）：在它所在的作用域里执行 */
  fromExpression(e: t.Expression): Lifted {
    const scope = this.unit.scopeAround(e), code = this.unit.snippet(e, scope), st = new State();
    st.frames.push(this.m.frame(code, this.m.outerEnv(scope.layout), this.self(this.unit.strict(scope.node)), this.m.res('arguments', [])));
    return this.lift(st, new Map(), []);
  }
  /** 翻一个函数（解释器就写在它自己里面的、造出来的闭包） */
  fromFunction(code: Code, env: number, self: V, from: State | null, callee: V = undefined): Lifted {
    const m = this.m, st = from ? from.clone() : new State(), caps = new Map<Var, Res>(), reads: Res[] = [];
    st.frames = []; st.out = null; st.entered = false; st.sure = [];
    const own = st.own();
    own.facts = new Map(); own.doms = new Map(); own.cmps = new Map();
    const me = from ? this.capture(st, env, code.arrow ? self : undefined, caps, reads) : self;
    const args = m.array(st, []);
    const a = m.w(st, args); a.isArgs = true; a.len = m.res('arglen', []);
    const e = m.blank('env'); e.list = []; e.layout = code.layout; e.up = env;
    st.frames.push(m.frame(code, m.alloc(st, e).id, code.arrow ? me : this.self(code.strict), args, callee));
    return this.lift(st, caps, reads, this.who(st, code, env));
  }
  /** 参数多、按多的算过的函数：外面的函数重来时不用再试一遍少的 */
  readonly many = new Set<string>();
  /** 是哪个函数：解释器的哪段代码、带着哪些写死的值（第几份字节码、从哪里开始） */
  private who(st: State, code: Code, env: number): string { return (code.node.start ?? 0) + '|' + (env ? this.m.h(st, env).list ?? [] : []).map((v) => (isPrim(v) ? typeof v + short(String(v)) : v instanceof Ref && !st.heap.has(v.id) ? '#' + v.id : '?')).join(','); }
  private self(strict: boolean): Res { return this.m.res('this', [], strict ? undefined : 'object'); }
  private lift(st: State, caps: Map<Var, Res>, reads: Res[], who = ''): Lifted {
    if (++this.depth > 40) { this.depth--; throw new Fail('函数一层套一层，没有尽头'); }
    this.m.deadline = this.deadline;
    try {
      const id = ++this.fnIds;
      if (this.depth === 1) this.root = id;
      const l = Object.assign(new Lifter(this, id, st, who).run(), { caps, reads });
      // 带进来的值里真用到的：在开头读一次
      if (reads.length) { const ask = asked(l), need = reads.filter((r) => ask.has(r)); for (const r of need) l.need.add(r.x); if (need.length) atEntry(l, need); }
      for (const x of l.inner.values()) if (!('failed' in x)) for (const v of x.need) if (caps.has(v)) l.need.add(v);
      if (this.depth === 1) { constants(l); asides(l, this.m); unread(l); }
      this.onLift?.(++this.lifted);
      return l;
    } finally { this.depth--; }
  }
  /** 造函数时带进来的、外面算好的值：换成「读一个带进来的变量」。builtin、globalThis 在哪都一样，不用换 */
  private capture(st: State, env: number, self: V, caps: Map<Var, Res>, reads: Res[]): V {
    const m = this.m, seen = new Set<number>(), made = new Map<Res, Res>();
    const swap = (r: Res): Res => {
      if (r.op === 'builtin' || r.op === 'globalThis') return r;
      let c = made.get(r);
      if (!c) {
        // 外面那个函数也是带进来的：同一个变量
        let v: Var = r.op === 'getv' && r.x.of ? r.x : new Var(++m.varIds, '', true);
        v.of ??= r;
        c = m.res('getv', [], v); made.set(r, c); caps.set(v, r); reads.push(c);
      }
      return c;
    };
    const put = (v: any): any => {
      if (v instanceof Res) return swap(v);
      if (!(v instanceof Ref)) return v;
      const h = m.h(st, v);
      if (h.res) return swap(h.res);
      visit(v.id);
      return v;
    };
    const visit = (id: number): void => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      // 一直没变的那些：只看它指着的、会变的；它里面（一层层往下）带着外面那个函数的 this、参数的，抄一份再换
      if (!st.heap.has(id)) { const q = m.base.get(id)?.still; if (!q) return; if (!q.caps) { q.outs.forEach(visit); return; } }
      const h = m.w(st, id);
      // 外面那个函数的操作数栈：里面的函数接着用，但碰不到外面留下的值
      if (this.stacks.has(id)) { h.list = m.itemsOf(h).map(() => BELOW); h.data = null; return; }
      if (h.list) for (let i = 0; i < h.list.length; i++) { const x: any = h.list[i]; if (x instanceof Ref || x instanceof Res) h.list[i] = put(x); }
      if (h.props) for (const [k, x] of h.props) h.props.set(k, put(x));
      if (h.acc) for (const x of h.acc.values()) { if (x.get !== undefined) x.get = put(x.get); if (x.set !== undefined) x.set = put(x.set); }
      if (h.self !== undefined) h.self = put(h.self);
      if (h.len !== undefined) h.len = put(h.len);
      if (h.bound) h.bound = { fn: put(h.bound.fn), self: put(h.bound.self), args: h.bound.args.map(put) };
      if (h.map) h.map = h.map.map(([x, y]) => [put(x), put(y)]);
      if (h.proto instanceof Ref) visit(h.proto.id);
      visit(h.env); visit(h.up);
    };
    visit(env);
    const me = put(self);
    // 只是换掉里面的值，不算这个函数改过它
    for (const x of seen) { const h = st.heap.get(x); if (!h) continue; if (h.touched) m.w(st, x).touched = false; if (!h.captured && (h.cls === 'obj' || h.cls === 'arr')) { const w = m.w(st, x), was = w.touched; w.captured = true; w.touched = was && !h.touched; } }
    return me;
  }
}

/** 一条边还没有接上：到了哪个位置、带着什么状态 */
interface Stopped { p: Point | null; pc: number; where: string; st: State; /** 接住异常以后、到处理代码之前做的（把异常放进寄存器） */ ops: Res[]; /** 登记以后 */ node: Node | null; d: Seen | null }
type Tail = { k: 'to'; at: Stopped } | { k: 'ret' | 'throw'; v: V } | { k: 'if'; cond: V; yes: Piece; no: Piece };
interface Piece { ops: Res[]; tail: Tail; /** 里面的异常去哪；没有会抛的是 undefined */ exc: Stopped | null | undefined; pc: number }
type Block = LBlock & { pc: number; /** 里面没有会抛异常的：在不在 try 里都行 */ free: boolean; /** 接住异常的块：刚接住时的状态 */ from: State | null };

class Lifter {
  private readonly m: Machine;
  private nodes = new Map<string, Node>();
  private count = new Map<string, Node[]>();
  private queue: Node[] = [];
  /** 这一遍走的时候发现了前面没想到的：走完再来一遍 */
  private late = false;

  // ---- 一遍遍走下来，越知道越多的 ----
  /** 会有几条路到这里的字节码位置。别的位置顺着往下走，不登记：一长串压栈的指令，每一步都整个记一遍太贵 */
  private readonly leaders = new Set<string>();
  /** 这一遍里顺着走过去的位置；走过两次的 */
  private passed = new Map<string, Node | null>();
  /** 现在这一串是从哪个登记过的位置走下来的 */
  private cur: Node | null = null;
  private again = new Set<string>();
  /** 这一遍新认出来几个；连着几遍都只认出一两个 */
  private fresh = 0;
  private slow = 0;
  /** 有几条路进来的位置 */
  private readonly joined = new Set<string>();
  /** 这个位置上的这个值不固定（几次来的不一样） */
  private readonly wide = new Set<string>();
  /** 循环条件算不出来的循环（解释器辅助代码里的）：循环头也当成一个位置 */
  private readonly keyed = new Set<t.Node>();
  /** 处理代码进去时，异常下面该有几个值 */
  private readonly heights = new Map<string, number>();
  /** 这几个值要当场写进变量（抛异常的地方不同，留下的值也不同） */
  private readonly explicit = new Set<string>();
  /** 在这个位置要当成不固定的：解释器自己的计数 */
  private readonly eager = new Set<string>();
  /** 在这个位置造的数组是解释器自己的记录（finally 完了去哪）：留在机器里，别的都马上写成残余代码 */
  private readonly keep = new Set<string>();
  /** 各个汇合处的每一格流进过哪些值（只记可能是数组的） */
  private readonly flows = new Map<string, Set<Res>>();
  private readonly phis = new Map<string, Var>();
  /** 汇合处的这一格，几条路来的其实都是同一个值：不用变量。never：试过，后来发现不是 */
  private readonly kept = new Set<string>();
  private readonly never = new Set<string>();
  /** 处理代码里用不到的那几格：各处抛的时候不一样也没关系 */
  private readonly gone = new Set<string>();
  /** 这一遍里：每个汇合处的变量，各条路给的是什么；各处抛异常时不一样的那几格 */
  private incoming = new Map<Res, Set<V>>();
  private conflicts: { n: Node; id: string; was: V; now: V }[] = [];

  private params = new Map<number, Var>();
  private notes = new Set<string>();
  private cells = new Set<number>();
  private scopes = new Map<Res, VarTable>();
  private own = new Set<Var>();
  private tables = new Set<VarTable>();
  private blocks = new Map<number, Block>();
  private steps = new Map<number, Step[]>();
  private home: t.Node | null = null;
  private codeAt: V = undefined;
  private alias = new Map<number, number>();
  private landings = new Map<Node, { id: number; ops: { r: Res; a: V[] }[]; vals: Map<string, V> }>();
  private ids = 0;
  private entryPc = -1;
  private readonly exc: Res = new Res(-7, 'exc', [], undefined, null);
  /** 正在看异常送到哪时：那个异常 */
  private caught: V = undefined;

  constructor(private readonly w: World, private readonly id: number, private readonly start: State, private readonly who: string) { this.m = w.m; if (w.many.has(who)) this.args = MANY_ARGS; }

  run(): Lifted {
    const t0 = Date.now();
    for (let turn = 0; turn < 400; turn++) {
      // 一直没走到解释器分发的地方：走的是别的代码（整个打包文件的外层），不是这里
      if (!this.homes.size && (turn >= 24 || Date.now() - t0 > 3000)) throw new Fail('走了很久没有走到字节码');
      this.reset();
      try {
        const entry = this.pass();
        this.missed = new Set(this.m.missed);
        if (!this.late && !this.m.grew && !this.values()) return this.finish(entry);
      } catch (e) {
        // 外面那个函数的变量：要从那个函数重来
        if (e instanceof Again && e.by && e.by !== this.id) throw e;
        if (e instanceof Again) { this.turns.push(e.message); continue; }
        // 还没看全时走不下去的，看全了再说
        if (e instanceof Fail && (this.late || this.m.grew) && !/太多|太长/.test(e.what) && ++this.failed < 12) continue;
        throw e;
      }
    }
    throw new Fail('位置太多，合不起来（' + this.turns.slice(-6).join('、') + '）');
  }
  private readonly turns: string[] = [];
  private failed = 0;
  private reset(): void {
    this.nodes = new Map(); this.count = new Map(); this.queue = []; this.steps = new Map(); this.nests.clear(); this.home = null; this.step = null; this.m.trail = null; this.blocks = new Map(); this.alias = new Map(); this.landings = new Map();
    this.incoming = new Map(); this.conflicts = [];
    this.params = new Map(); this.notes = new Set(); this.cells = new Set(); this.scopes = new Map(); this.own = new Set(); this.tables = new Set();
    this.passed = new Map(); this.again = new Set(); this.firstFns.clear(); this.cur = null;
    this.slow = this.fresh > 0 && this.fresh < 4 ? this.slow + 1 : 0; this.fresh = 0;
    this.m.onStray = (st, o, h) => this.stray(st, o, h); this.m.missed.clear();
    this.late = false; this.m.grew = false; this.ids = 0; this.entryPc = -1; this.caught = undefined; this.m.onEffect = null;
  }
  private pass(): number {
    this.m.place = -1;
    const entry = this.emit(this.attach(this.walk(this.start.clone())), []);
    while (this.queue.length) {
      const n = this.queue.pop()!;
      this.m.place = n.pc;
      if (n.pc >= 0) { this.cells.add(n.pc); if (this.entryPc < 0) this.entryPc = n.pc; }
      this.cur = n.light ? n.src : n;
      const reads = n.reads, st = n.light ? n.ins : n.ins.clone();
      if (n.light) n.ins = null as any;
      // 记录只是顺带的：看不成就不记，翻译照旧
      if (n.point && n.pc >= 0) try { this.watch(n, st); } catch (e) { if (!(e instanceof Fail)) throw e; }
      const id = this.emit(this.attach(this.walk(st)), reads), step = this.step;
      this.alias.set(n.block, id);
      if (step) {
        this.forked(); this.step = null; this.m.trail = null;
        // 返回指令做完、在循环开头发现该结束了：这个位置不是指令，编号可能正好是别处的一条
        if (n.point && step.through.every((x) => x === n.point!.node || this.w.after(x, n.point!.node))) { const b = this.blocks.get(id)!, l = this.steps.get(n.pc)!; b.last = -1; for (const r of b.ops) r.pc = -1; l.pop(); if (!l.length) this.steps.delete(n.pc); }
      }
    }
    return entry;
  }

  // ---- 停在一条指令上时要用的 ----
  private step: Step | null = null;
  /** 各个作用域怎么走得到：看作用域变量现在指着哪个对象（进出一层就换） */
  private readonly nests = new Map<string, Held[]>();
  private fixedAt: Held[] = [];
  private slotsAt: { layout: Layout; slot: number; v: Res }[] = [];
  private watch(n: Node, st: State): void {
    const p = n.point!, depth = st.frames.length - 1, w = this.w, m = this.m, was = this.steps.get(n.pc);
    if (was && was.length >= 8) return;
    if (!this.home) { this.home = p.node; this.codeAt = typeof p.code === 'string' ? this.look(st, p.code) : undefined; this.fixedAt = this.given(st, p); }
    const root = p.scopes.map((x) => { const v = this.look(st, x); return v instanceof Ref ? v.id : ''; }).join();
    let nest = this.nests.get(root);
    if (!nest) this.nests.set(root, nest = this.nested(st, p));
    const held: Held[] = [], where: NonNullable<ReturnType<Lifter['locate']>>[] = [], real = (q: State, v: unknown): unknown => (v instanceof Ref ? m.h(q, v).res : v);
    // 对象已经扔掉了的，就是不在原处
    const now = (q: State, at: NonNullable<ReturnType<Lifter['locate']>>): unknown => { try { return real(q, this.read(q, at)); } catch (e) { if (e instanceof Fail) return NO; throw e; } };
    const put = (path: string, at: ReturnType<Lifter['locate']>, deep: number, rel?: number): void => { const r = at && real(st, this.read(st, at)); if (!(r instanceof Res) || (r.op !== 'arg' && FREE.has(r.op))) return;
      // 汇合处的变量抄到了别的格里：它自己可能已经变了
      if (r.phi && r.from.slice(r.from.indexOf('|') + 1) !== (deep < 0 ? 's:' + path : 'stack#' + (at as { key: number }).key)) return;
      held.push([w.page(path), r, deep, undefined, rel]); where.push(at!); };
    for (const x of p.soft) put(x, this.locate(st, x), -1);
    // 参数直接放在解释器的局部变量里的：程序可能把那一格改成别的，现在还是它才算
    for (const { layout, slot, v } of this.slotsAt) { let e = st.top.env; while (e && m.h(st, e).layout !== layout) e = m.h(st, e).up; if (e && m.h(st, e).list![slot] === v) { held.push([layout.names[slot], v, -1]); where.push({ env: e, slot }); } }
    // 只看栈顶上十几格（造大数组的会先压几千个）
    const k = p.stack, arr = k && this.look(st, k.arr), h = arr instanceof Ref && st.heap.has(arr.id) ? m.h(st, arr) : null, top = (q: State, f: Frame): number => { try { if (k?.ptr) return Number(this.look(q, k.ptr, f)); const x = k && this.look(q, k.arr, f); return x instanceof Ref ? Number(m.lengthOf(m.h(q, x))) : NaN; } catch (e) { if (e instanceof Fail) return NaN; throw e; } }, sp = top(st, st.top);
    if (k && h?.list) { const floor = h.floor ?? 0; let i = k.ptr === null ? h.list.length - 1 : Number(this.look(st, k.ptr)) + k.top; for (let d = 0; d < 16 && (i - floor) * k.dir >= 0 && i >= 0 && i < h.list.length; d++, i -= k.dir) put(k.arr, { ref: arr as Ref, key: i }, d, i - sp); }
    const step: Step = this.step = { through: [], sure: -1, bad: null, held, tables: nest, fixed: this.fixedAt };
    if (was) was.push(step); else this.steps.set(n.pc, [step]);
    const pc = this.locate(st, p.pc);
    // 解释器自己这一层的、它直接调用的那一层的（处理函数）；再往里是解码函数之类，没有用
    let near = 0, calls = 0;
    m.trail = (x, q) => {
      const deep = q.frames.length - 1 - depth, list = step.through;
      if (deep < 0 || deep > 1) return;
      if (list.includes(x)) { (step.bad ??= new Set()).add(x); return; }
      if (x.type === 'CallExpression' || x.type === 'NewExpression' ? ++calls > 16 : list.length >= 90) return;
      if (deep && ++near > 12) return;
      if (step.sure < 0 && acted(q)) step.sure = list.length;
      list.push(x);
      let s = w.spotted.get(x);
      if (s === undefined) { try { s = this.spot(q, q.frames[depth], p, n.pc); if (s) s.shift = (top(q, q.frames[depth]) - sp) || 0; } catch (e) { if (!(e instanceof Fail)) throw e; s = null; } w.spotted.set(x, s); }
      if (!s) return;
      if (!pc || now(q, pc) !== n.pc + s.off) { (step.bad ??= new Set()).add(x); return; }
      if (s.checks >= 8) return;
      s.checks++;
      held.forEach(([path, v, d], i) => { if (now(q, where[i]) !== v) { if (d < 0) s!.gone.add(path); else s!.lost |= 1 << d; } });
    };
  }
  /** 从这里起，走哪边要看程序的值 */
  private forked(): void { if (this.step && this.step.sure < 0) this.step.sure = this.step.through.length; }
  /** 各个作用域（外面几层、装一个变量的小盒子也是）怎么走得到 */
  private nested(st: State, p: Point): Held[] {
    const m = this.m, out: Held[] = [], seen = new Set<number>(), chained = this.w.chained;
    const go = (v: unknown, path: string, deep: number): void => {
      if (!(v instanceof Ref) || seen.has(v.id) || deep > 6) return;
      const h = m.h(st, v);
      if (h.res || h.data || h.name || (h.cls !== 'arr' && h.cls !== 'obj')) return;
      seen.add(v.id);
      const skip = new Set<string>();
      if (h.vars) out.push([path, h.vars, -1, skip]);
      if (h.list) for (let i = 0; i < h.list.length; i++) if (h.list[i] instanceof Ref) { skip.add(String(i)); go(h.list[i], path + '[' + i + ']', deep + 1); }
      if (h.props) for (const [k, x] of h.props) if (x instanceof Ref) { skip.add(k); go(x, path + member(k), deep + 1); }
      // 一层层的作用域用原型链套着：里层没有的名字会读到外层去，各层分开读
      if (h.proto instanceof Ref) { chained.add(path); go(h.proto, 'Object.getPrototypeOf(' + path + ')', deep + 1); }
    };
    for (const x of p.scopes) go(this.look(st, x), this.w.page(x), 0);
    return out;
  }
  /** 刚进函数时：参数、参数表、this 放在哪（一个函数里只看一次） */
  private given(st: State, p: Point): Held[] {
    const m = this.m, out: Held[] = [], names = new Set<string>(), seen = new Set<number>(), shared = p.stack && this.look(st, p.stack.arr);
    // 放在操作数栈上的：每条指令单独看（held）
    if (shared instanceof Ref) seen.add(shared.id);
    this.slotsAt = [];
    const go = (v: unknown, path: string, deep: number): void => {
      if (v instanceof Res) { if (v.op === 'arg' || v.op === 'this' || v.op === 'arguments') out.push([path, v, -1]); return; }
      if (!(v instanceof Ref) || seen.has(v.id)) return;
      const h = m.h(st, v);
      if (h.isArgs || h.argsLike) { out.push([path, ALL_ARGS, -1]); return; }
      if (h.res || h.data || h.name || (h.cls !== 'arr' && h.cls !== 'obj')) return;
      seen.add(v.id);
      if (deep > 3 || (h.list?.length ?? 0) > 200) return;
      h.list?.forEach((x, i) => { if (typeof x === 'object' && x !== null) go(x, path + '[' + i + ']', deep + 1); });
      if (h.props) for (const [k, x] of h.props) if (typeof x === 'object' && x !== null) go(x, path + member(k), deep + 1);
    };
    for (let e = st.top.env; e && st.heap.has(e); e = m.h(st, e).up) {
      const h = m.h(st, e);
      if (h.layout && h.list) for (let i = 0; i < h.layout.names.length; i++) { const name = h.layout.names[i]; if (names.has(name)) continue; names.add(name); const v = h.list[i]; if (v instanceof Res) { if (v.op === 'arg' || v.op === 'this') this.slotsAt.push({ layout: h.layout, slot: i, v }); } else go(v, name, 0); }
    }
    go(st.top.self, 'this', 0);
    return out;
  }
  /** 在现在停着的地方怎么读指令指针和字节码。处理函数另写成一个函数的：从它自己看得见的变量里找 */
  private spot(st: State, home: Frame, p: Point, pc: number): Spotted | null {
    const at = this.locate(st, p.pc, home), v = at && this.read(st, at), c = typeof p.code === 'string' ? this.locate(st, p.code, home) : null;
    if (!at || typeof v !== 'number') return null;
    const rest = { off: v - pc, shift: 0, lost: 0, gone: new Set<string>(), checks: 0 };
    if (st.top === home) return { pc: this.w.page(p.pc), code: typeof p.code === 'string' ? this.w.page(p.code) : null, ...rest };
    const text = this.seenAs(st, at);
    return text === null ? null : { pc: text, code: c && this.seenAs(st, c), ...rest };
  }
  /** 这一格从现在执行着的函数里怎么读 */
  private seenAs(st: State, at: NonNullable<ReturnType<Lifter['locate']>>): string | null {
    const m = this.m, names = new Set<string>(), key = 'ref' in at ? (typeof at.key === 'number' ? '[' + at.key + ']' : '.' + at.key) : '';
    if ('ref' in at && st.top.self instanceof Ref && st.top.self.id === at.ref.id) return 'this' + key;
    for (let e = st.top.env; e; e = m.h(st, e).up) {
      const h = m.h(st, e), layout = h.layout;
      if (!layout) continue;
      for (let i = 0; i < layout.names.length; i++) {
        const name = layout.names[i];
        if (names.has(name)) continue;
        names.add(name);
        if ('env' in at ? at.env === e && at.slot === i : h.list?.[i] instanceof Ref && (h.list[i] as Ref).id === at.ref.id) return name + key;
      }
    }
    return null;
  }
  // ---- 状态里的东西 ----
  /** 变量路径（vm.stack、d[7]）在这份状态里是哪一格 */
  private locate(st: State, path: string, f: Frame = st.top): { env: number; slot: number } | { ref: Ref; key: string | number } | null {
    const { root, rest } = segs(path), m = this.m;
    let at: { env: number; slot: number } | { ref: Ref; key: string | number } | null = null;
    let v: any;
    if (root === 'this') v = f.self;
    else {
      const held = this.w.ses.roots.get(root);
      // 递归分发的写法：状态就是参数
      const layout = held?.layout ?? f.code.layout, slot = held ? held.slot : layout.names.indexOf(root);
      if (slot < 0) return null;
      let e = f.env;
      while (e && m.h(st, e).layout !== layout) e = m.h(st, e).up;
      if (!e) e = m.outerEnv(layout);
      at = { env: e, slot };
      v = m.h(st, e).list![slot];
      if (v === undefined && m.h(st, e).kind === 'outer') v = m.outerValue(layout, slot);
    }
    for (const k of rest) {
      if (!(v instanceof Ref)) return null;
      const h = m.h(st, v);
      at = { ref: v, key: k };
      v = typeof k === 'number' && h.cls === 'arr' ? m.at(h, k) : h.props?.get(String(k));
    }
    return at;
  }
  private read(st: State, at: NonNullable<ReturnType<Lifter['locate']>>): any {
    if ('env' in at) { const h = this.m.h(st, at.env), v = h.list![at.slot]; return v === undefined && h.kind === 'outer' ? this.m.outerValue(h.layout!, at.slot) : v; }
    const h = this.m.h(st, at.ref);
    return typeof at.key === 'number' && h.cls === 'arr' ? this.m.at(h, at.key) : h.props?.get(String(at.key));
  }
  private write(st: State, at: NonNullable<ReturnType<Lifter['locate']>>, v: any): void {
    if ('env' in at) { this.m.w(st, at.env).list![at.slot] = v; return; }
    const h = this.m.w(st, at.ref);
    if (typeof at.key === 'number' && h.cls === 'arr') { if (!h.list) { h.list = this.m.itemsOf(h); h.data = null; } h.list[at.key] = v; } else (h.props ??= new Map()).set(String(at.key), v);
  }
  private look(st: State, path: string, f: Frame = st.top): any { const at = this.locate(st, path, f); return at ? this.read(st, at) : undefined; }

  /** 到了分发的地方，操作数栈、累加器里的值整理成统一的样子。at：哪个位置的哪一格 */
  private settle(st: State, v: any, at: string): V {
    if (!(v instanceof Ref)) return v;
    const h = this.m.h(st, v);
    if (h.res) return h.res;
    if (h.vars || h.cls === 'glob' || h.isArgs || h.infra || h.argsLike) return v;
    if (h.cls === 'nat' && !h.from) return v;
    // 写死的数据（字节码、常量表里的数组）：解释器自己在用，程序用到时再写出来
    if (!st.heap.has(v.id) && !h.name && h.cls !== 'fn') return v;
    // 访问器里是解释器自己的函数（对全局变量的引用）：接着在机器里用
    if (h.acc) return v;
    if (h.kept && !this.eager.has(at)) return v;
    if (this.keep.has(at) && !this.eager.has(at) && st.heap.has(v.id) && (h.cls === 'arr' || h.cls === 'obj')) { this.m.w(st, v).kept = true; return v; }
    const r = this.m.toRes(st, v);
    if (r instanceof Res && (r.op === 'array' || r.op === 'object')) r.site ||= at;
    return r;
  }
  /** 作用域、寄存器：里面的各格从此是程序的变量 */
  private contain(st: State, r: V, tag: string, count: { n: number }, entering: boolean): void {
    if (!(r instanceof Ref)) return;
    const m = this.m, h = m.h(st, r);
    if (h.vars) {
      // 看过的作用域里，刚放进去的小盒子
      if (m.boxes) for (const x of h.cls === 'arr' ? h.list ?? [] : h.props?.values() ?? []) if (x instanceof Ref && m.h(st, x).boxOf && !m.h(st, x).vars) this.contain(st, x, tag, count, entering);
      return;
    }
    if (h.res || h.name || h.isArgs || h.argsLike || (h.cls !== 'arr' && h.cls !== 'obj') || h.acc || !st.heap.has(r.id)) return;
    const w = m.w(st, r), keep = (x: V): boolean => { if (!(x instanceof Ref)) return false; const q = m.h(st, x); return !q.res && !q.name && (q.cls === 'glob' || q.isArgs || q.argsLike !== null || q.vars !== null || ((entering || q.boxOf !== null) && (q.cls === 'arr' || q.cls === 'obj'))); };
    if (!w.vars) {
      const table = w.vars = this.w.table(this.id, tag + '#' + count.n++);
      this.nests.clear();
      this.tables.add(table);
      const moved: [string, V][] = [];
      if (w.cls === 'arr') { const l = m.itemsOf(w); w.data = null; w.list = l.map((x, i) => { if (keep(x)) return x; if (x !== undefined) moved.push([String(i), x]); else m.varAt(w, String(i), true); return undefined; }); } else for (const [k, x] of [...(w.props ?? [])]) if (!keep(x) && !(x !== undefined && isPrim(x) && !w.boxOf && !table.varying?.has(k))) { w.props!.delete(k); if (x !== undefined) moved.push([k, x]); else m.varAt(w, k, true); }
      // 中途新建的：每次进来都是新的一份
      if (!entering) { const s = m.emit(st, 'newscope', [], table); this.scopes.set(s, table); }
      for (const [k, x] of moved) {
        const v = m.varAt(w, k, true)!;
        // 参数原样放进一格：那一格就是参数本身
        m.fill(v, x, true);
        if (entering && x instanceof Res && x.op === 'arg' && (!this.params.has(x.x) || this.params.get(x.x) === v)) { this.params.set(x.x, v); continue; }
        m.emit(st, 'setv', [m.toRes(st, x)], v);
      }
    }
    // 外层作用域（一格、一个成员，或者原型）、小盒子也是
    for (const x of [...(w.cls === 'arr' ? w.list! : w.props?.values() ?? []), ...(w.proto instanceof Ref ? [w.proto] : [])]) this.contain(st, x, tag, count, entering);
  }

  /** 各层变量里原来的函数 */
  private readonly firstFns = new Map<string, Ref>();
  /** 辅助函数第一次调用时把自己换成另一个版本（Babel 的 _typeof）：效果一样，仍按原来的算，不然换没换过要分成两份 */
  private helpers(st: State, entering: boolean): void {
    const m = this.m, u = this.w, seen = new Set<number>();
    for (const q of st.frames) for (let e = q.env; e && !seen.has(e); e = m.h(st, e).up) {
      seen.add(e);
      if (!entering && !st.heap.has(e)) continue;
      const h = m.h(st, e);
      if (!h.layout || !h.list || h.layout === st.top.code.layout) continue;
      for (let i = 0; i < h.list.length; i++) {
        const v: any = h.list[i];
        if (!(v instanceof Ref)) continue;
        const k = e + ':' + i, was = this.firstFns.get(k);
        if (!was) { if (m.h(st, v).cls === 'fn') this.firstFns.set(k, v); continue; }
        if (was.id === v.id) continue;
        const home = m.base.get(was.id) ?? st.heap.get(was.id);
        // 是它自己的代码把这个名字换掉的
        if (home?.code && u.writesTo(home.code.node, h.layout, i)) m.w(st, e).list![i] = was;
      }
    }
  }
  /** 外面几层函数里，catch (e) 已经走完的 e：没人再用，留着会把同一个位置分成两份 */
  private spent(st: State): void {
    const m = this.m, u = this.w.unit;
    for (const q of st.frames.slice(0, -1)) {
      const h = st.heap.get(q.env);
      if (!h?.layout || !h.list) continue;
      let at: t.Node | null | undefined;
      for (let i = 0; i < h.list.length; i++) {
        const c = h.layout.at[i];
        if (h.list[i] === undefined || !t.isCatchClause(c)) continue;
        // 现在执行到的地方在不在这个 catch 里面
        if (at === undefined) { let k = q.ip - 1; while (k >= 0 && !q.code.ins[k].n) k--; at = k >= 0 ? q.code.ins[k].n : null; }
        let inside = at === null;
        for (let p: t.Node | null = at; p && !inside; p = u.parentOf(p)) if (p === c) inside = true;
        if (!inside) m.w(st, q.env).list![i] = undefined;
      }
    }
  }
  private whereOf(st: State, p: Point | null, pc: number): string { let w = ''; for (const f of st.frames) w += f.code.id + ':' + f.ip + '>'; return w + (p ? '@' + pc : ''); }

  /** 到了分发的地方：清掉临时变量，把栈上、作用域里的东西整理成统一的样子。返回指令指针 */
  private tidy(st: State, p: Point, exc: V): { pc: number; where: string } {
    const m = this.m, f = st.top, entering = !st.entered;
    st.entered = true;
    m.dropArgs(st);
    const pc = this.look(st, p.pc);
    if (pc instanceof Res) this.records(pc);
    if (typeof pc !== 'number') throw new Fail('跳到了算不出来的位置', pc instanceof Res ? pc.n : null);
    // 走到字节码外面去了（从页面读到的数据不对）：再走也没有指令
    const code = typeof p.code === 'string' ? this.look(st, p.code) : undefined, size = typeof p.code === 'number' ? p.code : typeof code === 'string' ? code.length : code instanceof Ref ? m.lengthOf(m.h(st, code)) : 0;
    if (size && pc > size + 4) throw new Fail('走到了字节码外面');
    m.place = pc;
    this.homes.set(p, f.code.layout); this.w.ran.add(t.isFunction(p.node) ? p.node : this.w.unit.enclosingFunction(p.node));
    const where = this.whereOf(st, p, pc);
    if (t.isLoop(p.node)) for (let e = f.env; e; e = m.h(st, e).up) {
      const h = m.h(st, e);
      if (h.kind === 'outer' && !st.heap.has(e)) break;
      if (h.layout && h.list) for (let i = 0; i < h.list.length; i++) if (h.list[i] !== undefined && !((h.list[i] as any) instanceof Slot) && !p.live(h.layout, i)) m.w(st, e).list![i] = undefined;
      if (h.layout === f.code.layout) break;
    }
    if (entering) { m.commit(st); this.argsLike(st, f.env, p); this.infra(st, f.env); this.data(st, p); }
    const first = entering;
    if (st.frames.length > 1) this.spent(st);
    this.helpers(st, entering);
    const count = { n: 0 };
    for (const s of p.scopes) this.contain(st, this.look(st, s), entering ? 'in' : String(pc), count, entering);
    m.boxes = false;
    if (p.stack) this.tidyStack(st, p, where, exc);
    if (p.shared.size) this.slots(st, p, entering);
    for (const s of p.soft) {
      const at = this.locate(st, s);
      if (!at) continue;
      const v = this.read(st, at);
      if (v instanceof Slot) continue;
      const n = this.settle(st, v, where + '|s:' + s);
      if (n !== v) this.write(st, at, n);
    }
    if (this.explicit.size) this.pour(st, p, where, pc);
    if (first) this.still(st, p);
    return { pc, where };
  }
  /** 解释器自己用的对象（作用域、参数对象、全局对象） */
  private machinery(st: State, v: any): boolean { if (!(v instanceof Ref)) return false; const h = this.m.h(st, v); return !h.res && (h.vars !== null || h.cls === 'glob' || h.isArgs || h.infra || h.argsLike !== null || h.still !== null || this.w.stacks.has(v.id)); }
  /** 解释器照着 arguments 造的对象：length 就是 arguments.length */
  private argsLike(st: State, env: number, p: Point): void {
    const m = this.m, seen = new Set<number>();
    // 作用域对象自己带 length 的（参数也放在里面）：还是作用域
    const scopes = new Set(p.scopes.map((s) => this.look(st, s)).filter((v): v is Ref => v instanceof Ref).map((v) => v.id));
    /** 只有下标和 length 的才是；还记着别的（第几层、外面那层）的是作用域 */
    const bare = (h: H): boolean => [...(h.props?.keys() ?? []), ...(h.acc?.keys() ?? [])].every((k) => k === 'length' || k === 'callee' || /^\d+$/.test(k));
    const go = (v: any): void => {
      if (!(v instanceof Ref) || seen.has(v.id) || !st.heap.has(v.id)) return;
      seen.add(v.id);
      const h = m.h(st, v), n = h.cls === 'obj' ? h.props?.get('length') : undefined;
      if (this.realArgs && n instanceof Res && n.op === 'arglen' && !scopes.has(v.id) && bare(h)) { const alias = !!h.acc?.size; m.w(st, v).argsLike = alias ? 'alias' : 'plain'; if (alias) this.aliased = true; return; }
      (h.list ?? []).forEach(go); h.props?.forEach(go);
    };
    for (let e = env; e && st.heap.has(e); e = m.h(st, e).up) m.h(st, e).list!.forEach(go);
  }
  private aliased = false;
  /** 程序改过仿的参数表：不能当成 arguments，里面放着什么要一直看着 */
  private realArgs = true;
  /** 程序的值写进了一个不认识的对象：那是没认出来的作用域，从最外面的函数重来 */
  private stray(st: State, o: Ref, h: H): void {
    if (h.argsLike === 'plain') { this.realArgs = false; throw new Again('改过仿的参数表'); }
    const m = this.m, f = st.top, p = [...this.homes.keys()].find((q) => this.homes.get(q) === f.code.layout), e = p && m.h(st, f.env);
    if (!p || !e?.list || (p.stack && this.look(st, p.stack.arr) instanceof Ref && this.look(st, p.stack.arr).id === o.id)) return;
    // 哪个局部变量走得到它（scope、scope.$0）
    const reach = (v: unknown, seen: Set<number>, d: number): boolean => { if (!(v instanceof Ref) || seen.has(v.id) || d > 6) return false; if (v.id === o.id) return true; seen.add(v.id); const q = m.h(st, v); return (q.cls === 'obj' || q.cls === 'arr') && !this.w.stacks.has(v.id) && [...(q.list ?? []), ...(q.props?.values() ?? []), q.proto].some((x) => reach(x, seen, d + 1)); };
    const at = e.list.findIndex((v) => reach(v, new Set(), 0));
    if (at < 0) return;
    const name = f.code.layout.names[at];
    if (p.scopes.includes(name)) return;
    p.scopes.push(name); p.soft = p.soft.filter((x) => x !== name);
    throw Object.assign(new Again('没认出来的作用域 ' + name), { by: this.w.root });
  }
  /** 进函数时就有的数组、对象都是解释器自己的（参数表、带进来的一组盒子），不是程序造的 */
  private infra(st: State, env: number): void {
    const m = this.m, seen = new Set<number>();
    const go = (v: any): void => { if (!(v instanceof Ref) || seen.has(v.id) || !st.heap.has(v.id)) return; seen.add(v.id); const h = m.h(st, v); if (h.res || (h.cls !== 'arr' && h.cls !== 'obj')) return; if (!h.infra) m.w(st, v).infra = true; (h.list ?? []).forEach(go); h.props?.forEach(go); };
    for (let e = env; e && st.heap.has(e); e = m.h(st, e).up) m.h(st, e).list!.forEach(go);
  }
  /** 进函数时解出来的大块数据（字节码、常量表是局部变量的）：内容一样的统一成底层的同一份，键里只写编号 */
  private data(st: State, p: Point): void {
    const m = this.m, w = this.w, seen = new Set<number>();
    // 程序的变量、操作数栈不是数据
    for (const s of [...p.scopes, ...(p.stack ? [p.stack.arr] : [])]) { const v = this.look(st, s); if (v instanceof Ref) seen.add(v.id); }
    const text = (v: any, left: { n: number }): string | null => {
      if (--left.n < 0) return null;
      if (isPrim(v)) return typeof v + JSON.stringify(v) + '|';
      if (!(v instanceof Ref)) return null;
      const h = m.h(st, v);
      if (!st.heap.has(v.id)) return '#' + v.id + '|';
      if (h.cls !== 'arr' || h.res || h.vars || h.props?.size || h.len !== undefined || h.isArgs || h.proto !== 'default') return null;
      let out = h.kind + '[';
      for (const x of h.list ?? h.data ?? []) { const q = text(x, left); if (q === null) return null; out += q; }
      return out + ']';
    };
    const swap = (v: any): any => {
      if (!(v instanceof Ref) || !st.heap.has(v.id)) return v;
      const h = m.h(st, v);
      if (seen.has(v.id)) return v;
      if (h.cls === 'arr' && m.lengthOf(h) >= 32 && (h.list ?? []).every((x) => x !== undefined)) {
        const t0 = text(v, { n: 2_000_000 });
        if (t0 !== null) { let r = w.data.get(t0); if (!r) { const keep = (x: V): V => { if (!(x instanceof Ref) || !st.heap.has(x.id)) return x; const c = m.h(st, x).copy(0); c.infra = false; c.list = m.itemsOf(c).map(keep); c.data = null; return m.newBase(c); }; r = keep(v) as Ref; w.data.set(t0, r); } return r; }
      }
      visit(v.id);
      return v;
    };
    const visit = (id: number): void => {
      if (!id || seen.has(id) || !st.heap.has(id)) return;
      seen.add(id);
      const h = m.h(st, id);
      if (h.list) for (let i = 0; i < h.list.length; i++) { const x = h.list[i], y = swap(x); if (y !== x) m.w(st, id).list![i] = y; }
      for (const [k, x] of h.props ?? []) { const y = swap(x); if (y !== x) m.w(st, id).props!.set(k, y); }
      visit(h.env); visit(h.up);
    };
    for (const f of st.frames) { visit(f.env); if (f.args instanceof Ref) visit(f.args.id); }
  }
  /** 走到过的分发的地方，各在哪个函数里（它的变量表） */
  private readonly homes = new Map<Point, Layout>();
  /** 流到程序里的函数用到了解释器函数自己的局部变量：那是共用的变量（造完以后还会改），不是造的时候抄一份 */
  private sharedBy(f: t.Node): void {
    let hit = false;
    const refs = this.w.outerRefs(f);
    for (const [p, l] of this.homes) for (const k of refs) if (k.startsWith(l.id + ':') && !p.shared.has(k) && !p.inner.has(k) && this.w.writesTo(p.node, l, Number(k.slice(k.indexOf(':') + 1)))) { p.shared.add(k); hit = true; }
    if (hit) throw new Again('和里面的函数共用的变量');
  }
  private readonly checked = new Set<t.Node>();
  /**
   * 进函数时已经在的东西（混淆层的代理函数、常量表、外面几层的变量）以后基本不变：放进底层，位置的键里只写编号。
   * 编号由先后和内容定，每一遍都一样；哪份状态改了它，那份就照旧整个写
   */
  private still(st: State, p: Point): void {
    const m = this.m, f = st.top, skip = new Set<number>(), list: number[] = [], index = new Map<number, number>();
    for (const s of [p.pc, ...(p.stack ? [p.stack.arr, ...(p.stack.ptr ? [p.stack.ptr] : [])] : []), ...p.scopes, ...p.soft]) { const at = this.locate(st, s), v = at ? this.read(st, at) : undefined; if (at && 'ref' in at) skip.add(at.ref.id); if (v instanceof Ref) skip.add(v.id); }
    for (let e = f.env; e && st.heap.has(e); e = m.h(st, e).up) { skip.add(e); if (m.h(st, e).layout === f.code.layout) break; }
    const kids = (h: H): number[] => { const out: number[] = [], see = (v: unknown): void => { if (v instanceof Ref) out.push(v.id); }; h.list?.forEach(see); h.props?.forEach(see); h.acc?.forEach((a) => { see(a.get); see(a.set); }); h.map?.forEach(([x, y]) => { see(x); see(y); }); if (h.bound) { see(h.bound.fn); see(h.bound.self); h.bound.args.forEach(see); } if (h.from) see(h.from[0]); see(h.proto); see(h.self); see(h.len); if (h.env) out.push(h.env); if (h.up) out.push(h.up); return out; };
    const todo: number[] = [];
    for (const q of st.frames) { if (q.env) todo.push(q.env); for (const v of [q.self, q.args, q.callee, q.made, ...q.st]) if (v instanceof Ref) todo.push(v.id); }
    while (todo.length) { const id = todo.shift()!; if (index.has(id) || !st.heap.has(id)) continue; index.set(id, list.length); list.push(id); todo.push(...kids(m.h(st, id))); }
    // 值不固定的、解释器要改的：照旧
    const moving = (v: unknown): boolean => v instanceof Slot || (v instanceof Res && fixed(v) === null);
    // 底层已经有的（外面那个函数的、脚本里的）不能覆盖
    const fixedOnes = new Set(list.filter((id) => { const h = m.h(st, id); return !skip.has(id) && (!m.base.has(id) || this.mine.has(id)) && !h.vars && !h.res && h.cls !== 'iter' && h.cls !== 'map' && !(h.list ?? []).some(moving) && ![...(h.props?.values() ?? [])].some(moving) && !moving(h.self) && !moving(h.len) && !(h.bound && [h.bound.self, ...h.bound.args].some(moving)); }));
    const sig = new Map<number, string>(), name = (v: unknown): string => (v instanceof Ref ? (index.has(v.id) ? '@' + index.get(v.id) : '#' + v.id) : fixed(v) ?? '?');
    for (const id of fixedOnes) { const h = m.h(st, id); sig.set(id, [h.cls, h.kind, h.nat, h.code?.id ?? '', h.layout?.id ?? '', h.argsLike ?? '', (h.list ?? []).map(name).join(','), [...(h.props ?? [])].map(([k, v]) => k + '=' + name(v)).join(','), [...(h.acc ?? [])].map(([k, a]) => k + name(a.get) + name(a.set)).join(','), name(h.proto as V), name(h.self), h.env ? name(new Ref(h.env)) : '', h.up ? name(new Ref(h.up)) : '', h.bound ? [h.bound.fn, h.bound.self, ...h.bound.args].map(name).join(',') : ''].join('|')); }
    /** 带着这个函数自己才有意义的值（this、参数、带进来的）：里面的函数用它要先换 */
    const local = (v: unknown): boolean => v instanceof Res && v.op !== 'builtin' && v.op !== 'globalThis', holds = new Map<number, boolean>();
    for (const id of fixedOnes) { const h = m.h(st, id); holds.set(id, (h.list ?? []).some(local) || [...(h.props?.values() ?? [])].some(local) || [...(h.acc?.values() ?? [])].some((a) => local(a.get) || local(a.set)) || (h.map ?? []).some(([x, y]) => local(x) || local(y)) || local(h.self) || local(h.len) || local(h.proto) || !!(h.bound && [h.bound.fn, h.bound.self, ...h.bound.args].some(local)) || !!(h.from && local(h.from[0])) || h.res !== null); }
    for (const id of fixedOnes) {
      // 从它走得到的、会变的对象
      let caps = holds.get(id)!;
      const outs: number[] = [], seen = new Set<number>([id]), go = [...kids(m.h(st, id))];
      // 中间隔着外面那个函数放进底层的：它后面会变的也要算上
      while (go.length) { const x = go.shift()!; if (seen.has(x)) continue; seen.add(x); if (!st.heap.has(x)) { const q = m.base.get(x)?.still; if (q) { caps ||= q.caps; go.push(...q.outs); } continue; } if (fixedOnes.has(x)) { caps ||= holds.get(x)!; go.push(...kids(m.h(st, x))); } else outs.push(x); }
      (m.h(st, id) as any).pendingStill = { token: 'S' + index.get(id) + ':' + this.w.sigOf(sig.get(id)!), outs, caps };
    }
    const own = st.own();
    for (const id of fixedOnes) { this.mine.add(id); const h = own.heap.get(id)!, c = h.copy(0); c.still = (h as any).pendingStill; delete (h as any).pendingStill; delete (c as any).pendingStill; m.base.set(id, c); own.heap.delete(id); }
  }
  /** 这个函数放进底层的 */
  private readonly mine = new Set<number>();
  /** 里面的函数也在用的局部变量：从此按变量读写 */
  private slots(st: State, p: Point, entering: boolean): void {
    const m = this.m, f = st.top, table = this.w.table(this.id, 'locals');
    this.tables.add(table);
    for (let e = f.env; e; e = m.h(st, e).up) {
      const h = m.h(st, e), id = h.layout!.id;
      if (!st.heap.has(e)) break;
      for (let i = 0; i < h.layout!.names.length; i++) {
        const key = id + ':' + i;
        if (!p.shared.has(key)) continue;
        const v: any = m.h(st, e).list![i];
        // 解释器自己的东西（字节码、常量表、作用域）、执行字节码时不会再改的，不是程序的变量
        if (v instanceof Slot || p.inner.has(key) || !this.w.writesTo(p.node, h.layout!, i) || this.machinery(st, v) || (v instanceof Ref && !st.heap.has(v.id))) continue;
        let x = table.get(key);
        if (!x) { x = new Var(++m.varIds, '', true); x.by = this.id; table.set(key, x); }
        if (v === undefined && entering) { /* 还没有赋值 */ } else if (entering && v instanceof Res && v.op === 'arg' && (!this.params.has(v.x) || this.params.get(v.x) === x)) this.params.set(v.x, x);
        else m.emit(st, 'setv', [m.toRes(st, v)], x);
        m.w(st, e).list![i] = new Slot(x) as any;
      }
      if (h.layout === f.code.layout) break;
    }
  }
  private spotOf(at: NonNullable<ReturnType<Lifter['locate']>>): string { return 'env' in at ? 'v' + at.env + '.' + at.slot : 'o' + at.ref.id + '.' + at.key; }
  private tidyStack(st: State, p: Point, where: string, exc: V): void {
    const m = this.m, k = p.stack!, a = this.look(st, k.arr);
    if (!(a instanceof Ref)) throw new Fail('找不到操作数栈');
    this.w.stacks.add(a.id);
    // 常见的情形：只在上面压了几个基本类型、残余运算。下面整理过的不用再看，几千项的栈也不慢
    let h0 = m.h(st, a), at0 = k.ptr ? this.locate(st, k.ptr) : null, top0 = at0 ? this.read(st, at0) : m.lengthOf(h0);
    if (k.dir > 0 && at0 && typeof top0 === 'number') {
      if (h0.floor === null) { m.w(st, a).floor = top0; h0 = m.h(st, a); } else if (top0 < h0.floor) { top0 = this.refloor(st, a, k.top, at0, top0, h0.floor); h0 = m.h(st, a); at0 = this.locate(st, k.ptr!); }
    }
    if (k.dir > 0 && exc === undefined && h0.list && typeof top0 === 'number') {
      const n = at0 ? Math.min(h0.list.length, Math.max(0, top0 + k.top + 1)) : h0.list.length;
      let i = Math.min(h0.settled, n);
      while (i < n && !(h0.list[i] instanceof Ref)) i++;
      if (i === n) { if (h0.list.length !== n || h0.settled !== n) { const w = m.w(st, a); w.list!.length = n; w.settled = n; } return; }
    }
    // 先在另一份上算好再放回去：写成残余代码时会复制状态，拿着旧的那份改会改到别人的
    const list = m.itemsOf(m.h(st, a));
    const ptr = k.ptr ? this.locate(st, k.ptr) : null;
    const top = ptr ? this.read(st, ptr) : list.length;
    if (typeof top !== 'number') throw new Fail('栈的高度算不出来');
    // 用到哪里：往上长的到栈顶为止；往下长的从栈顶到最初的位置
    if (ptr && k.dir > 0) { if (list.length > top + k.top + 1) list.length = Math.max(0, top + k.top + 1); } else if (ptr) for (let i = 0; i < Math.min(top + k.top, list.length); i++) list[i] = undefined;
    for (let i = 0; i < list.length; i++) if (list[i] instanceof Ref) list[i] = this.settle(st, list[i], where + '|stack#' + i);
    // 异常送到处理代码：抛的时候栈上剩的东西不一样多，下面没用的去掉
    // 异常不在栈上的（放在别的变量里）：剩多少都没用，按最少的那次算
    if (exc !== undefined && k.dir > 0) {
      const on = list.lastIndexOf(exc), at = on < 0 ? list.length : on;
      if (on < 0 || at === list.length - 1) {
        const was = this.heights.get(where);
        if (was === undefined) this.heights.set(where, at);
        else if (at < was) { this.heights.set(where, at); throw new Again('栈的高度'); } else if (at > was) { list.splice(was, at - was); if (ptr) this.write(st, ptr, top - (at - was)); }
      }
    }
    const w = m.w(st, a);
    w.list = list; w.data = null; w.settled = k.dir > 0 ? list.length : 0;
  }
  /** 弹得比压的多，栈指针越过了空栈的位置（有的编译器在循环里每圈多弹一次）：下面本来就没有东西，指针拉回起点，还有用的跟着挪 */
  private refloor(st: State, a: Ref, off: number, at: NonNullable<ReturnType<Lifter['locate']>>, top: number, floor: number): number {
    const m = this.m, w = m.w(st, a), get = (j: number): V => (j >= 0 ? m.at(w, j) : w.props?.get(String(j))), live: V[] = [];
    for (let j = top + off; get(j) !== undefined; j--) live.unshift(get(j));
    for (const q of [...(w.props?.keys() ?? [])]) if (/^-\d+$/.test(q)) w.props!.delete(q);
    const list = m.itemsOf(w), from = floor + off + 1;
    list.length = Math.max(0, Math.min(list.length, from));
    while (live.length && list.length < from) list.push(undefined);
    w.list = [...list, ...live]; w.data = null; w.settled = 0;
    this.write(st, at, floor + live.length);
    return floor + live.length;
  }
  /** 要当场写进变量的那几个值：和变量里现在的不一样就写一次 */
  private pour(st: State, p: Point, where: string, pc: number): void {
    const m = this.m;
    for (const s of this.describe(st, p, where, this.explicit).spots) {
      if (!this.explicit.has(s.id)) continue;
      const x = this.phi(s.id);
      if (s.v instanceof Res && s.v.phi === x) continue;
      // 别处还留着这个变量原来的值：先另外读出来
      const others = this.describe(st, p, where, this.explicit).spots.filter((o) => o.id !== s.id && o.v instanceof Res && o.v.phi === x);
      if (others.length) { const old = m.emit(st, 'getv', [], x); for (const o of others) o.set(st, old); }
      m.emit(st, 'setv', [s.v as V], x);
      const now = m.emit(st, 'getv', [], x);
      now.phi = x; now.pc = pc;
      s.set(st, now);
    }
  }
  private phi(id: string): Var { let v = this.phis.get(id); if (!v) { v = new Var(++this.m.varIds, '', true); this.phis.set(id, v); } this.own.add(v); return v; }

  // ---- 键 ----
  /** 状态里固定的部分写成一串；不固定的位置列出来。all：这几个位置不管固不固定都列 */
  private describe(st: State, p: Point | null, where: string, all: Set<string> | null = null): Seen {
    const m = this.m, out: string[] = [where], spots: Spot[] = [], soft = new Map<string, string>(), hard: [string, string][] = [], lazy: string[] = [];
    const seen = new Map<number, number>();
    const stack = p?.stack ? this.look(st, p.stack.arr) : undefined, stackId = stack instanceof Ref ? stack.id : undefined;
    // 位置的名字用路径写，不用对象的编号：编号每一遍都不同
    const softs = new Map<string, string>();
    for (const s of p?.soft ?? []) { const at = this.locate(st, s); if (at) softs.set(this.spotOf(at), 's:' + s); }
    const value = (v: any, id: string, isSoft: boolean, set: Spot['set']): void => {
      if (v instanceof Slot) { out.push('v' + v.v.id); return; }
      if (v instanceof Ref) {
        const h = m.h(st, v);
        if (!h.res) { if (isSoft && st.heap.has(v.id) && (h.cls === 'arr' || h.cls === 'obj') && !h.vars && !h.isArgs && !h.acc) lazy.push(id); object(v, id, id.startsWith('op')); return; }
        // 已经写成残余的：状态里还指着它，清理时要留下
        if (!seen.has(v.id)) seen.set(v.id, seen.size);
        v = h.res;
      }
      const k = fixed(v);
      // 栈上的：常数和不固定的算同一个位置，几次来的不一样就当成不固定的
      if (isSoft || this.eager.has(where + '|' + id)) {
        out.push('~');
        if (k === null) this.wide.add(where + '|' + id);
        if (k === null || all?.has(id) || this.wide.has(where + '|' + id)) spots.push({ id, v, set }); else soft.set(id, k);
        return;
      }
      if (k === null || all?.has(id)) { spots.push({ id, v, set }); out.push('?'); return; }
      hard.push([id, k]); out.push(k);
    };
    const back = (h: H, x: number): H['still'] => { const was = m.base.get(x); return was?.still && !differs(h, was) ? was.still : null; };
    /** part：正在算的式子里造到一半的数组、对象，里面各项也按「不一定固定」算 */
    const object = (r: Ref, id: string, part = false): void => {
      const n = seen.get(r.id);
      if (n !== undefined) { out.push('@' + n); return; }
      seen.set(r.id, seen.size);
      const h = m.h(st, r);
      // 压进去又弹出来、内容和原来一样的，还算没改过
      // 小的纯数据（[0, null]）按内容写：重新造的一份和原来那份一样
      const calm = h.still ?? (h.touched ? back(h, r.id) : null), plain = small(h);
      if (calm && !plain) { out.push(calm.token); for (const x of calm.outs) object(new Ref(x), id + '→' + x); return; }
      if (!plain && (!st.heap.has(r.id) || h.data)) { out.push('#' + r.id); return; }
      if (h.cls === 'env') { env(r.id, id); return; }
      if (h.cls === 'nat') { out.push(h.nat); return; }
      if (h.argsLike) { out.push('仿参数表'); return; }
      out.push(h.cls + (h.vars ? '!' + this.tableId(h.vars) : '') + h.kind + '{');
      const isStack = r.id === stackId;
      if (h.isArgs && h.len !== undefined) out.push('args');
      else if (h.list) h.list.forEach((x, i) => { if (x === undefined && !isStack && !part) return; const soft0 = softs.get('o' + r.id + '.' + i); out.push(i + '='); value(x, isStack ? 'stack#' + i : soft0 ?? id + '[' + i + ']', isStack || part || soft0 !== undefined, (s, y) => { m.w(s, r).list![i] = y; }); });
      if (isStack || h.list) out.push('n' + (h.list?.length ?? 0));
      for (const [k, x] of h.props ?? []) { const soft0 = softs.get('o' + r.id + '.' + k); out.push(k + '='); value(x, soft0 ?? id + '.' + k, part || soft0 !== undefined, (s, y) => { m.w(s, r).props!.set(k, y); }); }
      for (const [k, x] of h.acc ?? []) { if (x.get !== undefined) { out.push('get ' + k); value(x.get, id + '.get ' + k, false, (s, y) => { m.w(s, r).acc!.set(k, { ...x, get: y }); }); } if (x.set !== undefined) { out.push('set ' + k); value(x.set, id + '.set ' + k, false, (s, y) => { m.w(s, r).acc!.set(k, { ...x, set: y }); }); } }
      if (h.cls === 'fn') { out.push('code' + h.code!.id); env(h.env, id + '~'); if (h.self !== undefined) value(h.self, id + '.self', false, (s, y) => { m.w(s, r).self = y; }); }
      if (h.cls === 'iter') { out.push('at' + h.up); if (h.self !== undefined) value(h.self, id + '.self', false, (s, y) => { m.w(s, r).self = y; }); }
      if (h.bound) { const b = h.bound; value(b.fn, id + '.bound', false, (s, y) => { m.w(s, r).bound = { ...m.h(s, r).bound!, fn: y }; }); value(b.self, id + '.boundself', false, (s, y) => { m.w(s, r).bound = { ...m.h(s, r).bound!, self: y }; }); b.args.forEach((x, i) => value(x, id + '.arg' + i, false, (s, y) => { const q = m.h(s, r).bound!; m.w(s, r).bound = { ...q, args: q.args.map((z, j) => (j === i ? y : z)) }; })); }
      if (h.map && h.cls === 'map') h.map.forEach((e, i) => { value(e[0], id + '.k' + i, false, (s, y) => { const w = m.w(s, r); w.map![i] = [y, w.map![i][1]]; }); value(e[1], id + '.v' + i, false, (s, y) => { const w = m.w(s, r); w.map![i] = [w.map![i][0], y]; }); });
      if (h.proto === null) out.push('proto null'); else if (h.proto instanceof Ref) { out.push('proto'); object(h.proto, id + '.proto'); } else if (h.proto instanceof Res) { out.push('proto'); value(h.proto, id + '.proto', false, (s, y) => { m.w(s, r).proto = y; }); }
      out.push('}');
    };
    const env = (e: number, id: string): void => {
      if (!e) return;
      const n = seen.get(e);
      if (n !== undefined) { out.push('@' + n); return; }
      const h = m.h(st, e);
      seen.set(e, seen.size);
      const calm = h.still ?? (h.touched ? back(h, e) : null);
      if (calm) { out.push(calm.token); for (const x of calm.outs) object(new Ref(x), id + '→'); return; }
      if (!st.heap.has(e)) { out.push('#' + e); return; }
      out.push('env' + h.layout!.id + '(');
      const base = h.kind === 'outer' ? m.base.get(e)!.list! : null, mine = id + 'L' + h.layout!.id + '.';
      for (let i = 0; i < h.layout!.names.length; i++) {
        const x: any = h.list![i], soft0 = softs.get('v' + e + '.' + i);
        // 存着程序的值的：还没赋值的也算一个值，不然有没有赋过值会分成很多份
        if ((x === undefined && soft0 === undefined) || (base && base[i] === x)) continue;
        out.push(h.layout!.names[i] + '=');
        value(x, soft0 ?? mine + i, soft0 !== undefined, (s, y) => { m.w(s, e).list![i] = y; });
      }
      out.push(')');
      env(h.up, id);
    };
    st.frames.forEach((f, i) => {
      out.push('|' + i);
      f.st.forEach((x, j) => value(x, 'op' + i + '.' + j, true, (s, y) => { s.frames[i].st[j] = y; }));
      env(f.env, 'f' + i);
      if (f.self !== undefined) value(f.self, 'self' + i, false, (s, y) => { s.frames[i].self = y; });
      if (f.made !== undefined) value(f.made, 'made' + i, false, (s, y) => { s.frames[i].made = y; });
      if (f.args instanceof Ref) value(f.args, 'args' + i, false, () => undefined);
      if (f.callee instanceof Ref) value(f.callee, 'callee' + i, false, () => undefined);
      if (f.give) value(f.give.v, 'give' + i, false, (s, y) => { s.frames[i].give = { v: y }; });
      for (const h of f.tries) out.push('t' + h.ip + '/' + h.sp);
    });
    // 执行中改过的外层对象（解释器记「现在在哪层 try」的表）：从这里走不到它也要算，不然清理时就退回初值了
    const changed: number[] = [];
    for (const [x, h] of st.heap) if (h.touched && !seen.has(x) && m.base.has(x) && !h.res && h.cls !== 'nat' && h.cls !== 'glob' && differs(h, m.base.get(x)!)) changed.push(x);
    for (const x of changed.sort((a, b) => a - b)) { if (seen.has(x)) continue; out.push('改' + x); if (st.heap.get(x)!.cls === 'env') env(x, 'g' + x); else object(new Ref(x), 'g' + x); }
    return { base: out.join(' '), where, spots, soft, hard, lazy, ids: seen };
  }
  private readonly keyIds = new Map<string, number>();
  private keyId(k: string): number { let n = this.keyIds.get(k); if (n === undefined) this.keyIds.set(k, n = this.keyIds.size + 1); return n; }
  private readonly tableIds = new Map<VarTable, number>();
  private tableId(x: VarTable): number { let n = this.tableIds.get(x); if (n === undefined) this.tableIds.set(x, n = this.tableIds.size + 1); return n; }

  /** 到了一个位置：见过的就汇合到那里 */
  private arrive(st: State, p: Point | null, pc: number, where: string, d: Seen): Node {
    let n = this.nodes.get(d.base);
    if (!n) {
      if (this.nodes.size >= MAX_NODES) throw new Fail('位置太多');
      const near = this.count.get(where) ?? [];
      if (near.length >= MAX_SAME) this.crowded(d, near);
      n = { key: d.base, kid: this.keyId(d.base), where, point: p, pc, block: ++this.ids, ways: 1, byExc: this.caught !== undefined, joined: this.joined.has(d.base) || (this.caught === undefined && p !== null), soft: d.soft, hard: d.hard, ins: st, reads: [], got: null, same: new Map(), phis: new Map(), light: false, src: null };
      this.nodes.set(d.base, n);
      near.push(n); this.count.set(where, near);
      this.visit(n, st, d);
      return n;
    }
    for (const s of d.spots) { const was = n.same.get(s.id); if (n.same.has(s.id) && was !== this.now(n, s)) { const k = n.kid + '|' + s.id; this.kept.delete(k); this.never.add(k); this.late = true; } }
    if (this.caught === undefined) n.ways++; else if (!n.byExc) { n.byExc = true; n.ways++; }
    // 栈上的常数和上次不一样：从此当成不固定的
    for (const [id, k] of n.soft) if (d.soft.get(id) !== k) { this.wide.add(where + '|' + id); this.late = true; }
    if (n.ways > 1 && !this.joined.has(n.key)) { this.joined.add(n.key); this.late = true; }
    return n;
  }
  /** 从这个位置往下走：有几条路进来的，不固定的值换成变量 */
  private visit(n: Node, st: State, d: Seen): void {
    n.reads = [];
    n.ins = st.clone();
    n.ins.out = null;
    n.ins.trim(d.ids, n.joined ? null : near(d.spots));
    n.ins.sure = [];
    if (this.caught !== undefined) for (const s of d.spots) if (s.v === this.exc) s.set(n.ins, this.gotOf(n));
    n.same.clear(); n.phis.clear();
    if (n.joined) {
      const loose = new Set<Spot>(d.spots.filter((s) => !(this.kept.has(n.kid + '|' + s.id) && s.v instanceof Res)));
      // 留着的值是从某个变量里读出来的，而那个变量在这里要重新写：也得另放一个变量
      for (let again = loose.size > 0; again;) { again = false; const re = new Set([...loose].map((s) => this.phi(s.id))); for (const s of d.spots) if (!loose.has(s) && (s.v as Res).phi && re.has((s.v as Res).phi!)) { loose.add(s); again = true; } }
      for (const s of d.spots) {
        if (!loose.has(s)) { n.same.set(s.id, this.now(n, s)); continue; }
        const r = this.m.res('getv', [], this.phi(s.id)); r.pc = n.pc; r.phi = r.x; r.from = n.kid + '|' + s.id; n.reads.push(r); n.phis.set(s.id, r); s.set(n.ins, r);
      }
    }
    this.queue.push(n);
  }
  private now(n: Node, s: Spot): V { return s.v === this.exc ? this.gotOf(n) : s.v as V; }
  private gotOf(n: Node): Res { if (!n.got) { n.got = this.m.res('getv', [], new Var(++this.m.varIds, 'err', true)); n.got.pc = n.pc; } return n.got; }
  /** 同一个位置分成了太多份：对象写成残余代码，解释器自己的计数当成不固定的，重来 */
  private crowded(d: Seen, near: Node[]): void {
    let hit = false;
    for (const id of d.lazy) { const k = d.where + '|' + id; if (!this.eager.has(k)) { this.eager.add(k); hit = true; } }
    if (!hit) {
      const last = new Map(near[near.length - 1].hard);
      for (const [id, k] of d.hard) if (last.has(id) && last.get(id) !== k && !this.eager.has(d.where + '|' + id)) { this.eager.add(d.where + '|' + id); hit = true; }
    }
    if (hit) throw new Again('分得太多 ' + d.where + ' ' + d.lazy.slice(0, 2).join(','));
    throw new Fail('同一个位置分成了太多份');
  }

  // ---- 走 ----
  /** 从一份状态走到下一个位置。碰到算不出来的条件，两边各走 */
  private walk(st: State, depth = 0): Piece {
    const m = this.m, pc = m.place;
    m.joins = this.keyed;
    st.out = null;
    let exc: Piece['exc'], pending: State | null = null;
    // 没有 try 在生效时抛出的：一定没人接（null），和「这一段不会抛」（undefined）不是一回事
    const watch = (s: State, r: Res): void => { if (r.op === 'closure' && r.n && !this.checked.has(r.n)) { this.checked.add(r.n); this.sharedBy(r.n); } if (pending || exc === null || !throws(r)) return; if (s.frames.some((f) => f.tries.length)) pending = s.clone(); else exc = null; };
    m.onEffect = watch;
    const piece = (tail: Tail): Piece => { m.onEffect = null; const ops = st.ops(); if (pending) exc = this.thrown(pending); return { ops, tail, exc, pc }; };
    try {
      for (;;) {
        if (Date.now() > this.w.deadline) throw new Fail('翻的时间太长');
        const s: Stop = m.run(st);
        if (s.k === 'loop') {
          const node = s.ip < 0 ? s.code.node : s.code.loops.get(s.ip)!, p = this.w.points.get(node) ?? null;
          if (!p && !this.keyed.has(node)) continue;
          if (s.ip < 0) m.bind(st);
          m.onEffect = null;
          const at = p ? this.tidy(st, p, this.caught) : { pc, where: this.whereOf(st, null, pc) + '@' + pc };
          // 到达之前整理出来的赋值也算在这一块里
          return piece({ k: 'to', at: { p, pc: at.pc, where: at.where, st, ops: [], node: null, d: null } });
        }
        if (s.k === 'ret') return piece({ k: 'ret', v: m.toRes(st, s.v) });
        if (s.k === 'throw') {
          const v = m.toRes(st, s.v);
          // 程序的 throw：异常送到哪
          if (st.frames.some((f) => f.tries.length)) { m.onEffect = null; const ops = st.ops(); return { ops, tail: { k: 'throw', v }, exc: this.thrown(st), pc }; }
          exc ??= null;
          return piece({ k: 'throw', v });
        }
        if (s.k !== 'fork') throw new Fail(s.k === 'cases' ? '按算不出来的值分发' : '按算不出来的下标取函数');
        this.recorded(s.cond);
        const sure = this.decide(st, s);
        if (sure !== null) { if (this.odd) this.aside(st, s, !sure, this.odd); m.assume(st, s.cond, sure); st.top.ip = sure ? s.yes : s.no; continue; }
        // ownerOf(o, k) || o：找不到就用自己，合成一个。没有 || 的那个结果还在别处用着的不合
        if (s.cond.op === 'ownerof' && t.isLogicalExpression(s.n, { operator: '||' }) && m.holders(st, s.cond) === 1) { const b = st.clone(); if (m.upTo(b, s.yes) && b.out === st.out && b.top.st[b.top.st.length - 1] === s.cond.a[0]) { (s.cond as { x: Finder }).x = { ...s.cond.x, self: true }; st.top.ip = s.yes; continue; } }
        if (depth > 24) throw new Fail('一条指令里的岔路太多');
        // 解释器辅助代码里的循环，条件算不出来：循环头也要当成一个位置
        const loops = this.loopsAround(s.n);
        if (loops.length) { for (const l of loops) this.keyed.add(l); throw new Again('循环'); }
        // 一段里好几个条件：合上的地方也当成一个位置，不然每多一个路就多一倍
        if (depth >= 2 && s.n && this.joinOf(s.n)) { this.keyed.add(s.n); throw new Again('连着的条件'); }
        this.forked();
        const before = piece({ k: 'ret', v: undefined }), b = st.clone();
        let failed = '';
        const side = (x: State, yes: boolean): Piece | null => {
          m.assume(x, s.cond, yes); x.top.ip = yes ? s.yes : s.no;
          m.place = pc;
          try { return this.walk(x, depth + 1); } catch (e) { if (e instanceof Fail && NEVER.test(e.what)) { failed = e.what; return null; } throw e; }
        };
        const yes = side(st, true), no = side(b, false);
        if (!yes && !no) throw new Fail(failed);
        // 一边走不通（跳到算不出来的位置）：真执行时不会走到，写明
        if ((!yes || !no) && noReceiver(s.cond, !yes) && /作用域/.test(failed)) { this.w.zeroThis = true; this.notes.add('解释器用 0 表示「没有对象」：对数字 0 调用方法时（(0).toString(16)）原来的会抛 TypeError，翻出来的照常执行'); } else if (!yes || !no) this.notes.add('有一处条件的一边走不下去（' + failed + '），按不会走到处理');
        // 两边做的事一样（解释器先问「是不是我的函数」，是不是都按普通调用）：只留一边
        const one = !yes || !no ? yes ?? no : this.twins(yes, no) ? yes : null;
        if (one) return { ops: [...before.ops, ...one.ops], tail: one.tail, exc: before.exc !== undefined ? before.exc : one.exc, pc };
        return { ops: before.ops, tail: { k: 'if', cond: m.toRes(st, s.cond), yes: yes!, no: no! }, exc: before.exc, pc };
      }
    } finally { m.onEffect = null; }
  }
  /** 条件是「记录[0] === 1」：记录是解释器自己造的数组，要留在机器里才知道内容 */
  private recorded(c: Res): void {
    while (c.op === 'un' && c.x === '!' && c.a[0] instanceof Res) c = c.a[0];
    if (c.op === 'bin' && ['===', '==', '!==', '!='].includes(c.x) && c.a.some((x) => isPrim(x))) for (const x of c.a) if (x instanceof Res && x.op === 'get' && x.x === 'lit') this.records(x);
  }
  /** 从造出来的数组里按写死的下标取的：那些数组留在机器里，重来 */
  private records(v: Res): void {
    const found = new Set<string>(), seen = new Set<Res>();
    const from = (x: V): void => { if (!(x instanceof Res) || seen.has(x)) return; seen.add(x); if (x.site) found.add(x.site); if (x.from) for (const y of this.flows.get(x.from) ?? []) from(y); };
    const go = (x: V, depth: number): void => { if (!(x instanceof Res) || depth > 6) return; if (x.op === 'get' && x.x === 'lit') from(x.a[0]); x.a.forEach((y) => go(y, depth + 1)); };
    go(v, 0);
    let hit = false;
    for (const s of found) if (!this.keep.has(s)) { this.keep.add(s); hit = true; }
    if (hit) throw new Again('解释器自己的记录 ' + [...found].join('，') + ' 因为 ' + (v.n && (this.w.unit.ast as any) ? v.op + '@' + v.pc : ''));
  }
  /** 在这里抛出异常，解释器把它送到哪：处理代码的位置；没有人接的是 null */
  private thrown(st: State): Stopped | null {
    const m = this.m, exc = this.exc, was = this.caught, place = m.place, save = m.onEffect, trail = m.trail;
    st.out = null; m.onEffect = null; m.trail = null;
    this.caught = exc;
    try {
      for (;;) {
        if (!st.frames.some((f) => f.tries.length)) return null;
        m.raise(st, exc);
        for (;;) {
          const s = m.run(st);
          if (s.k === 'loop') {
            const node = s.ip < 0 ? s.code.node : s.code.loops.get(s.ip)!, p = this.w.points.get(node) ?? null;
            if (!p) continue;
            if (s.ip < 0) m.bind(st);
            const at = this.tidy(st, p, exc);
            const ops = st.ops();
            if (ops.some((r) => r.op === 'setglob' || r.op === 'set' || r.op === 'call' || r.op === 'new')) throw new Fail('解释器接住异常以后做了别的事');
            return { p, pc: at.pc, where: at.where, st, ops, node: null, d: null };
          }
          // 又抛出来：外面还有 try 的接着往外看
          if (s.k === 'throw') { if (s.v !== exc) throw new Fail('解释器接住异常以后抛出了另一个'); break; }
          if (s.k === 'ret') throw new Fail('解释器接住异常以后直接返回了');
          if (s.k !== 'fork') throw new Fail('异常送到哪要看算不出来的值', s.n);
          const sure = this.decide(st, s);
          if (sure !== null) { if (this.odd) this.notes.add(ODD(this.odd.k) + '，没有写进代码'); m.assume(st, s.cond, sure); st.top.ip = sure ? s.yes : s.no; continue; }
          // 接住以后先问一个条件（异常是不是空的）：停在问之前，当成一个位置，从这里起照普通代码走
          const f = st.top;
          f.ip--;
          if (f.code.ins[f.ip].o !== 'jn') f.st.push(s.cond);
          m.dropArgs(st);
          const ops = st.ops();
          st.out = null;
          if (ops.some((r) => r.op === 'setglob' || r.op === 'set' || r.op === 'call' || r.op === 'new')) throw new Fail('解释器接住异常以后做了别的事');
          return { p: null, pc: place, where: this.whereOf(st, null, place) + '!', st, ops, node: null, d: null };
        }
      }
    } finally { this.caught = was; m.place = place; m.onEffect = save; m.trail = trail; }
  }

  /** 条件算不出来，但只有一边是程序真会走的 */
  private decide(st: State, s: Extract<Stop, { k: 'fork' }>): boolean | null {
    let c = s.cond, flip = false;
    this.odd = null;
    while (c.op === 'un' && c.x === '!' && c.a[0] instanceof Res) { c = c.a[0]; flip = !flip; }
    const yes = (x: boolean): boolean => x !== flip;
    // 程序给的函数是不是虚拟机里的函数：都按普通函数调用写，效果一样
    if (c.op === 'lookup' || (c.op === 'get' && c.x === 'lit' && this.w.markers.has(c.a[1] as string))) return yes(false);
    // f.mark === 解释器：也是问这个
    const marked = (x: V): boolean => x instanceof Res && x.op === 'get' && typeof x.a[1] === 'string' && (this.w.markers.has(x.a[1]) || this.m.marks.has(x.a[1]));
    if (c.op === 'bin' && ['===', '==', '!==', '!='].includes(c.x) && c.a.some(marked) && c.a.some((x) => x instanceof Res && x.op === 'getv' && this.w.isHelper(x.x))) return yes(c.x[0] === '!');
    // 沿作用域一层层找名字，找到了全局对象
    if (c.op === 'call' && c.a[0] instanceof Res && c.a[0].op === 'builtin' && /hasOwn(?:Property)?$/.test(c.a[0].x) && typeof c.a[c.a.length - 1] === 'string' && c.a.some((x) => x instanceof Res && x.op === 'globalThis')) {
      st.sure = [...st.sure, c.a[c.a.length - 1] as string];
      // 只是问一下有没有，答案没有存下来：不用写
      if (st.out?.r === c && !this.m.holders(st, c)) st.out = st.out.prev;
      return yes(true);
    }
    const test: any = s.n && (t.isIfStatement(s.n) || t.isConditionalExpression(s.n)) ? s.n.test : t.isLogicalExpression(s.n) ? s.n.left : null;
    // 解释器自己的检查：不是函数就抛 TypeError、没有这个全局变量就抛 ReferenceError——写成调用、读变量，本来就会这样抛
    if (c.op === 'bin' && ['===', '!==', '==', '!='].includes(c.x) && c.a.some((x) => x === 'function') && c.a.some((x) => x instanceof Res && x.op === 'un' && x.x === 'typeof') && test && hasText(test, 'function')) return yes(c.x[0] === '=');
    if (c.op === 'in' && typeof c.a[0] === 'string' && c.a[1] instanceof Res && c.a[1].op === 'globalThis' && throwsNext(s.n, this.w.unit)) { st.sure = [...st.sure, c.a[0]]; return yes(true); }
    // 干扰：程序的值正好等于解释器源码里写死的一个怪数（5742 === 下标）时多改一格。先当成不等，多做的事另外记下（aside）
    if (c.op === 'bin' && ['===', '==', '!==', '!='].includes(c.x) && s.n) { const k = c.a.find((x) => typeof x === 'number' && Math.abs(x) >= 100) as number | undefined, key = c.a.find((x) => x instanceof Res) as Res | undefined; if (k !== undefined && key && test && hasNumber(test, k)) { this.odd = { k, key, loose: c.x.length < 3 }; return yes(c.x[0] === '!'); } }
    // 进函数时搬参数的循环：按「参数给够了」算
    if (!st.entered) { const q = this.withArgs(st, c); if (q !== null) return yes(q); }
    return null;
  }
  /** decide 刚才碰到的：值 key 要是正好等于怪数 k，走的是另一边。loose：用 == 比的，字符串 "5742" 也算等于 */
  private odd: { k: number; key: Res; loose: boolean } | null = null;
  /**
   * 正好等于怪数时多做的事：在另一份状态里做一遍，写成一个占位的运算 aside（a：这个值、用到的别的值；x：一步步做什么）。
   * 值要等整个程序翻完才知道（小红书：设属性时下标是 5742 的，前一格写成相反的值；字节码里真有一处用它），由 asides 换成真的
   */
  private aside(st: State, s: Extract<Stop, { k: 'fork' }>, equal: boolean, { k, key, loose }: { k: number; key: Res; loose: boolean }): void {
    const m = this.m, b = st.clone(), from = b.out, save = m.onEffect;
    let ok = false;
    m.onEffect = null;
    try { m.assume(b, s.cond, equal); b.top.ip = equal ? s.yes : s.no; ok = m.upTo(b, equal ? s.no : s.yes); } finally { m.onEffect = save; }
    const ops: Res[] = [], with_: V[] = [key], made = new Map<V, number>();
    for (let o = b.out; o && o !== from; o = o.prev) ops.unshift(o.r);
    const arg = (v: V): AsideArg => {
      if (v instanceof Ref || typeof v === 'bigint' || (typeof v === 'number' && !Number.isFinite(v))) ok = false;
      if (!(v instanceof Res)) return v === undefined ? {} : { c: v as AsideArg['c'] };
      if (made.has(v)) return { t: made.get(v)! };
      if (!with_.includes(v)) with_.push(v);
      return { i: with_.indexOf(v) };
    };
    const steps = ops.map((r, n): AsideStep => { const a = r.a.map(arg); made.set(r, n); if (!ASIDE.has(r.op)) ok = false; return { op: r.op, x: r.x, a }; });
    if (!ok || !steps.length) this.notes.add(ODD(k) + '，没有写进代码');
    else m.emit(st, 'aside', with_, JSON.stringify({ k, loose, steps }), s.n, true);
  }
  /** 按几个参数算；counted：真的数过（参数是一个个搬进作用域的） */
  private args = ARGS;
  private missed = new Set<number>();
  private counted = false;
  /** 条件只和 arguments.length 有关：按给了这么多个算（多搬的用不到，没给的本来就是 undefined） */
  private withArgs(st: State, c: V): boolean | null {
    let uses = false;
    const go = (v: V): any => { if (isPrim(v)) return v; if (!(v instanceof Res)) throw NO; if (v.op === 'arglen') { uses = true; return this.args; } const a = v.a.map(go); if (v.op === 'bin') return this.m.bin(st, v.x, a[0], a[1], null); if (v.op === 'un') return this.m.un(st, v.x, a[0], null); if (v.op === 'num') return a[0]; throw NO; };
    try { const r = go(c); if (uses) this.counted = true; return uses ? !!r : null; } catch (e) { if (e === NO) return null; throw e; }
  }
  /** 这个条件两边会合上、还没有当成位置的 */
  private joinOf(n: t.Node): boolean { return !this.keyed.has(n) && (t.isConditionalExpression(n) || t.isLogicalExpression(n) || t.isIfStatement(n)); }
  /** 条件所在的循环（解释器分发的循环不算）：到函数为止 */
  private loopsAround(n: t.Node | null): t.Node[] {
    const out: t.Node[] = [];
    for (let p: t.Node | null = n; p && !t.isFunction(p); p = this.w.unit.parentOf(p)) { if (this.w.points.has(p)) break; if (t.isLoop(p) && !this.keyed.has(p) && !t.isForInStatement(p)) out.push(p); }
    return out;
  }

  /** 走完的一段：到了哪些位置，登记上 */
  private attach(p: Piece): Piece {
    if (p.tail.k === 'to') this.land(p.tail.at, false); else if (p.tail.k === 'if') { this.attach(p.tail.yes); this.attach(p.tail.no); }
    if (p.exc) this.land(p.exc, true);
    return p;
  }
  private land(a: Stopped, caught: boolean): Node {
    const was = this.caught;
    this.caught = caught ? this.exc : undefined;
    try {
      // 顺着往下走的：不登记。又有一条路走到这里时，下一遍再登记
      if (a.p && !caught && !this.leaders.has(a.where)) {
        if (!this.passed.has(a.where) && !this.count.has(a.where)) { this.passed.set(a.where, this.cur); return a.node = this.light(a); }
        this.leaders.add(a.where); this.late = true; this.fresh++;
        const was = this.passed.get(a.where), twins = !!was && !!this.cur && was !== this.cur && was.where === this.cur.where;
        return a.node = this.light(a, (twins || this.slow > 4) && !this.again.has(a.where));
      }
      if (caught && !this.leaders.has(a.where)) { this.leaders.add(a.where); if (this.passed.has(a.where)) this.late = true; }
      a.d ??= this.describe(a.st, a.p, a.where);
      return a.node = this.arrive(a.st, a.p, a.pc, a.where, a.d);
    } finally { this.caught = was; }
  }
  private crowd = 300;
  /** 顺着往下走的一步。go 为假：这一遍反正要重来，不往下走 */
  private light(a: Stopped, go = true): Node {
    const st = a.st, n: Node = { key: '', kid: 0, where: a.where, point: a.p, pc: a.pc, block: ++this.ids, ways: 1, byExc: false, joined: false, soft: new Map(), hard: [], ins: st, reads: [], got: null, same: new Map(), phis: new Map(), light: true, src: this.cur };
    if (this.passed.has(a.where)) this.again.add(a.where);
    if (!go) { this.blocks.set(n.block, { id: n.block, ops: [], end: { k: 'ret', v: undefined }, handler: null, exc: null, pc: a.pc, free: true, from: null }); return n; }
    if (st.heap.size > this.crowd) { this.m.collect(st); this.crowd = Math.max(300, st.heap.size * 2); }
    st.fade();
    st.sure = []; st.out = null;
    this.queue.push(n);
    return n;
  }
  /** 两边留下的运算一样、到的位置和状态也一样 */
  private twins(a: Piece, b: Piece): boolean {
    const map = new Map<Res, Res>();
    const eq = (x: V, y: V): boolean => x === y || (x instanceof Res && y instanceof Res && (map.get(x) === y || (FREE.has(x.op) && fixed(x) === fixed(y)))) || (isPrim(x) && Object.is(x, y));
    // 解释器自己读的、没人用的不算
    const real = (p: Piece): Res[] => { const used = new Set<V>(), out: Res[] = []; const last = (q: Piece): void => { if (q.tail.k === 'ret' || q.tail.k === 'throw') used.add(q.tail.v); else if (q.tail.k === 'to') for (const s of (q.tail.at.d ??= this.describe(q.tail.at.st, q.tail.at.p, q.tail.at.where)).spots) used.add(s.v as V); }; last(p); for (let i = p.ops.length - 1; i >= 0; i--) { const r = p.ops[i]; if (!used.has(r) && ((r.op === 'get' && r.x === 'lit') || r.op === 'getv' || r.op === 'bin' || r.op === 'un' || r.op === 'num' || r.op === 'builtin')) continue; for (const v of r.a) used.add(v); out.push(r); } return out.reverse(); };
    const go = (p: Piece, q: Piece): boolean => {
      if (p.tail.k === 'if' || q.tail.k === 'if' || p.tail.k !== q.tail.k) return false;
      const x = real(p), y = real(q);
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) { if (x[i].op !== y[i].op || x[i].x !== y[i].x || x[i].a.length !== y[i].a.length || x[i].op === 'closure' || !x[i].a.every((v, j) => eq(v, y[i].a[j]))) return false; map.set(x[i], y[i]); }
      if (p.tail.k === 'to' && q.tail.k === 'to') {
        const s = p.tail.at, r = q.tail.at;
        if (s.p !== r.p || s.where !== r.where) return false;
        const d = s.d ??= this.describe(s.st, s.p, s.where), e = r.d ??= this.describe(r.st, r.p, r.where);
        return d.base === e.base && d.spots.length === e.spots.length && d.spots.every((w, i) => w.id === e.spots[i].id && eq(w.v as V, e.spots[i].v as V)) && d.soft.size === e.soft.size && [...d.soft].every(([k, v]) => e.soft.get(k) === v);
      }
      return eq((p.tail as { v: V }).v, (q.tail as { v: V }).v);
    };
    return go(a, b);
  }

  // ---- 留下运算 ----
  /** 一条边：到 node，把不固定的位置的值带过去 */
  private edge(n: Node, d: Seen | null): Edge {
    const moves: Move[] = [];
    if (n.joined && d) for (const s of d.spots) {
      const r = n.phis.get(s.id);
      if (!r) continue;
      const v = this.phi(s.id), l0 = this.incoming.get(r);
      if (l0) l0.add(this.now(n, s)); else this.incoming.set(r, new Set([this.now(n, s)]));
      if (s.v instanceof Res && (s.v.site || s.v.from)) { const k = n.kid + '|' + s.id, l = this.flows.get(k); if (l) l.add(s.v); else this.flows.set(k, new Set([s.v])); }
      if (!(s.v instanceof Res && s.v.phi === v)) moves.push({ to: v, v: s.v as V });
    }
    return { to: n.block, moves };
  }
  /** side：条件的一边，字节码里没有单独的指令 */
  private emit(p: Piece, reads: Res[], side = false): number {
    const id = ++this.ids, tail = p.tail;
    const b: Block = { id, ops: reads.length ? [...reads, ...p.ops] : p.ops, end: { k: 'ret', v: undefined }, handler: null, exc: null, pc: p.pc, free: p.exc === undefined, from: null };
    if (side) b.last = -1;
    this.blocks.set(id, b);
    if (tail.k === 'to') b.end = { k: 'goto', to: this.edge(tail.at.node!, tail.at.d) };
    else if (tail.k === 'if') b.end = { k: 'if', cond: tail.cond, yes: { to: this.emit(tail.yes, [], true), moves: [] }, no: { to: this.emit(tail.no, [], true), moves: [] } };
    else b.end = { k: tail.k, v: tail.v };
    if (p.exc) b.handler = this.landing(p.exc);
    return id;
  }
  /** 处理代码前面垫一块：接住异常，放到处理代码要的位置上 */
  private landing(a: Stopped): number {
    const n = a.node!, st = a.st, spots = a.d!.spots, old = this.landings.get(n);
    if (old) {
      // 接住以后做的事：各处一样（一样的变量、异常本身或者固定的值）
      const twin = new Map<V, V>(a.ops.map((r, i) => [r as V, old.ops[i]?.r as V]));
      if (old.ops.length !== a.ops.length || !a.ops.every((r, i) => { const q = old.ops[i]; return q.r.op === r.op && q.r.x === r.x && q.a.every((v, j) => same(v, r.a[j]) || (v instanceof Res && r.a[j] instanceof Res && old.ops.some((o, k) => o.r === v && a.ops[k] === r.a[j]))); })) throw new Fail('接住异常以后做的事，各处不一样：' + [old.ops.map((o) => o.r.op), a.ops.map((r) => r.op)].join(' / '));
      // 抛的地方不同，留下的值也不同：这几个值要当场写进变量
      for (const s of spots) {
        const was = old.vals.get(s.id), now = s.v;
        if (this.gone.has(n.kid + '|' + s.id)) continue;
        if (same(was, now) || (now instanceof Res && twin.get(now) === was) || (was instanceof Res && now instanceof Res && was.phi && was.phi === now.phi)) continue;
        this.conflicts.push({ n, id: s.id, was: was as V, now: now as V });
      }
      return old.id;
    }
    const m = this.m, got = this.gotOf(n), e = got.x as Var, ops: Res[] = [got], id = ++this.ids;
    this.own.add(e);
    const b: Block = { id, ops, end: { k: 'ret', v: undefined }, handler: null, exc: e, pc: n.pc, free: true, from: st.clone() };
    this.blocks.set(id, b);
    this.landings.set(n, { id, ops: a.ops.map((r) => ({ r, a: [...r.a] })), vals: new Map(spots.map((s) => [s.id, s.v as V])) });
    const to = this.edge(n, a.d!);
    for (const r of a.ops) { for (let i = 0; i < r.a.length; i++) if (r.a[i] === this.exc) r.a[i] = got; ops.push(r); }
    // 变量里现在的值：接住以后再读
    const fresh = new Map<Var, Res>();
    for (const x of to.moves) { if (x.v === this.exc) x.v = got; else if (x.v instanceof Res && x.v.phi) { let r = fresh.get(x.v.phi); if (!r) { r = m.res('getv', [], x.v.phi); fresh.set(x.v.phi, r); ops.push(r); } x.v = r; } }
    b.end = { k: 'goto', to };
    return id;
  }

  /**
   * 走稳了一遍以后：哪些汇合处的变量其实只有一个值（外面几层解释器里的，里面走的时候不会变），
   * 抛异常的地方不同、留下的值也不同的那几格，处理代码用不用得到。定下了新的就再走一遍
   */
  private values(): boolean {
    let hit = false;
    const val = new Map<Res, V | typeof TOP>();
    for (const p of this.incoming.keys()) val.set(p, TOP);
    const turns = new Map<Res, number>();
    for (let again = true; again;) {
      again = false;
      for (const [p, from] of this.incoming) {
        if (val.get(p) === p) continue;
        let m: V | typeof TOP = TOP;
        for (const x of from) { const v = x instanceof Res && val.has(x) ? val.get(x)! : x; if (v === TOP || v === p) continue; if (m === TOP) m = v; else if (m !== v) { m = p; break; } }
        const c = turns.get(p) ?? 0;
        if (m !== val.get(p)) { val.set(p, c > 20 ? p : m); turns.set(p, c + 1); again = true; }
      }
    }
    for (const [p, v] of val) if (v !== p && v instanceof Res && !this.never.has(p.from) && !this.kept.has(p.from)) { this.kept.add(p.from); hit = true; }
    if (!this.conflicts.length && !this.gone.size) return hit;
    const before = new Set(this.explicit), live = this.alive(), rep = (v: V): V => { const r = v instanceof Res ? val.get(v) : undefined; return r === undefined || r === TOP ? v : r as V; };
    for (const { n, id, was, now } of this.conflicts) {
      const k = n.kid + '|' + id, p = n.phis.get(id);
      if (!n.joined) { this.joined.add(n.key); hit = true; continue; }
      if (!p) { if (this.kept.delete(k)) { this.never.add(k); hit = true; } continue; }
      if (rep(was) === rep(now) && !this.never.has(k)) { hit = true; continue; }
      if (!live.has(p)) { this.gone.add(k); hit = true; continue; }
      if (before.has(id)) throw new Fail('处理异常时用到的值，在不同的地方不一样（' + id + '）');
      this.explicit.add(id); hit = true;
    }
    for (const n of this.landings.keys()) for (const [id, p] of n.phis) if (this.gone.has(n.kid + '|' + id) && live.has(p)) { this.gone.delete(n.kid + '|' + id); this.explicit.add(id); hit = true; }
    return hit;
  }
  /** 真有人用的值 */
  private alive(): Set<V> {
    const live = new Set<V>(), todo: Res[] = [], use = (v: V): void => { if (v instanceof Res && !live.has(v)) { live.add(v); todo.push(v); } };
    for (const b of this.blocks.values()) {
      for (const r of b.ops) if (!QUIET.has(r.op) && !(r.op === 'get' && r.x === 'lit')) use(r);
      if (b.end.k === 'if') use(b.end.cond); else if (b.end.k !== 'goto') use(b.end.v);
    }
    while (todo.length) {
      const r = todo.pop()!;
      r.a.forEach(use);
      for (const x of this.incoming.get(r) ?? []) use(x);
      // 造出来的函数：带进去的都算
      if (r.op === 'closure' && r.x.st) { const st = r.x.st as State, seen = new Set<number>(), go = (v: any): void => { if (v instanceof Res) use(v); else if (v instanceof Ref) id(v.id); }, id = (x: number): void => { if (!x || seen.has(x)) return; seen.add(x); const h = st.heap.get(x); if (!h) { this.m.base.get(x)?.still?.outs.forEach(id); return; } if (h.res) use(h.res); h.list?.forEach(go); h.props?.forEach(go); h.acc?.forEach((a) => { go(a.get); go(a.set); }); go(h.self); if (h.bound) { go(h.bound.fn); go(h.bound.self); h.bound.args.forEach(go); } go(h.proto); id(h.env); id(h.up); }; id(r.x.ref.id); }
    }
    return live;
  }

  /** 收尾：接上编号，几块连成一块，给没有副作用的块定下在不在 try 里 */
  private finish(entry: number): Lifted {
    const at = (id: number): number => this.alias.get(id) ?? id, blocks = this.blocks;
    for (const b of blocks.values()) { if (b.end.k === 'goto') b.end.to.to = at(b.end.to.to); else if (b.end.k === 'if') { b.end.yes.to = at(b.end.yes.to); b.end.no.to = at(b.end.no.to); } if (b.handler !== null) b.handler = at(b.handler); }
    const succ = (b: Block): number[] => (b.end.k === 'goto' ? [b.end.to.to] : b.end.k === 'if' ? [b.end.yes.to, b.end.no.to] : []);
    const live = new Set<number>(), todo = [entry];
    while (todo.length) { const id = todo.pop()!; if (live.has(id)) continue; live.add(id); const b = blocks.get(id)!; todo.push(...succ(b)); if (b.handler !== null) todo.push(b.handler); }
    for (const id of [...blocks.keys()]) if (!live.has(id)) blocks.delete(id);
    const preds = new Map<number, number[]>();
    for (const b of blocks.values()) for (const s of succ(b)) { const l = preds.get(s); if (l) l.push(b.id); else preds.set(s, [b.id]); }
    this.regions(blocks, entry, preds, succ);
    for (const b of blocks.values()) b.cells = b.last === undefined && b.pc >= 0 ? [b.pc] : [];
    const cells = [...this.steps.keys()].sort((a, b) => a - b), after = new Map(cells.map((c, i) => [c, cells[i + 1]])), jumps = new Set<number>(), falls = new Set<number>(), away = new Set<number>();
    for (const b of blocks.values()) for (const s of succ(b)) { const n = blocks.get(s)!; if (n.pc === after.get(b.pc)) falls.add(b.pc); else if (n.pc !== b.pc) { jumps.add(n.pc); away.add(b.pc); } }
    for (const c of away) falls.delete(c);
    // 一条路接着一条路的，连成一块
    for (const b of [...blocks.values()]) {
      if (!blocks.has(b.id)) continue;
      while (b.end.k === 'goto' && !b.end.to.moves.length) {
        const n = blocks.get(b.end.to.to)!;
        if (n === b || n.exc || n.id === entry || (preds.get(n.id)?.length ?? 0) !== 1 || (n.handler !== b.handler && !n.free && !b.free)) break;
        if (b.free) { b.handler = n.handler; b.free = n.free; }
        b.ops = [...b.ops, ...n.ops]; b.end = n.end; b.cells!.push(...n.cells!);
        for (const s of succ(n)) { const l = preds.get(s)!; l[l.indexOf(n.id)] = b.id; }
        blocks.delete(n.id);
      }
    }
    // 块的末尾（跳转的条件、返回、边上的赋值）从最后一个运算后面的那条指令算起：压一个常数再返回，就是压常数那条
    for (const b of blocks.values()) { const pcs = new Set(b.ops.map((r) => r.pc)); let i = b.cells!.length; while (i > 0 && !pcs.has(b.cells![i - 1])) i--; b.last = b.cells![i] ?? b.cells![b.cells!.length - 1] ?? -1; }
    // 按字节码的先后重新编号
    const order = [...blocks.values()].sort((a, b) => a.pc - b.pc || a.id - b.id), num = new Map(order.map((b, i) => [b.id, i]));
    for (const b of order) { if (b.end.k === 'goto') b.end.to.to = num.get(b.end.to.to)!; else if (b.end.k === 'if') { b.end.yes.to = num.get(b.end.yes.to)!; b.end.no.to = num.get(b.end.no.to)!; } if (b.handler !== null) b.handler = num.get(b.handler)!; }
    const func: LFunc = { entry: num.get(entry)!, blocks: new Map(order.map((b): [number, LBlock] => { const id = num.get(b.id)!; b.id = id; b.from = null; return [id, b]; })) };
    globals(func);
    const inner: Lifted['inner'] = new Map();
    // 「是不是我的函数」的查表、「有没有这个全局变量」的检查：已经定了，没人用的那一下不留
    const users = (): Set<V> => {
      const used = new Set<V>();
      for (const b of func.blocks.values()) { for (const r of b.ops) for (const v of r.a) used.add(v); if (b.end.k === 'goto') for (const m of b.end.to.moves) used.add(m.v); else if (b.end.k === 'if') { used.add(b.end.cond); for (const m of [...b.end.yes.moves, ...b.end.no.moves]) used.add(m.v); } else used.add(b.end.v); }
      return used;
    };
    // if (!(x in globalThis))：取反的那一下也没人用了
    const first = users();
    for (const b of func.blocks.values()) b.ops = b.ops.filter((r) => !(r.op === 'un' && r.x === '!' && !first.has(r)));
    const used = users();
    const mark = (r: Res): boolean => r.op === 'get' && typeof r.a[1] === 'string' && (this.w.markers.has(r.a[1]) || this.m.marks.has(r.a[1])) && !used.has(r);
    for (const b of func.blocks.values()) b.ops = b.ops.filter((r) => r.op !== 'lookup' && !mark(r) && !(r.op === 'in' && !used.has(r) && r.a[1] instanceof Res && r.a[1].op === 'globalThis'));
    for (const b of func.blocks.values()) for (const r of b.ops) {
      if (r.a.includes(BELOW)) throw new Fail('用到了外面那个函数留在栈上的值');
      if (r.op !== 'closure') continue;
      const h = this.m.h(r.x.st, r.x.ref);
      this.sharedBy(h.code!.node);
      try { inner.set(r, this.w.fromFunction(h.code!, h.env, h.self, r.x.st, r.x.ref)); } catch (e) { if (e instanceof Fail || e instanceof Unsupported) inner.set(r, { failed: e instanceof Fail ? e.what : e.message }); else throw e; }
    }
    // 参数一个个搬进了作用域，后面那几格一进来就有人读：参数不止这么多，没有搬全
    if (this.counted && this.args === ARGS) {
      const late = (k: string): boolean => /^\d+$/.test(k) && Number(k) >= ARGS, held = [...this.tables].filter((x) => [...this.params.values()].some((v) => v.table === x)), far = new Set(held.flatMap((x) => [...x].filter(([k]) => late(k)).map(([, v]) => v)));
      if ([...this.missed].some((k) => k >= ARGS) || held.some((x) => [...(x.misses ?? [])].some((k) => late(k) && !x.has(k))) || (far.size && wanted({ func, inner } as Lifted, far).size)) { this.args = MANY_ARGS; if (this.who) this.w.many.add(this.who); throw new Again('参数不止 ' + ARGS + ' 个'); }
    }
    return { steps: this.steps, jumps, falls, point: this.home, code: this.codeAt, func, params: this.params, inner, caps: new Map(), reads: [], need: new Set(), scopes: this.scopes, cells: this.cells, notes: this.notes, tables: this.tables, own: this.own, aliased: this.aliased, entry: this.entryPc, cyclic: cyclic(func) };
  }
  /**
   * 没有会抛异常的运算的块，在不在 try 里都一样：怎么好写怎么放。一个 try 里会抛的那些块找到共同的入口，
   * 从入口到它们之间的都算在里面（try 只有一个入口才写得出来），别的都放外面
   */
  private regions(blocks: Map<number, Block>, entry: number, preds: Map<number, number[]>, succ: (b: Block) => number[]): void {
    const catches = [...blocks.values()].filter((b) => b.exc);
    if (!catches.length) { for (const b of blocks.values()) b.free = false; return; }
    const landings = new Map<string, number>();
    for (const [n, l] of this.landings) if (blocks.has(this.alias.get(l.id) ?? l.id)) landings.set(n.key, this.alias.get(l.id) ?? l.id);
    // 接住异常的块自己在外面哪一层：看它后面最先会抛的那些在哪一层；看不出来的，在那里再抛一次，问解释器
    for (const b of catches) {
      if (!b.free) continue;
      b.free = false;
      const seen = new Set([b.id]), todo = succ(b), hs = new Set<number | null>();
      while (todo.length) { const x = blocks.get(todo.pop()!)!; if (seen.has(x.id)) continue; seen.add(x.id); if (x.free) todo.push(...succ(x)); else if (!x.exc) hs.add(x.handler); }
      if (hs.size === 1) { const [h] = hs; if (h !== b.id) b.handler = h; continue; }
      try { const at = this.thrown(b.from!.clone()); if (!at) continue; const was = this.caught; this.caught = this.exc; try { const n = this.nodes.get(this.describe(at.st, at.p, at.where).base), h = n && landings.get(n.key); if (h !== undefined && h !== b.id) b.handler = h; } finally { this.caught = was; } } catch (e) { if (!(e instanceof Fail)) throw e; }
    }
    /** 从里到外的几层 try */
    const chain = (h: number | null): number[] => { const out: number[] = []; for (; h !== null && !out.includes(h); h = blocks.get(h)!.handler) out.push(h); return out; };
    const from = new Map<number, number[]>([...preds].map(([k, v]) => [k, [...v]]));
    for (const b of blocks.values()) if (b.handler !== null) { const l = from.get(b.handler); if (l) l.push(b.id); else from.set(b.handler, [b.id]); }
    const up = dominators(entry, (id) => { const b = blocks.get(id)!; return b.handler === null ? succ(b) : [...succ(b), b.handler]; }, from);
    for (const c of catches.sort((x, y) => chain(y.id).length - chain(x.id).length)) {
      const must = [...blocks.values()].filter((b) => !b.free && chain(b.handler).includes(c.id));
      if (must.length < 2) continue;
      const head = must.map((b) => b.id).reduce((x, y) => common(up, x, y)), seen = new Set([head, ...must.map((b) => b.id)]), todo = [...seen].filter((x) => x !== head);
      while (todo.length) for (const p of from.get(todo.pop()!) ?? []) if (!seen.has(p)) { seen.add(p); todo.push(p); }
      const all = [...seen].map((x) => blocks.get(x)!);
      // 中间有一定在外面的：本来就不止一个入口
      if (all.some((b) => !b.free && !chain(b.handler).includes(c.id))) continue;
      for (const b of all) if (b.free) { b.free = false; b.handler = c.id; }
    }
    for (const b of blocks.values()) b.free = false;
  }
}

/** 走到这里解释器自己也没法执行下去（不知道下一条是哪条）：真执行时不会走这边。别的走不通是还没有做到，不能当成不会走 */
const NEVER = /^(?:跳到了算不出来的位置|按算不出来的值分发|按算不出来的下标取函数|虚拟机的作用域对象流到了程序里|栈的高度算不出来)$/;
/** 进函数时按给了几个参数算。多的每个都要多走很多步，先按少的走；真用到后面的，那个函数再放宽 */
const ARGS = 12, MANY_ARGS = 40;
const NO = Symbol('no');
const TOP = Symbol('top');
/** 初值写死的：0、-1、null、[] */
const isPlain = (e: t.Node): boolean => t.isNumericLiteral(e) || t.isStringLiteral(e) || t.isBooleanLiteral(e) || t.isNullLiteral(e) || (t.isUnaryExpression(e) && e.operator !== 'delete' && isPlain(e.argument)) || (t.isArrayExpression(e) && e.elements.every((x) => !!x && isPlain(x)));
/** 没人用就等于没做 */
const QUIET = new Set(['arg', 'this', 'arguments', 'arglen', 'builtin', 'globalThis', 'below', 'bin', 'un', 'num', 'restargs', 'array', 'typed', 'object', 'regex', 'closure', 'keysin', 'getv', 'glob', 'typeofglob', 'lookup', 'newscope']);
/** if (!(x in globalThis)) throw …、if (x in globalThis) return …; throw …：解释器自己的检查，没有就抛 */
function throwsNext(n: t.Node | null, u: Unit): boolean {
  const s = n && t.isIfStatement(n) ? n : null;
  if (!s) { for (let p = n; p && !t.isFunction(p); p = u.parentOf(p)) if (t.isIfStatement(p)) return throwsNext(p, u); return true; }
  // 有的先记下 new ReferenceError(…)，回到主循环再抛
  const ends = (x: t.Node | null | undefined): boolean => !!x && (t.isThrowStatement(x) || (t.isBlockStatement(x) && x.body.some((y) => t.isThrowStatement(y))) || makesRefError(x));
  if (ends(s.consequent) || ends(s.alternate)) return true;
  const up = u.parentOf(s), list: t.Statement[] = t.isBlockStatement(up) ? up.body : [], i = list.indexOf(s);
  return i >= 0 && ends(list[i + 1]);
}
const makesRefError = (n: any): boolean => !!n && typeof n.type === 'string' && !t.isFunction(n) && (((n.type === 'NewExpression' || n.type === 'CallExpression') && t.isIdentifier(n.callee, { name: 'ReferenceError' })) || (t.VISITOR_KEYS[n.type] ?? []).some((k) => { const v = n[k]; return Array.isArray(v) ? v.some(makesRefError) : makesRefError(v); }));
/** window.f(…)、window.x.y：没有的话本来就会抛，直接写 f(…)、x.y */
function globals(f: LFunc): void {
  const all: Res[] = [], kept = new Set<V>();
  const keep = (v: V): void => { kept.add(v); };
  for (const b of f.blocks.values()) {
    for (const r of b.ops) { if (r.global) all.push(r); r.a.forEach((v, i) => { if (!(i === 0 && ['call', 'new', 'get', 'set', 'delete'].includes(r.op))) keep(v); }); }
    if (b.end.k === 'goto') b.end.to.moves.forEach((m) => keep(m.v)); else if (b.end.k === 'if') { keep(b.end.cond); for (const m of [...b.end.yes.moves, ...b.end.no.moves]) keep(m.v); } else keep(b.end.v);
  }
  const used = new Set<V>();
  for (const b of f.blocks.values()) for (const r of b.ops) for (const v of r.a) used.add(v);
  for (const r of all) if (used.has(r) && !kept.has(r)) Object.assign(r as any, { op: 'glob', x: r.a[1], a: [] });
}
/** 这些值、算它们用到的值（两层）：关于它们的判断还有用 */
function near(spots: Spot[]): Set<number> {
  const out = new Set<number>(), go = (v: unknown, d: number): void => { if (!(v instanceof Res)) return; out.add(v.id); if (d < 2) for (const x of v.a) go(x, d + 1); };
  for (const s of spots) go(s.v, 0);
  return out;
}
/** 一个函数里用到的所有值 */
export function asked(l: Lifted): Set<V> {
  const out = new Set<V>(), edge = (e: Edge): void => { for (const m of e.moves) out.add(m.v); };
  for (const b of l.func.blocks.values()) { for (const r of b.ops) for (const v of r.a) out.add(v); if (b.end.k === 'goto') edge(b.end.to); else if (b.end.k === 'if') { out.add(b.end.cond); edge(b.end.yes); edge(b.end.no); } else out.add(b.end.v); }
  for (const x of l.inner.values()) if (!('failed' in x)) for (const v of x.need) out.add(x.caps.get(v)!);
  return out;
}
/** 正好等于怪数时多做的一步：用到的值是写死的 c、第 i 个带进来的、前面第 t 步算出来的；都没有的是 undefined */
interface AsideArg { c?: string | number | boolean | null; i?: number; t?: number }
interface AsideStep { op: string; x?: string; a: AsideArg[] }
const ASIDE = new Set(['bin', 'un', 'num', 'get', 'set']);
const ODD = (k: number): string => '解释器在指令里另外判断「值是不是正好等于 ' + k + '」，是的话多做一点事';
/** 整个程序翻完了：值知道的，是怪数就照做，不是就去掉；值还是不知道的也去掉，说明里写清楚会多做什么 */
function asides(l: Lifted, m: Machine): void {
  for (const b of l.func.blocks.values()) if (b.ops.some((r) => r.op === 'aside')) b.ops = b.ops.flatMap((r) => {
    if (r.op !== 'aside') return [r];
    const { k, loose, steps } = JSON.parse(r.x) as { k: number; loose: boolean; steps: AsideStep[] }, key = r.a[0], made: V[] = [], out: Res[] = [];
    if (key instanceof Res) { l.notes.add(ODD(k) + '（' + told(steps) + '）。有的值算不出来，没有写进代码'); return []; }
    if (loose ? key != k : key !== k) return [];
    for (const s of steps) {
      const a = s.a.map((x): V => (x.i !== undefined ? r.a[x.i] : x.t !== undefined ? made[x.t] : x.c));
      if (s.op === 'bin' && a.every(isPrim) && s.x !== 'in' && s.x !== 'instanceof') made.push(calc(s.x!, a[0], a[1]));
      else if (s.op === 'un' && s.x === '!' && isPrim(a[0])) made.push(!a[0]);
      else { const q = m.res(s.op, a, s.x); q.pc = r.pc; made.push(q); out.push(q); }
    }
    return out;
  });
  for (const x of l.inner.values()) if (!('failed' in x)) asides(x, m);
}
/** 多做的事，写给人看：甲[值 - 1] = !乙 */
function told(steps: AsideStep[]): string {
  const text: string[] = [], shown: string[] = [], names = new Map([['0', '值']]), arg = (x: AsideArg): string => (x.i !== undefined ? '\0' + x.i + '\0' : x.t !== undefined ? text[x.t] : x.c === undefined ? 'undefined' : JSON.stringify(x.c));
  for (const s of steps) {
    const a = s.a.map(arg);
    text.push(s.op === 'bin' ? a[0] + ' ' + s.x + ' ' + a[1] : s.op === 'un' ? s.x + a[0] : s.op === 'get' ? a[0] + '[' + a[1] + ']' : s.op === 'num' ? a[0] : a[0] + '[' + a[1] + '] = ' + a[2]);
    if (s.op === 'set') shown.push(text[text.length - 1]);
  }
  // 按出现的先后叫甲、乙、丙
  return shown.join('；').replace(/\0(\d+)\0/g, (_, i: string) => { const n = names.get(i) ?? '甲乙丙丁'[names.size - 1] ?? '…'; names.set(i, n); return n; });
}
/** 这么长以内的、或者只用一两次的字符串直接写；很长又到处用的留着名字 */
const SHOW = 200;
const INERT = new Set(['arg', 'this', 'arguments', 'arglen', 'restargs', 'builtin', 'globalThis', 'array', 'object', 'regex', 'closure', 'getv', 'setv', 'typeofglob', 'newscope']);
/** 做的时候不会跑到别的代码里去，也不会抛错 */
const inert = (r: Res): boolean => INERT.has(r.op) || (r.op === 'un' && (r.x === '!' || r.x === 'typeof')) || (r.op === 'bin' && (r.x === '===' || r.x === '!=='));
/**
 * 只赋过一次值、值是写死的字符串或数的变量（盐、密钥、字母表）：用到的地方直接写值。
 * 读到的得一定是这个值，不能是 undefined：在声明它的那个函数里赋值；那个函数自己读它都在赋值以后；
 * 读它的那些函数不会在赋值以前就跑：没有给出去过（调用、传参、存到外面、返回，或者被另一个给出去的函数用到），
 * 或者给出去以后到赋值为止没有跑过别的代码。赋值以前的初值（给参数的、undefined）没人看得到，不算。
 * 从来没有赋过值的变量：读到的就是 undefined
 */
function constants(root: Lifted): void {
  type At = { b: number; i: number };
  const all: Lifted[] = [], writes = new Map<Var, Res[]>(), reads = new Map<Var, Res[]>(), held = new Set<Var>(), given = new Set<Var>();
  // 每个函数（连里面的）读到哪些变量、带进去哪些值；里面有翻不出来的：不知道它读写什么
  const sees = new Map<Lifted, Set<Var | Res>>(), dark = new Set<Lifted>();
  const edges = (b: LBlock): Edge[] => (b.end.k === 'goto' ? [b.end.to] : b.end.k === 'if' ? [b.end.yes, b.end.no] : []);
  const go = (l: Lifted): Set<Var | Res> => {
    const seen = new Set<Var | Res>(l.caps.values());
    all.push(l);
    for (const v of l.params.values()) (l.aliased ? held : given).add(v);
    for (const r of l.caps.values()) if (r.op === 'getv') held.add(r.x);
    for (const v of l.caps.keys()) held.add(v);
    for (const b of l.func.blocks.values()) {
      if (b.exc) held.add(b.exc);
      for (const r of b.ops) if (r.op === 'setv' || r.op === 'getv') { const m = r.op === 'setv' ? writes : reads, q = m.get(r.x); if (q) q.push(r); else m.set(r.x, [r]); if (r.op === 'getv') seen.add(r.x); }
      for (const e of edges(b)) for (const m of e.moves) held.add(m.to);
    }
    for (const x of l.inner.values()) { if ('failed' in x) { dark.add(l); continue; } for (const v of go(x)) seen.add(v); if (dark.has(x)) dark.add(l); }
    sees.set(l, seen);
    return seen;
  };
  go(root);
  const value = new Map<Res, Prim0>(), gone = new Set<Res>(), owned = (l: Lifted): Set<Var> => new Set([...l.own, ...[...l.tables].flatMap((t) => [...t.values()])]);
  for (const l of all) if (!dark.has(l)) for (const x of owned(l)) if (x.own && !held.has(x) && !given.has(x) && !writes.has(x)) for (const r of reads.get(x) ?? []) value.set(r, undefined);
  const real = (v: V): V => (v instanceof Res && value.has(v) ? value.get(v)! : v);
  for (const l of all) {
    if (dark.has(l)) continue;
    const blocks = l.func.blocks, own = owned(l), at = new Map<Res, At>();
    for (const b of blocks.values()) b.ops.forEach((r, i) => { if (r.op === 'setv') at.set(r, { b: b.id, i }); });
    // 同一块里刚放进去的（寄存器式的先放进寄存器，再存进变量）。只有这个函数自己写的变量：中间调用别的函数也不会变
    for (const b of blocks.values()) {
      const now = new Map<Var, Prim0>();
      for (const r of b.ops) {
        if (r.op === 'getv') { if (now.has(r.x)) value.set(r, now.get(r.x)); continue; }
        if (r.op !== 'setv') continue;
        const v = real(r.a[0]);
        if (isPrim(v) && r.x.own && own.has(r.x) && writes.get(r.x)!.every((w) => at.has(w))) now.set(r.x, v); else now.delete(r.x);
      }
    }
    // 一进来先放 undefined 的：本来就是
    const entry = blocks.get(l.func.entry)!, seen = new Set<Var>();
    if (!l.cyclic.has(entry.id)) for (const r of entry.ops) {
      if (!inert(r)) break;
      if (r.op !== 'setv') continue;
      if (real(r.a[0]) === undefined && r.x.own && own.has(r.x) && !held.has(r.x) && !given.has(r.x) && !seen.has(r.x)) gone.add(r);
      seen.add(r.x);
    }
    const mine = [...blocks.values()].flatMap((b) => (l.cyclic.has(b.id) ? [] : b.ops.flatMap((r, i) => {
      const v = real(r.a[0]), x = r.x as Var;
      return r.op === 'setv' && x.own && own.has(x) && !held.has(x) && writes.get(x)!.every((w) => w === r || (real(w.a[0]) === undefined && at.has(w))) && (typeof v === 'string' || typeof v === 'number') && !(typeof v === 'string' && v.length > SHOW && (reads.get(x)?.length ?? 0) > 2) ? [{ x, v, b: b.id, i }] : [];
    })));
    if (!mine.length) continue;
    // 里面的函数放在哪个变量里；直接用到它们的地方；读变量的地方。i 是 Infinity：这一块走完的时候
    const kept = new Map<Var, Lifted[]>(), shown = new Map<Lifted, At[]>(), asks = new Map<Var, At[]>();
    const put = <K>(m: Map<K, At[]>, k: K, at: At): void => { const q = m.get(k); if (q) q.push(at); else m.set(k, [at]); };
    const use = (v: V, at: At, to: Var | null): void => {
      const f = v instanceof Res ? l.inner.get(v) : undefined;
      if (!f || 'failed' in f) return;
      if (to && own.has(to) && !held.has(to)) { const q = kept.get(to); if (q) q.push(f); else kept.set(to, [f]); } else put(shown, f, at);
    };
    for (const b of blocks.values()) {
      b.ops.forEach((r, i) => { if (r.op === 'getv') put(asks, r.x as Var, { b: b.id, i }); for (const v of r.a) use(v, { b: b.id, i }, r.op === 'setv' ? r.x : null); });
      const last = { b: b.id, i: Infinity };
      if (b.end.k === 'if') use(b.end.cond, last, null); else if (b.end.k !== 'goto') use(b.end.v, last, null);
      for (const e of edges(b)) for (const m of e.moves) use(m.v, last, null);
    }
    // 一块分成两点：开头（2n）、走完（2n+1）。抛错的从开头算：赋值以前就可能抛
    const next = (p: number): number[] => { const b = blocks.get(p >> 1)!; return p & 1 ? edges(b).map((e) => 2 * e.to) : [p + 1, ...(b.handler !== null ? [2 * b.handler] : [])]; }, from = new Map<number, number[]>();
    for (const id of blocks.keys()) for (const p of [2 * id, 2 * id + 1]) for (const q of next(p)) { const x = from.get(q); if (x) x.push(p); else from.set(q, [p]); }
    const { up } = dominators(2 * l.func.entry, next, from), over = (top: number, p: number): boolean => { for (;;) { if (p === top) return true; const x = up.get(p); if (x === undefined || x === p) return false; p = x; } };
    const loud: At[] = [], far = new Map<number, Set<number>>();
    for (const b of blocks.values()) { b.ops.forEach((r, i) => { if (!inert(r)) loud.push({ b: b.id, i }); }); if (b.end.k === 'ret' || b.end.k === 'throw') loud.push({ b: b.id, i: Infinity }); }
    // 从这一块走出去以后能到的块
    const reach = (id: number): Set<number> => {
      let out = far.get(id);
      if (!out) { far.set(id, out = new Set()); const todo = [id]; while (todo.length) { const q = blocks.get(todo.pop()!)!; for (const to of [...edges(q).map((e) => e.to), ...(q.handler !== null ? [q.handler] : [])]) if (!out.has(to)) { out.add(to); todo.push(to); } } }
      return out;
    };
    for (const { x, v, b, i } of mine) {
      const late = (at: At): boolean => (at.b === b ? at.i > i : over(2 * b + 1, 2 * at.b));
      // 别的赋值都是装初值的：走过这里以后不会再来
      if (!writes.get(x)!.every((w) => { const q = at.get(w)!; return (q.b === b && q.i <= i) || (q.b !== b && !reach(b).has(q.b)); })) continue;
      if (!(asks.get(x) ?? []).every(late)) continue;
      // 赋值以前会跑到别处去的地方（调用、读写对象、提前返回）；给出去以后还会走到那里的才算
      const away = loud.filter((at) => !late(at)), early = (at: At): boolean => !late(at) && away.some((q) => (q.b === at.b && q.i >= at.i) || reach(at.b).has(q.b));
      const open = new Set<Lifted>(), add = (f: Lifted): void => { open.add(f); };
      if (away.length) {
        for (const [f, ats] of shown) if (ats.some(early)) add(f);
        for (const [to, fs] of kept) if ((asks.get(to) ?? []).some(early)) fs.forEach(add);
      }
      // 遍历时加进去的也会走到
      for (const f of open) for (const s of sees.get(f)!) { if (s instanceof Var) kept.get(s)?.forEach(add); else { const g = l.inner.get(s); if (g && !('failed' in g)) add(g); } }
      if ([...open].some((f) => sees.get(f)!.has(x))) continue;
      for (const g of reads.get(x) ?? []) value.set(g, v);
    }
  }
  for (const l of all) for (const b of l.func.blocks.values()) {
    b.ops = b.ops.filter((r) => !value.has(r) && !gone.has(r));
    for (const r of b.ops) for (let i = 0; i < r.a.length; i++) r.a[i] = real(r.a[i]);
    if (b.end.k === 'if') b.end.cond = real(b.end.cond); else if (b.end.k !== 'goto') b.end.v = real(b.end.v);
    for (const e of edges(b)) for (const m of e.moves) m.v = real(m.v);
  }
}
/**
 * 从来没有人读的变量：不用写（作用域对象自己记的参数个数）。一进来就先赋值的那几格是局部变量，不是参数：
 * 有的虚拟机把两种放在一起，参数放在最前面几格
 */
function unread(root: Lifted): void {
  const reads = new Set<Var>(), all: Lifted[] = [];
  const go = (l: Lifted): void => { all.push(l); for (const b of l.func.blocks.values()) for (const r of b.ops) if (r.op === 'getv') reads.add(r.x); for (const x of l.inner.values()) if (!('failed' in x)) go(x); };
  go(root);
  // 改参数就是改 arguments 的函数（解释器这样实现的），又用到 arguments：改了参数就有人看得见
  for (const l of all) if (l.aliased && [...l.func.blocks.values()].some((b) => b.ops.some((r) => r.op === 'arguments' || r.a.some((v) => v instanceof Res && v.op === 'arguments')))) for (const v of l.params.values()) reads.add(v);
  for (const l of all) {
    for (const b of l.func.blocks.values()) {
      b.ops = b.ops.filter((r) => r.op !== 'setv' || !r.x.own || reads.has(r.x));
      for (const e of b.end.k === 'goto' ? [b.end.to] : b.end.k === 'if' ? [b.end.yes, b.end.no] : []) e.moves = e.moves.filter((m) => !m.to.own || reads.has(m.to));
    }
    if (!l.aliased && l.params.size) { const used = wanted(l, new Set(l.params.values())); for (const [i, v] of [...l.params]) if (!used.has(v)) l.params.delete(i); }
  }
}
/** 这些变量里，进函数时的初值有人用的：从开头起，有一条路先读后写（造了用到它的函数也算读） */
function wanted(l: Lifted, vars: Set<Var>): Set<Var> {
  const uses = new Map<Lifted, Set<Var>>(), deep = (x: Lifted): Set<Var> => { let u = uses.get(x); if (u) return u; uses.set(x, u = new Set()); for (const b of x.func.blocks.values()) for (const r of b.ops) if ((r.op === 'getv' || r.op === 'setv') && vars.has(r.x)) u.add(r.x); for (const y of x.inner.values()) if (!('failed' in y)) for (const v of deep(y)) u.add(v); return u; };
  const blocks = [...l.func.blocks.values()].sort((x, y) => y.id - x.id), into = new Map<number, Set<Var>>(blocks.map((b) => [b.id, new Set<Var>()]));
  for (let again = true; again;) {
    again = false;
    for (const b of blocks) {
      const caught = b.handler === null ? null : into.get(b.handler)!, s = new Set<Var>(caught ?? []), kill = (v: Var): void => { if (!caught?.has(v)) s.delete(v); };
      // 边上的赋值：先写再到那一块
      for (const e of b.end.k === 'goto' ? [b.end.to] : b.end.k === 'if' ? [b.end.yes, b.end.no] : []) { const put = new Set(e.moves.map((m) => m.to)); for (const v of into.get(e.to)!) if (!put.has(v)) s.add(v); }
      for (let i = b.ops.length - 1; i >= 0; i--) { const r = b.ops[i]; if (r.op === 'setv') kill(r.x); else if (r.op === 'getv' && vars.has(r.x)) s.add(r.x); else if (r.op === 'closure') { const x = l.inner.get(r); if (x && !('failed' in x)) for (const v of deep(x)) s.add(v); } }
      const was = into.get(b.id)!;
      if (s.size !== was.size) { into.set(b.id, s); again = true; }
    }
  }
  return into.get(l.func.entry)!;
}
/** 进函数时先做的：开头那块在循环里、在 try 里的，前面另加一块 */
export function atEntry(l: Lifted, ops: Res[]): void {
  const entry = l.func.blocks.get(l.func.entry)!;
  const loops = [...l.func.blocks.values()].some((b) => (b.end.k === 'goto' ? b.end.to.to === entry.id : b.end.k === 'if' && (b.end.yes.to === entry.id || b.end.no.to === entry.id)));
  if (!loops && entry.handler === null) { entry.ops.unshift(...ops); return; }
  const id = Math.min(...l.func.blocks.keys()) - 1;
  l.func.blocks.set(id, { id, ops, end: { k: 'goto', to: { to: entry.id, moves: [] } }, handler: null, exc: null });
  l.func.entry = id;
}
/** 只有几个基本类型的数组、对象，解释器自己的记录 */
const small = (h: H): boolean => (h.cls === 'arr' || h.cls === 'obj') && !h.data && !h.vars && !h.res && !h.acc && !h.isArgs && !h.argsLike && !h.kind && !h.re && h.len === undefined && h.proto === 'default' && (h.list?.length ?? 0) + (h.props?.size ?? 0) <= 4 && (h.list ?? []).every(isPrim) && [...(h.props?.values() ?? [])].every(isPrim);
/** 和底层的那一份比，内容变过（函数的 prototype 是用到时才造的，不算） */
function differs(h: H, was: H): boolean {
  const eq = (a: V | undefined, b: V | undefined): boolean => a === b || (a instanceof Ref && b instanceof Ref && a.id === b.id) || (isPrim(a) && isPrim(b) && Object.is(a, b));
  const keys = new Set([...(h.props?.keys() ?? []), ...(was.props?.keys() ?? [])]);
  if (h.cls === 'fn') keys.delete('prototype');
  for (const k of keys) if (!eq(h.props?.get(k), was.props?.get(k))) return true;
  if (h.res !== was.res || h.vars !== was.vars || !eq(h.self, was.self) || !eq(h.len, was.len) || (h.proto !== was.proto && !eq(h.proto as V, was.proto as V))) return true;
  if ((h.acc?.size ?? 0) !== (was.acc?.size ?? 0) || (h.map?.length ?? 0) !== (was.map?.length ?? 0) || h.map?.some(([a, b], i) => !eq(a, was.map![i][0]) || !eq(b, was.map![i][1]))) return true;
  if (h.data && h.data === was.data) return false;
  const a = h.list ?? [], b = was.list ?? (was.data ? null : []);
  return b === null || a.length !== b.length || a.some((x, i) => !eq(x, b[i]));
}
/** 每块的上一级支配块（走到它一定先经过的），连异常的边也算。entry 的是它自己 */
function dominators(entry: number, next: (id: number) => number[], preds: Map<number, number[]>): { up: Map<number, number>; at: Map<number, number> } {
  const order: number[] = [], seen = new Set([entry]), work = [{ id: entry, to: next(entry), i: 0 }];
  while (work.length) { const w = work[work.length - 1]; if (w.i === w.to.length) { order.push(w.id); work.pop(); continue; } const x = w.to[w.i++]; if (!seen.has(x)) { seen.add(x); work.push({ id: x, to: next(x), i: 0 }); } }
  order.reverse();
  const at = new Map(order.map((id, i) => [id, i])), up = new Map([[entry, entry]]), d = { up, at };
  for (let again = true; again;) {
    again = false;
    for (const id of order) {
      if (id === entry) continue;
      const ps = (preds.get(id) ?? []).filter((p) => up.has(p)), x = ps.reduce((p, q) => common(d, p, q));
      if (up.get(id) !== x) { up.set(id, x); again = true; }
    }
  }
  return d;
}
/** 两块共同的、最近的支配块 */
function common(d: { up: Map<number, number>; at: Map<number, number> }, a: number, b: number): number {
  while (a !== b) { while (d.at.get(a)! > d.at.get(b)!) a = d.up.get(a)!; while (d.at.get(b)! > d.at.get(a)!) b = d.up.get(b)!; }
  return a;
}
/** 能走回自己的块 */
function cyclic(f: LFunc): Set<number> {
  const succ = (b: LBlock): number[] => [...(b.end.k === 'goto' ? [b.end.to.to] : b.end.k === 'if' ? [b.end.yes.to, b.end.no.to] : []), ...(b.handler !== null ? [b.handler] : [])];
  // Tarjan，不用递归
  const index = new Map<number, number>(), low = new Map<number, number>(), on = new Set<number>(), st: number[] = [], out = new Set<number>();
  let n = 0;
  for (const root of f.blocks.keys()) {
    if (index.has(root)) continue;
    const work: { v: number; i: number; to: number[] }[] = [];
    const open = (v: number): void => { index.set(v, n); low.set(v, n++); st.push(v); on.add(v); work.push({ v, i: 0, to: succ(f.blocks.get(v)!) }); };
    open(root);
    while (work.length) {
      const w = work[work.length - 1];
      if (w.i < w.to.length) { const x = w.to[w.i++]; if (!index.has(x)) open(x); else if (on.has(x)) low.set(w.v, Math.min(low.get(w.v)!, index.get(x)!)); if (x === w.v) out.add(x); continue; }
      work.pop();
      if (work.length) { const u = work[work.length - 1].v; low.set(u, Math.min(low.get(u)!, low.get(w.v)!)); }
      if (low.get(w.v) === index.get(w.v)) { const c: number[] = []; for (;;) { const x = st.pop()!; on.delete(x); c.push(x); if (x === w.v) break; } if (c.length > 1) for (const x of c) out.add(x); }
    }
  }
  return out;
}
/** 源码里写死了这个数（0x166e === x、f(0x166e, x)） */
const hasNumber = (n: any, k: number): boolean => { let hit = false; const go = (x: any): void => { if (hit || !x || typeof x.type !== 'string' || t.isFunction(x)) return; if (t.isNumericLiteral(x, { value: Math.abs(k) })) { hit = true; return; } for (const q of t.VISITOR_KEYS[x.type] ?? []) { const v = x[q]; if (Array.isArray(v)) v.forEach(go); else go(v); } }; go(n); return hit; };
const hasText = (n: any, s: string): boolean => { let hit = false; const go = (x: any): void => { if (hit || !x || typeof x.type !== 'string') return; if (t.isStringLiteral(x, { value: s })) { hit = true; return; } for (const k of t.VISITOR_KEYS[x.type] ?? []) { const v = x[k]; if (Array.isArray(v)) v.forEach(go); else go(v); } }; go(n); return hit; };
export type { H };
