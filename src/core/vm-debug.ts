/**
 * 2027-01-02 JSVMP 升级第 6 步：翻译时顺带造好「翻出来的代码 ↔ 字节码」的对应（数据的样子、怎么用见 vm-places.ts）。
 * 每条指令执行到解释器的哪几句、那时各个值放在哪，vm-lift.ts 已经记下；这里给每一行挑停在哪条指令、哪一句上，把变量对到最后显示的名字。
 */
import * as t from '@babel/types';
import { addressOf, type Named } from './vm-exprs.js';
import { ALL_ARGS, type Held, type Lifted, type Step, type World } from './vm-lift.js';
import { Ref, Res, State, VarTable, type V, type Var } from './vm-machine.js';
import type { VmDebug, VmDebugFn, VmEngine, VmRow, VmSpot } from './vm-places.js';

/** 一段翻出来的代码：一个函数（node），或者写在原来的函数里的几句（list） */
export interface Placed { id: string; node: t.Node | null; list: t.Statement[]; l: Lifted; named: Named; /** 翻的时候省掉的赋值 */ dropped: Set<Res>; args: Map<number, string>; vars: Map<Var, string> }

/** 做了看得见的事的、可能抛错的：停得再往后，这一行就已经做了一半，或者根本走不到 */
const ACTS = new Set(['call', 'new', 'set', 'setglob', 'delete', 'vmcall', 'spread', 'setv', 'get', 'glob', 'in', 'keysin', 'ownerof']);

/** 语句的开头到哪里为止：里面还有别的语句的，只到条件 */
function headOf(n: any): [number, number] { const e = t.isIfStatement(n) || t.isWhileStatement(n) || t.isConditionalExpression(n) ? n.test : t.isSwitchStatement(n) ? n.discriminant : t.isForStatement(n) ? n.init ?? n.test : t.isForInStatement(n) || t.isForOfStatement(n) ? n.right : t.isDoWhileStatement(n) || t.isTryStatement(n) || t.isLabeledStatement(n) ? null : n; return [n.start ?? -1, e?.end ?? -1]; }

/** 一段代码里（不进里面的函数）的语句；出现过的名字（连里面的函数） */
interface Part { used: Set<string>; stmts: t.Statement[] }
/** 两棵一样的语法树一起走一遍。mine：自己造的；theirs：从写出来的代码重新读的，有行号。owners：哪个节点开始是哪一段 */
function together(mine: any, theirs: any, owners: Map<t.Node, Part>, line: (a: t.Node, b: t.Node) => void): void {
  const go = (a: any, b: any, cur: Part): void => {
    if (!a || typeof a.type !== 'string') return;
    if (b && b.type !== a.type) b = null;
    const own = owners.get(a) ?? (t.isFunction(a) ? { used: new Set<string>(), stmts: [] } : cur);
    if (t.isStatement(a)) own.stmts.push(a);
    if (a.type === 'Identifier') own.used.add((a as t.Identifier).name);
    if (b && (own !== cur || t.isStatement(a))) line(a, b);
    for (const k of t.VISITOR_KEYS[a.type] ?? []) { const x = a[k], y = b?.[k]; if (Array.isArray(x)) for (let i = 0; i < x.length; i++) go(x[i], Array.isArray(y) ? y[i] : null, own); else if (x) go(x, y, own); }
    if (own !== cur) for (const n of own.used) cur.used.add(n);
  };
  go(mine, theirs, { used: new Set(), stmts: [] });
}

/** 里面最先求值的运算来自字节码的哪里（不进里面的函数） */
function startOf(n: any): number | null {
  if (!n || typeof n.type !== 'string') return null;
  const own = addressOf.get(n);
  if (own !== undefined) return own;
  if (t.isFunction(n)) return null;
  for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; for (const x of Array.isArray(v) ? v : [v]) { const y = startOf(x); if (y !== null) return y; } }
  return null;
}
/** 一条语句自己从哪里开始：里面还套着语句的只看条件 */
function addressIn(s: any): number | null {
  const own = addressOf.get(s);
  if (own !== undefined) return own;
  if (t.isIfStatement(s) || t.isWhileStatement(s) || t.isDoWhileStatement(s)) return startOf(s.test);
  if (t.isForStatement(s)) return startOf(s.init) ?? startOf(s.test);
  if (t.isForOfStatement(s) || t.isForInStatement(s)) return startOf(s.right);
  if (t.isSwitchStatement(s)) return startOf(s.discriminant);
  return t.isExpressionStatement(s) || t.isReturnStatement(s) || t.isThrowStatement(s) || t.isVariableDeclaration(s) ? startOf(s) : null;
}

/** named：翻译时编的名字 → 最后显示的名字 */
export function debugOf(w: World, ast: t.File, theirs: t.Node, placed: Placed[], named: Map<string, string>): VmDebug {
  const m = w.m, blank = new State(), words: string[] = [], wordIds = new Map<string, number>(), word = (s: string): number => { let i = wordIds.get(s); if (i === undefined) { wordIds.set(s, i = words.length); words.push(s); } return i; };
  // ── 各处经过几次 ──
  const hits = new Map<t.Node, number>(), cells = new Map<t.Node, number>(), once = new Set<Lifted>();
  for (const { l } of placed) { if (once.has(l) || !l.point) continue; once.add(l); cells.set(l.point, (cells.get(l.point) ?? 0) + l.steps.size); for (const q of l.steps.values()) for (const x of q.length === 1 ? q[0].through : new Set(q.flatMap((s) => s.through))) hits.set(x, (hits.get(x) ?? 0) + 1); }
  const spots: VmSpot[] = [], spotIds = new Map<t.Node, number>();
  const shareOf = (x: t.Node, point: t.Node): number => (hits.get(x) ?? 0) / Math.max(1, cells.get(point) ?? 1);
  const spotOf = (x: t.Node, point: t.Node): number => {
    let i = spotIds.get(x);
    if (i !== undefined) return i;
    const at = w.spotted.get(x), [start, end] = headOf(x);
    if (!at || start < 0 || end <= start) i = -1; else { i = spots.length; spots.push({ start, end, pc: at.pc, off: at.off, code: at.code, share: Math.round(shareOf(x, point) * 1000) / 10 }); }
    spotIds.set(x, i);
    return i;
  };
  // ── 各个解释器，各份字节码怎么分 ──
  const engines: VmEngine[] = [], engineIds = new Map<t.Node, number>(), codes = new Map<t.Node, Map<unknown, V>>();
  const keyOf = (v: V): unknown => (v instanceof Ref ? v.id : v), sizeOf = (v: V): number => (typeof v === 'string' ? v.length : v instanceof Ref ? m.lengthOf(m.h(blank, v)) : 0);
  const cellOf = (v: V, i: number): string | number | null => { const x = typeof v === 'string' ? v[i] : v instanceof Ref ? m.at(m.h(blank, v), i) : undefined; return typeof x === 'string' || typeof x === 'number' ? x : null; };
  for (const { l } of placed) if (l.point && (l.code instanceof Ref ? m.base.has(l.code.id) : typeof l.code === 'string')) { const q = codes.get(l.point) ?? codes.set(l.point, new Map()).get(l.point)!; q.set(keyOf(l.code), l.code); }
  const tells = new Map<t.Node, Map<unknown, number[]>>(), copies = new Map<unknown, number>();
  const engineOf = (p: t.Node): number => {
    let i = engineIds.get(p);
    if (i !== undefined) return i;
    const read = w.readAt(p), list = [...(codes.get(p) ?? [])], keys: number[] = [], tell = new Map<unknown, number[]>();
    const sizes = new Map<number, [unknown, V][]>();
    for (const x of list) { const n = sizeOf(x[1]); const q = sizes.get(n); if (q) q.push(x); else sizes.set(n, [x]); }
    for (const same of sizes.values()) for (const [id, v] of same) {
      // 和一样长的每一份都至少有一格不同
      const mine: number[] = [];
      for (const [other, o] of same) {
        if (other === id || mine.some((k) => cellOf(v, keys[k]) !== cellOf(o, keys[k]))) continue;
        let k = keys.findIndex((x) => cellOf(v, x) !== cellOf(o, x));
        if (k < 0) { const n = sizeOf(v); let x = 0; while (x < n && cellOf(v, x) === cellOf(o, x)) x++; if (x === n) { copies.set(id, (copies.get(id) ?? 0) + 1); continue; } k = keys.length; keys.push(x); }
        mine.push(k);
      }
      tell.set(id, mine);
    }
    tells.set(p, tell);
    engineIds.set(p, i = engines.length);
    engines.push({ frame: read.frame, pc: read.pc, code: read.code, keys, many: list.length > 1 });
    return i;
  };
  /** 字节码是哪个外层变量里的哪一项 */
  const inside = new Map<number, [number, number]>();
  for (const [id, h] of m.base) if (h.cls === 'arr' && h.list) h.list.forEach((v, i) => { if (v instanceof Ref && !inside.has(v.id)) inside.set(v.id, [id, i]); });
  const exactly = (code: V, point: t.Node): string | null => {
    let tail = '';
    for (let id = code instanceof Ref ? code.id : -1, n = 0; id >= 0 && n < 6; n++) {
      const h = m.base.get(id), q = inside.get(id);
      if (h?.name) return w.sees(point, h.name) ? h.name.name + tail : null;
      if (!q) return null;
      tail = '[' + q[1] + ']' + tail; id = q[0];
    }
    return null;
  };
  // ── 翻出来的每条语句在第几行 ──
  const lineOf = new Map<t.Node, [number, number]>(), parts = new Map<Placed, Part>(), owners = new Map<t.Node, Part>();
  for (const p of placed) { const x: Part = { used: new Set(), stmts: [] }; parts.set(p, x); for (const n of p.node ? [p.node] : p.list) owners.set(n, x); }
  together((ast as any).program, (theirs as any).program ?? theirs, owners, (a, b) => { if (b.loc) lineOf.set(a, [b.loc.start.line, b.loc.end.line]); });
  const shown = (n: string): string => named.get(n) ?? n;
  const fns: VmDebugFn[] = [];
  for (const p of placed) {
    const { l } = p, top = p.node ? lineOf.get(p.node) : undefined, lines = p.node ? (top ? [top] : []) : p.list.flatMap((s) => { const x = lineOf.get(s); return x ? [x] : []; });
    if (!l.point || !lines.length) continue;
    const vm = engineOf(l.point), e = engines[vm], id = keyOf(l.code), own = e.many && codes.get(l.point)!.has(id);
    if (e.many && !own) continue;
    // used：这个函数里出现的名字，别的不用给
    const { used, stmts } = parts.get(p)!;
    // 各条语句从哪一格开始；哪些格做了看得见的事
    const firsts = new Set<number>(), list: [line: number, cell: number][] = [], acts = new Set<number>(), order = [...l.steps.keys()].sort((a, b) => a - b), rank = new Map(order.map((c, i) => [c, i]));
    for (const b of l.func.blocks.values()) for (const r of b.ops) if (ACTS.has(r.op)) acts.add(r.pc);
    for (const s of stmts) { const at = addressIn(s), line = lineOf.get(s)?.[0]; if (at !== null && at >= 0 && line !== undefined && l.steps.has(at)) { firsts.add(at); list.push([line, at]); } }
    const scopes: number[][] = [], scopeIds = new Map<readonly Held[], number>(), scopeKeys = new Map<string, number>();
    const scopeOf = (tables: readonly Held[]): number => {
      let i = scopeIds.get(tables);
      if (i !== undefined) return i;
      const x: number[] = [], got2 = new Set<string>();
      for (const [n, path] of cellsOf(tables, p.vars)) { const q = readable(n); if (q && !got2.has(q)) { got2.add(q); x.push(word(q), word(path)); } }
      const k = x.join();
      i = scopeKeys.get(k);
      if (i === undefined) { scopeKeys.set(k, i = scopes.length); scopes.push(x); }
      scopeIds.set(tables, i);
      return i;
    };
    // 几段代码都有的指令（两句 return 共用一条返回指令）：停在那里分不出是哪一段
    const times = new Map<number, number>();
    for (const b of l.func.blocks.values()) for (const c of b.cells ?? []) times.set(c, (times.get(c) ?? 0) + 1);
    const stale = staleAt(p), topOf = w.readAt(l.point).top;
    const rows: VmRow[] = [], have = new Set<number>(), b0 = base(l), readable = (name: string | undefined): string | null => { const x = name && shown(name); return x && used.has(x) ? x : null; };
    for (const [line, first] of list) {
      if (have.has(line)) continue;
      const pick = choose(first);
      if (!pick) continue;
      have.add(line);
      // 走到停的那一处时，哪些值已经不在原处了
      const at = pick.places.map((x) => w.spotted.get(x)!), lost = at.reduce((n, x) => n | x.lost, 0), gone = (path: string): boolean => at.some((x) => x.gone.has(path));
      // 一处放着的值在这时叫什么；从几条路走到这里、叫法不一样的，说不准，不给
      const names = l.steps.get(pick.cell)!.map((s) => new Map(s.held.flatMap(([path, v, deep, , rel]): [string, string][] => {
        if (!(v instanceof Res) || (deep >= 0 ? lost >> deep & 1 : gone(path))) return [];
        // 这一行自己刚算出来的、后面才赋给变量的，现在还不算
        const n = p.named.get(v), x = readable(v.op === 'arg' ? p.args.get(v.x) : n && n.from < first ? n.name : undefined);
        if (!x || rel === undefined) return x ? [[path, x]] : [];
        // 先后几处停的地方，栈指针各变了几格：都一样才好写
        const n2 = rel - at[0].shift;
        return at.every((q) => q.shift === at[0].shift) ? [[path + '[' + topOf + (n2 ? (n2 < 0 ? ' - ' : ' + ') + Math.abs(n2) : '') + ']', x]] : [];
      })));
      const vars: number[] = [], given = new Set<string>();
      for (const [path, x] of names[0]) if (!given.has(x) && names.every((q) => q.get(path) === x)) { given.add(x); vars.push(word(x), word(path)); }
      const unsure = [...stale(pick.cell)].flatMap((x) => { const q = readable(p.vars.get(x)); return q && !given.has(q) ? [word(q)] : []; });
      const row: VmRow = [line, first, pick.cell, pick.places.map((x) => spotOf(x, l.point!)), vars, scopeOf(l.steps.get(pick.cell)![0].tables)];
      if (unsure.length) row.push(unsure);
      rows.push(row);
    }
    rows.sort((x, y) => x[0] - y[0]);
    const next = onward(p.node ? [(p.node as t.Function).body as t.Statement] : p.list, have);
    const all: number[] = [], got = new Set<string>(), add = (name: string | undefined, expr: string): void => { const x = readable(name); if (x && !got.has(x)) { got.add(x); all.push(word(x), word(expr)); } };
    let self: string | null = null;
    for (const [path, v] of b0.fixed) if (v instanceof Res) { if (v.op === 'arg') add(p.args.get(v.x), path); else if (v.op === 'this') self ??= path; }
    for (const q of l.steps.values()) { if (self) break; self = q[0].held.find(([, v]) => v instanceof Res && v.op === 'this')?.[0] ?? null; }
    for (const [path, v] of b0.fixed) if (v === ALL_ARGS) for (const [i, n] of p.args) add(n, path + '[' + i + ']');
    fns.push({ id: p.id, from: Math.min(...lines.map((x) => x[0])), to: Math.max(...lines.map((x) => x[1])), vm, size: own ? sizeOf(l.code) : 0, cells: own ? e.keys.map((k) => cellOf(l.code, k)) : [], tell: own ? tells.get(l.point)!.get(id) ?? [] : [], rows, next, scopes, args: all, self, ...(e.many ? ((x, n) => (x ? { exact: x } : n ? { twins: n } : {}))(exactly(l.code, l.point), copies.get(id)) : {}) });

    /** 执行这条指令时一定经过、只经过一次的各处，先后排：从几条路走到的，每条路都要成立 */
    function usable(cell: number): t.Node[] {
      const sets = l.steps.get(cell)!.map((q) => q.through.slice(0, q.sure).filter((x) => !q.bad?.has(x) && !w.after(x, l.point!) && spotOf(x, l.point!) >= 0));
      return sets[0].filter((x) => sets.every((q) => q.includes(x)));
    }
    /** 一行停在哪条指令上：从它的第一条起，到第一条做了看得见的事的为止，挑经过次数最少的那一处；一样少的用前面的。后面跟着一处备用的（取指那里） */
    function choose(first: number): { cell: number; places: t.Node[] } | null {
      let best: { cell: number; places: t.Node[]; share: number } | null = null;
      for (let i = rank.get(first)!; i < order.length; i++) {
        const cell = order[i];
        if (cell !== first && (firsts.has(cell) || l.jumps.has(cell) || (times.get(cell) ?? 0) > 1)) break;
        // 一样少的用最前面的：后面的可能已经弹过栈、换过一层
        const at = usable(cell), least = Math.min(...at.map((q) => shareOf(q, l.point!))), x = at.find((q) => shareOf(q, l.point!) <= least * 1.25);
        if (x && (!best || shareOf(x, l.point!) < best.share * 0.7)) best = { cell, places: x === at[0] ? [x] : [x, at[0]], share: shareOf(x, l.point!) };
        if (acts.has(cell) || !l.falls.has(cell)) break;
      }
      return best;
    }
  }
  return { engines, spots, words, fns };

  /** 省掉过赋值的变量：执行到某一条指令时，最近的那次赋值是不是省掉的（几条路来的，有一条是就算） */
  function staleAt({ l, dropped }: Placed): (cell: number) => Set<Var> {
    const some = new Set<Var>([...dropped].map((r) => r.x as Var)), none = new Set<Var>(), blocks = [...l.func.blocks.values()];
    if (!some.size) return () => none;
    const into = new Map(blocks.map((b) => [b.id, new Set<Var>()])), at = new Map<number, [(typeof blocks)[number], number]>();
    for (const b of blocks) (b.cells ?? []).forEach((c, i) => { if (!at.has(c)) at.set(c, [b, i]); });
    /** 走过 b 里第 upTo 条以前的指令以后；all：中途每一刻的都算上（抛到处理代码去的） */
    const through = (b: (typeof blocks)[number], upTo: number, all: Set<Var> | null): Set<Var> => {
      const s = new Set(into.get(b.id)), rank = upTo < Infinity ? new Map((b.cells ?? []).map((c, i) => [c, i])) : null;
      if (all) for (const v of s) all.add(v);
      for (const r of b.ops) { if (rank && (rank.get(r.pc) ?? -1) >= upTo) break; if (r.op !== 'setv' || !some.has(r.x)) continue; if (dropped.has(r)) { s.add(r.x); all?.add(r.x); } else s.delete(r.x); }
      return s;
    };
    for (let again = true; again;) {
      again = false;
      for (const b of blocks) {
        const all = b.handler === null ? null : new Set<Var>(), out = through(b, Infinity, all), put = (to: number, x: Set<Var>): void => { const q = into.get(to); if (q) for (const v of x) if (!q.has(v)) { q.add(v); again = true; } };
        for (const e of b.end.k === 'goto' ? [b.end.to] : b.end.k === 'if' ? [b.end.yes, b.end.no] : []) put(e.to, out);
        if (all) put(b.handler!, all);
      }
    }
    return (cell) => { const q = at.get(cell); return q ? through(q[0], q[1], null) : none; };
  }
  /** 自己停不了的那些行，接着会执行到哪一行（have：停得了的行） */
  function onward(list: t.Statement[], have: Set<number>): number[] {
    const out: number[] = [], done = new Set<number>();
    /** 从 s 开始执行，最先碰到的、停得了的那一行；to：s 做完以后的 */
    const enter = (s: any, to: number | null, loop: number | null): number | null => {
      if (!s) return to;
      const line = lineOf.get(s)?.[0], own = line !== undefined && have.has(line) && !t.isBlockStatement(s);
      let first = to;
      if (t.isBlockStatement(s)) return seq(s.body, to, loop);
      if (t.isLabeledStatement(s)) first = enter(s.body, to, loop);
      else if (t.isIfStatement(s)) { const a = enter(s.consequent, to, loop); if (s.alternate) enter(s.alternate, to, loop); first = a; } else if (t.isLoop(s)) { const top = own ? line! : null; first = enter(s.body, top ?? to, to); } else if (t.isTryStatement(s)) { first = enter(s.block, s.finalizer ? null : to, loop); if (s.handler) enter(s.handler.body, to, loop); if (s.finalizer) enter(s.finalizer, to, loop); } else if (t.isSwitchStatement(s)) { let after = to; for (const c of [...s.cases].reverse()) after = seq(c.consequent, after, to); } else if (t.isBreakStatement(s)) first = loop;
      if (own) return line!;
      if (line !== undefined && first !== null && first !== line && !done.has(line)) { done.add(line); out.push(line, first); }
      return first;
    };
    const seq = (l: readonly t.Statement[], to: number | null, loop: number | null): number | null => { for (let i = l.length - 1; i >= 0; i--) to = enter(l[i], to, loop); return to; };
    seq(list, null, null);
    return out;
  }
  /** 整个函数里作用域看得最全的那一份 */
  function base(l: Lifted): Step { let best: Step | null = null; for (const q of l.steps.values()) for (const x of q) if (!best || x.tables.length > best.tables.length) best = x; return best!; }
  /** 各个作用域里的每个变量：翻译时的名字 → 怎么读 */
  function* cellsOf(tables: readonly Held[], vars: Map<Var, string>): Generator<[string | undefined, string]> {
    for (const [path, v, , skip] of tables) if (v instanceof VarTable) for (const [k, x] of v) if (!skip?.has(k)) yield [vars.get(x), w.chained.has(path) ? 'Object.getOwnPropertyDescriptor(' + path + ', ' + JSON.stringify(k) + ').value' : path + (/^\d+$/.test(k) ? '[' + k + ']' : t.isValidIdentifier(k, false) ? '.' + k : '[' + JSON.stringify(k) + ']')];
  }
}
