/**
 * 2027-01-01 JSVMP 升级：把「从循环头走一圈」的各条路（vm-find.ts）整理成一张指令表：
 * 每个操作码占几格、弹几个压几个、做什么、往哪跳；同时认出哪个是操作数栈、哪些是常量表、寄存器、作用域。
 *
 * 全部从解释器自己的代码推，不按网站写。推不出的照实标「看不懂」，写明原因。
 */
import * as t from '@babel/types';
import { Fail, Ref, Res, State, isPrim, type Machine, type Prim, type V } from './vm-machine.js';
import { CUT, PAUSE, Probe, STEPS, Session, sites, smallSites, type Leaf, type Site } from './vm-find.js';
import { Unsupported } from './vm-code.js';
import { askKey, effects, isNewError, linear, nameOf, opOf, posOf, programValue, rawOf, reach, seenOf, storeKey, type Ctx, type Seen } from './vm-rows.js';
import type { Found, VmFacts, VmModel, VmOp, VmStack } from './vm-types.js';
export { opText, plainOp } from './vm-rows.js';
export type { Found, VmFacts, VmModel, VmOp, VmStack } from './vm-types.js';

/** 一条指令里有副作用的步骤（调用、写属性、读属性……），中位数最多几步。2027-01-01 量的：样本和真实网站的虚拟机都不超过 3 */
const MAX_STEPS = 10;

// ── 整理 ──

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
  // 由选择值再算出来的、只用到操作码自己那几格的，才是选操作码的
  const holds = (v: V, depth = 0): boolean => v === sel || (v instanceof Res && depth < 8 && v.a.some((x) => holds(x, depth + 1)));
  const first2 = (x: Res): boolean => { const e = rawOf(x, arrs, m), l = e && m.linear(e.a[1]); return !!l && e.a[0] === program && l.base === pc && l.off >= lo && l.off <= hi; };
  probe.chooses = (on) => { if (holds(on)) return true; const w = m.words(on); return !!w?.size && [...w].every(first2); };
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
  const seen = leaves.map((leaf) => seenOf(leaf, probe, sel));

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
  for (const s of seen) s.changed = s.changed.filter((x) => { const keep = short || !x.own || used.has(x.c) || x.c === pc; if (!keep || (!used.has(x.c) && x.c !== pc && mine(x.c))) temps.add(x.c.x); if (!keep) s.dropped.push(x); return keep; });

  const stack = findStack(probe, seen, program, pc);
  const streams = findStreams(probe, seen, program, pc, stack);
  for (const x of streams) arrs.add(x.arr);
  const ctx: Ctx = { common: new Set(), arrs, streams, probe, m, sel, program, pc, lo, cell, stack, consts: new Set(), regs: new Set(), locals: new Set(), lists: listStacks(seen, m), word: m.isWord, temps, usual: new Set() };
  // 操作数当下标的数组：写过的是寄存器、变量，只读的是常量表。栈不算（2027-01-01：有一条 s.push(s[n]) 读栈底的参数，栈就成了常量表，
  // 栈上的值都不算程序的值，整个解释器被当成不是虚拟机去掉了）
  for (const s of seen) {
    for (const r of s.all) if (r.op === 'elem' && r.a[0] instanceof Res && r.a[0] !== program && r.a[0] !== stack?.arr && (!blind || r.a[0].op === 'table') && m.words(r.a[1])?.size) ctx.consts.add(nameOf(r.a[0], m, s.leaf.st));
    for (const w of s.writes) if (!isPrim(w.key) && m.words(w.key)?.size) ctx.regs.add(w.arr.x);
  }
  for (const r of ctx.regs) ctx.consts.delete(r);
  ctx.consts.delete('arguments');
  // 程序的变量放在哪：下标、名字由操作数给（直接给，或者拿操作数去常量表里取出来的名字）
  const given = (v: V, depth = 0): boolean => v instanceof Res && depth < 6 && (!!m.words(v)?.size || ((v.op === 'elem' || v.op === 'get') && given(v.a[1], depth + 1)));
  const scopes = new Set(ctx.regs);
  for (const s of seen) for (const w of s.writes) if (w.arr !== stack?.arr && !isPrim(w.key) && given(w.key)) scopes.add(w.arr.x);
  // 写的是按操作数从作用域链上取出来的一层（a = scope['$' + n]; a[m] = v）：写的那个数组是一格，不是变量。放变量的地方算最外面那个变量。
  // 第几个也要由操作数给：w[n][0] = v 的 w[n] 是被里面的函数捕获的一个变量，不是一层
  const byOperand = (k: V, s: Seen): boolean => { let hit = false; reach(k, m, s.leaf.st, new Set(), (r) => { if (m.isWord!(r)) hit = true; }); return hit && !programValue(k, s, ctx); };
  for (const s of seen) {
    for (const r of s.ops) {
      if (r.op !== 'set' || isPrim(r.a[1]) || !byOperand(r.a[1], s)) continue;
      let o = r.a[0], hit = false;
      while (o instanceof Res && (o.op === 'elem' || o.op === 'get') && o.a[0] !== stack?.arr && (isPrim(o.a[1]) || byOperand(o.a[1], s))) { if (!isPrim(o.a[1])) hit = true; o = o.a[0]; }
      if (hit && o instanceof Res && o.op === 'cell') { scopes.add(o.x); ctx.consts.delete(o.x); }
    }
    s.own.clear();
  }
  // 解释器自己的变量里存着程序的值
  const isPtr = (c: Res): boolean => c === pc || c === stack?.ptr;
  for (const s of seen) if (s.leaf.end === 'loop') for (const { c, v } of s.changed) if (!isPtr(c) && !ctx.locals.has(c.x) && programValue(v, s, ctx)) ctx.locals.add(c.x);
  for (const s of seen) s.own.clear();

  // 按处理的那段代码分组
  const groups = new Map<string, Seen[]>();
  const order: string[] = [], two = twoLevels(leaves, ctx);
  for (const s of seen) {
    const labels = labelsOf(s.leaf, ctx, two);
    if (!labels) continue;
    const key = labels.join(',');
    const g = groups.get(key);
    if (g) g.push(s); else { groups.set(key, [s]); order.push(key); (s as any).labels = labels; }
  }
  // 几乎每条指令后面都问一遍的条件（循环还要不要接着转），不是某条指令自己的
  const asked = new Map<string, number>();
  for (const k of order) for (const id of new Set(groups.get(k)!.flatMap((s) => s.leaf.conds.map((x) => askKey(x.c, s.leaf, ctx))))) asked.set(id, (asked.get(id) ?? 0) + 1);
  for (const [id, n] of asked) if (n * 2 > order.length) ctx.common.add(id);
  // 取指令时每次都存一下的（m = 这条指令），也不是
  const kept = new Map<string, number>();
  for (const k of order) for (const x of new Set(groups.get(k)!.flatMap((s) => s.changed.map(storeKey)))) kept.set(x, (kept.get(x) ?? 0) + 1);
  for (const [x, n] of kept) if (n * 2 > order.length) ctx.usual.add(x);
  const ops = order.filter((k) => !unknownOpcode(groups.get(k)!)).map((k) => opOf(groups.get(k)!, (groups.get(k)![0] as any).labels, ctx))
    // 没有列出来的操作码什么也不做：不算一条
    .filter((o) => !(o.kind === 'nop' && o.leaves.every((l) => l.picks.length > 0 && l.picks[l.picks.length - 1].v === null)));
  return { probe, sel, opcode: two?.opcode ?? sel, program, pc, cell: ctx.cell, stack, streams, ops, consts: [...ctx.consts], regs: [...ctx.regs], scopes: [...scopes], locals: [...ctx.locals], temps };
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

interface Two { sels: Res[]; /** 两层都由它算出来的那个数 */ word: Res; /** 选操作码用到的是哪几位；看不出来的给 null */ mask: number | null; opcode: Res }
/**
 * 两层分发：外面 switch (o & 3)，里面再 switch (o >> 2)。选操作码的几个值都由同一个数 o 算出来，一个 o 对一条指令。
 * 操作数也装在这一格里的，只留选操作码用到的那几位（o & 63）。只有一层的给 null
 */
function twoLevels(leaves: Leaf[], c: Ctx): Two | null {
  const { m } = c;
  const sels = [...new Set([c.sel, ...leaves.flatMap((l) => l.picks.map((p) => p.on))])].filter((r) => m.words(r)?.size && onlyFirst(r, c));
  if (sels.length < 2) return null;
  const parts = (r: Res): Res[] => { const o: Res[] = []; const go = (x: V): void => { if (x instanceof Res && !o.includes(x)) { o.push(x); x.a.forEach(go); } }; go(r); return o; };
  const size = m.words(sels[0])!.size, all = sels.map(parts), word = all[0].find((x) => m.words(x)?.size === size && all.every((y) => y.includes(x))) ?? [...m.words(c.sel)!][0];
  const at = (r: Res, x: number): unknown => m.value(only(word, x), r)?.v;
  let mask = 0;
  for (let b = 0; b < 31; b++) if ([0, 1, 2, 5, 21, 42, 63, 85, 170, 255, 1023, 4095].some((x) => sels.some((r) => at(r, x) !== at(r, x ^ (1 << b))))) mask |= 1 << b;
  const few = mask > 0 && mask < 4096;
  return { sels, word, mask: few ? mask : null, opcode: few ? m.res('bin', [word, mask], '&') : word };
}
/** 只知道 r 是 x 的状态 */
function only(r: Res, x: number): State { const st = new State(); st.doms = new Map([[r.id, { lo: x, hi: x, not: null, is: { v: x } }]]); return st; }

/** 这条路是哪个操作码：按选择值最后的取值范围；两层分发的一个个试，两层都对得上的（外面一层就处理完的，有好几个） */
function labelsOf(leaf: Leaf, c: Ctx, two: Two | null): (number | string)[] | null {
  const { m } = c;
  const sels = two?.sels ?? [...new Set([c.sel, ...leaf.picks.map((p) => p.on)])].filter((r) => m.words(r)?.size && onlyFirst(r, c));
  const doms = sels.map((r) => leaf.st.doms.get(r.id)).filter((d) => d);
  if (!doms.length) return null;
  if (!two) {
    const d = leaf.st.doms.get(c.sel.id) ?? doms[0]!;
    if (d.is) return [d.is.v as number | string];
    const out: (number | string)[] = [];
    const lo = Number.isFinite(d.lo) ? d.lo : 0;
    if (!Number.isFinite(d.hi)) { let x = lo; while (d.not?.has(x)) x++; return leaf.picks.some((p) => p.v === null) ? ['default'] : [x]; }
    for (let x = Math.ceil(lo); x <= d.hi && out.length < 64; x++) if (!d.not?.has(x)) out.push(x);
    return out.length ? out : null;
  }
  const out: number[] = [];
  for (let w = 0; w <= (two.mask ?? 4095) && out.length < 64; w++) {
    if (two.mask !== null && (w & two.mask) !== w) continue;
    const st = only(two.word, w);
    if (sels.every((r) => { const d = leaf.st.doms.get(r.id); if (!d) return true; const v = m.value(st, r); if (!v) return false; if (d.is) return d.is.v === v.v; return typeof v.v === 'number' && v.v >= d.lo && v.v <= d.hi && !d.not?.has(v.v); })) out.push(w);
  }
  return out.length ? out : null;
}
/** 只用到了操作码自己那几格 */
function onlyFirst(r: Res, c: Ctx): boolean { for (const w of c.m.words(r) ?? []) { const l = posOf(w, c); if (!l || l.off < c.lo || l.off >= c.lo + c.cell) return false; } return true; }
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
