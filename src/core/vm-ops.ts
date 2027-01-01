/**
 * 2027-01-01 JSVMP 升级：把「从循环头走一圈」的各条路（vm-find.ts）整理成一张指令表：
 * 每个操作码占几格、弹几个压几个、做什么、往哪跳；同时认出哪个是操作数栈、哪些是常量表、寄存器、作用域。
 *
 * 全部从解释器自己的代码推，不按网站写。推不出的照实标「看不懂」，写明原因。
 */
import * as t from '@babel/types';
import { Fail, PURE_CALLS, Ref, Res, isPrim, calc, type H, type Machine, type Prim, type State, type V } from './vm-machine.js';
import { CUT, PAUSE, Probe, STEPS, Session, show, sites, smallSites, type Leaf, type Site } from './vm-find.js';
import { Unsupported } from './vm-code.js';
import type { Found, VmFacts, VmModel, VmOp, VmOpKind, VmStack } from './vm-types.js';
export type { Found, VmFacts, VmModel, VmOp, VmStack } from './vm-types.js';

const ARITH = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>']);
const COMPARE = new Set(['<', '>', '<=', '>=', '==', '===', '!=', '!==', 'instanceof']);
/** 一条指令里有副作用的步骤（调用、写属性、读属性……），中位数最多几步。2027-01-01 量的：样本和真实网站的虚拟机都不超过 3 */
const MAX_STEPS = 10;
export function effects(l: Leaf): number { let n = 0; for (let o = l.st.out; o; o = o.prev) { const r = o.r; if (EFFECT.has(r.op) && !(r.op === 'call' && r.a[0] instanceof Res && r.a[0].op === 'builtin' && PURE_CALLS.has(r.a[0].x))) n++; } return n; }
const q = (name: string): string => '\u0001' + name + '\u0002';
/** 变量名括号里的换成 rename 给的名字（没给就去掉括号） */
export function opText(s: string, rename?: (name: string) => string): string { return s.replace(/\u0001([^\u0002]*)\u0002/g, (_m, x: string) => { if (!rename) return x; const m = /^([\w$]+)(.*)$/s.exec(x); return m ? rename(m[1]) + m[2] : x; }); }

// ── 伪装过的运算 ──

/** 带上小数：常数差一点的（a-b)*87+42>43 整数上也等于 a>b，小数上就不等了 */
const INTS = [0, 1, -1, 2, 3, 5, 7, -4, 13, 100, 255, 256, -129, 1023, 65535, 1 << 20, -123456, 2147483647, -2147483648, 1.0009765625, 0.5];
const near = (x: unknown, y: unknown): boolean => Object.is(x, y) || (typeof x === 'number' && typeof y === 'number' && (x === y || (Number.isFinite(x) && Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x)))));
/** 只由一两个值和常数算出来的式子，是不是就等于一个简单的运算（(a-b)*87+42>42 就是 a>b）：代数值进去比 */
export function plainOp(v: Res): { op: string; args: V[] } | null {
  if (v.op !== 'bin' && v.op !== 'un') return null;
  const vars: V[] = [];
  let size = 0;
  const scan = (x: V): boolean => {
    if (isPrim(x)) return typeof x === 'number' || typeof x === 'boolean';
    if (!(x instanceof Res) || size > 40) return false;
    if ((x.op === 'bin' && (ARITH.has(x.x) || (COMPARE.has(x.x) && x.x !== 'instanceof'))) || (x.op === 'un' && ['-', '+', '~', '!'].includes(x.x))) { size++; return x.a.every(scan); }
    if (!vars.includes(x)) vars.push(x);
    return vars.length <= 2;
  };
  if (!scan(v) || size < 2 || !vars.length) return null;
  const run = (x: V, m: Map<V, number>): any => { if (isPrim(x)) return x; const k = m.get(x); if (k !== undefined) return k; const r = x as Res; if (r.op === 'bin') return calc(r.x, run(r.a[0], m), run(r.a[1], m)); const y = run(r.a[0], m); return r.x === '-' ? -y : r.x === '+' ? +y : r.x === '~' ? ~y : !y; };
  const all = (f: (a: number, b: number) => unknown): boolean => INTS.every((a) => INTS.every((b) => near(run(v, new Map<V, number>([[vars[0], a], ...(vars[1] !== undefined ? [[vars[1], b] as [V, number]] : [])])), f(a, b))));
  if (vars.length === 1) {
    for (const op of ['-', '~', '!', '+']) if (all((a) => (op === '-' ? -a : op === '~' ? ~a : op === '!' ? !a : a))) return op === '+' ? null : { op: 'un' + op, args: [vars[0]] };
    // x 加减一个固定的数
    const k = run(v, new Map([[vars[0], 0]]));
    if (typeof k === 'number' && Number.isInteger(k) && k !== 0 && all((a) => a + k)) return { op: k > 0 ? '+' : '-', args: [vars[0], Math.abs(k)] };
    return null;
  }
  const list = ['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>', '<', '<=', '>', '>=', '===', '!=='];
  for (const op of list) if (all((a, b) => calc(op, a, b))) return { op, args: [vars[0], vars[1]] };
  for (const op of list) if (all((a, b) => calc(op, b, a))) return { op, args: [vars[1], vars[0]] };
  return null;
}

// ── 整理 ──

/** 一个值里用到的所有残余运算 */
function reach(v: V, m: Machine, st: State, seen: Set<number>, f: (r: Res) => void): void {
  if (v instanceof Ref) {
    const h = m.h(st, v);
    if (h.res) { reach(h.res, m, st, seen, f); return; }
    if (seen.has(-v.id)) return;
    seen.add(-v.id);
    if (h.cls === 'arr' && h.len === undefined && m.lengthOf(h) < 200 && h.list) for (const x of h.list) reach(x, m, st, seen, f);
    if (h.cls === 'obj') for (const x of h.props?.values() ?? []) reach(x, m, st, seen, f);
    return;
  }
  if (!(v instanceof Res) || seen.has(v.id)) return;
  seen.add(v.id);
  f(v);
  for (const x of v.a) reach(x, m, st, seen, f);
}

interface Seen { leaf: Leaf; writes: { arr: Res; key: V; v: V }[]; changed: { c: Res; v: V; own: boolean }[]; all: Res[]; ops: Res[]; /** programValue 算过的 */ own: Map<number, boolean>; /** 选择值没有定下来（最后一段） */ open: boolean; kindOf: (r: Ref) => string }

/**
 * 字节码里的一个数，底下是哪一格：原样的一格；一条指令是小数组时它的一项；和一个常数、和位置异或过的一格
 */
function rawOf(r: Res, arrs: ReadonlySet<V>, m: Machine): Res | null {
  if (r.op === 'elem') return arrs.has(r.a[0]) ? r : null;
  if (r.op === 'part') return rawOf(r.a[0] as Res, arrs, m);
  if (r.op === 'bin' && r.x === '^') for (const [x, y] of [[r.a[0], r.a[1]], [r.a[1], r.a[0]]]) if (x instanceof Res && (x.op === 'elem' || x.op === 'part') && (isPrim(y) || m.linear(y))) return rawOf(x, arrs, m);
  return null;
}

/** 对程序的值不做运算，不往操作数给的位置跳，也不调用程序给的函数 */
const idle = (f: VmFacts): boolean => !f.calcs && !f.toOperand && !f.calls;
/** sure：已经知道是解释器的，直接细看。dull：看了一部分就知道不是，没有看完 */
export function modelOf(probe: Probe, first: Res, sure = true, dull: { yes: boolean } = { yes: false }): VmModel | null {
  const m = probe.m;
  let sel = first;
  // 字节码和指针：选择值里「按指针取的一格」
  const cells: { arr: Res; base: Res; off: number }[] = [];
  const s0 = new Map<number, true>();
  const scan = (v: V): void => {
    if (!(v instanceof Res) || s0.has(v.id)) return;
    s0.set(v.id, true);
    if (v.op === 'elem' && v.a[0] instanceof Res) { const l = m.linear(v.a[1]); if (l) { cells.push({ arr: v.a[0], base: l.base, off: l.off }); return; } }
    v.a.forEach(scan);
  };
  scan(sel);
  if (!cells.length) return null;
  const program = cells[0].arr, pc = cells[0].base;
  if (!cells.every((c) => c.arr === program && c.base === pc)) return null;
  const lo = Math.min(...cells.map((c) => c.off)), hi = Math.max(...cells.map((c) => c.off));
  const arrs = new Set<V>([program]);
  m.isWord = (r) => rawOf(r, arrs, m) !== null;
  m.pcCell = pc;
  // 知道了哪个是字节码，再取一次选择值（小数组里的一项这时才认得出）
  sel = probe.selector() ?? sel;
  probe.setSelector(sel);
  const middle = (l: Leaf[]): number => { const s = l.map(effects).sort((a, b) => a - b); return s[s.length >> 1] ?? 0; };
  const around = { probe, sel, program, pc, lo, cell: hi - lo + 1, arrs };
  /**
   * 走了很多步还没走完的，看看走过的这些像不像。词法分析器、解码器的一条分支有几百条岔路，不用都看完。
   * 三样都没有的停：对程序的值做运算、往操作数给的位置跳、调用程序给的函数。走过的里面没有，再从后面的分支看起、每条只看一两条路，
   * 凑够十几条指令还是没有才停（有的解释器前面一大排都是取数、存数）。第一次问得早，栈和寄存器也没有碰过才停；
   * 第三次问的时候一条指令就走了上万步，不等看够十几条。分支不到 16 个的不可能是虚拟机，也停
   */
  const hopeless = (l: Leaf[], round: 1 | 2 | 3, branches: number): boolean => {
    const word = m.isWord, judge = (x: Leaf[]): VmFacts => { const f = factsOf(derive(x.filter((y) => !y.cut), around)); m.isWord = word; return f; };
    if (l.length && branches < 16 && (probe.site.kind === 'table' || (probe.site.kind === 'switch' && l.every((x) => x.picks.length < 2)))) return true;
    let f = judge(l);
    const moved = (): boolean => f.stackOps + f.regOps > 0 && (round === 1 || program.op === 'table');
    if (!idle(f) || moved()) return false;
    const all = [...l, ...probe.leaves(null, PAUSE)];
    if (round < 3 && new Set(all.map((x) => x.node)).size < 12) return false;
    f = judge(all);
    return idle(f) && !moved();
  };
  const leaves = probe.leaves((l, round, branches) => (dull.yes = round ? !sure && hopeless(l, round, branches) : middle(l) > MAX_STEPS));
  if (dull.yes) return null;
  // 每个分支里是一大段业务代码的（平坦化、reducer），不是一条条指令：真虚拟机一条指令就几步
  if (middle(leaves) > MAX_STEPS) return null;
  return derive(leaves, around);
}

/** 从走完的各条路推出来的表 */
function derive(leaves: Leaf[], { probe, sel, program, pc, lo, cell, arrs: first }: { probe: Probe; sel: Res; program: Res; pc: Res; lo: number; cell: number; arrs: ReadonlySet<V> }): VmModel {
  const m = probe.m, arrs = new Set(first);
  // 后面还会加上另外的操作数流，机器要跟着认
  m.isWord = (r) => rawOf(r, arrs, m) !== null;
  const seen: Seen[] = leaves.map((leaf) => {
    const writes: Seen['writes'] = [], changed: Seen['changed'] = [], all: Res[] = [], vis = new Set<number>();
    for (const { cell, h } of m.exts(leaf.st)) { const last = new Map<string, { key: V; v: V }>(); for (const [k, v] of h.map ?? []) last.set(isPrim(k) ? 'p' + String(k) : 'r' + (k as Res).id, { key: k, v }); for (const w of last.values()) if (!isPrim(w.key)) writes.push({ arr: cell, ...w }); }
    changed.push(...probe.changes(leaf.st));
    const ops = leaf.st.ops().filter((r) => EFFECT.has(r.op));
    for (const w of writes) { reach(w.key, m, leaf.st, vis, (r) => all.push(r)); reach(w.v, m, leaf.st, vis, (r) => all.push(r)); }
    for (const w of changed) reach(w.v, m, leaf.st, vis, (r) => all.push(r));
    for (const r of ops) reach(r, m, leaf.st, vis, (x) => all.push(x));
    for (const c of leaf.conds) reach(c.c, m, leaf.st, vis, (r) => all.push(r));
    reach(leaf.v, m, leaf.st, vis, (r) => all.push(r));
    const d = leaf.st.doms.get(sel.id);
    return { leaf, writes, changed, all, ops, own: new Map(), open: !d?.is && !Number.isFinite(d?.hi ?? Infinity), kindOf: (r) => m.h(leaf.st, r).kind };
  });

  // 处理代码自己的临时变量：写了很多次，没有哪条指令用到它原来的值
  const used = new Set<Res>();
  for (const s of seen) {
    const st = s.leaf.st, vis = new Set<number>(), mark = (r: Res): void => { if (r.op === 'cell') used.add(r); };
    for (const r of s.ops) reach(r, m, st, vis, mark);
    for (const k of s.leaf.conds) reach(k.c, m, st, vis, mark);
    for (const w of s.writes) { reach(w.key, m, st, vis, mark); reach(w.v, m, st, vis, mark); }
    reach(s.leaf.v, m, st, vis, mark);
    // 只在自己的新值里出现的（x = x + 1），不算有人用
    for (const x of s.changed) reach(x.v, m, st, new Set(), (r) => { if (r.op === 'cell' && r !== x.c) used.add(r); });
  }
  // 有的指令没有走完：不知道它用到了什么，临时变量说不准。步数用完了的，有的指令一条路都没走，只读的表也说不准
  const short = leaves.some((l) => l.cut), blind = leaves.some((l) => l.cut && l.why === CUT.steps);
  const temps = new Set<string>();
  // 处理代码写成一个个函数的：临时变量声明在外面，几个处理函数共用
  const mine = (c: Res): boolean => { const l = probe.ses.locs.get(c.id); return !!l && 'env' in l && m.base.get(l.env)?.layout === probe.code.layout; };
  for (const s of seen) s.changed = s.changed.filter((x) => { const keep = short || !x.own || used.has(x.c) || x.c === pc; if (!keep || (!used.has(x.c) && x.c !== pc && mine(x.c))) temps.add(x.c.x); return keep; });

  const stack = findStack(probe, seen, program, pc);
  const streams = findStreams(probe, seen, program, pc, stack);
  for (const x of streams) arrs.add(x.arr);
  const ctx: Ctx = { common: new Set(), arrs, streams, probe, m, sel, program, pc, lo, cell, stack, consts: new Set(), regs: new Set(), locals: new Set(), lists: listStacks(seen, m) };
  // 操作数当下标的数组：写过的是寄存器、变量，只读的是常量表。栈不算（2027-01-01：有一条 s.push(s[n]) 读栈底的参数，栈就成了常量表，
  // 栈上的值都不算程序的值，整个解释器被当成不是虚拟机去掉了）
  for (const s of seen) {
    for (const r of s.all) if (r.op === 'elem' && r.a[0] instanceof Res && r.a[0] !== program && r.a[0] !== stack?.arr && (!blind || r.a[0].op === 'table') && m.words(r.a[1])?.size) ctx.consts.add(nameOf(r.a[0], m, s.leaf.st));
    for (const w of s.writes) if (!isPrim(w.key) && m.words(w.key)?.size) ctx.regs.add(w.arr.x);
  }
  for (const r of ctx.regs) ctx.consts.delete(r);
  // 程序的变量放在哪：下标、名字由操作数给（直接给，或者拿操作数去常量表里取出来的名字）
  const given = (v: V, depth = 0): boolean => v instanceof Res && depth < 6 && (!!m.words(v)?.size || ((v.op === 'elem' || v.op === 'get') && given(v.a[1], depth + 1)));
  const scopes = new Set(ctx.regs);
  for (const s of seen) for (const w of s.writes) if (w.arr !== stack?.arr && !isPrim(w.key) && given(w.key)) scopes.add(w.arr.x);
  // 解释器自己的变量里存着程序的值
  const isPtr = (c: Res): boolean => c === pc || c === stack?.ptr;
  for (const s of seen) if (s.leaf.end === 'loop') for (const { c, v } of s.changed) if (!isPtr(c) && !ctx.locals.has(c.x) && programValue(v, s, ctx)) ctx.locals.add(c.x);
  for (const s of seen) s.own.clear();

  // 按处理的那段代码分组
  const groups = new Map<string, Seen[]>();
  const order: string[] = [];
  for (const s of seen) {
    const labels = labelsOf(s.leaf, ctx);
    if (!labels) continue;
    const key = labels.join(',');
    const g = groups.get(key);
    if (g) g.push(s); else { groups.set(key, [s]); order.push(key); (s as any).labels = labels; }
  }
  // 几乎每条指令后面都问一遍的条件（循环还要不要接着转），不是某条指令自己的
  const asked = new Map<number, number>();
  for (const k of order) for (const id of new Set(groups.get(k)!.flatMap((s) => s.leaf.conds.map((x) => x.c.id)))) asked.set(id, (asked.get(id) ?? 0) + 1);
  for (const [id, n] of asked) if (n * 2 > order.length) ctx.common.add(id);
  const ops = order.filter((k) => !unknownOpcode(groups.get(k)!)).map((k) => opOf(groups.get(k)!, (groups.get(k)![0] as any).labels, ctx))
    // 没有列出来的操作码什么也不做：不算一条
    .filter((o) => !(o.kind === 'nop' && o.leaves.every((l) => l.picks.length > 0 && l.picks[l.picks.length - 1].v === null)));
  return { probe, sel, program, pc, cell: ctx.cell, stack, streams, ops, consts: [...ctx.consts], regs: [...ctx.regs], scopes: [...scopes], locals: [...ctx.locals], temps };
}

/** 没有这个操作码时走的那段（default 里抛错、什么也不做） */
function unknownOpcode(g: Seen[]): boolean {
  const n = g[0].leaf.node;
  const body = t.isSwitchCase(n) && !n.test ? n.consequent : null;
  if (body) return body.every((x) => t.isBreakStatement(x) || t.isContinueStatement(x) || t.isEmptyStatement(x) || (t.isThrowStatement(x) && isNewError(x.argument)));
  if (!n && ((g[0] as any).labels?.[0] === 'default' || g.every((s) => s.leaf.picks.length > 0 && s.leaf.picks[s.leaf.picks.length - 1].v === null))) return true;
  // 比较链的最后：取值没有定下来（不等于前面任何一个），走到的只有解释器自己抛的错
  return g.every((s) => s.open && s.leaf.end === 'throw' && s.leaf.v instanceof Ref && /Error$/.test(g[0].kindOf(s.leaf.v)));
}

const EFFECT = new Set(['call', 'new', 'set', 'delete', 'setglob', 'vmcall', 'get', 'glob', 'keysin', 'closure', 'in', 'lookup', 'array', 'object']);

interface Ctx { common: Set<number>; arrs: Set<V>; streams: { arr: Res; ptr: Res }[]; probe: Probe; m: Machine; sel: Res; program: Res; pc: Res; lo: number; cell: number; stack: VmStack | null; consts: Set<string>; regs: Set<string>; locals: Set<string>; /** 一节节串起来的栈（s = [值, s]）存在哪个变量里 */ lists: Set<string> }

function nameOf(r: Res, m: Machine, st: State): string { return r.op === 'cell' ? r.x : show(m, st, r); }

/** 变量 ± 几：几里有操作数的，按挑好的样本算 */
function linear(m: Machine, st: State, v: V): { base: Res; off: number } | null {
  const l = m.linear(v);
  if (l) return l;
  if (!(v instanceof Res) || v.op !== 'bin' || (v.x !== '+' && v.x !== '-')) return null;
  const a = linear(m, st, v.a[0]);
  if (a) { const k = m.value(st, v.a[1]); return k && typeof k.v === 'number' ? { base: a.base, off: v.x === '+' ? a.off + k.v : a.off - k.v } : null; }
  if (v.x === '+') { const b = linear(m, st, v.a[1]), k = m.value(st, v.a[0]); return b && k && typeof k.v === 'number' ? { base: b.base, off: b.off + k.v } : null; }
  return null;
}

/** 投票时一段处理代码只算一票：一条指令有几十条岔路的（抖音的 finally 收尾），不能把它用的异常记录顶成操作数栈 */
const voter = (s: Seen): unknown => s.leaf.node ?? s.leaf;
/** 操作数栈：很多条指令都按同一个会变的指针去读写的数组 */
function findStack(probe: Probe, seen: Seen[], program: Res, pc: Res): VmStack | null {
  const m = probe.m;
  interface Cand { arr: Res; ptr: Res; hits: Set<Leaf>; writes: number; moves: number; by: Set<unknown>; movers: Set<unknown> }
  const cands = new Map<string, Cand>();
  const at = (arr: Res, ptr: Res): Cand => { const k = arr.id + '|' + ptr.id; let c = cands.get(k); if (!c) cands.set(k, c = { arr, ptr, hits: new Set(), writes: 0, moves: 0, by: new Set(), movers: new Set() }); return c; };
  for (const s of seen) {
    if (s.leaf.end === 'deep' || s.leaf.end === 'fail') continue;
    const st = s.leaf.st;
    const touch = (arr: V, key: V, w: number): void => { if (!(arr instanceof Res) || arr === program) return; const l = linear(m, st, key); if (l && l.base !== pc) { const c = at(arr, l.base); c.hits.add(s.leaf); c.by.add(voter(s)); c.writes += w; } };
    for (const r of s.all) if (r.op === 'elem') touch(r.a[0], r.a[1], 0);
    for (const w of s.writes) touch(w.arr, w.key, 1);
  }
  for (const c of cands.values()) for (const s of seen) {
    if (s.leaf.end !== 'loop') continue;
    const now = linear(m, s.leaf.st, probe.now(s.leaf.st, c.ptr));
    if (!now || now.base !== c.ptr || !now.off) continue;
    c.moves++; c.movers.add(voter(s));
  }
  const best = [...cands.values()].filter((c) => c.hits.size >= 3 && c.moves >= 2 && c.writes >= 2).sort((a, b) => b.movers.size * 4 + b.by.size - (a.movers.size * 4 + a.by.size))[0];
  if (!best) return null;
  // 二元运算写在弹掉两个以后的新栈顶，指针往回走：方向和压入相反。所以先看有没有「读都没读、只写」的压入
  let up = 0, down = 0;
  const tops = new Map<string, Set<unknown>>();
  for (const s of seen) {
    if (s.leaf.end !== 'loop') continue;
    const st = s.leaf.st, now = linear(m, st, probe.now(st, best.ptr));
    if (!now || now.base !== best.ptr || Math.abs(now.off) !== 1) continue;
    const w = s.writes.filter((x) => x.arr === best.arr).map((x) => linear(m, st, x.key)).filter((x) => x && x.base === best.ptr) as { off: number }[];
    const reads = s.all.some((r) => r.op === 'elem' && r.a[0] === best.arr);
    if (w.length !== 1 || reads) continue;
    if (now.off > 0) up++; else down++;
    const key = (now.off > 0 ? 1 : -1) + '|' + (w[0].off - now.off);
    const t0 = tops.get(key);
    if (t0) t0.add(voter(s)); else tops.set(key, new Set([voter(s)]));
  }
  const method = typeof best.ptr.x === 'string' && best.ptr.x === best.arr.x + '.length';
  if (!tops.size) return method ? { arr: best.arr, ptr: best.ptr, dir: 1, top: -1, method } : { arr: best.arr, ptr: best.ptr, dir: up >= down ? 1 : -1, top: 0, method };
  const [dir, top] = [...tops].sort((a, b) => b[1].size - a[1].size)[0][0].split('|').map(Number);
  return { arr: best.arr, ptr: best.ptr, dir: dir as 1 | -1, top, method };
}

/**
 * 一节节串起来的栈：压的时候 s = [值, s]，弹的时候 s = s[1]。栈上的值写成 s[0]、s[1][0]，不是「数组的一格」，
 * 2027-01-01 以前都不算程序的值，这种解释器看起来什么运算也没做，被当成不是虚拟机去掉了
 */
function listStacks(seen: Seen[], m: Machine): Set<string> {
  const grow = new Map<string, number>(), shrink = new Map<string, number>(), add = (x: Map<string, number>, k: string): void => { x.set(k, (x.get(k) ?? 0) + 1); };
  for (const s of seen) for (const { c, v } of s.changed) {
    const part = (x: V): boolean => x instanceof Res && x.op === 'cell' && /^[.[]/.test(String(x.x).slice(String(c.x).length)) && String(x.x).startsWith(c.x);
    const h = v instanceof Ref ? m.h(s.leaf.st, v) : null, items: V[] = !h || h.res || h.len !== undefined ? [] : h.cls === 'arr' && m.lengthOf(h) <= 4 ? m.itemsOf(h) : h.cls === 'obj' && (h.props?.size ?? 9) <= 4 ? [...h.props!.values()] : [];
    if (items.includes(c)) add(grow, c.x);
    if (part(v) || items.some(part)) add(shrink, c.x);
  }
  return new Set([...grow].filter(([k, n]) => n >= 2 && (shrink.get(k) ?? 0) >= 2).map(([k]) => k));
}
/** 串起来的栈上的一个值：s[1][0] */
function onList(x: V, c: Ctx): boolean { if (!c.lists.size || !(x instanceof Res) || x.op !== 'cell') return false; for (const k of c.lists) if (String(x.x).startsWith(k) && /^[.[]/.test(String(x.x).slice(k.length))) return true; return false; }

/** 另外的操作数流（瑞数：操作码一条、操作数另一条）：只读，指针每次往前走 */
function findStreams(probe: Probe, seen: Seen[], program: Res, pc: Res, stack: VmStack | null): { arr: Res; ptr: Res }[] {
  const m = probe.m;
  const c = new Map<string, { arr: Res; ptr: Res; hits: Set<Leaf>; fwd: Set<unknown>; back: Set<unknown>; wrote: boolean }>();
  for (const s of seen) {
    for (const r of s.all) {
      if (r.op !== 'elem' || !(r.a[0] instanceof Res) || r.a[0] === stack?.arr) continue;
      const l = m.linear(r.a[1]);
      if (!l || l.base === pc || l.base === stack?.ptr) continue;
      const k = r.a[0].id + '|' + l.base.id;
      let e = c.get(k);
      if (!e) c.set(k, e = { arr: r.a[0], ptr: l.base, hits: new Set(), fwd: new Set(), back: new Set(), wrote: false });
      if (!e.hits.has(s.leaf)) { e.hits.add(s.leaf); const now = m.linear(probe.now(s.leaf.st, l.base)); (now?.base === l.base && now.off > l.off ? e.fwd : e.back).add(voter(s)); }
    }
  }
  for (const s of seen) for (const w of s.writes) for (const e of c.values()) if (e.arr === w.arr) e.wrote = true;
  return [...c.values()].filter((e) => !e.wrote && e.fwd.size >= 3 && e.fwd.size > e.back.size * 2).map((e) => ({ arr: e.arr, ptr: e.ptr }));
}

/** 里面有没有程序自己的值（栈上的、寄存器里的、调用的结果……） */
function programValue(v: V, s: Seen, c: Ctx): boolean {
  if (isPrim(v)) return false;
  const known = v instanceof Res ? s.own.get(v.id) : undefined;
  if (known !== undefined) return known;
  let hit = false;
  reach(v, c.m, s.leaf.st, new Set(), (r) => {
    if (hit) return;
    if (r.op === 'elem' && r.a[0] instanceof Res && r.a[0] !== c.program && !c.consts.has(nameOf(r.a[0], c.m, s.leaf.st))) hit = true;
    if (r.op === 'cell' && (c.locals.has(r.x) || onList(r, c))) hit = true;
    if (r.op === 'call' || r.op === 'new' || r.op === 'vmcall' || (r.op === 'get' && !(r.a[0] instanceof Res && r.a[0].op === 'cell'))) hit = true;
  });
  if (v instanceof Res) s.own.set(v.id, hit);
  return hit;
}

/** 这条路是哪个操作码：按选择值最后的取值范围；两层分发的把两边合起来倒推 */
function labelsOf(leaf: Leaf, c: Ctx): (number | string)[] | null {
  const { m } = c;
  const sels = [...new Set([c.sel, ...leaf.picks.map((p) => p.on)])].filter((r) => m.words(r)?.size && onlyFirst(r, c));
  const doms = sels.map((r) => leaf.st.doms.get(r.id)).filter((d) => d);
  if (!doms.length) return null;
  const several = sels.length > 1;
  if (!several) {
    const d = leaf.st.doms.get(c.sel.id) ?? doms[0]!;
    if (d.is) return [d.is.v as number | string];
    const out: (number | string)[] = [];
    const lo = Number.isFinite(d.lo) ? d.lo : 0;
    if (!Number.isFinite(d.hi)) { let x = lo; while (d.not?.has(x)) x++; return leaf.picks.some((p) => p.v === null) ? ['default'] : [x]; }
    for (let x = Math.ceil(lo); x <= d.hi && out.length < 64; x++) if (!d.not?.has(x)) out.push(x);
    return out.length ? out : null;
  }
  // 几个选择值都由同一格算出来：一个个试
  const parts = (r: Res): Res[] => { const o: Res[] = []; const go = (x: V): void => { if (x instanceof Res && !o.includes(x)) { o.push(x); x.a.forEach(go); } }; go(r); return o; };
  const shared2 = parts(sels[0]).filter((x) => m.words(x)?.size === m.words(sels[0])!.size && sels.every((y) => parts(y).includes(x)));
  const word = shared2[0] ?? [...m.words(c.sel)!][0];
  const out: number[] = [];
  const probeSt = leaf.st.clone().own();
  for (let w = 0; w < 4096 && out.length < 16; w++) {
    probeSt.doms = new Map([[word.id, { lo: w, hi: w, not: null, is: { v: w } }]]);
    if (sels.every((r) => { const d = leaf.st.doms.get(r.id); if (!d) return true; const v = m.value(probeSt, r); if (!v) return false; if (d.is) return d.is.v === v.v; return typeof v.v === 'number' && v.v >= d.lo && v.v <= d.hi && !d.not?.has(v.v); })) out.push(w);
  }
  return out.length ? out : null;
}
/** 只用到了操作码自己那几格 */
function onlyFirst(r: Res, c: Ctx): boolean { for (const w of c.m.words(r) ?? []) { const l = posOf(w, c); if (!l || l.off < c.lo || l.off >= c.lo + c.cell) return false; } return true; }
/** 字节码里的一个数在哪条流的哪一格 */
function posOf(w: Res, c: Ctx): { arr: V; base: Res; off: number } | null { const e = rawOf(w, c.arrs, c.m); if (!e) return null; const l = c.m.linear(e.a[1]); return l ? { arr: e.a[0], ...l } : null; }

interface Shape { lost?: boolean; pops: number; pushes: number; pushed: V[]; names: Map<number, string>; peeks: number; height: number }

/** 栈的变化：弹几个、压了什么；栈上的各格按从深到浅叫 a、b、c */
function shapeOf(s: Seen, c: Ctx): Shape | null {
  const st = s.leaf.st, k = c.stack;
  if (!k) return { pops: 0, pushes: 0, pushed: [], names: new Map(), peeks: 0, height: 0 };
  const now = linear(c.m, st, c.probe.now(st, k.ptr));
  const lost = !now || now.base !== k.ptr;
  const height = lost ? 0 : now.off * k.dir;
  /** 第几格：0 是原来的栈顶，往深处是 -1、-2，往外是 1、2 */
  const slot = (v: V): number | null => { const l = linear(c.m, st, v); return l && l.base === k.ptr ? (l.off - k.top) * k.dir : null; };
  const wrote = new Map<number, V>();
  for (const w of s.writes) if (w.arr === k.arr) { const i = slot(w.key); if (i !== null) wrote.set(i, w.v); }
  const read = new Set<number>();
  for (const r of s.all) if (r.op === 'elem' && r.a[0] === k.arr) { const i = slot(r.a[1]); if (i !== null && i <= 0) read.add(i); }
  // 剩下的里面，最浅的没有动过的一格
  let keep = Math.min(height, 0);
  for (const i of wrote.keys()) if (i <= height && i - 1 < keep) keep = i - 1;
  const pops = 0 - keep, pushes = height - keep;
  const pushed: V[] = [];
  for (let i = keep + 1; i <= height; i++) pushed.push(wrote.has(i) ? wrote.get(i) : c.m.emit(st, 'elem', [k.arr, c.m.shift(st, k.ptr, i * k.dir + k.top)], undefined, null, true));
  const names = new Map<number, string>();
  const deepest = Math.min(keep + 1, ...read, 1);
  let n = 0;
  for (let i = deepest; i <= 0; i++) names.set(i, String.fromCharCode(97 + Math.min(25, n++)));
  if (lost) return { pops: 0, pushes: 0, pushed: [], names, peeks: read.size, height: 0, lost: true };
  return { pops, pushes, pushed, names, peeks: [...read].filter((i) => i <= keep).length, height };
}

const PREC: Record<string, number> = { '**': 13, '*': 12, '/': 12, '%': 12, '+': 11, '-': 11, '<<': 10, '>>': 10, '>>>': 10, '<': 9, '<=': 9, '>': 9, '>=': 9, 'in': 9, 'instanceof': 9, '==': 8, '!=': 8, '===': 8, '!==': 8, '&': 7, '^': 6, '|': 5 };

/** 写成一行 JS：栈上的写 a、b、c，操作数写 n1、n2 */
function writer(s: Seen, sh: Shape, c: Ctx): (v: V, prec?: number) => string {
  const st = s.leaf.st, k = c.stack, m = c.m;
  const partOf = (r: Res): V | undefined => (r.op === 'part' ? r.a[1] : r.op === 'bin' ? partOf((r.a[0] instanceof Res && (r.a[0].op === 'part' || r.a[0].op === 'elem') ? r.a[0] : r.a[1]) as Res) : undefined);
  const keyOf = (r: Res): { k: string; at: number } | null => {
    const l = posOf(r, c);
    if (!l) return null;
    const p = partOf(r);
    if (p !== undefined) return m.words(c.sel)?.has(r) ? null : { k: 'i' + String(p), at: typeof p === 'number' ? p : 1000 + [...String(p)].reduce((a, x) => a * 31 + x.charCodeAt(0), 7) % 1e5 };
    if (l.arr === c.program && l.base === c.pc) return l.off >= c.lo + c.cell ? { k: 'p' + l.off, at: l.off } : null;
    const i = c.streams.findIndex((x) => x.arr === l.arr && x.ptr === l.base);
    return { k: i + 's' + l.off, at: 1e6 * (i + 1) + l.off };
  };
  const order = new Map<string, number>();
  for (const r of s.all) if (m.isWord!(r)) { const k = keyOf(r); if (k) order.set(k.k, k.at); }
  const words = [...order].sort((a, b) => a[1] - b[1]).map(([k]) => k);
  const opnd = (r: Res): string => { const k = keyOf(r); return k ? 'n' + (words.indexOf(k.k) + 1) : 'n0'; };
  /** 几格拼成一个操作数（16 位、四个十六进制字符）：整个当一个数写 */
  const joined = (r: Res): string | null => {
    const w = m.words(r);
    if (!w || !w.size) return null;
    if (m.isWord!(r)) return opnd(r);
    const ws = [...w].map((x) => ({ x, p: posOf(x, c)! }));
    if (ws.some((x) => !x.p || x.p.arr !== ws[0].p?.arr || x.x.op === 'part')) return null;
    ws.sort((x, y) => x.p.off - y.p.off);
    const offs = ws.map((x) => x.p.off);
    // 一个数里打包了操作码和操作数：剩下的那一段是操作数
    if (ws[0].p.arr === c.program && offs.every((x) => x < c.lo + c.cell)) { let i = fields.indexOf(r.id); if (i < 0) i = fields.push(r.id) - 1; return 'n' + (i + 1); }
    if (offs.length > 1 && offs.every((x, i) => !i || x === offs[i - 1] + 1) && !usesPc(r)) return opnd(ws[0].x);
    return null;
  };
  /** 打包在同一个数里的几段 */
  const fields: number[] = [];
  const pcIds = new Map<number, boolean>();
  const usesPc = (v: V): boolean => { if (!(v instanceof Res)) return false; let r = pcIds.get(v.id); if (r === undefined) { pcIds.set(v.id, false); r = !m.isWord!(v) && (v === c.pc || v.a.some(usesPc)); pcIds.set(v.id, r); } return r; };
  let left = 260;
  const go = (v: V, prec = 0): string => {
    if (--left < 0) return '…';
    if (isPrim(v)) return typeof v === 'string' ? JSON.stringify(v) : Object.is(v, -0) ? '-0' : String(v);
    if (v instanceof Ref) {
      const h = m.h(st, v);
      if (h.res) return go(h.res, prec);
      if (h.cls === 'arr' && h.len === undefined && !c.probe.ses.held.has(v.id)) { const n = m.lengthOf(h); return n > 8 ? '[… ' + n + ' 项]' : '[' + m.itemsOf(h).map((x) => go(x)).join(', ') + ']'; }
      if (h.cls === 'obj') return h.kind ? 'new ' + h.kind + '(…)' : '{' + [...(h.props ?? [])].map(([p, x]) => p + ': ' + go(x)).join(', ') + '}';
      const held = c.probe.ses.held.get(v.id);
      if (held && (h.cls === 'fn' || h.cls === 'arr')) return q(held);
      if (h.cls === 'fn') return 'function';
      if (h.cls === 'nat') return h.nat;
      if (h.cls === 'glob') return 'globalThis';
      return '…';
    }
    const r = v;
    const par = (p: number, x: string): string => (prec > p ? '(' + x + ')' : x);
    const j = joined(r);
    if (j) return j;
    switch (r.op) {
      case 'cell': return r === c.pc ? 'pc' : r.x === 'this' ? 'this' : q(r.x);
      case 'lin': return par(11, go(r.a[0], 11) + (r.x < 0 ? ' - ' + -r.x : ' + ' + r.x));
      case 'elem': {
        if (c.arrs.has(r.a[0])) return '字节码[' + go(r.a[1]) + ']';
        if (k && r.a[0] === k.arr) { const l = linear(m, st, r.a[1]); if (l && l.base === k.ptr) { const i = (l.off - k.top) * k.dir; const nm = sh.names.get(i); if (nm) return nm; return '栈[' + i + ']'; } }
        return go(r.a[0], 20) + '[' + go(r.a[1]) + ']';
      }
      case 'table': { const k = c.probe.ses.tableName(r); return k ? q(k) : '常量表'; }
      case 'bin': {
        const p = plainOp(r);
        if (p) { if (p.op.startsWith('un')) return par(14, p.op.slice(2) + go(p.args[0], 14)); const pr = PREC[p.op]; return par(pr, go(p.args[0], pr) + ' ' + p.op + ' ' + go(p.args[1], pr + 1)); }
        const pr = PREC[r.x] ?? 1;
        return par(pr, go(r.a[0], pr) + ' ' + r.x + ' ' + go(r.a[1], pr + 1));
      }
      case 'in': return par(9, go(r.a[0], 9) + ' in ' + go(r.a[1], 10));
      case 'un': { const p = plainOp(r); if (p && !p.op.startsWith('un')) { const pr = PREC[p.op]; return par(pr, go(p.args[0], pr) + ' ' + p.op + ' ' + go(p.args[1], pr + 1)); } return par(14, r.x + (r.x.length > 1 ? ' ' : '') + go(r.a[0], 14)); }
      case 'num': return go(r.a[0], prec);
      case 'get': return go(r.a[0], 20) + (typeof r.a[1] === 'string' && /^[A-Za-z_$][\w$]*$/.test(r.a[1]) ? '.' + r.a[1] : '[' + go(r.a[1]) + ']');
      case 'call': case 'vmcall': {
        const f = r.op === 'vmcall' ? q(r.x || '解释器') : go(r.a[0], 20), a = r.op === 'vmcall' ? r.a.slice(1) : r.a.slice(2), self = r.op === 'vmcall' ? undefined : r.a[1];
        // 取出来的方法、接收者就是那个对象
        if (r.a[0] instanceof Res && r.a[0].op === 'get' && r.a[0].a[0] === self) return f + '(' + a.map((x) => go(x)).join(', ') + ')';
        if (self === undefined || (r.a[0] instanceof Res && r.a[0].op === 'builtin')) return f + '(' + a.map((x) => go(x)).join(', ') + ')';
        return f + '.call(' + [self, ...a].map((x) => go(x)).join(', ') + ')';
      }
      case 'new': return par(18, 'new ' + go(r.a[0], 19) + '(' + r.a.slice(1).map((x) => go(x)).join(', ') + ')');
      case 'array': return '[' + r.a.map((x) => go(x)).join(', ') + ']';
      case 'object': return '{' + r.x.keys.map((key: string, i: number) => key + ': ' + go(r.a[i])).join(', ') + '}';
      case 'closure': return 'function';
      case 'builtin': case 'glob': return r.x;
      case 'globalThis': return 'globalThis';
      case 'typeofglob': return 'typeof ' + r.x;
      case 'spread': return '...' + go(r.a[0]);
      case 'keysin': return go(r.a[0], 20) + ' 的所有键';
      case 'lookup': return '是不是虚拟机里的函数(' + go(r.a[0]) + ')';
      case 'delete': return 'delete ' + go(r.a[0], 20) + '[' + go(r.a[1]) + ']';
      case 'set': return go(r.a[0], 20) + (typeof r.a[1] === 'string' && /^[A-Za-z_$][\w$]*$/.test(r.a[1]) ? '.' + r.a[1] : '[' + go(r.a[1]) + ']') + ' = ' + go(r.a[2]);
      case 'setglob': return r.x + ' = ' + go(r.a[0]);
      case 'regex': return String(r.x);
      default: return r.op + '(' + r.a.map((x) => go(x)).join(', ') + ')';
    }
  };
  // 每写一个值重新计数：太长的写到一半用省略号
  return (v, prec) => { left = 260; return go(v, prec); };
}

/** 位置里用到了操作数（不只是加减固定的数） */
function usesOperand(v: V, s: Seen, c: Ctx): boolean {
  let hit = false;
  reach(v, c.m, s.leaf.st, new Set(), (r) => { if (hit || !c.m.isWord!(r)) return; const l = posOf(r, c); if (l && (l.arr !== c.program || l.base !== c.pc || l.off >= c.lo + c.cell || (r.op === 'part' && !c.m.words(c.sel)?.has(r)) || (c.m.words(c.sel)?.has(r) && v !== c.sel))) hit = true; });
  return hit;
}
/** 程序自己的一个值：栈上的、寄存器里的、存在解释器变量里的 */
function ownValue(x: V, s: Seen, c: Ctx): boolean { while (x instanceof Res && x.op === 'num') x = x.a[0]; return x instanceof Res && ((x.op === 'elem' && x.a[0] instanceof Res && !c.arrs.has(x.a[0]) && !c.consts.has(nameOf(x.a[0], c.m, s.leaf.st))) || (x.op === 'cell' && c.locals.has(x.x)) || onList(x, c)); }
/** 调用的是程序给的函数：栈上、寄存器里取出来的，或者从程序的对象上按程序给的名字取的。解码器、回放、词法分析里没有这种 */
function callsValue(r: Res, s: Seen, c: Ctx): boolean { if (r.op !== 'call' && r.op !== 'new') return false; const f = r.a[0]; return ownValue(f, s, c) || (f instanceof Res && f.op === 'get' && !isPrim(f.a[1]) && ownValue(f.a[0], s, c)); }
/** 直接对程序的值（栈上的、寄存器里的、存在变量里的）做的一个运算 */
function calcOf(v: V, s: Seen, c: Ctx): string | null {
  // 压进串起来的栈：看压的那个值
  if (v instanceof Ref && c.lists.size) { const h = c.m.h(s.leaf.st, v); for (const x of h.res || h.len !== undefined ? [] : h.cls === 'arr' ? c.m.itemsOf(h) : h.cls === 'obj' ? [...(h.props?.values() ?? [])] : []) { const r = x instanceof Res ? calcOf(x, s, c) : null; if (r) return r; } }
  if (!(v instanceof Res)) return null;
  const own = (x: V): boolean => ownValue(x, s, c);
  const p = plainOp(v);
  const [op, args] = p ? [p.op.replace(/^un/, 'u'), p.args] : v.op === 'bin' ? [v.x as string, v.a] : v.op === 'un' ? ['u' + v.x, v.a] : v.op === 'in' ? ['in', v.a] : [null, []];
  if (!op) return null;
  const vals = args.filter((x) => !isPrim(x));
  return vals.length > 0 && vals.every(own) ? op : null;
}

/** 检查性质的岔路：不成立时解释器自己抛错（不是函数、变量没有定义） */
const isCheck = (s: Seen, m: Machine): boolean => {
  const err = (v: V): boolean => v instanceof Ref && ['TypeError', 'ReferenceError', 'Error', 'SyntaxError', 'RangeError'].includes(m.h(s.leaf.st, v).kind);
  if (s.leaf.end === 'throw') return err(s.leaf.v);
  return s.changed.some((x) => err(x.v));
};

/** 处理代码里直接写着的（不进里面的函数）：抛出、返回、try */
function hintsOf(node: t.Node | null): { thrown: t.Node | null; ret: boolean; tried: boolean } {
  const h = { thrown: null as t.Node | null, ret: false, tried: false };
  const go = (n: any): void => {
    if (!n || typeof n.type !== 'string') return;
    if (t.isThrowStatement(n)) h.thrown ??= n.argument;
    if (t.isReturnStatement(n)) h.ret = true;
    if (t.isTryStatement(n)) h.tried = true;
    if (t.isFunction(n) && n !== node) { if (t.isBlockStatement(n.body)) for (const x of n.body.body) if (t.isTryStatement(x)) h.tried = true; return; }
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
  };
  go(node);
  return h;
}
const isNewError = (n: t.Node | null): boolean => t.isNewExpression(n) && t.isIdentifier(n.callee) && /Error$/.test(n.callee.name);
/** 解释器自己内部的调用（查表、登记闭包）：函数取自解释器的变量，不是程序给的 */
function internalCall(r: Res, c: Ctx): boolean {
  if (r.op !== 'call') return false;
  const f = r.a[0];
  if (!(f instanceof Res)) return false;
  if (f.op === 'builtin') return /^(?:Object\.|Math\.|String|Number|parseInt|Reflect\.)/.test(f.x);
  const from = (x: V): boolean => x instanceof Res && ((x.op === 'cell' && !c.locals.has(x.x)) || (x.op === 'get' && typeof x.a[1] === 'string' && from(x.a[0])));
  return from(f) && !(f.op === 'cell' && c.stack === null);
}

function opOf(group: Seen[], labels: (number | string)[], c: Ctx): VmOp {
  const { m } = c;
  const node = group[0].leaf.node;
  const good = group.filter((s) => s.leaf.end !== 'deep' && s.leaf.end !== 'fail');
  const base: VmOp = { labels, node, width: null, pops: 0, pushes: 0, varies: false, kind: 'other', detail: '', text: '', operands: 0, understood: false, why: '', stackOp: false, regOp: false, jump: false, toOperand: false, onValue: false, calc: null, callsValue: false, leaves: group.map((s) => s.leaf) };
  // 有一条路没有走：走过的那些不能当它的意思
  const cut = group.find((s) => s.leaf.cut);
  if (cut || !good.length) { base.why = (cut ?? group[0]).leaf.why || '没有走到头'; return base; }
  const hint = hintsOf(node);
  // 虚拟机里的函数在同一个循环里接着执行的那种调用：字节码换成了别的。看普通调用的那条路
  const inner = (s: Seen): boolean => c.program.op === 'cell' && c.probe.now(s.leaf.st, c.program) !== c.program;
  let use = good.filter((s) => !inner(s));
  const enters = use.length < good.length && use.some((s) => s.ops.some((r) => r.op === 'call' && !internalCall(r, c)));
  if (!use.length) use = good;
  const plain = use.filter((s) => !isCheck(s, m));
  if (plain.length) use = plain;
  const pcNow = (s: Seen): { base: Res; off: number } | null => m.linear(c.probe.now(s.leaf.st, c.pc));
  const step = (s: Seen): number | null => { const l = pcNow(s); return l && l.base === c.pc ? l.off - c.lo : null; };
  const words = new Set<number>();
  let extra = 0;
  for (const s of use) { const other = new Set<string>(); for (const r of s.all) if (m.isWord!(r)) { const l = posOf(r, c); if (!l) continue; if (l.arr !== c.program || l.base !== c.pc) { other.add((l.arr as Res).id + '|' + l.base.id + '|' + l.off); continue; } if (r.op === 'part' && !m.words(c.sel)?.has(r)) { other.add('i' + String(r.a[1])); continue; } if (l.base === c.pc && l.off >= c.lo + c.cell) words.add(l.off - c.lo); } extra = Math.max(extra, other.size); }
  // 返回程序的值的那条路
  const returns = use.filter((s) => s.leaf.end === 'ret' && hint.ret && programValue(s.leaf.v, s, c));
  const loops = use.filter((s) => s.leaf.end === 'loop');
  const main = returns.length ? returns : loops.length ? loops : use;
  // 顺着往下走的那条路占几格：读到的最后一个操作数后面
  const need = words.size ? Math.max(...words) + 1 : c.cell;
  const steps = main.map(step).filter((x): x is number => x !== null && x > 0);
  base.width = steps.includes(need) || !steps.length ? need : Math.min(...steps);
  base.operands = words.size + extra;
  const jumps = main.filter((s) => s.leaf.end === 'loop' && step(s) !== base.width);
  base.jump = jumps.length > 0;
  const shapes = new Map(main.map((s) => [s, shapeOf(s, c)]));
  // 挑一条路来写：不跳的里面，做的事最多、条件最少的
  const weight = (s: Seen): number => { const sh = shapes.get(s); return sh === null || sh === undefined ? -1e6 : (jumps.includes(s) ? -1000 : 0) + 4 * s.ops.filter((r) => r.op === 'set' || r.op === 'setglob' || r.op === 'new' || (r.op === 'call' && !internalCall(r, c))).length + 2 * s.writes.length + sh.pushes - s.leaf.conds.length * 1.5 - (s.leaf.conds.some((k) => !k.yes) ? 0.5 : 0); };
  const s = [...main].sort((a, b) => weight(b) - weight(a))[0], sh = shapes.get(s);
  if (!sh) { base.why = '栈的变化算不出来'; return base; }
  base.pops = sh.pops; base.pushes = sh.pushes;
  base.varies = s.all.some((r) => m.samples.has(r.id) && m.isWord!(r) && s.leaf.st.doms.get(r.id)?.is) && (sh.pops > 2 || sh.pushed.some((v) => v instanceof Res && v.op === 'array'));
  const w = writer(s, sh, c);
  base.stackOp = !!c.stack && (sh.pops > 0 || sh.pushes > 0 || sh.peeks > 0);
  const parts: string[] = [];
  const st = s.leaf.st;
  const calls = s.ops.filter((r) => r.op === 'call' && !internalCall(r, c));
  const sets = s.ops.filter((r) => r.op === 'set' || r.op === 'setglob');
  const isPtr = (x: Res): boolean => x === c.pc || x === c.stack?.ptr || c.streams.some((y) => y.ptr === x);
  const others = s.changed.filter((x) => !isPtr(x.c) && !(c.stack && (x.c === c.stack.arr || x.c.x === c.stack.arr.x + '.length')) && !x.c.x.endsWith('.length'));
  const regs = s.writes.filter((x) => x.arr !== c.stack?.arr);
  const local = (x: string): boolean => c.locals.has(x);
  base.regOp = regs.some((x) => c.regs.has(x.arr.x)) || others.some((x) => local(x.c.x)) || s.all.some((r) => r.op === 'elem' && r.a[0] instanceof Res && c.regs.has(nameOf(r.a[0], m, st))) || sh.pushed.some((v) => v instanceof Res && v.op === 'cell' && local(v.x));
  const constTable = (v: V): boolean => v instanceof Res && v.op === 'elem' && (c.consts.has(nameOf(v.a[0] as Res, m, st)) || (v.a[0] instanceof Res && v.a[0].op === 'table'));
  const kindOfValue = (v: V): [VmOpKind, string] => {
    if (isPrim(v)) return ['push-const', '字面量'];
    if (v instanceof Ref) { const h: H = m.h(st, v); return h.cls === 'fn' ? ['closure', ''] : h.cls === 'nat' || h.cls === 'glob' ? ['load', ''] : ['alloc', '']; }
    if (m.words(v)) return ['push-const', '操作数'];
    if (constTable(v) || (v.op === 'num' && constTable(v.a[0])) || (v.op === 'un' && v.x === '+' && constTable(v.a[0]))) return ['push-const', '常量表'];
    const p = plainOp(v);
    if (p) return p.op.startsWith('un') ? ['unary', p.op.slice(2)] : ARITH.has(p.op) ? ['arith', p.op] : ['compare', p.op];
    if (v.op === 'bin') return ARITH.has(v.x) ? ['arith', v.x] : ['compare', v.x];
    if (v.op === 'in') return ['compare', 'in'];
    if (v.op === 'un') return ['unary', v.x];
    if (v.op === 'num') return ['unary', '+'];
    if (v.op === 'get') return v.a[0] instanceof Res && v.a[0].op === 'globalThis' ? ['load', '全局变量'] : ['get-prop', ''];
    if (v.op === 'call' || v.op === 'vmcall') return ['call', ''];
    if (v.op === 'new') return ['new', ''];
    if (v.op === 'array' || v.op === 'object' || v.op === 'regex') return ['alloc', ''];
    if (v.op === 'closure') return ['closure', ''];
    if (v.op === 'elem') return c.stack && v.a[0] === c.stack.arr ? ['stack', ''] : ['load', ''];
    if (v.op === 'cell' || v.op === 'glob' || v.op === 'builtin' || v.op === 'globalThis') return ['load', ''];
    if (v.op === 'delete') return ['unary', 'delete'];
    if (v.op === 'typeofglob') return ['unary', 'typeof'];
    return ['other', ''];
  };
  /** 值里面记着字节码的位置（try 的处理代码在哪、结束后去哪） */
  const keepsAddress = (v: V): boolean => {
    const vis = new Set<number>();
    // 取字节码用的下标里当然有指针，不算
    const go = (x: V): boolean => { if (x instanceof Ref) { const h = m.h(st, x); return !vis.has(-x.id) && !!vis.add(-x.id) && !h.res && ((h.cls === 'arr' && !!h.list?.some(go)) || (h.cls === 'obj' && [...(h.props?.values() ?? [])].some(go))); } if (!(x instanceof Res) || vis.has(x.id) || m.isWord!(x)) return false; vis.add(x.id); return x === c.pc || x.a.some(go); };
    return go(v);
  };
  // 已经写在别的值里面的调用，不再单独写一遍
  const consumed = new Set<number>();
  { const vis = new Set<number>(), mark = (r: Res): void => { consumed.add(r.id); }; for (const v of [...sh.pushed, ...others.map((x) => x.v), ...regs.map((x) => x.v)]) reach(v, m, st, vis, mark); for (const r of [...sets, ...calls]) for (const a of r.a) reach(a, m, st, vis, mark); }
  const inside = (r: Res): boolean => consumed.has(r.id);
  let kind: [VmOpKind, string] = ['other', ''];
  if (base.jump) {
    const go = jumps[0], test = jumps.length < main.length ? condOf(main, jumps, c) : null;
    const to = writer(go, shapeOf(go, c) ?? sh, c)(c.probe.now(go.leaf.st, c.pc));
    kind = [test ? 'cond-jump' : 'jump', ''];
    base.toOperand = jumps.some((x) => usesOperand(c.probe.now(x.leaf.st, c.pc), x, c));
    base.onValue = jumps.length < main.length && main.some((x) => x.leaf.conds.some((k) => programValue(k.c, x, c) && !c.m.words(k.c)?.size));
    parts.push(test ? (test.startsWith('!') ? test.slice(1) + ' 为假' : test + ' 为真') + '就跳到 ' + to : '跳到 ' + to);
  }
  for (const r of calls) if (!inside(r)) parts.push(w(r));
  for (const r of s.ops) if (r.op === 'vmcall' && !inside(r)) parts.push(w(r));
  for (const r of s.ops) if (r.op === 'new' && !inside(r)) parts.push(w(r));
  let defines = false;
  for (const r of s.ops) if (r.op === 'call' && r.a[0] instanceof Res && r.a[0].op === 'builtin' && /^(?:Object|Reflect)\.define/.test(r.a[0].x) && !inside(r)) { parts.push(w(r)); defines = true; }
  for (const r of sets) parts.push(w(r));
  for (const r of s.ops) if (r.op === 'delete' && !inside(r)) parts.push(w(r));
  for (const x of regs) parts.push(q(x.arr.x) + (typeof x.key === 'string' && /^[A-Za-z_$][\w$]*$/.test(x.key) ? '.' + x.key : '[' + w(x.key) + ']') + ' = ' + w(x.v));
  for (const x of others) parts.push(q(x.c.x) + ' = ' + w(x.v));
  const copies = sh.pushes > 0 && sh.pushed.every((v) => v instanceof Res && v.op === 'elem' && v.a[0] === c.stack?.arr);
  if (sh.pushes) parts.push((copies && !sh.pops ? '复制 ' : '压入 ') + sh.pushed.map((v) => w(v)).join('、'));
  base.callsValue = use.some((x) => x.ops.some((r) => callsValue(r, x, c)));
  base.calc = calcOf(sh.pushes ? sh.pushed[sh.pushes - 1] : (regs.find((x) => !isPrim(x.key)) ?? others.find((x) => local(x.c.x)) ?? regs[0])?.v, s, c);
  const addr = [...others, ...regs].some((x) => keepsAddress(x.v)) || sets.some((r) => keepsAddress(r.a[2]));
  if (returns.length) { kind = ['return', '']; parts.length = 0; parts.push('返回 ' + w(s.leaf.v)); } else if (hint.thrown && !isNewError(hint.thrown)) { kind = ['throw', '']; if (loops.length || s.leaf.end !== 'throw') { parts.length = 0; } parts.push('抛出 ' + (s.leaf.end === 'throw' && !loops.length ? w(s.leaf.v) : sh.names.get(0) ?? '…')); } else if (addr || hint.tried) { kind = ['try', '']; } else if (!base.jump) {
    if (!loops.length) { kind = [s.leaf.end === 'throw' ? 'throw' : 'return', '']; if (s.leaf.v !== undefined) parts.push((s.leaf.end === 'throw' ? '抛出 ' : '返回 ') + w(s.leaf.v)); } else if (sh.pushes && !copies && kindOfValue(sh.pushed[sh.pushes - 1])[0] === 'closure') kind = ['closure', ''];
    else if (s.ops.some((r) => r.op === 'new')) kind = ['new', ''];
    else if (calls.length || s.ops.some((r) => r.op === 'vmcall')) kind = ['call', ''];
    else if (sets.length || defines) kind = ['set-prop', ''];
    else if (copies) kind = ['stack', ''];
    else if (sh.pushes) kind = kindOfValue(sh.pushed[sh.pushes - 1]);
    else if (regs.length || others.length) { const k = kindOfValue((regs[0] ?? others[0]).v); kind = k[0] === 'stack' || k[0] === 'load' || (c.stack && k[0] !== 'call') ? ['store', ''] : k; } else if (sh.pops) kind = ['stack', ''];
  }
  // 有的路直接退出循环（finally 的结尾）
  const own = (x: Seen): Leaf['conds'] => x.leaf.conds.filter((k) => !c.common.has(k.c.id));
  const quits = use.find((x) => x.leaf.end === 'ret' && loops.length && !returns.length && own(x).length && !programValue(x.leaf.v, x, c));
  if (quits && !parts.length && !sh.pops) { const k = own(quits)[own(quits).length - 1]; parts.push((k.yes ? '' : '不满足 ') + writer(quits, shapeOf(quits, c) ?? sh, c)(k.c) + ' 就退出循环'); kind = ['try', '']; }
  base.kind = kind[0]; base.detail = kind[1];
  if (kind[0] === 'other' && !parts.length && !sh.pops) base.kind = 'nop';
  base.text = parts.join('；') || (sh.pops ? '弹掉 ' + sh.pops + ' 个' : '什么也不做');
  if (enters) base.text += '（虚拟机里的函数在同一个循环里接着执行）';
  base.understood = true;
  return base;
}
/** 条件跳转按什么跳：跳的那条路上，不是大家都有的那个条件 */
function condOf(all: Seen[], jumps: Seen[], c: Ctx): string | null {
  const s = jumps[0];
  const stay = all.filter((x) => !jumps.includes(x));
  if (!stay.length) return null;
  const sh = shapeOf(s, c);
  if (!sh) return null;
  const w = writer(s, sh, c);
  for (const k of s.leaf.conds) {
    if (c.m.words(k.c)?.size) continue;
    if (stay.some((x) => x.leaf.conds.some((y) => y.c === k.c && y.yes !== k.yes))) { const neg = k.c.op === 'un' && k.c.x === '!'; const e = neg ? k.c.a[0] : k.c; return (k.yes !== neg ? '' : '!') + w(e, 14); }
  }
  return null;
}
export type { Prim };

// ── 认定 ──

export function factsOf(m: VmModel): VmFacts {
  const c = (f: (o: VmOp) => boolean): number => m.ops.filter(f).length;
  return { ops: m.ops.length, understood: c((o) => o.understood), calcs: new Set(m.ops.map((o) => o.calc).filter((x) => x)).size, toOperand: c((o) => o.toOperand), onValue: c((o) => o.toOperand && o.onValue), stackOps: c((o) => o.stackOp), regOps: c((o) => o.regOp), operands: c((o) => o.operands > 0), calls: c((o) => o.callsValue) };
}
/**
 * 是不是虚拟机。两条都要有：对程序自己的值（栈上的、寄存器里的）做成套的运算；按程序算出来的值决定跳不跳、跳到操作数给的位置。
 * 2027-01-01 实测：26 个样本和 4 家真实网站的运算种类是 7～26 种、这种跳转 2 条以上；53 个反例（解码器、词法分析、回放、
 * 拼公式、平坦化……）运算种类 0～1，唯一有 12 种的（两个栈的算式求值）没有这种跳转。
 * 程序是一条直线的，解释器里只留了用到的指令，一条跳转也没有：运算有 20 种以上的也算，计算器没有这么多种
 */
export function verdict(f: VmFacts): 'high' | 'medium' | null {
  if (f.ops < 16 || f.understood < f.ops * 0.8 || f.calcs < 6 || f.stackOps + f.regOps < f.ops * 0.4) return null;
  if (f.toOperand < 2 || f.onValue < 1) return f.ops >= 30 && f.calcs >= 20 ? 'medium' : null;
  return f.ops >= 30 && f.calcs >= 12 ? 'high' : 'medium';
}
/**
 * 肯定不是虚拟机：每条都看懂了，却几乎没有对程序的值做运算，也不按程序的值跳。
 * 调用程序给的函数的不算（2027-01-01）：每个函数自带一个解释器的（京东），短函数里没有运算、没有跳转，只有取变量、调用、返回
 */
export function notVm(f: VmFacts): boolean { return f.ops >= 10 && f.understood >= f.ops * 0.9 && f.calcs <= 1 && f.onValue === 0 && !f.calls; }

/** 已经认出来的解释器旁边，读同一份字节码的别的循环（每个函数自带一个、只用到几条指令的）：也推一遍 */
export function companions(ast: t.File, found: Found[], session: Session): Found[] {
  const names = new Set<string>();
  for (const f of found) { const p = f.model.program, n = p.op === 'table' ? session.tableName(p) : p.op === 'cell' ? String(p.x) : null, at = n ? session.roots.get(n) : null; if (at) names.add(at.layout.names[at.slot]); }
  if (!names.size) return [];
  const out: Found[] = [];
  for (const site of smallSites(ast, names, new Set(found.map((f) => f.site.loop).filter((x): x is t.Node => !!x)))) {
    try {
      session.outer.dispatch.add(site.loop ?? site.fn);
      const p = new Probe(session, site), sel = p.selector(), model = sel ? modelOf(p, sel) : null;
      if (model) { const facts = factsOf(model); out.push({ site, model, facts, level: null }); }
    } catch (e) { if (!(e instanceof Fail) && !(e instanceof Unsupported) && !(e instanceof RangeError)) throw e; }
  }
  return out;
}

/** 保险用：正常的脚本几百毫秒、最大的几秒就看完了。只在两个地方之间看一眼，不会把一个解释器切成一半 */
const SAFE_MS = 30_000;
/** 一个分发的地方：推出来的表。推不出来给 null */
function look(session: Session, site: Site, steps: number, sure: boolean, dull: { yes: boolean }): Found | null {
  session.m.fuel = steps;
  try {
    const p = new Probe(session, site, steps), sel = p.selector(), model = sel ? modelOf(p, sel, sure, dull) : null;
    if (!model) return null;
    const facts = factsOf(model);
    return { site, model, facts, level: verdict(facts) };
  } catch (e) { if (!(e instanceof Fail) && !(e instanceof Unsupported) && !(e instanceof RangeError)) throw e; return null; }
}
/**
 * 整份脚本里像分发的地方都分析一遍。总步数有上限（STEPS），用完了的不再看；按步数算，所以电脑忙不忙结果都一样。
 * first：老规则认出来的循环，一定细看，也不占总数（去掉误报要靠推出来的表）。skipped：总数用完、没有看的有几处
 */
export function scanVms(ast: t.File, first: ReadonlySet<t.Node> | null = null): { found: Found[]; session: Session | null; skipped: number } {
  const list = sites(ast);
  if (!list.length) return { found: [], session: null, skipped: 0 };
  const session = new Session(ast, list), found: Found[] = [], until = Date.now() + SAFE_MS;
  const known = (x: Site): boolean => !!first?.has(x.loop ?? x.fn), taken = new Set<t.Node>();
  // 大的 switch、比较树先看；函数表的假候选多（混淆器的代理对象、模块表），放后面，合起来另有上限
  const rank = (x: Site): number => (x.kind === 'table' && !known(x) ? 1 : 0);
  let all = STEPS.all, tables = STEPS.tables, skipped = 0;
  for (const site of [...list].sort((a, b) => rank(a) - rank(b))) {
    let best: Found | null = null;
    for (const way of [site, ...(site.alt ?? [])]) {
      // 换着试的走法：那个循环里已经认出一个了
      if (taken.has(way.loop ?? way.fn)) continue;
      const sure = known(way), steps = sure ? STEPS.site : Math.min(STEPS.site, way.kind === 'table' ? Math.min(tables, all) : all);
      if (steps <= 0 || Date.now() > until) { if (way === site) skipped++; break; }
      const dull = { yes: false }, got = look(session, way, steps, sure, dull), used = sure ? 0 : steps - Math.max(0, session.m.fuel);
      all -= used;
      if (way.kind === 'table') tables -= used;
      if (got && (!best || (got.level && !best.level) || (!best.level && got.facts.understood > best.facts.understood))) best = got;
      // 认出来了；或者一看就不是，从调用它的循环开始走也一样
      if (best?.level || dull.yes || (got && got.facts.ops >= 12 && idle(got.facts))) break;
    }
    if (!best) continue;
    if (best.level) taken.add(best.site.loop ?? best.site.fn);
    found.push(best);
  }
  return { found, session, skipped };
}
