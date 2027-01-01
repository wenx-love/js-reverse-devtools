/**
 * 2027-01-01 JSVMP 升级：指令表里的一行——这条指令做什么，写成一句话。从 vm-ops.ts 拆出来的：
 * 那边找栈、常量表、寄存器，把走完的路按操作码分组；这边把一组路写成一行。
 *
 * 写的每一句都要是真的：
 *   - 几条路做的事不一样：最多写三种，带上条件（a || b、a ? 1 : 0、n1 为 0 时不压）；更多的、条件太长的，写明还有几种没写；
 *   - 弹几个、循环几圈由操作数定的：写明是按几写的；
 *   - 操作数做过的运算、存进解释器自己变量里的、退掉的记录，都写出来；
 *   - 伪装过的运算只还原成完全一样的，只在数字上一样的要写明。
 * 说明要等用到时才写（见 opOf 的 text）：大多数脚本里像分发的地方不是虚拟机，没有人看它的表。
 */
import * as t from '@babel/types';
import { PURE_CALLS, Ref, Res, State, isPrim, calc, type H, type Machine, type Prim, type V } from './vm-machine.js';
import { show, type Leaf, type Probe } from './vm-find.js';
import type { VmOp, VmOpKind, VmStack } from './vm-types.js';

const ARITH = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>']);
/** 两边都先变成数字再算的。加号不算：有一边是字符串就成了拼接 */
const NUMERIC = new Set(['-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>']);
const RELATION = new Set(['<', '>', '<=', '>=']);
const COMPARE = new Set(['<', '>', '<=', '>=', '==', '===', '!=', '!==', 'instanceof']);

/** 解释器的变量名，括起来（见 opText）。alone：没有操作数栈的（寄存器式），不会和栈上的值 a、b 弄混 */
const quoted = (name: string, alone: boolean): string => '\u0001' + (alone ? '\u0003' : '') + name + '\u0002';
/**
 * 变量名括号里的换成 rename 给的名字（没给就去掉括号）。解释器的变量也叫 a、n1 的，写成「变量 a」，和栈上的值分开：
 * 栈上的从 a 往后连着起名，用到了 e 的，a～e 都算；一个也没有用到的，a～d 也写清楚
 */
export function opText(s: string, rename?: (name: string) => string): string {
  const last = [...s.replace(/\u0001[^\u0002]*\u0002|"(?:[^"\\]|\\.)*"/g, ' ').matchAll(/(?<![\w$.])[a-z](?![\w$:])/g)].reduce((x, y) => (y[0] > x ? y[0] : x), 'd');
  return s.replace(/\u0001([^\u0002]*)\u0002/g, (_m, x: string) => {
    const alone = x[0] === '\u0003', y = alone ? x.slice(1) : x, m = rename ? /^([\w$]+)(.*)$/s.exec(y) : null, n = m ? rename!(m[1]) + m[2] : y, first = /^[\w$]*/.exec(n)![0];
    return /^n\d+$/.test(first) || (!alone && first.length === 1 && first >= 'a' && first <= last) ? '变量 ' + n : n;
  });
}

// ── 伪装过的运算 ──

/** 带上小数：常数差一点的（a-b)*87+42>43 整数上也等于 a>b，小数上就不等了。带上 NaN：!(a<b) 不是 a>=b */
const INTS = [0, 1, -1, 2, 3, 5, 7, -4, 13, 100, 255, 256, -129, 1023, 65535, 1 << 20, -123456, 2147483647, -2147483648, 1.0009765625, 0.5, NaN];
const near = (x: unknown, y: unknown): boolean => Object.is(x, y) || (typeof x === 'number' && typeof y === 'number' && (x === y || (Number.isFinite(x) && Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x)))));
/**
 * 只由一两个值和常数算出来的式子，是不是就等于一个简单的运算（(a-b)*87+42>42 就是 a>b）：代数值进去比。
 * atom：这一段当成一个数，不拆开（拼好的操作数）。exact：什么值都一样；不然只在两边都是数字时一样（a - -b 对字符串不是 a + b，比大小也是）。size：原来有几个运算
 */
export function plainOp(v: Res, atom?: (r: Res) => boolean): { op: string; args: V[]; exact: boolean; size: number } | null {
  if (v.op !== 'bin' && v.op !== 'un') return null;
  const vars: V[] = [];
  let size = 0, raw = false;
  const scan = (x: V, number: boolean): boolean => {
    if (isPrim(x)) return typeof x === 'number' || typeof x === 'boolean';
    if (!(x instanceof Res) || size > 40) return false;
    if (!(x !== v && atom?.(x)) && ((x.op === 'bin' && (ARITH.has(x.x) || (COMPARE.has(x.x) && x.x !== 'instanceof'))) || (x.op === 'un' && ['-', '+', '~', '!'].includes(x.x)))) {
      size++;
      const all = x.op === 'un' ? x.x !== '!' : NUMERIC.has(x.x);
      return x.a.every((y, i) => scan(y, all || (x.op === 'bin' && RELATION.has(x.x) && typeof x.a[1 - i] === 'number')));
    }
    if (!number) raw = true;
    if (!vars.includes(x)) vars.push(x);
    return vars.length <= 2;
  };
  if (!scan(v, false) || size < 2 || !vars.length) return null;
  const run = (x: V, m: Map<V, number>): any => { if (isPrim(x)) return x; const k = m.get(x); if (k !== undefined) return k; const r = x as Res; if (r.op === 'bin') return calc(r.x, run(r.a[0], m), run(r.a[1], m)); const y = run(r.a[0], m); return r.x === '-' ? -y : r.x === '+' ? +y : r.x === '~' ? ~y : !y; };
  const all = (f: (a: number, b: number) => unknown): boolean => INTS.every((a) => INTS.every((b) => near(run(v, new Map<V, number>([[vars[0], a], ...(vars[1] !== undefined ? [[vars[1], b] as [V, number]] : [])])), f(a, b))));
  const is = (op: string, args: V[]): { op: string; args: V[]; exact: boolean; size: number } => ({ op, args, exact: !raw && (NUMERIC.has(op) || op === 'un-' || op === 'un~'), size });
  if (vars.length === 1) {
    for (const op of ['-', '~', '!', '+']) if (all((a) => (op === '-' ? -a : op === '~' ? ~a : op === '!' ? !a : a))) return op === '+' ? null : is('un' + op, [vars[0]]);
    // x 加减一个固定的数
    const k = run(v, new Map([[vars[0], 0]]));
    if (typeof k === 'number' && Number.isInteger(k) && k !== 0 && all((a) => a + k)) return is(k > 0 ? '+' : '-', [vars[0], Math.abs(k)]);
    return null;
  }
  const list = ['+', '-', '*', '/', '%', '&', '|', '^', '<<', '>>', '>>>', '<', '<=', '>', '>=', '===', '!=='];
  for (const op of list) if (all((a, b) => calc(op, a, b))) return is(op, [vars[0], vars[1]]);
  for (const op of list) if (all((a, b) => calc(op, b, a))) return is(op, [vars[1], vars[0]]);
  return null;
}

// ── 一条路 ──

/** 一个值里用到的所有残余运算 */
export function reach(v: V, m: Machine, st: State, seen: Set<number>, f: (r: Res) => void): void {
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

/** 走完的一条路，改了什么、用到了什么。dropped：当成临时变量不算的改动 */
export interface Seen { leaf: Leaf; writes: { arr: Res; key: V; v: V }[]; changed: { c: Res; v: V; own: boolean }[]; dropped: { c: Res; v: V }[]; all: Res[]; ops: Res[]; /** programValue 算过的 */ own: Map<number, boolean>; /** 选择值没有定下来（最后一段） */ open: boolean; kindOf: (r: Ref) => string; labels?: (number | string)[] }

/** 单独算一件事的步骤：调用、写属性、删属性 */
const acts = (r: Res): boolean => ['call', 'vmcall', 'new', 'set', 'setglob', 'delete'].includes(r.op);
/** 没有副作用的内置函数（parseInt、String.fromCharCode）：只看结果用在哪 */
const isPure = (r: Res): boolean => r.op === 'call' && r.a[0] instanceof Res && r.a[0].op === 'builtin' && PURE_CALLS.has(r.a[0].x);
const EFFECT = new Set(['call', 'new', 'set', 'delete', 'setglob', 'vmcall', 'get', 'glob', 'keysin', 'closure', 'in', 'lookup', 'array', 'object']);
/** 一条路里有副作用的步骤（调用、写属性、读属性……）有几步 */
export function effects(l: Leaf): number { let n = 0; for (let o = l.st.out; o; o = o.prev) { const r = o.r; if (EFFECT.has(r.op) && !isPure(r)) n++; } return n; }

export function seenOf(leaf: Leaf, probe: Probe, sel: Res): Seen {
  const m = probe.m, writes: Seen['writes'] = [], changed: Seen['changed'] = [], all: Res[] = [], vis = new Set<number>();
  for (const { cell, h } of m.exts(leaf.st)) { const last = new Map<string, { key: V; v: V }>(); for (const [k, v] of h.map ?? []) last.set(isPrim(k) ? 'p' + String(k) : 'r' + (k as Res).id, { key: k, v }); for (const w of last.values()) if (!isPrim(w.key)) writes.push({ arr: cell, ...w }); }
  changed.push(...probe.changes(leaf.st));
  const ops = leaf.st.ops().filter((r) => EFFECT.has(r.op));
  for (const w of writes) { reach(w.key, m, leaf.st, vis, (r) => all.push(r)); reach(w.v, m, leaf.st, vis, (r) => all.push(r)); }
  for (const w of changed) reach(w.v, m, leaf.st, vis, (r) => all.push(r));
  for (const r of ops) reach(r, m, leaf.st, vis, (x) => all.push(x));
  for (const c of leaf.conds) reach(c.c, m, leaf.st, vis, (r) => all.push(r));
  // 只用来定循环几圈、切几个的操作数，做出来的事里看不到
  for (const d of leaf.st.doms.values()) if (d.pin) reach(d.pin, m, leaf.st, vis, (r) => all.push(r));
  reach(leaf.v, m, leaf.st, vis, (r) => all.push(r));
  const d = leaf.st.doms.get(sel.id);
  return { leaf, writes, changed, dropped: [], all, ops, own: new Map(), open: !d?.is && !Number.isFinite(d?.hi ?? Infinity), kindOf: (r) => m.h(leaf.st, r).kind };
}

/**
 * 字节码里的一个数，底下是哪一格：原样的一格；一条指令是小数组时它的一项；和一个常数、和位置异或过的一格。
 * 位置是取它时用的那个指针；和别的变量异或的（acc ^ n）是程序在算，不是解码
 */
export function rawOf(r: Res, arrs: ReadonlySet<V>, m: Machine): Res | null {
  if (r.op === 'elem') return arrs.has(r.a[0]) ? r : null;
  if (r.op === 'part') return rawOf(r.a[0] as Res, arrs, m);
  if (r.op === 'bin' && r.x === '^') for (const [x, y] of [[r.a[0], r.a[1]], [r.a[1], r.a[0]]]) if (x instanceof Res && (x.op === 'elem' || x.op === 'part') && (typeof y === 'number' || sameBase(y, x, m))) return rawOf(x, arrs, m);
  return null;
}

/** 处理代码自己的 switch：写成「等于第一个、不等于第一个等于第二个……」。写说明时才展开，一个 switch 可能有几十个分支 */
function spread(l: Leaf, m: Machine): Leaf {
  if (l.conds.some((k) => k.pick)) l.conds = l.conds.flatMap((k) => {
    if (!k.pick) return [k];
    const { v, of } = k.pick, i = v === null ? of.length : of.indexOf(v), is = (x: Prim): Res => m.res('bin', [k.c, x], '===');
    return [...of.slice(0, i).map((x) => ({ c: is(x), yes: false })), ...(v === null ? [] : [{ c: is(v), yes: true }])];
  });
  return l;
}

/** 位置和取这一格用的是同一个指针 */
const sameBase = (y: V, x: Res, m: Machine): boolean => { const l = m.linear(y), e = x.op === 'part' ? x.a[0] : x, k = e instanceof Res && e.op === 'elem' ? m.linear(e.a[1]) : null; return !!l && !!k && l.base === k.base; };

export interface Ctx {
  /** 几乎每条指令后面都问一遍的条件（askKey） */ common: Set<string>; arrs: Set<V>; streams: { arr: Res; ptr: Res }[]; probe: Probe; m: Machine; sel: Res; program: Res; pc: Res; lo: number; cell: number;
  stack: VmStack | null; consts: Set<string>; regs: Set<string>; locals: Set<string>; /** 一节节串起来的栈（s = [值, s]）存在哪个变量里 */ lists: Set<string>;
  /** 哪些是字节码里的数（机器后来会换成别的解释器的，写说明时用这个） */
  word: NonNullable<Machine['isWord']>;
  /** 处理代码共用的临时变量：没有哪条指令用到它原来的值 */
  temps: ReadonlySet<string>;
  /** 几乎每条指令都一样存一次的（storeKey） */
  usual: Set<string>;
}
/** 问的是什么。做完以后拿指针和别的比大小（do … while (pc < code.length)）：指令长短不同、跳到别处，指针是多少不同，算同一个问题 */
export const askKey = (r: Res, l: Leaf, c: Ctx): string => { const now = c.probe.now(l.st, c.pc), i = r.op === 'bin' ? r.a.findIndex((x) => x === now || c.m.linear(x)?.base === c.pc) : -1; return i < 0 ? String(r.id) : [r.x, i, ...r.a.map((x, j) => (j === i ? 'pc' : x instanceof Res ? x.id : String(x)))].join('|'); };
/** 存的是哪个变量、什么值 */
export const storeKey = (x: { c: Res; v: V }): string => x.c.id + '|' + (x.v instanceof Res ? x.v.id : x.v instanceof Ref ? '&' + x.v.id : typeof x.v + String(x.v));

export function nameOf(r: Res, m: Machine, st: State): string { return r.op === 'cell' ? r.x : show(m, st, r); }

/** 变量 ± 几：几里有操作数的，按挑好的样本算 */
export function linear(m: Machine, st: State, v: V): { base: Res; off: number } | null {
  const l = m.linear(v);
  if (l) return l;
  if (!(v instanceof Res) || v.op !== 'bin' || (v.x !== '+' && v.x !== '-')) return null;
  const a = linear(m, st, v.a[0]);
  if (a) { const k = m.value(st, v.a[1]); return k && typeof k.v === 'number' ? { base: a.base, off: v.x === '+' ? a.off + k.v : a.off - k.v } : null; }
  if (v.x === '+') { const b = linear(m, st, v.a[1]), k = m.value(st, v.a[0]); return b && k && typeof k.v === 'number' ? { base: b.base, off: b.off + k.v } : null; }
  return null;
}

/** 串起来的栈上的一个值：s[1][0] */
export function onList(x: V, c: Ctx): boolean { if (!c.lists.size || !(x instanceof Res) || x.op !== 'cell') return false; for (const k of c.lists) if (String(x.x).startsWith(k) && /^[.[]/.test(String(x.x).slice(k.length))) return true; return false; }

/** 里面有没有程序自己的值（栈上的、寄存器里的、调用的结果……） */
export function programValue(v: V, s: Seen, c: Ctx): boolean {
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
/** 字节码里的一个数在哪条流的哪一格 */
export function posOf(w: Res, c: Ctx): { arr: V; base: Res; off: number } | null { const e = rawOf(w, c.arrs, c.m); if (!e) return null; const l = c.m.linear(e.a[1]); return l ? { arr: e.a[0], ...l } : null; }

/**
 * 栈的变化。low：动到的最深的一格（0 是原来的栈顶，往深处是 -1、-2）；back：栈退回到一个记下来的位置，弹几个不知道，给出那个位置；
 * sampled：弹几个由操作数定，是按样本数算的；n：操作数代了几（这条路的条件定死的也给，n1 为 0 的那条是 0）
 */
interface Shape { pops: number; pushes: number; pushed: V[]; low: number; peeks: number; back: V; sampled: boolean; n: number | null; st: State }

/** 式子里全由操作数算出来的几段，取最大的：ptr - ((hi << 8) + lo) 里是 (hi << 8) + lo */
function operandsIn(v: V, c: Ctx, out: Res[] = []): Res[] { if (v instanceof Res && v !== c.pc) { if (c.m.words(v)?.size) out.push(v); else for (const x of v.a) operandsIn(x, c, out); } return out; }
/** 给这几段操作数代样本数 n：拼成一个数的那一段正好是 n；和这条路走过的条件矛盾的（n1 为 0 才走这条），从 0 往上找一个 */
function sample(s: Seen, c: Ctx, ws: Res[], n: number): { st: State; n: number } {
  const { m } = c, give = (x: number): State => {
    const b = s.leaf.st.clone();
    for (const w of ws) m.pin(b, w, x);
    return b;
  };
  const agrees = (b: State): boolean => s.leaf.conds.every((k) => { const ks = m.words(k.c); if (!ks?.size) return true; const t0 = new State(); t0.doms = new Map([...ks].flatMap((w) => { const d = b.doms.get(w.id); return d ? [[w.id, d] as [number, typeof d]] : []; })); const v = m.value(t0, k.c); return !v || !!v.v === k.yes; });
  for (const x of [n, 0, 1, 2, 3, 4, 5, 6, 7, 8]) { const b = give(x); if (agrees(b)) return { st: b, n: x }; }
  return { st: give(n), n };
}
/** n：操作数定弹几个的，按几算 */
function shapeOf(s: Seen, c: Ctx, n = 2): Shape {
  const k = c.stack, { m } = c;
  let st = s.leaf.st;
  if (!k) return { pops: 0, pushes: 0, pushed: [], low: 1, peeks: 0, back: undefined, sampled: false, n: null, st };
  const top = c.probe.now(st, k.ptr);
  let now = linear(m, st, top), sampled = false, at: number | null = null;
  if (!now) {
    // 指针减掉一个操作数（s.length -= n）：代一个样本数进去
    const ws = operandsIn(top, c);
    if (ws.length) { const b = sample(s, c, ws, n); now = linear(m, b.st, top); if (now) { st = b.st; at = b.n; sampled = b.n === n; } }
  }
  const lost = !now || now.base !== k.ptr, height = lost ? 0 : now!.off * k.dir;
  const slot = (v: V): number | null => { const l = linear(m, st, v); return l && l.base === k.ptr ? (l.off - k.top) * k.dir : null; };
  const wrote = new Map<number, V>();
  for (const w of s.writes) if (w.arr === k.arr) { const i = slot(w.key); if (i !== null) wrote.set(i, w.v); }
  const read = new Set<number>();
  for (const r of s.all) if (r.op === 'elem' && r.a[0] === k.arr) { const i = slot(r.a[1]); if (i !== null && i <= 0) read.add(i); }
  // 剩下的里面，最浅的没有动过的一格
  let keep = Math.min(height, 0);
  for (const i of wrote.keys()) if (i <= height && i - 1 < keep) keep = i - 1;
  const low = Math.min(keep + 1, ...read, 1);
  if (lost) return { pops: 0, pushes: 0, pushed: [], low, peeks: read.size, back: top, sampled, n: at, st };
  const pushed: V[] = [];
  for (let i = keep + 1; i <= height; i++) pushed.push(wrote.has(i) ? wrote.get(i) : m.emit(st, 'elem', [k.arr, m.shift(st, k.ptr, i * k.dir + k.top)], undefined, null, true));
  return { pops: 0 - keep, pushes: height - keep, pushed, low, peeks: [...read].filter((i) => i <= keep).length, back: undefined, sampled, n: at, st };
}
/** 栈上的一格是第几格（0 是原来的栈顶）；不是按栈指针取的给 null */
function slotOf(r: Res, sh: Shape, c: Ctx): number | null { const k = c.stack; if (!k || r.op !== 'elem' || r.a[0] !== k.arr) return null; const l = linear(c.m, sh.st, r.a[1]); return l && l.base === k.ptr ? (l.off - k.top) * k.dir : null; }

/** 位置里用到了操作数（不只是加减固定的数） */
function usesOperand(v: V, s: Seen, c: Ctx): boolean {
  let hit = false;
  reach(v, c.m, s.leaf.st, new Set(), (r) => { if (hit || !c.word(r)) return; const l = posOf(r, c); if (l && (l.arr !== c.program || l.base !== c.pc || l.off >= c.lo + c.cell || (r.op === 'part' && !c.m.words(c.sel)?.has(r)) || (c.m.words(c.sel)?.has(r) && v !== c.sel))) hit = true; });
  return hit;
}
/** 程序自己的一个值：栈上的、寄存器里的、存在解释器变量里的 */
function ownValue(x: V, s: Seen, c: Ctx): boolean { while (x instanceof Res && x.op === 'num') x = x.a[0]; return x instanceof Res && ((x.op === 'elem' && x.a[0] instanceof Res && !c.arrs.has(x.a[0]) && !c.consts.has(nameOf(x.a[0], c.m, s.leaf.st))) || (x.op === 'cell' && c.locals.has(x.x)) || onList(x, c)); }
/** 调用的是程序给的函数：栈上、寄存器里取出来的，或者从程序的对象上按程序给的名字取的。解码器、回放、词法分析里没有这种 */
function callsValue(r: Res, s: Seen, c: Ctx): boolean { if (r.op !== 'call' && r.op !== 'new') return false; const f = r.a[0]; return ownValue(f, s, c) || (f instanceof Res && f.op === 'get' && !isPrim(f.a[1]) && ownValue(f.a[0], s, c)); }
/** !(a == b) 就是 a != b；比大小的不能反过来写（undefined、NaN） */
const FLIP: Record<string, string> = { '==': '!=', '!=': '==', '===': '!==', '!==': '===' };
/** 两边对调以后的写法 */
const MIRROR: Record<string, string> = { '==': '==', '!=': '!=', '===': '===', '!==': '!==', '<': '>', '>': '<', '<=': '>=', '>=': '<=' };
/** 直接对程序的值（栈上的、寄存器里的、存在变量里的）做的一个运算 */
function calcOf(v: V, s: Seen, c: Ctx): string | null {
  // 压进串起来的栈：看压的那个值
  if (v instanceof Ref && c.lists.size) { const h = c.m.h(s.leaf.st, v); for (const x of h.res || h.len !== undefined ? [] : h.cls === 'arr' ? c.m.itemsOf(h) : h.cls === 'obj' ? [...(h.props?.values() ?? [])] : []) { const r = x instanceof Res ? calcOf(x, s, c) : null; if (r) return r; } }
  if (!(v instanceof Res)) return null;
  const own = (x: V): boolean => ownValue(x, s, c);
  // 反过来写的比较也是比较
  if (v.op === 'un' && v.x === '!' && v.a[0] instanceof Res && v.a[0].op === 'bin' && COMPARE.has(v.a[0].x)) { const r = calcOf(v.a[0], s, c); return r && (FLIP[r] ?? '!' + r); }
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

/** 处理代码里直接写着的（不进里面的函数）：返回、try；thrown：不看条件、一定会执行到的抛出；caught：自己接住了异常 */
function hintsOf(node: t.Node | null): { thrown: t.Node | null; ret: boolean; tried: boolean; caught: boolean } {
  const h = { thrown: null as t.Node | null, ret: false, tried: false, caught: false };
  const go = (n: any, sure: boolean): void => {
    if (!n || typeof n.type !== 'string') return;
    if (t.isThrowStatement(n) && sure) h.thrown ??= n.argument;
    if (t.isReturnStatement(n)) h.ret = true;
    if (t.isTryStatement(n)) { h.tried = true; if (n.handler) h.caught = true; }
    if (t.isFunction(n) && n !== node) { if (t.isBlockStatement(n.body)) for (const x of n.body.body) if (t.isTryStatement(x)) h.tried = true; return; }
    const on = sure && (n === node || t.isBlockStatement(n) || t.isExpressionStatement(n) || t.isSwitchCase(n) || t.isLabeledStatement(n));
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach((x) => go(x, on)); else go(v, on); }
  };
  go(node, true);
  return h;
}
export const isNewError = (n: t.Node | null): boolean => t.isNewExpression(n) && t.isIdentifier(n.callee) && /Error$/.test(n.callee.name);
/** 解释器自己内部的调用（查表、登记闭包）：函数取自解释器的变量，不是程序给的 */
function internalCall(r: Res, c: Ctx): boolean {
  if (r.op !== 'call') return false;
  const f = r.a[0];
  if (!(f instanceof Res)) return false;
  if (f.op === 'builtin') return /^(?:Object\.|Math\.|String|Number|parseInt|Reflect\.)/.test(f.x);
  const from = (x: V): boolean => x instanceof Res && ((x.op === 'cell' && !c.locals.has(x.x)) || (x.op === 'get' && typeof x.a[1] === 'string' && from(x.a[0])));
  return from(f) && !(f.op === 'cell' && c.stack === null);
}
/** 刚造出来的、还没有交给别处的对象，名字算不出来的属性是另外一步写进去的：{[a]: b} */
const isFresh = (r: Res, c: Ctx, st: State): boolean => { const o = r.op === 'set' ? r.a[0] : undefined; return o instanceof Res && o.op === 'table' && o.a[0] instanceof Ref && !c.probe.ses.held.has(o.a[0].id) && !c.m.h(st, o.a[0]).res; };
/** 刚造出来就交给了别处、后面还往里写的对象：给出造它的那一步 */
const madeBy = (r: Res, c: Ctx, st: State): Res | null => { const o = r.op === 'set' ? r.a[0] : undefined, x = o instanceof Res && o.op === 'table' && o.a[0] instanceof Ref && !c.probe.ses.held.has(o.a[0].id) ? c.m.h(st, o.a[0]).res : o; return x instanceof Res && (x.op === 'object' || x.op === 'array') ? x : null; };
/** 一个值里有没有读到解释器的变量 x（y[3] 也算读了 y） */
const readsCell = (v: V, x: Res, m: Machine, st: State): boolean => { let hit = false; reach(v, m, st, new Set(), (r) => { if (r === x || (r.op === 'cell' && under(String(r.x), String(x.x)))) hit = true; }); return hit; };
/** a[3]、a.b 是 a 里面的 */
const under = (x: string, y: string): boolean => x.startsWith(y) && /^[.[]/.test(x.slice(y.length));
const defines = (r: Res): boolean => r.op === 'call' && r.a[0] instanceof Res && r.a[0].op === 'builtin' && /^(?:Object|Reflect)\.define/.test(r.a[0].x);

/** 改了解释器自己的什么：寄存器、变量（var）、栈中间的一格（slot）、别的数组的长度（len） */
interface Store { where: 'reg' | 'var' | 'slot' | 'len'; c: Res; key: V; v: V }
/** 一条路做的事，按先后 */
interface Plan { s: Seen; sh: Shape; calls: Res[]; sets: Res[]; stores: Store[] }

/** full：写说明用的。只有别的指令造的函数才读的变量也要写；谁也不读的临时变量、每条指令都一样存的，不写 */
function planOf(s: Seen, c: Ctx, full = true): Plan {
  const sh = shapeOf(s, c), { m } = c, k = c.stack, stores: Store[] = [];
  const isPtr = (x: Res): boolean => x === c.pc || x === k?.ptr || c.streams.some((y) => y.ptr === x);
  for (const w of s.writes) {
    if (w.arr !== k?.arr) {
      // 压进去又退掉了的
      const at = m.linear(w.key), len = at && at.base.x === w.arr.x + '.length' ? m.linear(c.probe.now(s.leaf.st, at.base)) : null;
      if (!(len && len.base === at!.base && at!.off >= len.off)) stores.push({ where: 'reg', c: w.arr, key: w.key, v: w.v });
      continue;
    }
    // 栈里按别的位置写的一格（栈帧里的局部变量 s[fp + n]）：不在弹掉、压入里面
    const l = linear(m, sh.st, w.key);
    if (!l || l.base !== k.ptr) stores.push({ where: 'slot', c: w.arr, key: w.key, v: w.v });
  }
  for (const x of [...s.changed, ...(full ? [...s.dropped.filter((x) => c.probe.heard(x.c, s.leaf.node)), ...c.probe.unread(s.leaf.st, s.leaf.node)] : [])]) {
    const name = String(x.c.x);
    // 整个栈换成另一个数组、操作数那条流换到别处去读：也要写。指针往前走几格的不写
    const moved = full && (x.c === k?.arr || (x.c !== c.pc && x.c !== k?.ptr && m.linear(x.v)?.base !== x.c));
    if (!moved && (isPtr(x.c) || (k && (x.c === k.arr || name === k.arr.x + '.length')))) continue;
    if (full && (c.usual.has(storeKey(x)) || (c.temps.has(name) && !c.probe.heard(x.c, s.leaf.node)))) continue;
    if (name.endsWith('.length')) {
      // 压进别的数组的那几格已经写了，长度加几不用再写；少了的、改成别的要写
      const l = m.linear(x.v), arr = name.slice(0, -7), more = l && l.base === x.c ? l.off : null;
      if (more === null || more < 0 || more > s.writes.filter((w) => w.arr.x === arr).length) stores.push({ where: 'len', c: x.c, key: undefined, v: x.v });
      continue;
    }
    stores.push({ where: 'var', c: x.c, key: undefined, v: x.v });
  }
  // 只有这种变量用到的栈上的值，也要有名字
  if (full) for (const x of stores) reach(x.v, m, sh.st, new Set(), (r) => { const i = slotOf(r, sh, c); if (i !== null && i <= 0) sh.low = Math.min(sh.low, i); });
  if (sh.back !== undefined && k && !(sh.back instanceof Res && sh.back === k.ptr)) stores.push({ where: 'len', c: k.ptr, key: undefined, v: sh.back });
  return { s, sh, calls: s.ops.filter((r) => r.op === 'call' && !internalCall(r, c)), sets: s.ops.filter((r) => r.op === 'set' || r.op === 'setglob'), stores };
}

// ── 写成一句话 ──

/** 几种情况写在一起，最长这么多字：再长就只写一种，写明还有几种 */
const MAX_TEXT = 170;
const PREC: Record<string, number> = { '**': 13, '*': 12, '/': 12, '%': 12, '+': 11, '-': 11, '<<': 10, '>>': 10, '>>>': 10, '<': 9, '<=': 9, '>': 9, '>=': 9, 'in': 9, 'instanceof': 9, '==': 8, '!=': 8, '===': 8, '!==': 8, '&': 7, '^': 6, '|': 5 };
const NAME = /^[A-Za-z_$][\w$]*$/;
/** 花括号里的名字 */
const keyText = (k: string): string => (NAME.test(k) || /^\d+$/.test(k) ? k : JSON.stringify(k));
/** 括号外面有空格的（a + b），接在别的运算里要加括号 */
const tight = (x: string): string => { let d = 0; for (const ch of x) { if ('([{'.includes(ch)) d++; else if (')]}'.includes(ch)) d--; else if (ch === ' ' && !d) return '(' + x + ')'; } return x; };
/** 正负号、!，后面又是同一个符号的加括号：+(+a) 不是 ++a */
const sign = (op: string, x: string): string => op + (x[0] === op[0] && op !== '!' && op !== '~' ? '(' + x + ')' : x);
const strip = (v: V): V => (v instanceof Res && v.op === 'num' ? v.a[0] : v);

/** 一个条件：not 是反过来的写法；bool：一定是真假；word：全由操作数算出来的 */
interface Cond { t: string; not: string; bool: boolean; word: boolean; /** 里面读的属性，最早是第几步读的 */ at?: number; /** 里面用到的东西后面又改了：不能并进后面的式子里 */ moved?: boolean }
/** 一处改动：k 是改的哪里（两条路改的是同一处，才能并成 x ? a : b），v 是写进去的值，at 是第几步做的（最后才写的变量不给） */
interface Part { k: string; head: string; v: string | null; at?: number }
/** 一条路的结果。to：跳到哪，null 是接着往下；value：返回、抛出的值；late：最后才说的（前面都说完了才退掉的记录）；n：并了几种在里面 */
interface Way { end: Leaf['end']; to: string | null; pops: number; pushed: string[]; copies: boolean; parts: Part[]; late: string[]; value: string | null; n: number }
type Tree = { w: Way } | { c: Cond; y: Tree; n: Tree };

/** 说明和弹压的写法。popsAs、pushesAs：不是一个固定的数时写成什么；reads：读了几个操作数（几格拼成的算一个） */
export interface RowText { text: string; popsAs: string | null; pushesAs: string | null; reads: number }

const cat = (p: Part): string => (p.v === null ? p.head : p.head + ' = ' + p.v);
const sameWay = (x: Way, y: Way): boolean => x.end === y.end && x.to === y.to && x.pops === y.pops && x.value === y.value && x.pushed.join('\n') === y.pushed.join('\n') && x.late.join() === y.late.join() && x.parts.map(cat).join('\n') === y.parts.map(cat).join('\n');

/** 汉字接在字母、括号后面，空一格 */
const after = (x: string, y: string): string => x + (/[\u4e00-\u9fff]$/.test(x) ? '' : ' ') + y;
const at = (x: string): string => after(x, '时');
/** 条件成立、不成立时怎么说 */
const when = (c: Cond, yes: boolean): string => (c.bool ? (yes ? c.t : c.not) : after(c.t, c.word ? (yes ? '不为 0' : '为 0') : yes ? '为真' : '为假'));
const both = (op: '||' | '&&', x: Cond, y: Cond): Cond => {
  const nil = op === '||' ? /^(.+) === (null|undefined) \|\| \1 === (null|undefined)$/.exec(x.t + ' || ' + y.t) : null;
  if (nil && nil[2] !== nil[3]) return { t: nil[1] + ' == null', not: nil[1] + ' != null', bool: true, word: false, at: x.at, moved: x.moved };
  const side = (c: Cond): string => (/ (?:\?|\|\||&&) /.test(c.t) && !c.t.includes(' ' + op + ' ') ? '(' + c.t + ')' : c.t), a = side(x) + ' ' + op + ' ' + side(y);
  return { t: a, not: '!(' + a + ')', bool: x.bool && y.bool, word: x.word && y.word, at: Math.min(x.at ?? 1e9, y.at ?? 1e9), moved: x.moved || y.moved };
};
const negate = (c: Cond): Cond => ({ ...c, t: c.not, not: c.t, bool: true });
/** 接在 || 、&& 旁边要不要括号 */
const side = (x: string): string => { let d = 0; for (let i = 0; i < x.length; i++) { const ch = x[i]; if ('([{'.includes(ch)) d++; else if (')]}'.includes(ch)) d--; else if (!d && / (?:\?|\|\||&&|\?\?) /y.test(x.slice(i, i + 4))) return '(' + x + ')'; } return x; };
/** c ? x : y，能写短的写短 */
function either(c: Cond, x: string, y: string): string {
  if (x === y) return x;
  if (x === c.t || (x === 'true' && c.bool)) return y === 'false' && c.bool ? c.t : side(c.t) + ' || ' + side(y);
  if (y === c.t || (y === 'false' && c.bool)) return x === 'true' && c.bool ? c.t : side(c.t) + ' && ' + side(x);
  if (x === 'true' && y === 'false') return c.bool ? c.t : '!!' + tight(c.t);
  if (x === 'false' && y === 'true') return c.bool ? c.not : '!' + tight(c.t);
  const nil = / == null$/.test(c.t) ? c.t.slice(0, -8) : null;
  if (nil !== null && y === nil) return tight(nil) + ' ?? ' + tight(x);
  return (/ \? /.test(c.t) ? '(' + c.t + ')' : c.t) + ' ? ' + (/ \? /.test(x) ? '(' + x + ')' : x) + ' : ' + y;
}
/** 两条路只有一处不一样：并成一条 */
function mergeWays(c: Cond, x: Way, y: Way): Way | null {
  if (c.moved || x.end !== y.end || x.pops !== y.pops || x.late.join() !== y.late.join() || x.n + y.n > 3 || x.pushed.length !== y.pushed.length || x.parts.length !== y.parts.length || (x.to === null) !== (y.to === null) || (x.value === null) !== (y.value === null)) return null;
  if (x.parts.some((p, i) => p.k !== y.parts[i].k || (p.v === null) !== (y.parts[i].v === null) || (p.v === null && p.head !== y.parts[i].head))) return null;
  let diff = 0;
  const one = (a: string, b: string): string => { if (a !== b) diff++; return either(c, a, b); };
  const r: Way = { ...x, n: x.n + y.n, copies: x.copies && y.copies, to: x.to === null ? null : one(x.to, y.to!), value: x.value === null ? null : one(x.value, y.value!), pushed: x.pushed.map((a, i) => one(a, y.pushed[i])), parts: x.parts.map((p, i) => (p.v === null ? p : { ...p, v: one(p.v, y.parts[i].v!) })) };
  return diff === 1 ? r : null;
}
const sameTree = (x: Tree, y: Tree): boolean => ('w' in x ? 'w' in y && sameWay(x.w, y.w) : !('w' in y) && x.c.t === y.c.t && sameTree(x.y, y.y) && sameTree(x.n, y.n));
/** 一样的并成一条，条件连起来写：a === null || a === undefined */
function prune(x: Tree): Tree {
  if ('w' in x) return x;
  const y = prune(x.y), n = prune(x.n), { c } = x;
  if (sameTree(y, n)) return y;
  if ('w' in y && 'w' in n) { const m = mergeWays(c, y.w, n.w); return m ? { w: m } : { c, y, n }; }
  if ('w' in y && !('w' in n)) {
    if ('w' in n.y && sameWay(n.y.w, y.w)) return prune({ c: both('||', c, n.c), y, n: n.n });
    if ('w' in n.n && sameWay(n.n.w, y.w)) return prune({ c: both('||', c, negate(n.c)), y, n: n.y });
  }
  if ('w' in n && !('w' in y)) {
    if ('w' in y.n && sameWay(y.n.w, n.w)) return prune({ c: both('&&', c, y.c), y: y.y, n });
    if ('w' in y.y && sameWay(y.y.w, n.w)) return prune({ c: both('&&', c, negate(y.c)), y: y.n, n });
  }
  return { c, y, n };
}
const leavesOf = (x: Tree): Way[] => ('w' in x ? [x.w] : [...leavesOf(x.y), ...leavesOf(x.n)]);
const condsOf = (x: Tree): Cond[] => ('w' in x ? [] : [x.c, ...condsOf(x.y), ...condsOf(x.n)]);

/** 操作数：k 是哪一个，at 是先后 */
interface Unit { k: string; at: number }

/**
 * 一条指令的说明。main：挑出来代表这条指令的那条路；paths：要写的路；open：有走不完的路；thrown：这条指令就是抛出，给出抛到外面去的那条路（都接住了的是代表的那条）；leaps：这条路跳走了
 */
function describe(main: Seen, paths: Seen[], open: boolean, enters: boolean, thrown: Seen | null, leaps: (x: Seen) => boolean, c: Ctx): RowText {
  const { m } = c, notes: string[] = [], q = (name: string): string => quoted(name, !c.stack);

  // ── 循环：转几圈做的事都一样的不用管；不一样的按转 1 圈写 ──
  const turns = (x: Seen): number[] => { const now = new Map<unknown, number>(), most = new Map<unknown, number>(); for (const k of x.leaf.conds) if (k.loop) { const n = k.yes ? (now.get(k.loop) ?? 0) + 1 : 0; now.set(k.loop, n); most.set(k.loop, Math.max(n, most.get(k.loop) ?? 0)); } return [...most.values()]; };
  let list = thrown ? [thrown] : paths;
  const looped = list.some((x) => x.leaf.conds.some((k) => k.loop));

  // ── 读出来先解一下的操作数：还是写成 n1，后面写明是怎么解的 ──
  // 有符号的：w << 16 >> 16，或者 w > 32767 时减 65536；和一个数、和位置异或过的
  let sext = true;
  /** 问过正负的操作数：编号 | 减掉的数 */
  const folds = new Set<string>(), signs = new Map<string, string>();
  /** 问操作数是不是负数的条件。yes：成立时是负数 */
  const signCond = (k: Res): { w: Res; size: number; yes: boolean } | null => {
    if (k.op !== 'bin') return null;
    const swap = typeof k.a[0] === 'number', w = k.a[swap ? 1 : 0], n = k.a[swap ? 0 : 1], op = swap ? MIRROR[k.x] ?? k.x : k.x;
    if (!(w instanceof Res) || typeof n !== 'number' || !m.words(w)?.size || !unitOf(w)) return null;
    for (const half of [128, 32768]) { if ((op === '>' && n === half - 1) || ((op === '>=' || op === '&') && n === half)) return { w, size: 2 * half, yes: true }; if ((op === '<' && n === half) || (op === '<=' && n === half - 1)) return { w, size: 2 * half, yes: false }; }
    return null;
  };
  /** 一整段是把操作数解成真正的数：里面的操作数、怎么解的 */
  const decoded = (r: Res): { w: Res; how: string } | null => {
    if (!sext || (r.op !== 'bin' && r.op !== 'lin')) return null;
    if (r.x === '^' && (c.word(r) || m.masked(r)[0] === r)) {
      const i = r.a.findIndex((y) => y instanceof Res && !!m.words(y)?.size), w = r.a[i];
      if (!(w instanceof Res)) return null;
      const under1 = decoded(w);
      return { w, how: (under1 ? under1.how + '，再' : '是') + '和 ' + plainTxt(r.a[1 - i]) + ' 异或以后的数' };
    }
    const [x, y] = r.a;
    if (r.x === '>>' && typeof y === 'number' && y > 0 && y < 32 && x instanceof Res && x.op === 'bin' && x.x === '<<' && x.a[1] === y && x.a[0] instanceof Res) return asSigned(x.a[0], 32 - y);
    const [w, k] = r.op === 'lin' ? [x, r.x] : typeof y === 'number' ? [x, r.x === '-' ? -y : r.x === '+' || r.x === '|' ? y : 0] : typeof x === 'number' && (r.x === '+' || r.x === '|') ? [y, x] : [x, 0];
    return w instanceof Res && k < 0 && folds.has(w.id + '|' + -k) ? asSigned(w, Math.log2(-k)) : null;
  };
  /** 几格拼成的，每一格都先和同一个数异或过 */
  const each = (r: Res): { w: Res; how: string } | null => { const ws = [...(m.words(r) ?? [])], hows = new Set(ws.map((w) => decoded(w)?.how ?? '')); return ws.length > 1 && hows.size === 1 && !hows.has('') ? { w: r, how: '的每一格都' + [...hows][0] } : null; };
  const asSigned = (w: Res, bits: number): { w: Res; how: string } => { const in1 = decoded(w) ?? each(w); return { w, how: (in1 ? in1.how + '，' : '') + '是 ' + bits + ' 位有符号数' }; };
  /** 只由指针和写死的数算出来的 */
  const plainTxt = (v: V, prec = 0): string => { if (!(v instanceof Res)) return String(v); if (v === c.pc) return 'pc'; const y = v.op === 'lin' ? plainTxt(v.a[0], 11) + (v.x < 0 ? ' - ' + -v.x : ' + ' + v.x) : v.op === 'bin' ? plainTxt(v.a[0], PREC[v.x] ?? 1) + ' ' + v.x + ' ' + plainTxt(v.a[1], (PREC[v.x] ?? 1) + 1) : '…', p = v.op === 'lin' ? 11 : v.op === 'bin' ? PREC[v.x] ?? 1 : 20; return p < prec ? '(' + y + ')' : y; };

  // ── 操作数叫 n1、n2：按在字节码里的先后 ──
  const nums = new Map<number, Unit | null>();
  const partOf = (r: Res): V | undefined => (r.op === 'part' ? r.a[1] : r.op === 'bin' ? partOf((r.a[0] instanceof Res && (r.a[0].op === 'part' || r.a[0].op === 'elem') ? r.a[0] : r.a[1]) as Res) : undefined);
  const single = (r: Res): Unit | null => {
    const l = posOf(r, c);
    if (!l) return null;
    const p = partOf(r);
    if (p !== undefined) return m.words(c.sel)?.has(r) ? null : { k: 'i' + String(p), at: typeof p === 'number' ? p : 1000 + [...String(p)].reduce((a, x) => a * 31 + x.charCodeAt(0), 7) % 1e5 };
    if (l.arr === c.program && l.base === c.pc) return l.off >= c.lo + c.cell ? { k: 'p' + l.off, at: l.off } : null;
    const i = c.streams.findIndex((x) => x.arr === l.arr && x.ptr === l.base);
    return { k: i + 's' + l.off, at: 1e6 * (i + 1) + l.off };
  };
  const usesPc = (v: V, depth = 0): boolean => v instanceof Res && depth < 40 && !c.word(v) && (v === c.pc || v.a.some((x) => usesPc(x, depth + 1)));
  const given = (r: Res, ws: Res[], xs: Prim[]): unknown => { const s = new State(); s.doms = new Map(ws.map((w, i) => [w.id, { lo: -Infinity, hi: Infinity, not: null, is: { v: xs[i] } }])); return m.value(s, r)?.v; };
  /** 几格只是拼成一个数：高位在前、低位在前，或者几个十六进制字符。做过别的运算的（减 32768、比大小）不是 */
  const packed = (r: Res, ws: Res[]): boolean => {
    const k = ws.length, unit = ws.map((_, i) => given(r, ws, ws.map((_x, j) => (i === j ? 1 : 0)))) as number[];
    if (given(r, ws, ws.map(() => 0)) === 0 && unit.every((x) => typeof x === 'number')) {
      const big = unit[k - 1] === 1, base = big ? unit[k - 2] : unit[1];
      if ((big || unit[0] === 1) && base > 1 && unit.every((x, i) => x === base ** (big ? k - 1 - i : i))) {
        const tries = [[7, 200, 3, 90], [255, 0, 255, 1], [18, 52, 86, 120], [1, 254, 99, 17], [127, 129, 0, 255]].map((x) => ws.map((_, i) => x[i % 4] % base));
        if (tries.every((x) => { const sum = x.reduce((a, y, i) => a + y * unit[i], 0), got = given(r, ws, x); return got === sum || got === (sum | 0); })) return true;
      }
    }
    return ['1a', 'f0', '07', 'c9'].every((x) => { const cs = ws.map((_, i) => x[i % 2]); return given(r, ws, cs) === parseInt(cs.join(''), 16); });
  };
  /** 和操作码打包在同一格里的一段：(w >> 6) & 63。给出从第几位开始 */
  const field = (r: Res, w: Res): number | null => {
    const at = (x: number): unknown => given(r, [w], [x]);
    let from = -1, mask = 0;
    for (let b = 0; b < 31; b++) { const x = at(2 ** b); if (typeof x !== 'number') return null; if (x && from < 0) { if (x !== 1) return null; from = b; } if (x) { if (x !== 2 ** (b - from)) return null; mask += x; } else if (from >= 0) break; }
    return from > 0 && [0x12345678, 0x0fedcba9, 0x55aa33cc, 77777].every((x) => at(x) === Math.floor(x / 2 ** from) % (mask + 1)) ? from : null;
  };
  const unitOf = (r: Res): Unit | null => {
    let u = nums.get(r.id);
    if (u !== undefined) return u;
    u = null;
    const inner = decoded(r);
    if (inner) u = unitOf(inner.w);
    else if (c.word(r)) u = r.op === 'bin' && !sext ? null : single(r);
    else {
      const ws = m.words(r), at = ws?.size && !usesPc(r) ? [...ws].map((x) => ({ x, p: posOf(x, c) })) : [];
      if (at.length && at.every((x) => x.p && x.p.arr === at[0].p!.arr && x.p.base === at[0].p!.base)) {
        at.sort((x, y) => x.p!.off - y.p!.off);
        const from = at[0].p!.off, own = at[0].p!.arr === c.program && at[0].p!.base === c.pc;
        if (at.length === 1) { const f = own && from < c.lo + c.cell ? field(r, at[0].x) : null; if (f !== null) u = { k: 'f' + f, at: c.lo + f / 64 }; } else if (!(own && from < c.lo + c.cell) && at.every((x, i) => x.p!.off === from + i && x.x.op !== 'part') && packed(r, at.map((x) => x.x))) { const s = single(at[0].x)!; u = { k: s.k + '+' + at.length, at: s.at }; }
      }
    }
    nums.set(r.id, u);
    return u;
  };
  const units = new Map<string, number>();
  let order: string[] = [];
  const opnd = (r: Res): string => { const u = unitOf(r); return u ? 'n' + (order.indexOf(u.k) + 1) : '操作码'; };
  let extra = new Map<number, Res[]>();
  /** 先把要写的值都过一遍，认出用到了哪几个操作数 */
  const count = (v: V, st: State, vis: Set<V>, how: { plain: Set<string>; signed: Set<string> }): void => {
    if (isPrim(v) || vis.has(v)) return;
    vis.add(v);
    if (v instanceof Ref) { for (const x of kids(v, st)) count(x, st, vis, how); for (const r of extra.get(v.id) ?? []) { count(r.a[1], st, vis, how); count(r.a[2], st, vis, how); } return; }
    const u = unitOf(v);
    if (u) { const g = decoded(v) ?? each(v); units.set(u.k, u.at); if (g) { if (signs.has(u.k) && signs.get(u.k) !== g.how) how.plain.add(u.k); signs.set(u.k, g.how); how.signed.add(u.k); } else how.plain.add(u.k); return; }
    if (!c.word(v) || v.op === 'bin') for (const x of v.a) count(x, st, vis, how);
  };

  /** 这条路上代了样本数的操作数 */
  const picked = (x: Seen): Res[] => [...new Set([...x.leaf.st.doms.values()].flatMap((d) => (d.pin ? [d.pin] : [])))];

  /** 造出来的函数上记着的东西；里面又是函数、对象的不细写（给 undefined） */
  const notesOf = (h: H, st: State): [string, V][] => { const own = h.cls === 'fn' ? [...(h.props ?? [])].filter(([k]) => !['prototype', 'name', 'length'].includes(k)) : []; return own.length < 7 ? own.map(([k, y]) => [k, y instanceof Ref && ['fn', 'obj'].includes(m.h(st, y).cls) ? undefined : y]) : []; };

  /** 一个值里面直接装着的：数组的各项、对象的各个属性、函数上记着的；已经交给别处的，看造它的那一步 */
  const kids = (v: V, st: State): V[] => {
    if (v instanceof Res) return v.a;
    if (!(v instanceof Ref)) return [];
    const h = m.h(st, v);
    return h.res ? [h.res] : h.cls === 'arr' ? (h.len === undefined && h.list && m.lengthOf(h) < 200 ? m.itemsOf(h) : []) : h.cls === 'obj' ? [...(h.props?.values() ?? [])] : notesOf(h, st).map(([, y]) => y);
  };

  // ── 各条路做了什么 ──
  const plans = new Map<Seen, Plan>();
  const plan = (x: Seen): Plan => { let p = plans.get(x); if (!p) plans.set(x, p = planOf(x, c)); return p; };
  /** 栈上的格子按从深到浅叫 a、b、c：几条路一起看，同一格名字一样 */
  let low = 1;
  const letter = (i: number): string => String.fromCharCode(97 + Math.min(25, i - low));
  const told = (x: Seen): { v: V; at: number }[] => {
    const p = plan(x), at = new Map(x.ops.map((r, i) => [r, i]));
    return [...x.ops.filter((r) => acts(r) && !isPure(r) && !isFresh(r, c, p.sh.st)).map((r) => ({ v: r as V, at: at.get(r)! })), ...p.stores.flatMap((s) => [{ v: s.key, at: 1e9 }, { v: s.v, at: 1e9 }]), ...(x.leaf.end === 'loop' ? p.sh.pushed.map((v) => ({ v, at: 1e9 })) : []), { v: x.leaf.v, at: 1e9 }, ...picked(x).map((v) => ({ v, at: 1e9 })), ...(p.sh.sampled ? [{ v: c.probe.now(x.leaf.st, c.stack!.ptr), at: 1e9 }] : []), ...(x.leaf.end === 'loop' ? [{ v: c.probe.now(x.leaf.st, c.pc), at: 1e9 }] : [])];
  };
  /** 一个调用的结果用了两次、隔着别的事才用：单独起个名字，免得看成调用了两次、先后也不对 */
  const named = new Map<number, string>();

  /** 这条路上的写法 */
  const penOf = (x: Seen) => {
    const p = plan(x), { st } = p.sh, at = new Map(x.ops.map((r, i) => [r, i]));
    let left = 260;
    /** 后来写进新建对象里的、名字算不出来的属性：{[a]: b} */
    const added = new Map<number, Res[]>();
    /** 写成 v++、++v 的那一处 */
    const bumped = new Map<Res, string>();
    /** 前面的句子已经改掉的解释器变量 */
    const gone = new Set<string>();
    const mark = (y: string): string => { const z = y.replace(/[\u0001-\u0003]/g, ''); return [...gone].some((g) => z === g || under(z, g)) ? '(' + y + ' 原来的值)' : y; };
    const place = (o: V, k: V): string => go(o, 20, false) + (typeof k === 'string' && NAME.test(k) ? '.' + k : '[' + go(k, 0, false) + ']');
    const txt = (v: V, prec = 0): string => { left = 260; return go(v, prec, false); };
    const args = (a: V[]): string => a.map((y) => go(y, 0, false)).join(', ');
    const call = (r: Res): string => {
      if (r.op === 'new') return 'new ' + go(r.a[0], 19, false) + '(' + args(r.a.slice(1)) + ')';
      // 写着 [].concat(x) 的
      if (r.a[0] instanceof Res && r.a[0].op === 'builtin' && r.a[1] !== undefined && /\.prototype\.\w+$/.test(r.a[0].x)) return go(r.a[1], 20, false) + '.' + r.a[0].x.split('.').pop() + '(' + args(r.a.slice(2)) + ')';
      const f = r.op === 'vmcall' ? q(r.x || '解释器') : go(r.a[0], 20, false), a = r.op === 'vmcall' ? r.a.slice(1) : r.a.slice(2), self = r.op === 'vmcall' ? undefined : r.a[1];
      // 取出来的方法、接收者就是那个对象
      if (r.a[0] instanceof Res && ((r.a[0].op === 'get' && r.a[0].a[0] === self) || (r.a[0].op === 'cell' && self instanceof Res && self.op === 'cell' && under(r.a[0].x, self.x)))) return f + '(' + args(a) + ')';
      if (self === undefined || (r.a[0] instanceof Res && r.a[0].op === 'builtin')) return f + '(' + args(a) + ')';
      return f + '.call(' + args([self, ...a]) + ')';
    };
    /** 正在写的对象、数组、函数：里面又装着自己的，不再往下写 */
    const busy = new Set<number>();
    const ref = (v: Ref, h: H): string => {
      if (h.cls === 'arr' && h.len === undefined && !c.probe.ses.held.has(v.id)) { const n = m.lengthOf(h); return n > 8 ? '[… ' + n + ' 项]' : '[' + m.itemsOf(h).map((y) => go(y, 0, false)).join(', ') + ']'; }
      if (h.re) return String(h.re);
      if (h.cls === 'obj') return h.kind ? 'new ' + h.kind + '(…)' : '{' + [...[...(h.props ?? [])].map(([k, y]) => keyText(k) + ': ' + go(y, 0, false)), ...(added.get(v.id) ?? []).map((r) => '[' + go(r.a[1], 0, false) + ']: ' + go(r.a[2], 0, false))].join(', ') + '}';
      const held = c.probe.ses.held.get(v.id);
      if (held && (h.cls === 'fn' || h.cls === 'arr')) return q(held);
      // 压进去的函数上记着的东西（从字节码的哪里开始、外层作用域是哪个）
      const own = notesOf(h, st);
      if (own.length) return 'function {' + own.map(([k, y]) => keyText(k) + ': ' + (y === undefined ? '…' : go(y, 0, false))).join(', ') + '}';
      // 解释器外面就有的函数：写名字
      const outer = h.cls === 'fn' ? m.base.get(v.id)?.code?.name : undefined;
      if (outer) return q(outer);
      return h.cls === 'fn' ? 'function' : h.cls === 'nat' ? h.nat : h.cls === 'glob' ? 'globalThis' : '…';
    };
    /** number：接在只收数字的运算里，+a 的加号可以省 */
    const go = (v: V, prec: number, number: boolean): string => {
      if (--left < 0) return '…';
      if (isPrim(v)) return typeof v === 'string' ? JSON.stringify(v) : Object.is(v, -0) ? '-0' : String(v);
      if (v instanceof Ref) {
        const h: H = m.h(st, v);
        if (h.res) return go(h.res, prec, number);
        if (h.isArgs) return 'arguments';
        if (busy.has(v.id)) return h.cls === 'fn' ? 'function' : '…';
        busy.add(v.id);
        try { return ref(v, h); } finally { busy.delete(v.id); }
      }
      const r = v, par = (p: number, y: string): string => (prec > p ? '(' + y + ')' : y);
      if (named.has(r.id)) return named.get(r.id)!;
      if (unitOf(r) || (c.word(r) && !(r.op === 'bin' && !sext && r.a.some((y) => y instanceof Res && unitOf(y))))) return opnd(r);
      const b = bumped.get(r) ?? (r.op === 'num' && r.a[0] instanceof Res ? bumped.get(r.a[0]) : undefined);
      if (b) return b;
      switch (r.op) {
        case 'cell': return r === c.pc ? 'pc' : r.x === 'this' || r.x === 'arguments' ? r.x : mark(q(r.x));
        case 'lin': return par(11, go(r.a[0], 11, false) + (r.x < 0 ? ' - ' + -r.x : ' + ' + r.x));
        case 'elem': {
          if (c.arrs.has(r.a[0])) return '字节码[' + go(r.a[1], 0, false) + ']';
          const i = slotOf(r, p.sh, c);
          if (i !== null) return i <= 0 && i >= low ? letter(i) : '栈[' + i + ']';
          // 字符串里的一格：取的是字符编码，还是字符
          return mark(go(r.a[0], 20, false) + (r.x ? '.' + r.x + '(' + go(r.a[1], 0, false) + ')' : '[' + go(r.a[1], 0, false) + ']'));
        }
        case 'table': { const k = c.probe.ses.tableName(r); return k ? q(k) : r.a[0] instanceof Ref ? go(r.a[0], prec, false) : '常量表'; }
        case 'bin': {
          const o = plainOp(r, (y) => !!unitOf(y));
          if (o && (o.exact || o.size > 2 || m.words(r)?.size)) {
            if (!o.exact && !m.words(r)?.size) loose = true;
            if (o.op.startsWith('un')) return par(14, sign(o.op.slice(2), go(o.args[0], 14, o.op !== 'un!')));
            const pr = PREC[o.op]; return par(pr, go(o.args[0], pr, NUMERIC.has(o.op)) + ' ' + o.op + ' ' + go(o.args[1], pr + 1, NUMERIC.has(o.op)));
          }
          // 操作数都是整数：| 0、<< 0、(9 * n - 0) / 9 没有作用
          const ws = m.words(r);
          if (ws?.size) {
            const z = r.a[1] === 0 ? r.a[0] : r.a[0] === 0 && '|+'.includes(r.x) ? r.a[1] : null;
            if (['|', '<<', '>>', '+'].includes(r.x) && z instanceof Res && !(z.op === 'bin' && COMPARE.has(z.x)) && !(z.op === 'un' && z.x === '!')) return go(z, prec, number);
            const one = ws.size === 1 && !ws.has(r) && !usesPc(r) ? [...ws][0] : null;
            if (one && [0, 1, 2, 3, 7, 100, 255, 256, 1023, 65535, 1 << 20].every((y) => given(r, [one], [y]) === y)) return go(one, prec, number);
          }
          // 写死的值放后面：undefined === a 写成 a === undefined
          const pr = PREC[r.x] ?? 1, num = NUMERIC.has(r.x), turn = isPrim(r.a[0]) && !isPrim(r.a[1]) ? MIRROR[r.x] : undefined, [x, y] = turn ? [r.a[1], r.a[0]] : r.a;
          return par(pr, go(x, pr, num) + ' ' + (turn ?? r.x) + ' ' + go(y, pr + 1, num));
        }
        case 'in': return par(9, go(r.a[0], 9, false) + ' in ' + go(r.a[1], 10, false));
        case 'un': {
          const y = r.a[0];
          if (r.x === '!' && y instanceof Res && y.op === 'bin' && FLIP[y.x]) { const [p1, p2] = isPrim(y.a[0]) && !isPrim(y.a[1]) ? [y.a[1], y.a[0]] : y.a; return par(8, go(p1, 8, false) + ' ' + FLIP[y.x] + ' ' + go(p2, 9, false)); }
          const o = plainOp(r);
          if (o && (o.exact || o.size > 2)) { if (!o.exact) loose = true; if (o.op.startsWith('un')) return par(14, sign(o.op.slice(2), go(o.args[0], 14, o.op !== 'un!'))); const pr = PREC[o.op]; return par(pr, go(o.args[0], pr, NUMERIC.has(o.op)) + ' ' + o.op + ' ' + go(o.args[1], pr + 1, NUMERIC.has(o.op))); }
          return par(14, sign(r.x + (r.x.length > 1 ? ' ' : ''), go(y, 14, r.x === '-' || r.x === '~' || r.x === '+')));
        }
        case 'num': return number || (r.a[0] instanceof Res && r.a[0].num) ? go(r.a[0], prec, number) : par(14, sign('+', go(r.a[0], 14, true)));
        case 'get': { const y = go(r.a[0], 20, false) + (typeof r.a[1] === 'string' && NAME.test(r.a[1]) ? '.' + r.a[1] : '[' + go(r.a[1], 0, false) + ']'); return y; }
        case 'call': case 'vmcall': return call(r);
        case 'new': return par(18, call(r));
        case 'array': return '[' + args(r.a) + ']';
        case 'object': return '{' + r.x.keys.map((k: string, i: number) => keyText(k) + ': ' + go(r.a[i], 0, false)).join(', ') + '}';
        case 'closure': return 'function';
        case 'builtin': case 'glob': return r.x;
        case 'globalThis': case 'arguments': return r.op;
        case 'typeofglob': return 'typeof ' + r.x;
        case 'spread': return '...' + go(r.a[0], 0, false);
        case 'keysin': return go(r.a[0], 20, false) + ' 的所有键';
        case 'lookup': return '是不是虚拟机里的函数(' + go(r.a[0], 0, false) + ')';
        case 'delete': return 'delete ' + go(r.a[0], 20, false) + '[' + go(r.a[1], 0, false) + ']';
        case 'regex': return String(r.x);
        default: return r.op + '(' + args(r.a) + ')';
      }
    };
    /** 给数字相加的写成 pc + 3 + n1：常数合在一起 */
    const sum = (v: V): string => {
      let k = 0, ok = true;
      const plus: string[] = [], minus: string[] = [];
      const add = (y: V, sign: number): void => {
        if (typeof y === 'number') { k += sign * y; return; }
        if (!(y instanceof Res)) { ok = false; return; }
        if (!c.word(y) && !unitOf(y)) { if (y.op === 'lin') { k += sign * y.x; add(y.a[0], sign); return; } if (y.op === 'bin' && (y.x === '+' || y.x === '-')) { add(y.a[0], sign); add(y.a[1], y.x === '+' ? sign : -sign); return; } if (y !== c.pc && !m.words(y)?.size && !y.num) { ok = false; return; } }
        (sign > 0 ? plus : minus).push(go(y, 11, true));
      };
      left = 260;
      add(v, 1);
      if (!ok || !plus.length || (plus.length === 1 && !k && !minus.length)) return txt(v);
      const first = plus.includes('pc') ? ['pc', ...(k > 0 ? [String(k)] : []), ...plus.filter((y) => y !== 'pc')] : [...plus, ...(k > 0 ? [String(k)] : [])];
      return first.join(' + ') + (k < 0 ? ' - ' + -k : '') + minus.map((y) => ' - ' + y).join('');
    };
    return { p, at, txt, call: (r: Res): string => { left = 260; return call(r); }, place: (r: Res): string => { left = 260; return place(r.a[0], r.a[1]); }, sum, added, gone, bumped };
  };
  /** 有式子只在两边都是数字时才等于写出来的样子 */
  let loose = false;
  type Pen = ReturnType<typeof penOf>;
  const pens = new Map<Seen, Pen>();
  const pen = (x: Seen): Pen => { let y = pens.get(x); if (!y) pens.set(x, y = penOf(x)); return y; };

  const quiet = (r: Res): boolean => r.op === 'call' && ((internalCall(r, c) && !defines(r)) || isPure(r));
  /** 新建的对象上，名字算不出来的属性（写进花括号里的）：对象 -> 那几步 */
  const extras = (x: Seen): Map<number, Res[]> => { const o = new Map<number, Res[]>(), p = plan(x); for (const r of p.sets) if (isFresh(r, c, p.sh.st)) { const id = ((r.a[0] as Res).a[0] as Ref).id; o.set(id, [...(o.get(id) ?? []), r]); } return o; };
  /** 一个值里用到的各步，是第几步 */
  const within = (v: V, x: Seen): number[] => { const at = new Map(x.ops.map((r, i) => [r, i])), o: number[] = []; reach(v, m, plan(x).sh.st, new Set(), (r) => { const i = at.get(r); if (i !== undefined) o.push(i); }); return o; };
  /** 每一步的结果用在哪几处 */
  const usesOf = (x: Seen): Map<number, number[]> => {
    const uses = new Map<number, number[]>(), { st } = plan(x).sh, more = extras(x);
    const mark = (v: V, at: number): void => {
      const vis = new Set<V>();
      // 走到另一步就停：那一步用到的，算在它自己头上
      const go = (y: V, top: boolean): void => {
        if (isPrim(y) || vis.has(y)) return;
        vis.add(y);
        if (y instanceof Ref) { for (const z of kids(y, st)) go(z, false); for (const r of more.get(y.id) ?? []) { go(r.a[1], false); go(r.a[2], false); } return; }
        if (y.op === 'get' || (!top && acts(y))) uses.set(y.id, [...(uses.get(y.id) ?? []), at]);
        if (!top && acts(y)) return;
        for (const z of y.a) go(z, false);
      };
      go(v, at < 1e9);
    };
    for (const { v, at } of told(x)) mark(v, at);
    // 条件是在它用到的东西都算完以后马上问的
    if (!alone) for (const k of x.leaf.conds) if (!k.loop) mark(k.c, Math.max(-1, ...within(k.c, x)) + 0.5);
    return uses;
  };
  /** 只写一条路：条件不写 */
  let alone = false;
  const allUses = new Map<Seen, Map<number, number[]>>();
  const usage = (x: Seen): Map<number, number[]> => { let y = allUses.get(x); if (!y) allUses.set(x, y = usesOf(x)); return y; };
  /** 加一、减一：原来的值是哪个。加号要先变成数字才算（字符串 + 1 是拼接） */
  const stepOf = (v: V): { g: Res; by: '++' | '--' } | null => {
    if (!(v instanceof Res)) return null;
    const d = v.op === 'lin' ? v.x : v.op === 'bin' && (v.x === '+' || v.x === '-') && v.a[1] === 1 ? (v.x === '+' ? 1 : -1) : 0, from = d === 1 || d === -1 ? v.a[0] : undefined, g = strip(from);
    return g instanceof Res && (d === -1 || from !== g || g.num || v.op === 'lin') ? { g, by: d === 1 ? '++' : '--' } : null;
  };
  /** 源码里这个变量写的是不是 v++、--v。写成 v = v + 1 的照原样写：v 是字符串时不一样 */
  let marks: Set<string> | null = null;
  const stepped = (name: string): boolean => {
    if (!marks) { const seen = marks = new Set<string>(); if (main.leaf.node) t.traverseFast(main.leaf.node, (n) => { if (t.isUpdateExpression(n)) { const a = n.argument, x = t.isMemberExpression(a) ? a.property : a; seen.add(t.isIdentifier(x) ? x.name : t.isStringLiteral(x) ? x.value : t.isNumericLiteral(x) ? '[' + x.value + ']' : ''); } }); }
    const last = /\[[^[\]]*\]$/.exec(name)?.[0] ?? name.split('.').pop()!;
    return marks.has(last.replace(/\$\d+$/, '')) || marks.has(last);
  };
  interface Bump { old: Res; neu: Res; by: string; inline: boolean; place: string }
  /** o[k]++、v++：改的那一步（变量是它自己）、改之前的值。旧值、新值正好有一处要用，就写在那里 */
  const bumpOf = (x: Seen): Map<Res, Bump> => {
    const out = new Map<Res, Bump>(), w = pen(x), p = plan(x), { st } = p.sh;
    const note = (r: Res, old: Res, neu: Res, by: string, place: string): void => {
      const none = new Set<V>(), open1 = new Set<V>(), i = w.at.get(r);
      /** 用了几次，数到两次就够了 */
      const times = (v: V): number => {
        if (v === old || v === neu) return 1;
        if (isPrim(v) || none.has(v) || open1.has(v)) return 0;
        open1.add(v);
        let n = 0;
        for (const y of kids(v, st)) if ((n += times(y)) > 1) break;
        open1.delete(v);
        if (!n) none.add(v);
        return n;
      };
      // 在它前面就做完了的调用用到了旧值：不能写成 f(v++)
      const calls = x.ops.filter((o) => acts(o) && o !== r), early = calls.some((o) => (i === undefined ? times(o) : w.at.get(o)! > i || times(o)));
      // 改完以后又读了一次的，也不行
      const again = i !== undefined && x.ops.some((g) => g.op === 'get' && w.at.get(g)! > i && w.txt(g.a[0]) === w.txt(r.a[0]));
      const ends = [...calls, ...p.stores.flatMap((s) => (s.where === 'var' && s.c === r ? [] : [s.key, s.v])), x.leaf.v, ...(x.leaf.end === 'loop' ? [...p.sh.pushed, c.probe.now(x.leaf.st, c.pc)] : []), ...x.leaf.conds.map((k) => k.c)];
      const line = inOrder(p.stores, st), here = line.findIndex((o) => o.c !== r && times(o.v)), sooner = here < 0 ? line : line.slice(0, here);
      const spoils = sooner.some((o) => o.c !== r && (o.where === 'var' || o.where === 'reg') && place.includes(o.where === 'var' ? q(String(o.c.x)) : q(String(o.c.x)) + '[' + w.txt(o.key) + ']'));
      out.set(r, { old, neu, by, place, inline: !early && !again && !named.has(old.id) && !spoils && !x.leaf.conds.some((k) => times(k.c)) && ends.reduce((n: number, v) => n + times(v), 0) === 1 });
    };
    for (const r of p.sets) { const b = r.op === 'set' ? stepOf(r.a[2]) : null; if (b && b.g.op === 'get' && w.place(b.g) === w.place(r)) note(r, b.g, r.a[2] as Res, b.by, w.place(r)); }
    for (const s of p.stores) { const b = s.where === 'var' ? stepOf(s.v) : null; if (b && b.g === s.c && stepped(String(s.c.x))) note(s.c, s.c, s.v as Res, b.by, q(String(s.c.x))); }
    return out;
  };

  /** 解释器自己的变量先写后读：先写被别处用到旧值的那一个放后面（y = y[0] 放在 v = y[3] 后面）；绕不开的，后面写明是原来的值 */
  const inOrder = (stores: Store[], st: State): Store[] => {
    const left = [...stores], out: Store[] = [];
    while (left.length) { const i = left.findIndex((s) => s.where !== 'var' || !left.some((o) => o !== s && [o.v, o.key, o.c].some((v) => readsCell(v, s.c, m, st)))); out.push(...left.splice(i < 0 ? 0 : i, 1)); }
    return out;
  };
  /** 起了名字的，写它自己的时候写全 */
  const bare = (r: Res, f: () => string): string => { const n = named.get(r.id); named.delete(r.id); try { return f(); } finally { if (n) named.set(r.id, n); } };

  /** 读过的一个属性，后面哪一步可能又改了它：同一个对象的同一个名字，或者名字要到执行时才知道 */
  const changer = (x: Seen, g: Res): Res | undefined => { const w = pen(x), i = w.at.get(g)!; return x.ops.find((r) => (r.op === 'set' || r.op === 'delete') && w.at.get(r)! > i && !isFresh(r, c, w.p.sh.st) && (w.place(r) === w.place(g) || (!(isPrim(r.a[1]) && isPrim(g.a[1])) && w.txt(r.a[0]) === w.txt(g.a[0])))); };
  /** 一条路做完以后，哪些已经改掉了 */
  const after1 = new Map<Seen, Set<string>>();
  const wayOf = (x: Seen): Way => {
    const p = plan(x), w = pen(x), uses = usage(x), bumps = bumpOf(x), parts: Part[] = [], late: string[] = [], made = new Set<Res>(), ends = new Map<string, number>(), forget = (): void => { w.added.clear(); w.gone.clear(); w.bumped.clear(); };
    forget();
    // 新建的对象上、名字算不出来的属性：写进花括号里
    for (const [id, rs] of extras(x)) w.added.set(id, rs);
    const asked = new Set<Res>();
    for (const k of x.leaf.conds) reach(k.c, m, p.sh.st, new Set(), (r) => { if (acts(r)) asked.add(r); });
    for (const [, b] of bumps) if (b.inline) { w.bumped.set(b.old, b.place + b.by); w.bumped.set(b.neu, b.by + b.place); }
    for (const r of x.ops) {
      const at = w.at.get(r)!, name = named.get(r.id), first = madeBy(r, c, p.sh.st);
      const call = (y: Res): void => { const n = named.get(y.id)!; if (!made.has(y)) parts.push({ k: n, head: n, v: bare(y, () => (y.op === 'call' || y.op === 'vmcall' || y.op === 'new' ? w.call(y) : w.txt(y))), at }); made.add(y); };
      // 新造的对象，有的到交出去时才算一步：先写造它，再写往里存
      if (first && named.has(first.id)) call(first);
      if (name) { call(r); continue; }
      if (!acts(r)) continue;
      if (r.op === 'set') {
        if (r.a[0] instanceof Res && r.a[0].a[0] instanceof Ref && w.added.get(r.a[0].a[0].id)?.includes(r)) continue;
        const b = bumps.get(r), to = w.place(r);
        if (b) { if (!b.inline) parts.push({ k: 'bump ' + to, head: to + b.by, v: null, at }); continue; }
        parts.push({ k: 'set ' + to, head: to, v: w.txt(r.a[2]), at });
      } else if (r.op === 'setglob') parts.push({ k: 'set ' + r.x, head: r.x, v: w.txt(r.a[0]), at });
      else if (uses.has(r.id)) continue;
      // 算了没有用的（Math.max(a, 1)）；解释器自己查一下的，只用来选走哪条路
      else if (isPure(r) || (quiet(r) && asked.has(r))) continue;
      else parts.push({ k: r.op, head: r.op === 'delete' ? w.txt(r) : w.call(r), v: null, at });
    }
    for (const s of inOrder(p.stores, p.sh.st)) {
      const name = String(s.c.x);
      if (s.where === 'len') {
        const l = m.linear(s.v), arr = q(name.replace(/\.length$/, ''));
        if (s.c === c.stack?.ptr) parts.push({ k: 'back', head: '栈退回到 ' + w.txt(s.v), v: null });
        else if (l && l.base === s.c && l.off < 0) {
          // 后面整个换掉的先说；别处用到最上面那条记录的最后说，不然「最上面」指的是哪条就不清楚了
          const arrName = name.slice(0, -7), gives = p.stores.some((o) => o !== s && o.where === 'var' && o.c.x === arrName);
          if (gives) parts.push({ k: 'len ' + name, head: arr + ' 弹掉 ' + -l.off + ' 个', v: null }); else late.push(arr + ' 弹掉 ' + -l.off + ' 个');
        } else parts.push({ k: 'len ' + name, head: q(name), v: w.txt(s.v) });
        continue;
      }
      const b = s.where === 'var' ? bumps.get(s.c) : undefined;
      if (b) { if (!b.inline) { parts.push({ k: 'var ' + name, head: q(name) + b.by, v: null }); w.gone.add(name); } continue; }
      // 接在别的数组后面：写成 push。连着压几个的，长度跟着变，写成下标会看错
      const at = s.where === 'reg' ? m.linear(s.key) : null;
      if (at && at.base.x === name + '.length' && at.off === (ends.get(name) ?? 0)) { ends.set(name, at.off + 1); parts.push({ k: 'push ' + name, head: q(name) + '.push(' + w.txt(s.v) + ')', v: null }); w.gone.add(name + '.length'); continue; }
      const head = s.where === 'var' ? q(name) : q(name) + (typeof s.key === 'string' && NAME.test(s.key) ? '.' + s.key : '[' + w.txt(s.key) + ']'), v = w.txt(s.v);
      // 取出来又原样放回去的
      if (v === head) continue;
      parts.push({ k: s.where + ' ' + head, head, v });
      w.gone.add(head.replace(/[\u0001-\u0003]/g, ''));
    }
    const pushed = x.leaf.end === 'loop' ? p.sh.pushed.map((v) => w.txt(v)) : [], value = x.leaf.end === 'loop' ? null : w.txt(x.leaf.v), to = x.leaf.end === 'loop' && leaps(x) ? w.sum(c.probe.now(x.leaf.st, c.pc)) : null;
    after1.set(x, new Set(w.gone));
    forget();
    return { end: x.leaf.end, to, pops: p.sh.pops, pushed, copies: pushed.length > 0 && !p.sh.pops && p.sh.pushed.every((v) => v instanceof Res && v.op === 'elem' && v.a[0] === c.stack?.arr), parts, late, value, n: 1 };
  };

  /** 条件里读的属性；起了名字的是前面已经读好的 */
  const getsIn = (r: Res, w: Pen): Res[] => { const o: Res[] = [], saw = new Set<Res>(), go = (y: V): void => { if (!(y instanceof Res) || named.has(y.id) || saw.has(y)) return; saw.add(y); if (y.op === 'get' && w.at.has(y)) o.push(y); y.a.forEach(go); }; go(r); return o; };
  const condOf = (r: Res, w: Pen): { c: Cond; flip: boolean } => {
    let flip = false, at = 1e9;
    while (r.op === 'un' && r.x === '!' && r.a[0] instanceof Res) { r = r.a[0]; flip = !flip; }
    const g = sext ? signCond(r) : null;
    if (g) { const u = opnd(g.w); return { c: { t: u + ' < 0', not: u + ' >= 0', bool: true, word: true }, flip: flip === g.yes }; }
    // 操作数等于 0：写成 n1 为 0
    if (r.op === 'bin' && FLIP[r.x] && r.a.includes(0)) { const z = r.a.find((y) => y instanceof Res && !!m.words(y)?.size) as Res | undefined; if (z) { if (r.x[0] === '=') flip = !flip; r = z; } }
    for (const y of getsIn(r, w)) at = Math.min(at, w.at.get(y)!);
    const same = r.op === 'bin' ? FLIP[r.x] : undefined, t0 = w.txt(r), bool = (r.op === 'bin' && COMPARE.has(r.x)) || r.op === 'in' || r.op === 'delete' || (r.op === 'call' && r.a[0] instanceof Res && r.a[0].op === 'builtin' && /\.(?:is\w+|has\w*)$/.test(r.a[0].x));
    return { c: { t: t0, not: same ? w.txt(m.res('bin', r.a, same)) : '!' + tight(t0), bool, word: !!m.words(r)?.size, at }, flip };
  };
  /** 条件里用到的东西，这条路后面又改掉了 */
  const movedIn = (k: Res, x: Seen): boolean => {
    const w = pen(x), t0 = condOf(k, w).c.t;
    const read = getsIn(k, w).some((y) => changer(x, y));
    for (const g of after1.get(x) ?? []) w.gone.add(g);
    const t1 = condOf(k, w).c.t;
    w.gone.clear();
    return read || t0 !== t1;
  };
  /** 对不上条件的路：另算 */
  const strays: Way[] = [];
  const grow = (xs: { x: Seen; ks: Leaf['conds'] }[], d: number): Tree => {
    const first = xs.find((y) => y.ks.length > d);
    if (xs.length === 1 || !first) { const ws = xs.map((y) => wayOf(y.x)); strays.push(...ws.slice(1).filter((y) => !sameWay(y, ws[0]))); return { w: ws[0] }; }
    const k = first.ks[d].c, side = (yes: boolean) => xs.filter((y) => y.ks[d]?.c === k && y.ks[d].yes === yes), yes = side(true), no = side(false);
    strays.push(...xs.filter((y) => y.ks[d]?.c !== k).map((y) => wayOf(y.x)));
    if (!yes.length || !no.length) return grow([...yes, ...no], d + 1);
    const y = grow(yes, d + 1), n = grow(no, d + 1), { c: cond, flip } = condOf(k, pen(yes[0].x));
    cond.moved = [yes[0].x, no[0].x].some((z) => movedIn(k, z));
    return flip ? { c: cond, y: n, n: y } : { c: cond, y, n };
  };

  /** 认操作数、给栈上的格子起名。xs：操作数按这些路一起排先后；mine：真正要写出来的路 */
  const prepare = (xs: Seen[], mine: Seen[] = xs): void => {
    nums.clear(); units.clear(); folds.clear(); signs.clear();
    if (sext) { for (const x of xs) for (const k of x.leaf.conds) { const g = signCond(k.c); if (g) folds.add(g.w.id + '|' + g.size); } nums.clear(); }
    const reads = xs.map((x) => {
      const { st } = plan(x).sh, vis = new Set<V>(), how = { plain: new Set<string>(), signed: new Set<string>() }, above = new Set<string>();
      extra = extras(x);
      for (const { v } of told(x)) count(v, st, vis, how);
      for (const k of x.leaf.conds) if (!k.loop) { const g = sext ? signCond(k.c) : null; if (!g) count(k.c, st, vis, how); else if (k.yes !== g.yes) above.add(unitOf(g.w)!.k); }
      return { how, above };
    });
    // 同一个操作数，有的地方当有符号的、有的地方照原样用：不能叫一个名字
    if (sext && reads.some(({ how, above }) => [...how.plain].some((k) => signs.has(k) && (how.signed.has(k) || !above.has(k))))) { sext = false; prepare(xs, mine); return; }
    order = [...units].sort((a, b) => a[1] - b[1]).map(([k]) => k);
    low = Math.min(1, ...mine.map((x) => plan(x).sh.low));
    pens.clear(); named.clear(); allUses.clear();
    const need = new Map<number, number>(), objects = new Map<number, number>(), values = new Map<number, number>();
    for (const x of mine) {
      const uses = usage(x), at = new Map(x.ops.map((r, i) => [r.id, i])), p = plan(x);
      // 单独写成一句的步骤
      const own = x.ops.filter((r) => acts(r) && !isPure(r) && (!uses.has(r.id) || r.op === 'set' || r.op === 'setglob'));
      const inline = new Set([...bumpOf(x).values()].filter((b) => b.inline).map((b) => b.old.id));
      for (const [id, where] of uses) {
        const r = x.ops.find((y) => y.id === id), i = at.get(id);
        // 读了以后又改掉、后面还要用的属性：在读的那一步起个名字
        if (r?.op === 'get') { const by = inline.has(id) ? undefined : changer(x, r); if (by && i !== undefined && where.some((y) => y > at.get(by.id)!)) values.set(id, Math.min(i, values.get(id) ?? i)); continue; }
        if (!r || i === undefined || isPure(r) || r.op === 'set' || r.op === 'setglob') continue;
        const holds = (o: Res): boolean => o.a.some((y) => { let hit = false; reach(y, m, p.sh.st, new Set(), (z) => { if (z === r) hit = true; }); return hit; });
        if (where.length > 1 || own.some((o) => at.get(o.id)! > i && at.get(o.id)! < where[0] && !holds(o))) need.set(id, Math.min(i, need.get(id) ?? i));
      }
      // 条件里有调用的：在它前面做完的调用，写在条件前面
      if (!alone) {
        const asked = new Set<number>();
        // 解释器自己查一下的（M.has(a)），留在条件里；后面又改了那张表的不行
        for (const k of x.leaf.conds) if (!k.loop) reach(k.c, m, p.sh.st, new Set(), (v) => { if (acts(v) && !isPure(v) && at.has(v.id) && (!quiet(v) || own.some((o) => at.get(o.id)! > at.get(v.id)!))) asked.add(v.id); });
        const last = Math.max(-1, ...[...asked].map((id) => at.get(id)!));
        for (const id of asked) need.set(id, at.get(id)!);
        for (const id of uses.keys()) { const r = x.ops.find((y) => y.id === id); if (r && acts(r) && !asked.has(id) && !isPure(r) && r.op !== 'set' && r.op !== 'setglob' && at.get(id)! < last) need.set(id, at.get(id)!); }
      }
      // 写在式子里的几个调用，先后要和做的一样；不一样的都起名字
      const line: number[] = [], saw = new Set<V>(), more = extras(x), visit = (v: V, top: boolean): void => {
        if (isPrim(v) || saw.has(v)) return;
        saw.add(v);
        if (v instanceof Res && need.has(v.id)) return;
        for (const y of kids(v, p.sh.st)) visit(y, false);
        if (v instanceof Ref) for (const r of more.get(v.id) ?? []) { visit(r.a[1], false); visit(r.a[2], false); }
        if (v instanceof Res && !top && at.has(v.id) && acts(v) && !isPure(v)) line.push(v.id);
      };
      for (const r of own) visit(r, true);
      for (const y of inOrder(p.stores, p.sh.st)) { visit(y.key, false); visit(y.v, false); }
      if (x.leaf.end === 'loop') { visit(c.probe.now(x.leaf.st, c.pc), false); for (const y of p.sh.pushed) visit(y, false); } else visit(x.leaf.v, false);
      if (line.some((id, i) => i > 0 && at.get(id)! < at.get(line[i - 1])!)) for (const id of line) need.set(id, at.get(id)!);
      // 新造的对象交出去以后还往里写：起个名字
      for (const r of p.sets) { const o = madeBy(r, c, p.sh.st), i = o ? at.get(o.id) : undefined; if (o && i !== undefined) objects.set(o.id, Math.min(i, objects.get(o.id) ?? i)); }
    }
    for (const [list, word] of [[need, '结果'], [objects, '新对象'], [values, '值']] as const) { const ids = [...list].sort((a, b) => a[1] - b[1]).map(([id]) => id); ids.forEach((id, i) => named.set(id, word + (ids.length > 1 ? i + 1 : ''))); }
  };

  // ── 挑出要写的路 ──
  /** 有循环、转几圈做的事不一样的：按几圈写的 */
  const turned = new Map<Seen, string>();
  /** 没有写的那几遍里，有出了循环以后去别处的（找到了 finally 就去执行它） */
  let elsewhere = false;
  let blank = open;
  prepare(list);
  if (thrown) {
    // 抛到外面去的就是那个值；解释器自己接住、转去处理代码的，看不到了，抛的是栈顶
    const p = plan(thrown), v = thrown.leaf.end === 'throw' ? pen(thrown).txt(thrown.leaf.v) : low <= 0 ? letter(0) : '…';
    return { text: '抛出 ' + v, popsAs: null, pushesAs: null, reads: p ? units.size : 0 };
  }
  if (looped) {
    // 走到循环以前的岔路各算各的：有循环的那几条里挑一条，没有循环的都留着
    const groups = new Map<string, Seen[]>();
    for (const x of list) { const at = x.leaf.conds.findIndex((k) => k.loop), k = (at < 0 ? x.leaf.conds : x.leaf.conds.slice(0, at)).map((y) => (y.yes ? '+' : '-') + y.c.id).join(); groups.set(k, [...(groups.get(k) ?? []), x]); }
    list = [...groups.values()].flatMap((g) => {
      if (g.length < 2 || !g.some((x) => x.leaf.conds.some((k) => k.loop))) return g;
      const first = wayOf(g[0]);
      if (g.every((x) => sameWay(first, wayOf(x)))) return [g[0]];
      // 返回、do…while 的，不再转的那条最清楚；别的循环转一圈才看得出做什么
      const again = g.some((x) => x.leaf.end === 'ret') || g.every((x) => x.leaf.conds.every((k) => !k.loop || t.isDoWhileStatement(k.loop)));
      const once = g.filter((x) => turns(x).every((n) => n <= 1)), count = (x: Seen): number => turns(x).filter((n) => n).length, most = again ? Math.min(...once.map(count)) : Math.max(...once.map(count));
      const some = once.length ? once.filter((x) => count(x) === most) : g;
      // 只是多转几圈的，去的地方写出来一样（里面的数不看）
      const goes = (x: Seen): string => { const w = wayOf(x); return w.end + ' ' + (w.to ?? '').replace(/\d+/g, '#'); }, told = new Set(some.map(goes));
      if (g.some((x) => !told.has(goes(x)))) elsewhere = true;
      for (const x of some) if (x.leaf.conds.some((k) => k.loop)) turned.set(x, again ? '里面的循环只按一遍写' : '里面的循环按转 1 圈写');
      return some;
    });
    prepare(list);
    blank = false;
  }
  const build = (): Tree => {
    strays.length = 0;
    const sides = new Map<number, number>();
    for (const x of list) for (const k of x.leaf.conds) sides.set(k.c.id, (sides.get(k.c.id) ?? 0) | (k.yes ? 1 : 2));
    return prune(grow(list.map((x) => ({ x, ks: x.leaf.conds.filter((k) => !k.loop && sides.get(k.c.id) === 3) })), 0));
  };
  const tree = build();
  const ways = leavesOf(tree), different = [...ways, ...strays].filter((w, i, l) => l.findIndex((y) => sameWay(y, w)) === i);

  // ── 弹几个、圈数由操作数定的：换一个样本数再算一遍，看差多少 ──
  const moves = (x: Seen): boolean => picked(x).length > 0 || plan(x).sh.sampled;
  let popsAs: string | null = null, pushesAs: string | null = null;
  /** 样本数是哪几个操作数的、个数跟不跟着变 */
  let about: { of: string; moved: boolean } | null = null;
  const vary = [main, ...list].find(moves);
  const range = (xs: number[]): string | null => { const u = [...new Set(xs)].sort((a, b) => a - b); return u.length < 2 ? null : u.length > 3 ? u[0] + '～' + u[u.length - 1] : u.join(' 或 '); };
  if (vary) {
    const { sh } = plan(vary), words: Res[] = [...picked(vary), ...(sh.sampled ? operandsIn(c.probe.now(vary.leaf.st, c.stack!.ptr), c) : [])].flatMap((r) => (unitOf(r) ? [r] : [...(m.words(r) ?? [])]));
    const name = [...new Set(words.map((r) => { const u = unitOf(r), i = u ? order.indexOf(u.k) : -1; return i < 0 ? null : 'n' + (i + 1); }).filter((y): y is string => !!y))];
    const like = (x: Leaf): string => x.conds.map((k) => (k.yes ? 1 : 0)).join(''), again = picked(vary).length ? c.probe.again(vary.leaf, 3).filter((l) => l.end === vary.leaf.end).map((l) => spread(l, m)) : [];
    const other = picked(vary).length ? again.find((l) => like(l) === like(vary.leaf)) ?? again[0] : vary.leaf, sh3 = other && shapeOf(other === vary.leaf ? vary : seenOf(other, c.probe, c.sel), c, 3);
    const moved = !!sh3 && (sh3.pops !== sh.pops || sh3.pushes !== sh.pushes);
    about = { of: name.length ? ' ' + name.join('、') + ' = 2 ' : '操作数是 2 ', moved };
    /** 样本是 2 弹 a 个、是 3 弹 b 个：写成 n1 + 2。条件把操作数定死的那几条（n1 为 0）也要对得上 */
    const grows = (a: number, b: number | undefined, of: (x: Shape) => number): string | null => {
      if (b === undefined || b === a) return null;
      const k = b - a, rest = a - 2 * k;
      if (b < a || name.length !== 1 || !list.every((x) => moves(x) || plan(x).sh.n === null || of(plan(x).sh) === k * plan(x).sh.n! + rest)) return '不定';
      return (k > 1 ? name[0] + ' * ' + k : name[0]) + (rest ? (rest > 0 ? ' + ' : ' - ') + Math.abs(rest) : '');
    };
    popsAs = grows(sh.pops, sh3?.pops, (x) => x.pops); pushesAs = grows(sh.pushes, sh3?.pushes, (x) => x.pushes);
  }
  popsAs ??= range(ways.map((w) => w.pops)); pushesAs ??= range(ways.map((w) => w.pushed.length));

  // ── 连成一句 ──
  const some = (n: number): string => Array.from({ length: n }, (_, i) => letter(i + 1 - n)).join('、');
  const stack = (w: Way, short = false): string[] => (w.pushed.length ? [(w.copies ? '复制 ' : '压入 ') + w.pushed.join('、')] : w.pops && (short || !(w.parts.length + w.late.length)) && w.to === null ? [ways.length === 1 && popsAs === '不定' ? '弹掉几个由操作数定' : '弹掉 ' + (short && w.pops < 4 ? some(w.pops) : (ways.length === 1 && popsAs ? popsAs : w.pops) + ' 个')] : []);
  const ending = (w: Way): string[] => (w.end === 'throw' ? ['抛出 ' + w.value] : w.end === 'ret' ? [w.value === 'undefined' && (w.parts.length || ways.some((y) => y.end === 'loop')) ? '退出循环' : '返回 ' + w.value] : []);
  const line = (w: Way, short = false): string => {
    const xs = [...w.parts.map(cat), ...(w.to !== null ? ['跳到 ' + w.to] : []), ...(w.end === 'loop' ? [...stack(w, short), ...w.late] : [...w.late, ...ending(w)])];
    return xs.join(short ? '，' : '；') || (w.pops ? '弹掉 ' + w.pops + ' 个' : '什么也不做');
  };
  /** 接在汉字后面的：以字母开头的空一格 */
  const then = (x: string): string => (/^[\w$(\u0001"[{!~+-]/.test(x) ? ' ' : '') + x;
  const jump = (k: Cond, yes: boolean): string => after(k.word && !k.bool ? when(k, yes) : after(k.t, yes ? '为真' : '为假'), '就跳到 ');
  /** 先做的一步能不能写在条件前面：条件里用到的东西它改过的不行（条件问的是改以前的） */
  const before = (p: Part, ks: Cond[]): boolean => ks.every((k) => (p.at === undefined ? !k.t.replace(/[\u0001-\u0003]/g, '').includes(p.k.replace(/[\u0001-\u0003]/g, '').replace(/^\w+ /, '').replace(/\.length$|\[.*$/s, '')) : p.v === null && !p.k.startsWith('bump') ? p.at < (k.at ?? 1e9) || (k.at ?? 1e9) === 1e9 : p.at < (k.at ?? 1e9) || !k.t.includes(p.head)));
  /** 几种都先做的那几步 */
  const shared = (ws: Way[], ks: Cond[]): number => { let n = 0; while (ws.every((w) => w.parts.length > n && cat(w.parts[n]) === cat(ws[0].parts[n])) && before(ws[0].parts[n], ks)) n++; return n; };
  const drop = (x: Tree, n: number): Tree => ('w' in x ? { w: { ...x.w, parts: x.w.parts.slice(n) } } : { c: x.c, y: drop(x.y, n), n: drop(x.n, n) });
  /** 条件读属性以前就做完的事，写不到条件前面去：说不清 */
  const late = (k: Cond, x: Tree): boolean => (k.at ?? 1e9) < 1e9 && leavesOf(x).some((w) => w.parts.some((p) => p.at !== undefined && p.at < k.at!));
  /** 一种一种往下说：A 时 x；B 时 y；否则 z。里面的每一种都写全，不然分不清是谁的。写不了的给空的 */
  const nest = (x: Tree): string => {
    if ('w' in x) return '否则' + then(line(x.w, true));
    const { c: k, y, n } = x;
    if (late(k, x) || !('w' in y || 'w' in n)) return '';
    const [yes, one, rest] = 'w' in y ? [true, y.w, n] : [false, (n as { w: Way }).w, y], more = nest(rest);
    return more && at(when(k, yes)) + then(line(one, true)) + '；' + more;
  };
  const say = (x: Tree): string => {
    if ('w' in x) return line(x.w);
    // 每种情况最后都做的：说一遍
    const last = leavesOf(x).map((w) => w.late.join('；'));
    if (last[0] && leavesOf(x).every((w) => w.end === 'loop') && last.every((y) => y === last[0])) { const off = (y: Tree): Tree => ('w' in y ? { w: { ...y.w, late: [] } } : { c: y.c, y: off(y.y), n: off(y.n) }); return say(off(x)) + '；' + last[0]; }
    const all = leavesOf(x), first = shared(all, condsOf(x)), head = all[0].parts.slice(0, first).map(cat);
    if (!first) { let n1 = 0; while (all.every((w) => w.end === 'loop' && !w.pushed.length && w.parts.length > n1 && cat(w.parts[w.parts.length - 1 - n1]) === cat(all[0].parts[all[0].parts.length - 1 - n1]))) n1++; if (n1) { const off = (z: Tree): Tree => ('w' in z ? { w: { ...z.w, parts: z.w.parts.slice(0, z.w.parts.length - n1) } } : { c: z.c, y: off(z.y), n: off(z.n) }); return [say(off(x)), ...all[0].parts.slice(all[0].parts.length - n1).map(cat)].join('；'); } }
    const { c: k, y, n } = first ? drop(x, first) as Exclude<Tree, { w: Way }> : x;
    if (late(k, { c: k, y, n })) return '';
    if (!('w' in y) || !('w' in n)) { const l = nest({ c: k, y, n }); return l && [...head, l].join('；'); }
    // 都跳到一个地方、压的都一样：写在后面
    const loops = y.w.end === 'loop' && n.w.end === 'loop', go1 = loops && y.w.to !== null && y.w.to === n.w.to, even = loops && y.w.pops === n.w.pops && y.w.pushed.join() === n.w.pushed.join();
    const less = (w: Way): Way => ({ ...w, ...(go1 ? { to: null } : {}), ...(even ? { pops: 0, pushed: [] } : {}) }), a = less(y.w), b = less(n.w);
    const tail = [...(go1 ? ['跳到 ' + y.w.to] : []), ...(even && y.w.pushed.length ? stack(y.w) : [])];
    const jumps = loops && (a.to === null) !== (b.to === null), go = a.to !== null ? a : b, stay = go === a ? b : a;
    if (jumps && !a.parts.length && !b.parts.length && !a.late.length && !b.late.length && even) return [...head, jump(k, go === a) + go.to, ...tail].join('；');
    if (jumps) {
      const kept = stay.pops > go.pops && !go.pushed.length ? after(Array.from({ length: stay.pops - go.pops }, (_, i) => letter(i + 1 - stay.pops)).join('、'), '留着') : '', gone = go.pops && go.pops !== stay.pops && !go.pushed.length ? '弹掉 ' + some(go.pops) : '';
      const rest = [...go.parts.map(cat), ...(go.pushed.length ? stack(go) : [kept || gone].filter((z) => z)), ...go.late];
      return [...head, jump(k, go === a) + go.to + rest.map((z) => '，' + z).join('') + '；否则' + then(line(stay, true)), ...tail].join('；');
    }
    // 一边压、一边不压。调用、删除照做，只是结果不压：先写调用，免得看成也不调用了
    const push = a.pushed.length ? a : b, none = push === a ? b : a, only = push.pushed.length === 1 ? none.parts.findIndex((p) => p.v === null && p.head === push.pushed[0]) : -1, others = none.parts.filter((_, i) => i !== only);
    if (others.every((p) => before(p, [k])) && push.parts.map(cat).join() === others.map(cat).join() && a.late.join() === b.late.join() && a.end === b.end && a.to === b.to && a.pops === b.pops && push.pushed.length && !none.pushed.length && !(only >= 0 && [...named.values()].some((z) => z.startsWith('结果')))) return [...head, ...others.map(cat), ...(only >= 0 ? ['结果 = ' + push.pushed[0], '压入 结果'] : stack(push))].join('；') + '（' + at(when(k, none === a)) + '不压）' + [...tail, ...a.late].map((z) => '；' + z).join('');
    // 一边什么也不做，只是接着往下：只写另一边
    const idle = (w: Way): boolean => w.end === 'loop' && !w.parts.length && !w.late.length && w.to === null && !w.pushed.length && !w.pops;
    if (idle(a) !== idle(b)) { const busy = idle(a) ? b : a, l = line(busy, true); return [...head, l === '退出循环' ? after(when(k, busy === a), '就退出循环') : at(when(k, busy === a)) + then(l), ...tail].join('；'); }
    return [...head, at(when(k, true)) + then(line(a, true)) + '；否则' + then(line(b, true)), ...tail].join('；');
  };
  let text = '', shown = list, more = '';
  const ks = condsOf(tree);
  if (ways.length <= 3 && !strays.length && ks.every((k) => k.t.length <= 60 && !k.t.includes('…'))) {
    text = say(tree);
    // 条件里用到的结果，要先写出来
    for (const [, x] of named) { const i = text.indexOf(x), j = text.indexOf(x + ' = '); if (i >= 0 && j !== i) text = ''; }
  }
  if (!text || (opText(text).length > MAX_TEXT && ways.length > 1)) {
    const mine = wayOf(main), rest = different.filter((w) => !sameWay(w, mine)).length;
    shown = [main]; alone = true;
    prepare(list, shown);
    text = line(wayOf(main));
    if (rest) more = '还有 ' + rest + ' 种情况没有写';
  }
  notes.push(...new Set(shown.map((x) => turned.get(x)).filter((x): x is string => !!x)));
  // 栈顶的那个没有提到、也不弹的：说明里的 a 是第几个就看不出来了（复制第二个，和复制栈顶写出来一样）
  const top = low < 1 ? letter(0) : '', seen1 = opText(text).replace(/"(?:[^"\\]|\\.)*"/g, ' ');
  if (top > 'a' && shown.every((x) => plan(x).sh.pops < 1 - low) && !new RegExp('(?<![\\w$.\\u4e00-\\u9fff] ?)' + top + '(?![\\w$:])').test(seen1)) notes.push('栈顶是 ' + top);
  // 起了名字又没有用到的：不用写名字
  for (const [, x] of named) { const i = text.indexOf(x + ' = '); if (i >= 0 && text.indexOf(x) === i && text.indexOf(x, i + x.length) < 0) text = text.slice(0, i) + text.slice(i + x.length + 3); }
  // 前面还有格子（没有用到的、只有造出来的函数里才用的）：n1 不是紧跟着操作码的那一格，写明在第几格
  const fields = [...units.keys()].flatMap((k) => { const x = /^(?:(\d+)s|p)(-?\d+)(?:\+(\d+))?$/.exec(k); return x ? [{ k, on: x[1] ?? '', at: Number(x[2]), n: Number(x[3] ?? 1) }] : []; });
  for (const on of new Set(fields.map((x) => x.on))) { let next = on ? 0 : c.lo + c.cell; for (const x of fields.filter((y) => y.on === on).sort((a, b) => a.at - b.at)) { if (x.at > next) notes.push('n' + (order.indexOf(x.k) + 1) + (on ? ' 在操作数那条流的第 ' + (x.at + 1) + ' 格' : ' 在操作码后面第 ' + (x.at - c.lo - c.cell + 1) + ' 格')); next = Math.max(next, x.at + x.n); } }
  const how = [...signs].filter(([k]) => units.has(k)).map(([k, y]) => ({ n: order.indexOf(k) + 1, y })).sort((x, y) => x.n - y.n);
  for (const y of new Set(how.map((x) => x.y))) notes.push(after(how.filter((x) => x.y === y).map((x) => 'n' + x.n).join('、'), y));
  // 弹掉 n1 个：句子里已经说清楚了，不用再写按几写的
  if (about && shown.some(moves) && !(about.moved && ways.length === 1 && (text === '弹掉 ' + popsAs + ' 个' || text === '弹掉几个由操作数定'))) notes.push('按' + about.of + '写' + (about.moved ? '，个数随它变' : ''));
  if (loose) notes.push('只按数字算');
  if (more) notes.push(more); else if (elsewhere) notes.push('还有别的情况没有写');
  if (blank) notes.push('还有推不出来的情况');
  if (enters) notes.push('虚拟机里的函数在同一个循环里接着执行');
  return { text: text + notes.map((x) => '（' + x + '）').join(''), popsAs, pushesAs, reads: units.size };
}

// ── 一行 ──

export function opOf(group: Seen[], labels: (number | string)[], c: Ctx): VmOp {
  const { m } = c;
  const node = group[0].leaf.node;
  const good = group.filter((s) => s.leaf.end !== 'deep' && s.leaf.end !== 'fail');
  const base: VmOp = { labels, node, width: null, pops: 0, pushes: 0, varies: false, kind: 'other', detail: '', text: '', popsAs: null, pushesAs: null, reads: 0, operands: 0, understood: false, why: '', stackOp: false, regOp: false, jump: false, toOperand: false, onValue: false, calc: null, callsValue: false, leaves: group.map((s) => s.leaf) };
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
  const step = (s: Seen): number | null => { const l = m.linear(c.probe.now(s.leaf.st, c.pc)); return l && l.base === c.pc ? l.off - c.lo : null; };
  const words = new Set<number>(), needs = new Map<Seen, number>();
  let extra = 0;
  for (const s of use) {
    const other = new Set<string>();
    let far = c.cell;
    for (const r of s.all) if (c.word(r)) { const l = posOf(r, c); if (!l) continue; if (l.arr !== c.program || l.base !== c.pc) { other.add((l.arr as Res).id + '|' + l.base.id + '|' + l.off); continue; } if (r.op === 'part' && !m.words(c.sel)?.has(r)) { other.add('i' + String(r.a[1])); continue; } if (l.off >= c.lo + c.cell) { words.add(l.off - c.lo); far = Math.max(far, l.off - c.lo + 1); } }
    extra = Math.max(extra, other.size); needs.set(s, far);
  }
  // 返回程序的值的那条路
  const returns = use.filter((s) => s.leaf.end === 'ret' && hint.ret && programValue(s.leaf.v, s, c));
  const loops = use.filter((s) => s.leaf.end === 'loop');
  const main = returns.length ? returns : loops.length ? loops : use;
  // 顺着往下走的那条路占几格：读到的最后一个操作数后面。长短不一的（255 后面再跟两个字节），按最长的
  const need = words.size ? Math.max(...words) + 1 : c.cell;
  const steps = main.map(step).filter((x): x is number => x !== null && x > 0), natural = main.filter((s) => step(s) !== null && (step(s) === need || step(s) === needs.get(s))).map((s) => step(s)!);
  base.width = steps.includes(need) || !steps.length ? need : natural.length ? Math.min(...natural) : Math.min(...steps);
  base.operands = words.size + extra;
  const leaps = (s: Seen): boolean => s.leaf.end === 'loop' && step(s) !== base.width && (step(s) === null || (step(s) !== needs.get(s) && step(s) !== need)), jumps = main.filter(leaps);
  base.jump = jumps.length > 0;
  const plans = new Map(use.map((s) => [s, planOf(s, c, false)]));
  // 挑一条路来代表：不跳的里面，做的事最多、条件最少的
  const weight = (s: Seen): number => { const p = plans.get(s)!; return (jumps.includes(s) ? -1000 : 0) + 4 * (p.sets.length + p.calls.length + s.ops.filter((r) => r.op === 'new').length) + 2 * s.writes.length + p.sh.pushes - s.leaf.conds.length * 1.5 - (s.leaf.conds.some((k) => !k.yes) ? 0.5 : 0); };
  const s = [...main].sort((a, b) => weight(b) - weight(a))[0], p = planOf(s, c), { sh } = p, st = s.leaf.st, all = plans.get(s)!.stores;
  base.pops = sh.pops; base.pushes = sh.pushes;
  base.varies = sh.sampled || [...st.doms.values()].some((d) => d.pin);
  base.stackOp = !!c.stack && (sh.pops > 0 || sh.pushes > 0 || sh.peeks > 0);
  const regs = p.stores.filter((x) => x.where === 'reg'), others = p.stores.filter((x) => x.where === 'var'), vars = all.filter((x) => x.where === 'var'), local = (x: string): boolean => c.locals.has(x);
  base.regOp = regs.some((x) => c.regs.has(x.c.x)) || vars.some((x) => local(x.c.x)) || s.all.some((r) => r.op === 'elem' && r.a[0] instanceof Res && c.regs.has(nameOf(r.a[0], m, st))) || sh.pushed.some((v) => v instanceof Res && v.op === 'cell' && local(v.x));
  const constTable = (v: V): boolean => v instanceof Res && v.op === 'elem' && (c.consts.has(nameOf(v.a[0] as Res, m, st)) || (v.a[0] instanceof Res && v.a[0].op === 'table'));
  const kindOfValue = (v: V): [VmOpKind, string] => {
    if (isPrim(v)) return ['push-const', '字面量'];
    if (v instanceof Ref) { const h: H = m.h(st, v); return h.isArgs ? ['load', ''] : h.cls === 'fn' ? ['closure', ''] : h.cls === 'nat' || h.cls === 'glob' ? ['load', ''] : ['alloc', '']; }
    if (!m.words(v)?.size && constTable(v.op === 'num' || (v.op === 'un' && v.x === '+') ? v.a[0] : v)) return ['push-const', '常量表'];
    // 两个操作数比大小、反过来的比较
    if (v.op === 'un' && v.x === '!' && v.a[0] instanceof Res && v.a[0].op === 'bin' && COMPARE.has(v.a[0].x)) return ['compare', FLIP[v.a[0].x] ?? '!' + v.a[0].x];
    if (m.words(v) && !(v.op === 'bin' && COMPARE.has(v.x))) return ['push-const', '操作数'];
    const o = plainOp(v);
    if (o) return o.op.startsWith('un') ? ['unary', o.op.slice(2)] : ARITH.has(o.op) ? ['arith', o.op] : ['compare', o.op];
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
    if (v.op === 'cell' || v.op === 'glob' || v.op === 'builtin' || v.op === 'globalThis' || v.op === 'arguments') return ['load', ''];
    if (v.op === 'delete') return ['unary', 'delete'];
    if (v.op === 'typeofglob') return ['unary', 'typeof'];
    return ['other', ''];
  };
  /** 值里面记着字节码的位置（try 的处理代码在哪、结束后去哪） */
  const keepsAddress = (v: V): boolean => {
    const vis = new Set<number>();
    // 取字节码用的下标里当然有指针，不算
    const go = (x: V): boolean => { if (x instanceof Ref) { const h = m.h(st, x); return !vis.has(-x.id) && !!vis.add(-x.id) && !h.res && ((h.cls === 'arr' && !!h.list?.some(go)) || (h.cls === 'obj' && [...(h.props?.values() ?? [])].some(go))); } if (!(x instanceof Res) || vis.has(x.id) || c.word(x)) return false; vis.add(x.id); return x === c.pc || x.a.some(go); };
    return go(v);
  };
  if (base.jump) {
    base.toOperand = jumps.some((x) => usesOperand(c.probe.now(x.leaf.st, c.pc), x, c));
    base.onValue = jumps.length < main.length && main.some((x) => x.leaf.conds.some((k) => programValue(k.c, x, c) && !m.words(k.c)?.size));
  }
  base.callsValue = use.some((x) => x.ops.some((r) => callsValue(r, x, c)));
  base.calc = calcOf(sh.pushes ? sh.pushed[sh.pushes - 1] : (regs.find((x) => !isPrim(x.key)) ?? vars.find((x) => local(x.c.x)) ?? regs[0])?.v, s, c);
  // 大家都问的条件（循环还转不转）只看接着转的那一边；自己的条件不成立就退出、抛出的，也是一种情况
  const sideOf = (x: Seen, id: number): boolean | undefined => x.leaf.conds.find((k) => k.c.id === id)?.yes;
  const shared = (x: Seen): boolean => x.leaf.conds.some((k) => c.common.has(askKey(k.c, x.leaf, c)) && main.some((y) => sideOf(y, k.c.id) === !k.yes) && !main.some((y) => sideOf(y, k.c.id) === k.yes));
  const paths = [...main, ...use.filter((x) => !main.includes(x) && !shared(x))];
  const quits = paths.filter((x) => x.leaf.end === 'ret' && !main.includes(x));
  const made = s.ops.some((r) => r.op === 'new'), calls = p.calls.length > 0 || s.ops.some((r) => r.op === 'vmcall'), copies = sh.pushes > 0 && sh.pushed.every((v) => v instanceof Res && v.op === 'elem' && v.a[0] === c.stack?.arr);
  const addr = [...others, ...regs].some((x) => keepsAddress(x.v)) || p.sets.some((r) => keepsAddress(r.a[2]));
  const thrown = !!hint.thrown && !isNewError(hint.thrown);
  let kind: [VmOpKind, string] = base.jump ? [jumps.length < main.length ? 'cond-jump' : 'jump', ''] : ['other', ''];
  if (returns.length) kind = ['return', '']; else if (thrown) kind = ['throw', '']; else if (addr || (hint.tried && use.some((x) => x.ops.some((r) => r.op === 'vmcall')))) kind = ['try', ''];
  else if (!base.jump) {
    if (!loops.length) kind = [s.leaf.end === 'throw' ? 'throw' : 'return', ''];
    else if (sh.pushes && !copies && kindOfValue(sh.pushed[sh.pushes - 1])[0] === 'closure') kind = ['closure', ''];
    else if (made) kind = ['new', ''];
    else if (calls) kind = ['call', ''];
    else if (p.sets.some((r) => !isFresh(r, c, st)) || s.ops.some(defines)) kind = ['set-prop', ''];
    else if (copies) kind = ['stack', ''];
    else if (sh.pushes) kind = kindOfValue(sh.pushed[sh.pushes - 1]);
    else if (regs.length || others.length) { const k = kindOfValue((regs[0] ?? others[0]).v); kind = k[0] === 'stack' || k[0] === 'load' || (c.stack && k[0] !== 'call') ? ['store', ''] : k; }
    // 变量存在 Map 里的：V.set(名字, a)
    else if (p.stores.some((x) => x.where === 'slot') || (sh.pops > 0 && s.ops.some((r) => internalCall(r, c) && !isPure(r)))) kind = ['store', ''];
    else if (sh.pops || sh.back !== undefined || p.stores.length) kind = ['stack', ''];
    else if (quits.length && !s.ops.some((r) => r.op === 'delete')) kind = ['try', ''];
  }
  if (kind[0] === 'other' && !s.ops.some((r) => r.op === 'delete') && !p.stores.length && !sh.pops) kind = ['nop', ''];
  base.kind = kind[0]; base.detail = kind[1];
  base.understood = true;
  // 句子等用到时才写：不是虚拟机的地方没有人看
  // 走不完的路：在本来就不写的那一边的（进另一个函数、自己检查出错）不算
  const open = (): boolean => group.some((x) => (x.leaf.end === 'deep' || x.leaf.end === 'fail') && !inner(x) && x.leaf.conds.every((k) => k.loop || paths.some((y) => { const side = sideOf(y, k.c.id); return side === undefined || side === k.yes; })));
  // 抛到外面去的那条路
  const out = thrown ? use.find((x) => x.leaf.end === 'throw') ?? s : null;
  if (out && out !== s) { const o = planOf(out, c).sh; base.pops = o.pops; base.pushes = 0; }
  let row: RowText | null = null;
  const say = (): RowText => {
    if (row) return row;
    // 写说明出了错，不能连累整份脚本：这一条写明写不出来
    try { return row = c.probe.within(c.word, c.pc, () => { for (const x of group) spread(x.leaf, m); const r = describe(s, paths, open(), enters, out, leaps, c); return hint.caught && base.kind !== 'try' ? { ...r, text: r.text + '（抛错时另外处理）' } : r; }); } catch { return row = { text: '说明写不出来', popsAs: null, pushesAs: null, reads: 0 }; }
  };
  for (const k of ['text', 'popsAs', 'pushesAs', 'reads'] as const) Object.defineProperty(base, k, { get: () => say()[k], enumerable: true, configurable: true });
  return base;
}
