/**
 * 2027-01-01 JSVMP 升级：找字节码解释器，推出它的每条指令做什么。
 *
 * 先按样子挑地方（大的 switch、一长串和数字比较的 if / 三元、十几个函数组成的表），再从循环头开始用符号值执行一圈：
 * 变量都当成不知道的，条件算不出来就两边都走，每走到头一次就是一条指令。走的是解释器自己的代码，所以分发怎么写、取指经几层函数、
 * 操作数怎么打包、分支里夹着不会执行的循环，都不用另外写规则。
 *
 * 认定是虚拟机要同时满足：分叉的依据是「按指针从一串数里取出来的数」，指针在这一圈里往前走；
 * 推得出的指令里有足够多是栈或寄存器操作；有跳转（指针改成别处）。见 verdict。
 */
import * as t from '@babel/types';
import { Unit, Unsupported, type Code, type Layout } from './vm-code.js';
import { Fail, Machine, Ref, Res, State, isPrim, type Prim, type Stop, type V } from './vm-machine.js';
import { Outer, type Group } from './vm-outer.js';

/** 一条路走到头 */
export interface Leaf {
  st: State;
  /** 选中之后执行的那一段源码（case、if 的一边、表里的函数） */
  node: t.Node | null;
  /** loop：回到分发的地方；ret / throw：解释器返回、抛出；out：出了循环；deep：条件太多，没走完 */
  end: 'loop' | 'ret' | 'throw' | 'deep' | 'fail';
  v: V;
  why: string;
  /** 依次判断过的条件 */
  conds: { c: Res; yes: boolean }[];
  /** 选中的是哪个操作码：按哪个值分、分到了哪 */
  picks: { on: Res; v: Prim | null }[];
}

/** 分发的地方：循环头，或没有循环的函数（递归分发、被别处的循环调用） */
export interface Site { fn: t.Function | t.Program; loop: t.Node | null; at: t.Node; kind: 'switch' | 'tree' | 'table' }

const FNS = (n: any): n is t.Function => t.isFunction(n);

// ── 按样子挑 ──

const isNum = (n: any): boolean => t.isNumericLiteral(n) || (t.isUnaryExpression(n) && n.operator === '-' && t.isNumericLiteral(n.argument));
/** 条件里拿来比较的数字（f(0x3b, x) 这种包了一层函数的也算） */
function numbersIn(test: any, depth = 0): number {
  if (!test || depth > 3) return 0;
  if (isNum(test)) return 1;
  if (t.isBinaryExpression(test)) return Math.min(1, numbersIn(test.left, depth + 1) + numbersIn(test.right, depth + 1));
  if (t.isCallExpression(test)) return test.arguments.some((a) => isNum(a)) ? 1 : 0;
  if (t.isUnaryExpression(test)) return numbersIn(test.argument, depth + 1);
  if (t.isLogicalExpression(test)) return Math.max(numbersIn(test.left, depth + 1), numbersIn(test.right, depth + 1));
  return 0;
}
/** 一棵按数字比较分叉的树有几片叶子 */
function treeLeaves(n: any, seen: Set<t.Node>, depth = 0): number {
  if (!n || depth > 400) return 0;
  if (t.isBlockStatement(n)) { let s = 0; for (const x of n.body) s += treeLeaves(x, seen, depth + 1); return s; }
  if (t.isExpressionStatement(n)) return treeLeaves(n.expression, seen, depth);
  if (t.isReturnStatement(n)) return treeLeaves(n.argument, seen, depth);
  if (t.isSequenceExpression(n)) { let s = 0; for (const x of n.expressions) s += treeLeaves(x, seen, depth + 1); return s; }
  if (t.isIfStatement(n) || t.isConditionalExpression(n)) { if (!numbersIn(n.test)) return 0; seen.add(n); return Math.max(1, treeLeaves(n.consequent, seen, depth + 1)) + Math.max(n.alternate ? 1 : 0, treeLeaves(n.alternate, seen, depth + 1)); }
  if (t.isLogicalExpression(n) && n.operator !== '??') {
    // a === 1 && f() || a === 2 && g()
    if (numbersIn(n.left) && !t.isLogicalExpression(n.left)) { seen.add(n); return 1 + treeLeaves(n.right, seen, depth + 1); }
    const l = treeLeaves(n.left, seen, depth + 1), r = treeLeaves(n.right, seen, depth + 1);
    if (l + r) seen.add(n);
    return l + r;
  }
  return 0;
}

/** 挑出像分发的地方。整份脚本只走一遍，大多数脚本到这里就没有候选了 */
export function sites(ast: t.File): Site[] {
  const out: Site[] = [];
  const inTree = new Set<t.Node>();
  /** 有十几个函数的表：名字（变量名、属性名） */
  const tables = new Set<string>();
  const filled = new Map<string, number>();
  /** 在循环里调用过的、自己调用自己的函数名：没有循环的分发函数要在里面 */
  const inLoop = new Set<string>();
  const pend: { fn: t.Function | t.Program; loop: t.Node | null; n: any; name: string }[] = [];
  const nameOf = (n: any): string | null => (!n ? null : n.type === 'Identifier' ? n.name : n.type === 'MemberExpression' ? (!n.computed ? n.property.name ?? null : n.property.type === 'StringLiteral' ? n.property.value : null) : null);
  const isF = (n: any): boolean => !!n && (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression');
  const fnCount = (n: any): number => {
    if (!n) return 0;
    let k = 0;
    if (n.type === 'ArrayExpression') { if (n.elements.length >= 10) for (const e of n.elements) if (isF(e) || e?.type === 'Identifier') k++; } else if (n.type === 'ObjectExpression') { if (n.properties.length >= 10) for (const p of n.properties) if (p.type === 'ObjectMethod' || (p.type === 'ObjectProperty' && (isF(p.value) || p.value.type === 'Identifier'))) k++; }
    return k;
  };
  /** 下标像是取出来的操作码：不是写死的、也不是拿写死的参数算的（混淆器的字符串解码 f(0x1a)） */
  const fetched = (k: any): boolean => !isLit(k) && !(k.type === 'CallExpression' && k.arguments.length > 0 && k.arguments.every(isLit));
  const isLit = (n: any): boolean => n.type === 'StringLiteral' || n.type === 'NumericLiteral' || (n.type === 'UnaryExpression' && isLit(n.argument));
  const fnName = (fn: any, holder: any): string | null => fn.id?.name ?? (fn.type === 'ClassMethod' || fn.type === 'ObjectMethod' ? nameOf(fn.key) : holder ? (holder.type === 'VariableDeclarator' ? nameOf(holder.id) : holder.type === 'AssignmentExpression' ? nameOf(holder.left) : holder.type === 'ObjectProperty' ? nameOf(holder.key) : null) : null);
  const names = new Map<t.Node, string | null>();
  const tree = (n: any, fn: t.Function | t.Program, loop: t.Node | null): void => { const seen = new Set<t.Node>(); const k = treeLeaves(n, seen); for (const x of seen) inTree.add(x); if (k >= 12) out.push({ fn, loop, at: n, kind: 'tree' }); };
  const visit = (n: any, fn: any, loop: t.Node | null, up: any): void => {
    switch (n.type) {
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': case 'ObjectMethod': case 'ClassMethod': case 'ClassPrivateMethod': names.set(n, fnName(n, up)); fn = n; loop = null; break;
      case 'WhileStatement': case 'DoWhileStatement': case 'ForStatement': loop = n; break;
      case 'SwitchStatement': {
        let k = 0;
        for (const c of n.cases) if (isNum(c.test)) k++;
        // 两层分发：外面一层 case 不多，里面还有 switch
        if (k >= 2 && k < 10) for (const c of n.cases) for (const x of c.consequent) { const q = x.type === 'BlockStatement' ? x.body[0] : x; if (q?.type === 'SwitchStatement') for (const y of q.cases) if (isNum(y.test)) k++; }
        if (k >= 10) out.push({ fn, loop, at: n, kind: 'switch' });
        break;
      }
      case 'IfStatement': case 'ConditionalExpression': if (!inTree.has(n) && numbersIn(n.test)) tree(n, fn, loop); break;
      case 'LogicalExpression': if (!inTree.has(n) && up?.type !== 'LogicalExpression' && (numbersIn(n.left) || n.left.type === 'LogicalExpression')) tree(n, fn, loop); break;
      case 'BlockStatement': case 'SequenceExpression': {
        // 一排平铺的：a === 1 && f(), a === 2 && g()；if (a === 1) …; if (a === 2) …
        const list: any[] = n.type === 'BlockStatement' ? n.body : n.expressions;
        if (list.length >= 12 && !inTree.has(n)) { const seen = new Set<t.Node>(); let k = 0; for (const x of list) if (treeLeaves(x, seen)) k++; if (k >= 12) { for (const x of seen) inTree.add(x); out.push({ fn, loop, at: n, kind: 'tree' }); } }
        break;
      }
      case 'VariableDeclarator': if (n.init) { if (n.id.type === 'Identifier' && fnCount(n.init) >= 10) tables.add(n.id.name); if (n.init.type === 'MemberExpression' && n.init.computed && fetched(n.init.property)) { const k = nameOf(n.init.object); if (k) pend.push({ fn, loop, n: n.init, name: k }); } } break;
      case 'ObjectProperty': case 'ClassProperty': if (n.value && fnCount(n.value) >= 10) { const k = nameOf(n.key); if (k) tables.add(k); } break;
      case 'AssignmentExpression': {
        const r = n.right, l = n.left;
        if (fnCount(r) >= 10) { const k = nameOf(l); if (k) tables.add(k); }
        if (l.type === 'MemberExpression' && l.computed && isF(r)) { const k = nameOf(l.object); if (k) filled.set(k, (filled.get(k) ?? 0) + 1); }
        if (r.type === 'MemberExpression' && r.computed && fetched(r.property)) { const k = nameOf(r.object); if (k) pend.push({ fn, loop, n: r, name: k }); }
        break;
      }
      case 'CallExpression': {
        const c = n.callee;
        const name = nameOf(c);
        if (name && (loop || names.get(fn) === name)) inLoop.add(name);
        if (c.type === 'MemberExpression') {
          const m = c.computed ? (fetched(c.property) ? c : null) : (name === 'call' || name === 'apply') && c.object.type === 'MemberExpression' && c.object.computed && fetched(c.object.property) ? c.object : null;
          const k = m ? nameOf(m.object) : null;
          if (k) pend.push({ fn, loop, n: m, name: k });
          if (name === 'push' && n.arguments.length && isF(n.arguments[0])) { const k2 = nameOf(c.object); if (k2) filled.set(k2, (filled.get(k2) ?? 0) + n.arguments.length); }
        }
        break;
      }
      default:
    }
    const keys = KEYS[n.type];
    if (!keys) return;
    for (let i = 0; i < keys.length; i++) { const v = n[keys[i]]; if (!v) continue; if (Array.isArray(v)) { for (let j = 0; j < v.length; j++) if (v[j]) visit(v[j], fn, loop, n); } else visit(v, fn, loop, n); }
  };
  visit(ast.program, ast.program, null, null);
  for (const [k, c] of filled) if (c >= 10) tables.add(k);
  // 同一个循环里的几处（两层分发里面的几个 switch）：只留第一处，包着它的、在它后面的都算
  const one = new Map<t.Node, Site>();
  for (const x of out) { const k = x.loop ?? x.fn, o = one.get(k); if (!o) one.set(k, x); else if (x.at.start != null && o.at.start != null && x.at.start < o.at.start && x.at.end! >= o.at.end!) one.set(k, x); }
  for (const p of pend) if (tables.has(p.name) && !one.has(p.loop ?? p.fn)) one.set(p.loop ?? p.fn, { fn: p.fn, loop: p.loop, at: p.n, kind: 'table' });
  return [...one.values()].filter((x) => FNS(x.fn) && (x.loop || inLoop.has(names.get(x.fn) ?? '')));
}
const KEYS = t.VISITOR_KEYS as Record<string, string[] | undefined>;

/** 一条指令最多看几条岔路 */
const PER_NODE = 32;

// ── 从分发的地方执行一圈 ──

/** 一个变量（cell）存在哪：外层变量表的哪一格，或者哪个 cell 的哪个成员 */
type Loc = { env: number; slot: number } | { of: Res; key: string };

/** 一份脚本：外层变量、函数表只推一次，各个分发的地方共用 */
export class Session {
  readonly unit: Unit;
  readonly outer: Outer;
  readonly m: Machine;
  readonly locs = new Map<number, Loc>();
  readonly fns = new Map<t.Node, Ref>();
  /** 变量的写法（重名的带 $2）→ 是哪一格 */
  readonly roots = new Map<string, { layout: Layout; slot: number }>();
  /** 写死的表、函数、长字符串存在哪个变量里（写法，查 roots） */
  readonly held = new Map<number, string>();
  readonly heldText = new Map<string, string>();
  /** 一张表的变量名 */
  tableName(r: Res): string | null { const ref = r.a[0]; return (ref instanceof Ref ? this.held.get(ref.id) : this.heldText.get(this.m.tableText(r) ?? '')) ?? null; }
  private readonly taken = new Set<string>(['this']);
  constructor(ast: t.File, readonly sites: Site[]) {
    this.unit = new Unit(ast);
    this.outer = new Outer(this.unit);
    this.m = new Machine(this.unit, { sym: true, outer: (l, k) => ({ v: this.variable(l, k) }) });
    this.m.opaque = new Set(sites.filter((x) => x.kind !== 'table').map((x) => x.fn));
  }
  /** 外层变量、解释器自己的变量的初值：函数、写死的数据用真的，别的当成不知道的 */
  variable(layout: Layout, slot: number): V {
    const got = this.outer.value(this.m, layout, slot);
    if (got && this.keep(got.v)) {
      if (got.v instanceof Ref) { if (!this.held.has(got.v.id)) this.held.set(got.v.id, this.pathOf(layout, slot)); } else if (typeof got.v === 'string' && got.v.length > 64 && !this.heldText.has(got.v)) this.heldText.set(got.v, this.pathOf(layout, slot));
      return got.v;
    }
    const path = this.pathOf(layout, slot);
    const c = this.m.cell(path);
    this.locs.set(c.id, { env: this.m.outerEnv(layout), slot });
    return c;
  }
  /** 变量的写法：重名的后面带 $2、$3 */
  private pathOf(layout: Layout, slot: number): string {
    const name = layout.names[slot];
    let path = name, k = 1;
    while (this.taken.has(path)) path = name + '$' + ++k;
    this.taken.add(path);
    this.roots.set(path, { layout, slot });
    return path;
  }
  /** 这个值在解释的过程中不会变：函数、处理函数表、写死的数据 */
  keep(v: V): boolean {
    if (isPrim(v)) return v !== undefined && v !== null;
    if (!(v instanceof Ref)) return false;
    const st = new State(), h = this.m.h(st, v);
    if (h.cls === 'fn' || h.cls === 'nat' || h.cls === 'bound' || h.cls === 'glob') return true;
    const fn = (x: V): boolean => x instanceof Ref && ['fn', 'nat', 'bound'].includes(this.m.h(st, x).cls);
    if (h.cls === 'arr') { const n = this.m.lengthOf(h); if (!n) return false; if (h.data) return true; const it = this.m.itemsOf(h).filter((x) => x !== undefined); return it.length > 0 && (it.every(isPrim) ? n >= 4 : it.filter(fn).length * 2 >= it.length); }
    if (h.cls === 'obj') { const vs = [...(h.props?.values() ?? [])]; return vs.length > 0 && vs.some(fn) && vs.every((x) => fn(x) || typeof x === 'string'); }
    if (h.cls === 'map') return !!h.map?.length && h.map.every(([, x]) => fn(x));
    return false;
  }
  closure(f: t.Function): V {
    const was = this.fns.get(f);
    if (was) return was;
    const code = this.unit.codeOf(f);
    const h = Object.assign(this.m.blank('fn'), { code, env: this.m.outerEnv(code.layout.up!) });
    const r = this.m.newBase(h);
    this.fns.set(f, r);
    return r;
  }
}

export class Probe {
  readonly m: Machine;
  readonly unit: Unit;
  readonly code: Code;
  /** 循环头在小指令里的位置；没有循环的函数是 -1 */
  readonly ip: number;
  readonly start: State;
  constructor(readonly ses: Session, readonly site: Site, ms = 800, fuel = 2_000_000) {
    const m = this.m = ses.m, unit = this.unit = ses.unit, fn = site.fn;
    if (t.isProgram(fn)) throw new Fail('分发循环在脚本最外层');
    m.fuel = fuel;
    m.deadline = Date.now() + ms;
    m.isWord = null; m.pcCell = null; m.samples.clear();
    m.again = site.loop ? null : fn;
    this.code = unit.codeOf(fn);
    this.ip = -1;
    if (site.loop) for (const [ip, n] of this.code.loops) if (n === site.loop) this.ip = ip;
    if (site.loop && this.ip < 0) throw new Fail('找不到循环头');
    const layout = site.loop ? this.layoutAt(site.loop) : this.code.layout;
    const st = this.start = new State();
    const f = m.frame(this.code, m.outerEnv(layout), m.cell('this'), undefined, undefined);
    if (site.loop) f.ip = this.ip + 1;
    else { const a = m.array(st, fn.params.map((p, i) => m.cell(t.isIdentifier(p) ? p.name : 'arg' + i))); m.w(st, a).isArgs = true; f.args = a; m.settle(st); }
    st.frames.push(f);
    const group = this.groupFor(fn), made = new Map<string, V | null>();
    m.method = group ? (_s, c, name) => { if (c.x !== 'this') return null; if (!made.has(name)) made.set(name, this.member(group, name)); return made.get(name) ?? null; } : null;
  }
  private layoutAt(loop: t.Node): Layout { return (t.isFor(loop) ? this.unit.scopeOf(loop) : this.unit.scopeAround(loop)).layout; }
  /** this 是哪一组方法的：箭头函数、里面的函数用的是外面方法的 this */
  private groupFor(fn: t.Function | t.Program): Group | null {
    for (let f: t.Node | null = fn; f && !t.isProgram(f); f = this.unit.parentOf(f)) if (FNS(f)) { const g = this.ses.outer.groupOf(f); if (g) return g; if (!t.isArrowFunctionExpression(f)) return null; }
    return null;
  }
  private member(group: Group, name: string): V | null {
    const f = group.methods.get(name);
    if (f) return this.ses.closure(f);
    // 挂在原型上的（X.prototype.ops = {}; X.prototype.ops[3] = function…）
    if (group.owner) {
      const st = new State(), k = this.m.outerValue(group.owner.layout, group.owner.slot);
      const p = k instanceof Ref ? this.m.h(st, k).props?.get('prototype') : undefined;
      const v = p instanceof Ref ? this.m.h(st, p).props?.get(name) : undefined;
      if (v !== undefined && this.ses.keep(v)) return v;
    }
    const init = this.ses.outer.fieldInit(group, name);
    if (!init || !group.ctor) return null;
    try {
      const v = this.m.evalBase(this.unit.snippet(init, this.unit.scopeAround(init)), this.m.outerEnv(this.unit.scopeOf(group.ctor).layout), this.m.cell('this'));
      return this.ses.keep(v) ? v : null;
    } catch (e) { if (e instanceof Fail || e instanceof Unsupported) return null; throw e; }
  }
  /** cell 现在的值 */
  now(st: State, c: Res): V {
    const l = this.ses.locs.get(c.id);
    if (l && 'env' in l) { const h = this.m.h(st, l.env); return l.slot in h.list! ? h.list![l.slot] : c; }
    const m = /^(.*)(?:\.([^.[\]]+)|\[([^[\]]+)\])$/.exec(c.x as string);
    if (!m) return c;
    const up = this.m.cell(m[1]);
    const h = this.m.ext(st, up), k = m[2] ?? m[3];
    if (k === 'length') return h.len === undefined ? c : h.len;
    return h.props!.has(k) ? h.props!.get(k)! : c;
  }

  /**
   * 这条路上改过的变量。处理代码自己的临时变量不算：没有哪条路是先读后写的（没有建过 cell），
   * 也不在外层、没有被里面的函数用到
   */
  changes(st: State): { c: Res; v: V; /** 只有处理代码自己用：没有哪条指令用到它原来的值时，是临时变量 */ own: boolean }[] {
    const out: { c: Res; v: V; own: boolean }[] = [];
    for (const [id, h] of st.heap) {
      if (h.cls === 'env' && h.kind === 'outer') {
        const base = this.m.base.get(id)!;
        for (const k of Object.keys(h.list!)) {
          const slot = Number(k);
          // 底层没有的：没有先读过，是处理代码自己的临时变量；外层的、被里面的函数用到的除外
          const own = h.layout === this.code.layout && !this.unit.usedInside(h.layout, slot, this.site.loop);
          if (!(slot in base.list!)) { if (own) continue; base.list![slot] = this.ses.variable(h.layout!, slot); }
          const c = base.list![slot];
          if (c instanceof Res && h.list![slot] !== c) out.push({ c, v: h.list![slot], own });
        }
      } else if (h.cls === 'ext') {
        // 状态对象的成员、按固定下标用的格子（this.pc、d[7]）
        const last = new Map<Prim, V>();
        for (const [k, v] of h.map ?? []) if (isPrim(k)) last.set(k, v);
        for (const [k, v] of last) { const c = this.m.cell((h.self as Res).x + (typeof k === 'string' && !/^\d+$/.test(k) ? '.' + k : '[' + String(k) + ']')); if (v !== c) out.push({ c, v, own: false }); }
        if (h.nat === 'w' || h.len !== undefined) { const c = this.m.cell((h.self as Res).x + '.length'); if (h.len !== undefined && h.len !== c) out.push({ c, v: h.len, own: false }); }
      }
    }
    return out;
  }

  /** 找到分叉依据的那个值：从循环头走到 site.at */
  selector(): Res | null {
    const todo: State[] = [this.start.clone()];
    for (let n = 0; todo.length && n < (this.site.kind === 'table' ? 60 : 300); n++) {
      const st = todo.pop()!;
      for (;;) {
        const s = this.m.run(st);
        if (s.k === 'loop') { if (s.code === this.code && s.ip === this.ip) break; if (++(st as any).turns > 60) break; (st as any).turns ??= 0; continue; }
        if (s.k === 'cases' || s.k === 'index') { if (s.k === 'index' || this.covers(s.n)) return s.on; for (const x of this.split(st, s)) todo.push(x.st); break; }
        if (s.k === 'fork') { if (this.covers(s.n)) { const e = this.compared(s.cond); if (e) return e; } for (const x of this.split(st, s)) todo.push(x.st); break; }
        break;
      }
    }
    return null;
  }
  /** 停下的地方是不是要找的那个分发 */
  private covers(n: t.Node | null): boolean {
    const a = this.site.at;
    if (!n) return false;
    // 在里面的；包着它的（两层分发外面那层）。按上下级看，不按位置（还原过的代码里有的节点没有位置）
    const within = (x: t.Node, y: t.Node): boolean => { for (let p: t.Node | null = x; p; p = this.unit.parentOf(p)) if (p === y) return true; return false; };
    return within(n, a) || (!t.isLoop(n) && within(a, n));
  }
  /** 条件里和数字比较的那个值 */
  compared(c: Res): Res | null {
    if (c.op === 'un' && c.a[0] instanceof Res) return this.compared(c.a[0]);
    if (c.op !== 'bin') return null;
    const [x, y] = c.a;
    if (x instanceof Res && typeof y === 'number') return x;
    if (y instanceof Res && typeof x === 'number') return y;
    return null;
  }
  /** 分成几份状态 */
  split(st: State, s: Exclude<Stop, { k: 'loop' | 'ret' | 'throw' }>): { st: State; c: Res | null; yes: boolean; pick: { on: Res; v: Prim | null } | null; node: t.Node | null }[] {
    if (s.k === 'fork') {
      const b = st.clone();
      this.m.assume(st, s.cond, true); st.top.ip = s.yes;
      this.m.assume(b, s.cond, false); b.top.ip = s.no;
      const sel = this.isSel(s.cond), n = s.n as any;
      const side = (yes: boolean): t.Node | null => !sel || !n ? null : t.isIfStatement(n) || t.isConditionalExpression(n) ? (yes ? n.consequent : n.alternate ?? null) : t.isLogicalExpression(n) ? ((n.operator === '&&') === yes ? n.right : null) : null;
      return [{ st: b, c: s.cond, yes: false, pick: null, node: side(false) }, { st, c: s.cond, yes: true, pick: null, node: side(true) }];
    }
    if (s.k === 'cases') {
      const out: { st: State; c: null; yes: true; pick: { on: Res; v: Prim | null }; node: t.Node | null }[] = [];
      const sw = t.isSwitchStatement(s.n) ? s.n : null;
      const caseOf = (v: Prim | null): t.Node | null => sw?.cases.find((x) => (v === null ? !x.test : t.isUnaryExpression(x.test) ? t.isNumericLiteral(x.test.argument) && -x.test.argument.value === v : x.test && (x.test as any).value === v)) ?? null;
      const d = st.doms.get(s.on.id);
      for (const { v, ip } of s.to) {
        if (d && typeof v === 'number' && (v < d.lo || v > d.hi || d.not?.has(v))) continue;
        const b = st.clone();
        b.top.ip = ip;
        b.own().doms.set(s.on.id, { lo: typeof v === 'number' ? v : -Infinity, hi: typeof v === 'number' ? v : Infinity, not: null, is: { v } });
        out.push({ st: b, c: null, yes: true, pick: { on: s.on, v }, node: caseOf(v) });
      }
      const b = st.clone();
      b.top.ip = s.other;
      b.own().doms.set(s.on.id, { lo: d?.lo ?? -Infinity, hi: d?.hi ?? Infinity, is: null, not: new Set([...(d?.not ?? []), ...s.to.map((x) => x.v as number)]) });
      out.push({ st: b, c: null, yes: true, pick: { on: s.on, v: null }, node: caseOf(null) });
      return out.reverse();
    }
    return s.keys.map((key) => { const b = st.clone(); s.go(b, key); const f = b.top.st[b.top.st.length - 1]; const h = f instanceof Ref ? this.m.h(b, f) : null; return { st: b, c: null, yes: true, pick: { on: s.on, v: key }, node: (h?.code?.node as t.Node) ?? null }; }).reverse();
  }

  /** 每条路走到头。onWord：字节码里的数怎么认（selector 之后才知道） */
  /** stop：看了一批以后问一次要不要再看（一看就不是虚拟机的，早点停） */
  leaves(max = 1500, stop: ((soFar: Leaf[]) => boolean) | null = null): Leaf[] {
    const out: Leaf[] = [];
    interface Job { st: State; conds: Leaf['conds']; picks: Leaf['picks']; turns: Map<number, number>; node: t.Node | null }
    const todo: Job[] = [{ st: this.start.clone(), conds: [], picks: [], turns: new Map(), node: null }];
    const per = new Map<t.Node | null, number>();
    while (todo.length && out.length < max) {
      if (stop && out.length === 60) { if (stop(out)) return out; stop = null; }
      const j = todo.pop()!;
      // 一条指令的岔路太多：看够了就不再往下走
      if (j.node && (per.get(j.node) ?? 0) >= PER_NODE) continue;
      const { st } = j;
      const done = (end: Leaf['end'], v: V = undefined, why = ''): void => { per.set(j.node, (per.get(j.node) ?? 0) + 1); out.push({ st, end, v, why, conds: j.conds, picks: j.picks, node: j.node }); };
      try {
        for (;;) {
          const s = this.m.run(st);
          if (s.k === 'loop') {
            if (s.code === this.code && s.ip === this.ip && st.frames.length === 1) { done('loop'); break; }
            const k = s.code.id * 100000 + s.ip, n = (j.turns.get(k) ?? 0) + 1;
            j.turns.set(k, n);
            if (n > 70) { done('deep', undefined, '循环的圈数定不下来'); break; }
            continue;
          }
          // 没有循环、由别处的循环一次次调用的：返回就是走完了一条
          if (s.k === 'ret') { done(!this.site.loop && s.v === undefined ? 'loop' : 'ret', s.v); break; }
          if (s.k === 'throw') { done('throw', s.v); break; }
          // 循环几次由操作数决定：挑个样本走下去
          if (s.k === 'fork' && t.isLoop(s.n) && !this.isSel(s.cond)) {
            const q = this.m.pin(st, s.cond);
            if (q) { st.top.ip = q.v ? s.yes : s.no; continue; }
            const k = -(s.n!.start ?? 0) - 1, n = (j.turns.get(k) ?? 0) + 1;
            j.turns.set(k, n);
            if (n > 2) { done('deep', undefined, '循环的条件不知道'); break; }
          }
          if (j.conds.length > 40) { done('deep', undefined, '条件太多'); break; }
          // 选操作码的那些比较不算条件
          const sel = s.k === 'fork' && this.isSel(s.cond);
          for (const x of this.split(st, s)) todo.push({ st: x.st, conds: x.c && !sel ? [...j.conds, { c: x.c, yes: x.yes }] : j.conds, picks: x.pick ? [...j.picks, x.pick] : j.picks, turns: new Map(j.turns), node: x.node ?? j.node });
          break;
        }
      } catch (e) {
        if (e instanceof Fail || e instanceof Unsupported) done('fail', undefined, e.what);
        else throw e;
      }
    }
    return out;
  }
  private sels = new Set<number>();
  private isSel(c: Res): boolean { const e = this.compared(c); return !!e && this.sels.has(e.id); }
  setSelector(s: Res): void { this.sels.add(s.id); }
}

/** 一个残余运算写成一行字（调试、说明用） */
export function show(m: Machine, st: State, v: V, depth = 0): string {
  if (isPrim(v)) return typeof v === 'string' ? JSON.stringify(v) : Object.is(v, -0) ? '-0' : String(v);
  if (v instanceof Ref) { const h = m.h(st, v); return h.res ? show(m, st, h.res, depth) : h.cls === 'nat' ? h.nat : h.cls === 'fn' ? 'ƒ' + (h.code?.name ?? '') : h.cls === 'arr' && h.len === undefined ? (m.lengthOf(h) > 12 ? '[…' + m.lengthOf(h) + ']' : '[' + m.itemsOf(h).map((x) => show(m, st, x, depth + 1)).join(', ') + ']') : h.cls === 'obj' ? '{' + [...(h.props ?? [])].map(([k, x]) => k + ': ' + show(m, st, x, depth + 1)).join(', ') + '}' : h.cls === 'glob' ? 'globalThis' : '<' + h.cls + '>'; }
  if (depth > 7) return '…';
  const s = (x: V): string => show(m, st, x, depth + 1);
  const r = v;
  switch (r.op) {
    case 'cell': return r.x;
    case 'lin': return s(r.a[0]) + (r.x < 0 ? ' - ' + -r.x : ' + ' + r.x);
    case 'elem': return s(r.a[0]) + (r.x ? '.' + r.x + '(' + s(r.a[1]) + ')' : '[' + s(r.a[1]) + ']');
    case 'table': return '表' + r.x;
    case 'bin': return '(' + s(r.a[0]) + ' ' + r.x + ' ' + s(r.a[1]) + ')';
    case 'in': return '(' + s(r.a[0]) + ' in ' + s(r.a[1]) + ')';
    case 'un': return r.x + (r.x.length > 1 ? ' ' : '') + s(r.a[0]);
    case 'num': return '+' + s(r.a[0]);
    case 'get': return s(r.a[0]) + (typeof r.a[1] === 'string' && /^[\w$]+$/.test(r.a[1]) ? '.' + r.a[1] : '[' + s(r.a[1]) + ']');
    case 'set': return s(r.a[0]) + '[' + s(r.a[1]) + '] = ' + s(r.a[2]);
    case 'call': return s(r.a[0]) + '.call(' + r.a.slice(1).map(s).join(', ') + ')';
    case 'new': return 'new ' + s(r.a[0]) + '(' + r.a.slice(1).map(s).join(', ') + ')';
    case 'array': return '[' + r.a.map(s).join(', ') + ']';
    case 'object': return '{' + r.x.keys.map((k: string, i: number) => k + ': ' + s(r.a[i])).join(', ') + '}';
    case 'closure': return 'function';
    case 'builtin': case 'glob': return r.x;
    case 'setglob': return r.x + ' = ' + s(r.a[0]);
    case 'spread': return '...' + s(r.a[0]);
    default: return r.op + (typeof r.x === 'string' || typeof r.x === 'number' ? ':' + r.x : '') + '(' + r.a.map(s).join(', ') + ')';
  }
}
