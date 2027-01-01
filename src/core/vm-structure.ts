/**
 * 2027-01-01 JSVMP 升级第 4 步：流程图 → 能读的 JS（docs/OB-Recover-JSVMP升级-开发流程.md）。
 * 字节码已经翻成一块块语句和块之间的跳转，这里把跳转还原成 if / while / do-while / for (;;) / switch / try，只管结构，不看语句的内容。
 * 还原不成的（几个入口的循环、交叉的 try 等）在那个地方写成「循环 + switch (状态变量)」，仍然能运行，fallback 为 true，reason 写原因。
 *
 * ── 流程图怎么执行（「结果相同」是和这样执行相比：返回值、抛出的值、求值的先后和次数都相同） ──
 *   - 从 entry 开始：执行 body，再看 end。if 的条件求一次；switch 先求 on，再按先后求 case、用 === 比，比中为止，都不中走 default；
 *     exit 是 body 以 return / throw 结尾，不是的就是函数正常结束。body 以 return / throw 结尾的，end 写什么都当 exit。
 *   - 异常：在 blocks 里抛出的（条件里的也算），按从里到外找区域：有 handler 的，值赋给 param、去 handler；有 finalizer 的，先跑 finalizer，到 endfinally 再接着抛。
 *     同一块在几个区域里，tries 里靠后的是里层。
 *   - finalizer：从 blocks 里走到外面（跳转、return、抛出都算），先跑 finalizer，到 endfinally 再接着做刚才的事；一次离开几层的，从里到外各跑一遍
 *     （里层的 finalizer 没写在外层的 blocks 里，就是外层的先跑：去里层 finalizer 也算离开外层）。
 *     finalizer 自己跳走、返回、抛出的，刚才的事就不做了。
 *   - 自己写明跳到 finalizer 入口的（不是从 finalizer 里跳回自己开头），到 endfinally 以后去 to；没有 to 就是函数结束。
 *   - 一个区域又有 handler 又有 finalizer：只有经过 handler 才到得了的块也归 finalizer 管（在外层区域之外的不算）。写成里外两个区域没有这种含糊。
 *   - finalizer 自己的块（只有经过 finalizer 入口才到得了的）写进了 blocks 也不算；几个区域用同一个 finalizer 的，合起来算一个区域。
 *   - endfinally 结束的是哪个 finalizer：到这一块的每条路都进去过的、最里面的那个（离开一个区域，写在区域里面的 finalizer 也一起离开了）。一个都没有的按 to 走。
 *     所以有一种源码在图上分不清：finally 里又有一个 try，它的 finally 一定跳走，后面的块只能从那里到，这时外层的 endfinally 会算成里层的。
 *
 * ── 对输入的要求 ──
 *   - 变量用 var 或者先声明好：块会放进不同的花括号，body 里的 let / const / class / 函数声明作用域会变。
 *   - param 是普通变量。用到它的块不都在 catch 里面时，写成 catch (err) { param = err; … } 并在开头声明 var param。
 *
 * ── 输出 ──
 *   - 走得到的块各出现一次，语句就是输入里的那些节点（不复制、不改），所以长度和输入成正比。条件会合并、取反，里面的式子还是原来的节点。
 *     continue 要先执行的那一句（i++）因此留在 while 的末尾，不写成 for 的第三格：那样语句就变成式子了。
 *   - finally 不能照原样写时有两处例外：finalizer 管着的 return 改成「存下返回值，去 finalizer」，返回值还是原来的节点；finalizer 一定不会跑完的，后面实际到不了的块不写。
 *   - 生成的变量（状态、退化写法里 finalizer 之后要做的事）在最前面用 var 声明；名字和标签用 fresh 取，没有 fresh 时避开图里出现过的名字。
 *
 * ── 做法 ──
 *   支配树法（Ramsey 2022《Beyond Relooper》）：汇合点放在包住它所有来路的带标签的块后面，跳过去就是 break；回边是 continue。
 *   try 和循环各加一个虚拟的节点站在入口前面，再从它连到所有出口，出口就不会被放进 try、循环里面。
 *   写出来时给每个位置编号，跳转的去处和顺着往下走是同一个位置的，不用写；要写的尽量不带标签。
 */
import * as t from '@babel/types';

export interface FlowBlock {
  id: number;
  body: t.Statement[];
  end:
    | { kind: 'goto'; to: number }
    | { kind: 'if'; test: t.Expression; then: number; else: number }
    | { kind: 'switch'; on: t.Expression; cases: { test: t.Expression; to: number }[]; default: number }
    /** body 以 return / throw 结尾，或者走到函数末尾 */
    | { kind: 'exit' }
    /** finalizer 跑完；to 是自己跳进 finalizer 的那些接着去哪 */
    | { kind: 'endfinally'; to?: number };
}
/** 外层区域在前 */
export interface TryRegion { blocks: number[]; handler: number | null; param: string | null; finalizer: number | null }
export interface FlowGraph {
  entry: number;
  blocks: Map<number, FlowBlock>;
  tries?: TryRegion[];
  /** 取一个没用过的名字（变量和标签） */
  fresh?: (base: string) => string;
}
export interface Structured { body: t.Statement[]; fallback: boolean; reason?: string }

/** else 套 else 到这么深就不再套，改用 break：再深下去，后面打印、遍历语法树的会爆栈 */
const MAX_DEPTH = 150;
/** 一个条件最多由这么多个合并成 */
const MAX_TESTS = 100;

// ── 图 ──

type End =
  | { k: 'goto'; to: number }
  | { k: 'if'; test: t.Expression; a: number; b: number }
  | { k: 'switch'; on: t.Expression; cases: { test: t.Expression; to: number }[]; def: number }
  | { k: 'exit' }
  /** 读进来时的 endfinally；to 没有是 -1 */
  | { k: 'end'; to: number }
  /** 照原样写的 finally：走到它的末尾 */
  | { k: 'fin'; piece: Piece }
  | { k: 'try'; piece: Piece; body: number; clause: number }
  | { k: 'loop'; head: number };

function succ(e: End): number[] {
  switch (e.k) {
    case 'goto': return [e.to];
    case 'if': return [e.a, e.b];
    case 'switch': return [...e.cases.map((c) => c.to), e.def];
    case 'try': return [e.body, e.clause];
    case 'loop': return [e.head];
    default: return [];
  }
}
function retarget(e: End, f: (to: number) => number): End {
  switch (e.k) {
    case 'goto': return { ...e, to: f(e.to) };
    case 'if': return { ...e, a: f(e.a), b: f(e.b) };
    case 'switch': return { ...e, cases: e.cases.map((c) => ({ test: c.test, to: f(c.to) })), def: f(e.def) };
    case 'try': return { ...e, body: f(e.body), clause: f(e.clause) };
    case 'loop': return { ...e, head: f(e.head) };
    default: return e;
  }
}

/** 一个区域只有 handler 或只有 finalizer（两样都有的拆成里外两个）；没有是 -1 */
interface Region { no: number; blocks: Set<number>; handler: number; param: string | null; fin: number }

/** 一片 try：同一个区域的块，外面几层相同的放在一起。区域不交叉时一个区域就是一片 */
interface Piece {
  up: Piece | null;
  region: Region | null;
  depth: number;
  kids: Map<Region, Piece>;
  /** try 节点、catch / finally 里的第一个节点 */
  node: number;
  clause: number;
  /** catch 的参数：名字、生成的变量、没有 */
  param: string | Var | null;
}

interface Node {
  /** 在哪片 try 里 */
  at: Piece;
  /** 先后：块号的名次；生成的节点紧挨着它代表的块 */
  order: number;
  /** 说明原因时写的块号 */
  name: string;
  body: t.Statement[];
  end: End;
}

/** 生成的变量、标签：最后才取名字，中途放弃的写法不占名字 */
class Var {
  readonly ids: t.Identifier[] = [];
  constructor(readonly base: string) {}
  get(): t.Identifier { const i = t.identifier(this.base); this.ids.push(i); return i; }
}

interface Graph { nodes: Node[]; start: number; pieces: Piece[]; /** 要声明的 */ vars: Var[]; marks: Var[]; why: string[] }

const assign = (left: t.Identifier, right: t.Expression): t.Statement => t.expressionStatement(t.assignmentExpression('=', left, right));
const endsFlow = (body: t.Statement[]): boolean => { const s = body[body.length - 1]; return t.isReturnStatement(s) || t.isThrowStatement(s); };

/** 字面量的键：两个键不同就一定不 === */
function literalKey(e: t.Expression): string | null {
  if (t.isNumericLiteral(e)) return 'n' + (e.value === 0 ? 0 : e.value);
  if (t.isUnaryExpression(e, { operator: '-' }) && t.isNumericLiteral(e.argument)) return 'n' + (e.argument.value === 0 ? 0 : -e.argument.value);
  if (t.isStringLiteral(e)) return 's' + e.value;
  if (t.isBooleanLiteral(e)) return 'b' + e.value;
  if (t.isNullLiteral(e)) return 'null';
  return null;
}

/** 走一遍语法树（不递归） */
function eachNode(root: t.Node, visit: (n: t.Node) => void): void {
  const stack: t.Node[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    visit(n);
    for (const k of t.VISITOR_KEYS[n.type] ?? []) {
      const c = (n as any)[k];
      if (Array.isArray(c)) { for (const x of c) if (x) stack.push(x); } else if (c) stack.push(c);
    }
  }
}

/** 从 start 走得到的，逆后序（不递归） */
function reversePostorder(start: number, next: (u: number) => number[]): number[] {
  const seen = new Set([start]), out: number[] = [];
  const stack = [{ u: start, s: next(start), i: 0 }];
  while (stack.length) {
    const f = stack[stack.length - 1];
    if (f.i === f.s.length) { out.push(f.u); stack.pop(); continue; }
    const v = f.s[f.i++];
    if (!seen.has(v)) { seen.add(v); stack.push({ u: v, s: next(v), i: 0 }); }
  }
  return out.reverse();
}

// ── 条件 ──

const FLIP: Record<string, '===' | '!==' | '==' | '!='> = { '===': '!==', '!==': '===', '==': '!=', '!=': '==' };
/** 取反拆到里面，要写几个 ! */
function bangs(e: t.Expression): number {
  if (t.isLogicalExpression(e) && e.operator !== '??') return bangs(e.left) + bangs(e.right);
  return t.isUnaryExpression(e, { operator: '!' }) || t.isBooleanLiteral(e) || (t.isBinaryExpression(e) && e.operator in FLIP) ? 0 : 1;
}
/** 条件取反（只用在条件的位置，只看真假）。< 不写成 >=：有 NaN 时不一样 */
function not(e: t.Expression): t.Expression {
  if (t.isUnaryExpression(e, { operator: '!' })) return e.argument;
  if (t.isBooleanLiteral(e)) return t.booleanLiteral(!e.value);
  if (t.isBinaryExpression(e) && e.operator in FLIP) return t.binaryExpression(FLIP[e.operator], e.left, e.right);
  if (t.isLogicalExpression(e) && e.operator !== '??' && bangs(e) <= 1) return t.logicalExpression(e.operator === '&&' ? '||' : '&&', not(e.left), not(e.right));
  return t.unaryExpression('!', e);
}
/** x op y；y 也是同一种的接成 (x op y1) op y2，打印出来不带括号 */
function join(op: '&&' | '||', x: t.Expression, y: t.Expression): t.Expression {
  const parts: t.Expression[] = [];
  let r = y;
  while (t.isLogicalExpression(r, { operator: op })) { parts.push(r.right); r = r.left; }
  let out: t.Expression = t.logicalExpression(op, x, r);
  while (parts.length) out = t.logicalExpression(op, out, parts.pop()!);
  return out;
}
/** 只为求值的式子写成一句；字面量不用求 */
const effect = (body: t.Statement[], e: t.Expression): t.Statement[] => (literalKey(e) !== null ? body : [...body, t.expressionStatement(e)]);
/** 两边去同一处：条件只为求值 */
function settle(body: t.Statement[], e: End): { body: t.Statement[]; end: End } {
  if (e.k === 'if' && e.a === e.b) return { body: effect(body, e.test), end: { k: 'goto', to: e.a } };
  if (e.k === 'switch' && e.cases.every((c) => c.to === e.def && literalKey(c.test) !== null)) return { body: effect(body, e.on), end: { k: 'goto', to: e.def } };
  return { body, end: e };
}

// ── 读进来 ──

interface Src {
  /** 块号，从小到大；下面都按它的名次编号 */
  ids: number[];
  entry: number;
  body: t.Statement[][];
  end: End[];
  regions: Region[];
  /** 每块在哪些区域里，外层在前 */
  inside: Region[][];
}

function read(g: FlowGraph): Src {
  const ids = [...g.blocks.keys()].sort((a, b) => a - b);
  const rank = new Map(ids.map((id, i) => [id, i] as const));
  const at = (id: number): number => { const i = rank.get(id); if (i === undefined) throw new Error('流程图里没有块 ' + id); return i; };
  const body: t.Statement[][] = [], end: End[] = [];
  for (const id of ids) {
    const b = g.blocks.get(id)!, e = b.end;
    const s = settle(b.body, endsFlow(b.body) || e.kind === 'exit' ? { k: 'exit' }
      : e.kind === 'goto' ? { k: 'goto', to: at(e.to) }
      : e.kind === 'if' ? { k: 'if', test: e.test, a: at(e.then), b: at(e.else) }
      : e.kind === 'switch' ? { k: 'switch', on: e.on, cases: e.cases.map((c) => ({ test: c.test, to: at(c.to) })), def: at(e.default) }
      : { k: 'end', to: e.to === undefined ? -1 : at(e.to) });
    body.push(s.body);
    end.push(s.end);
  }
  const src: Src = { ids, entry: at(g.entry), body, end, regions: [], inside: ids.map(() => []) };
  const raw = (g.tries ?? []).map((r, no): Region => ({
    no, blocks: new Set(r.blocks.flatMap((id) => rank.get(id) ?? [])), handler: r.handler === null ? -1 : at(r.handler), param: r.param, fin: r.finalizer === null ? -1 : at(r.finalizer),
  })).filter((r) => r.blocks.size && (r.handler >= 0 || r.fin >= 0));
  if (raw.length) splitRegions(src, raw);
  return src;
}

/** 区域整理成「只有 handler」或「只有 finalizer」的，规则见文件开头 */
function splitRegions(src: Src, raw: Region[]): void {
  const inRaw: Region[][] = src.ids.map(() => []);
  for (const r of raw) for (const b of r.blocks) inRaw[b].push(r);
  const walk = (skip: number): Set<number> => {
    const seen = new Set<number>(), stack = [src.entry];
    while (stack.length) {
      const b = stack.pop()!;
      if (b < 0 || b === skip || seen.has(b)) continue;
      seen.add(b);
      const e = src.end[b];
      for (const c of succ(e)) stack.push(c);
      if (e.k === 'end') stack.push(e.to);
      for (const r of inRaw[b]) stack.push(r.handler, r.fin);
    }
    return seen;
  };
  const all = walk(-1);
  /** 只有经过 x 才到得了的块 */
  const only = (x: number): number[] => { if (!all.has(x)) return []; const rest = walk(x); return [...all].filter((b) => !rest.has(b)); };
  const out = src.regions;
  for (const r of raw) {
    const blocks = new Set([...r.blocks].filter((b) => all.has(b)));
    if (!blocks.size) continue;
    if (r.fin >= 0) {
      const cover = new Set(blocks);
      if (r.handler >= 0) {
        const outer = out.filter((o) => [...blocks].every((b) => o.blocks.has(b)));
        for (const b of only(r.handler)) if (outer.every((o) => o.blocks.has(b))) cover.add(b);
      }
      for (const b of only(r.fin)) cover.delete(b);
      const same = out.find((o) => o.fin === r.fin);
      if (same) for (const b of cover) same.blocks.add(b);
      else if (cover.size) out.push({ no: r.no, blocks: cover, handler: -1, param: null, fin: r.fin });
    }
    if (r.handler >= 0) out.push({ no: r.no, blocks, handler: r.handler, param: r.param, fin: -1 });
  }
  for (const r of out) for (const b of r.blocks) src.inside[b].push(r);
}

// ── endfinally 归谁 ──

const ROOT = -1, NONE = -2;
interface Owners {
  /** 每块在哪个 finalizer 里（它的入口块）：ROOT 不在，NONE 走不到 */
  ctx: Int32Array;
  /** finalizer 的外面一层 */
  up: Map<number, number>;
  /** 原来在 x 里，从 S 这些区域里去 c：是不是自己跳进 finalizer c */
  enters(S: Region[], x: number, c: number): boolean;
  /** 整个区域都在哪个 finalizer 里 */
  whole(r: Region): number;
}

function owners(src: Src): Owners {
  const ctx = new Int32Array(src.ids.length).fill(NONE), up = new Map<number, number>();
  const fins = new Set(src.regions.filter((r) => r.fin >= 0).map((r) => r.fin));
  const order = reversePostorder(src.entry, (b) => {
    const e = src.end[b], out = succ(e);
    if (e.k === 'end' && e.to >= 0) out.push(e.to);
    for (const r of src.inside[b]) out.push(r.handler >= 0 ? r.handler : r.fin);
    return out;
  });
  if (!fins.size) { for (const b of order) ctx[b] = ROOT; return { ctx, up, enters: () => false, whole: () => ROOT }; }

  const has = (f: number, x: number): boolean => { for (; x >= 0; x = up.get(x)!) if (x === f) return true; return false; };
  const meet = (x: number, y: number): number => {
    if (x === NONE || x === y) return y;
    if (y === NONE) return x;
    const seen = new Set<number>();
    for (; x >= 0; x = up.get(x)!) seen.add(x);
    while (y >= 0 && !seen.has(y)) y = up.get(y)!;
    return y;
  };
  const whole = (r: Region): number => { let x = NONE; for (const b of r.blocks) x = meet(x, ctx[b]); return x; };
  const leave = (S: Region[], x: number, c: number, all: (r: Region) => number): number => { for (const r of S) if (!r.blocks.has(c)) x = meet(x, all(r)); return x; };
  const explicit = new Set<number>();
  let changed = true;
  const put = (b: number, x: number): void => { const y = meet(ctx[b], x); if (y !== ctx[b]) { ctx[b] = y; changed = true; } };
  const enter = (f: number, x: number): void => { const y = meet(up.get(f) ?? NONE, x); if (y !== up.get(f)) { up.set(f, y); changed = true; } put(f, f); };
  const arrive = (c: number, x: number): void => {
    if (!fins.has(c) || has(c, x)) { put(c, x); return; }
    if (!explicit.has(c)) { explicit.add(c); changed = true; }
    enter(c, x);
  };
  ctx[src.entry] = ROOT;
  while (changed) {
    changed = false;
    const wholes = new Map(src.regions.map((r) => [r, whole(r)] as const)), all = (r: Region): number => wholes.get(r)!;
    for (const b of order) {
      const x = ctx[b], S = src.inside[b], e = src.end[b];
      if (x === NONE) continue;
      for (const c of succ(e)) arrive(c, leave(S, x, c, all));
      if (e.k === 'end' && e.to >= 0 && (x === ROOT || explicit.has(x))) arrive(e.to, leave(S, x === ROOT ? ROOT : up.get(x)!, e.to, all));
      S.forEach((r, i) => {
        const to = r.handler >= 0 ? r.handler : r.fin, y = leave(S.slice(0, i), meet(all(r), x), to, all);
        if (r.handler >= 0) arrive(to, y); else enter(to, y);
      });
    }
  }
  return { ctx, up, enters: (S, x, c) => fins.has(c) && !has(c, leave(S, x, c, whole)), whole };
}

// ── 连成图 ──

/** finalizer 之后要接着做的事：去某块、去跑另一个 finalizer（刚才的事已经给它记下了）、返回、抛出、正常走到末尾 */
type Then = number | `run ${number}` | 'return' | 'throw' | 'normal';

function regionsAt(p: Piece): Region[] {
  const out: Region[] = [];
  for (let q: Piece | null = p; q?.region; q = q.up) out.push(q.region);
  return out.reverse();
}
function common(p: Piece, q: Piece): Piece {
  while (p !== q) if (p.depth >= q.depth) p = p.up!; else q = q.up!;
  return p;
}
/** try 还没有接进去时走得到的：块抛出异常就到外面几层的 catch / finally */
function reach(G: Graph): number[] {
  return reversePostorder(G.start, (u) => {
    const out = succ(G.nodes[u].end);
    for (let p: Piece | null = G.nodes[u].at; p?.region; p = p.up) out.push(p.clause);
    return out;
  });
}

/**
 * 块、try、catch / finally 都成为图里的节点。native：finally 照原样写；不行的返回原因（字符串），再用 native = false 来一遍，
 * 把 finalizer 变成普通的块：离开区域的地方先记下要做什么，endfinally 按记下的去
 */
function assemble(src: Src, own: Owners, native: boolean): Graph | string {
  const root: Piece = { up: null, region: null, depth: 0, kids: new Map(), node: -1, clause: -1, param: null };
  const G: Graph = { nodes: [], start: -1, pieces: [], vars: [], marks: [], why: [] };
  const { nodes, pieces } = G, count = new Map<Region, number>();
  const pieceOf = (rs: Region[]): Piece => {
    let p = root;
    for (const r of rs) {
      let k = p.kids.get(r);
      if (!k) {
        k = { up: p, region: r, depth: p.depth + 1, kids: new Map(), node: -1, clause: -1, param: r.param };
        p.kids.set(r, k);
        pieces.push(k);
        count.set(r, (count.get(r) ?? 0) + 1);
      }
      p = k;
    }
    return p;
  };
  src.ids.forEach((id, b) => nodes.push({ at: own.ctx[b] === NONE ? root : pieceOf(src.inside[b]), order: b, name: String(id), body: src.body[b], end: src.end[b] }));
  G.start = nodes.push({ at: root, order: -1, name: '', body: [], end: { k: 'goto', to: src.entry } }) - 1;
  const crossed = [...count].filter(([, n]) => n > 1).map(([r]) => r.no + 1);
  if (crossed.length) G.why.push('try 区域交叉（第 ' + [...new Set(crossed)].join('、') + ' 个）');
  for (const p of pieces) {
    const r = p.region!, to = r.handler >= 0 ? r.handler : r.fin;
    p.clause = nodes.push({ at: p.up!, order: to - 0.5, name: String(src.ids[to]), body: [], end: { k: 'goto', to } }) - 1;
  }
  const bad = native ? keepFinally(src, own, G, count) : lowerFinally(src, own, G);
  if (bad) return bad;
  tidy(G);
  placeTries(G);
  return G;
}

/** finally 照原样写；自己跳进 finalizer 的改成直接去 endfinally 的 to（离开 try 时 finally 自然会跑）。返回不行的原因 */
function keepFinally(src: Src, own: Owners, G: Graph, count: Map<Region, number>): string | null {
  const { nodes, pieces } = G, n = src.ids.length;
  const byFin = new Map<number, Piece>(), clauseOf = new Map(pieces.map((p) => [p.clause, p] as const));
  for (const p of pieces) if (p.region!.fin >= 0) byFin.set(p.region!.fin, p);
  const say = (p: Piece, why: string): string => 'finally（块 ' + src.ids[p.region!.fin] + '）' + why;
  const outside = (f: number): string => 'finally（块 ' + src.ids[f] + '）从 try 外面跳进来';
  for (const [f, p] of byFin) {
    if (count.get(p.region!)! > 1) return say(p, '的 try 和别的 try 交叉');
    if (common(nodes[f].at, p.up!) !== p.up) return say(p, '不在外层的 try 里');
  }
  /** finalizer → 它的 endfinally 写的 to */
  const ends = new Map<number, Set<number>>();
  for (let b = 0; b < n; b++) {
    const e = src.end[b], f = own.ctx[b];
    if (e.k !== 'end' || f === NONE) continue;
    if (f === ROOT) {
      G.why.push('endfinally（块 ' + src.ids[b] + '）不归任何一个 finally');
      nodes[b].end = e.to >= 0 ? { k: 'goto', to: e.to } : { k: 'exit' };
      continue;
    }
    const p = byFin.get(f);
    if (!p) return outside(f);
    // 接着抛、接着跳是从 endfinally 这里开始的，它在别的 try 里就先经过那个 try；写在 finally 末尾的不会
    if (nodes[b].at !== p.up) return say(p, '的 endfinally（块 ' + src.ids[b] + '）在别的 try 里');
    if (!ends.has(f)) ends.set(f, new Set());
    ends.get(f)!.add(e.to);
    nodes[b].end = { k: 'fin', piece: p };
  }
  /** 走到函数末尾的公用块，用到才加 */
  const leave = new Map<Piece, number>();
  const exitAt = (at: Piece): number => {
    if (!leave.has(at)) leave.set(at, nodes.push({ at, order: n, name: '', body: [], end: { k: 'exit' } }) - 1);
    return leave.get(at)!;
  };
  const bad: string[] = [];
  for (let u = 0, all = nodes.length; u < all; u++) {
    const p = clauseOf.get(u);
    if ((u < n && own.ctx[u] === NONE) || (p && p.region!.fin >= 0)) continue;
    const S = u < n ? src.inside[u] : regionsAt(nodes[u].at), x = u < n ? own.ctx[u] : p ? own.whole(p.region!) : ROOT;
    nodes[u].end = retarget(nodes[u].end, (c) => {
      if (!own.enters(S, x, c)) return c;
      const f = byFin.get(c), to = [...(ends.get(c) ?? [-1])];
      if (!f || !S.includes(f.region!)) { bad.push(outside(c)); return c; }
      if (to.length > 1) bad.push(say(f, '跑完以后去的地方不止一个'));
      else if (to[0] >= 0 && f.region!.blocks.has(to[0])) bad.push(say(f, '跑完以后回到 try 里面'));
      return to[0] >= 0 ? to[0] : exitAt(f.up!);
    });
  }
  return bad[0] ?? null;
}

/** finalizer 变成普通的块。每个 finalizer 两个变量：接着做哪件事、返回或抛出的值 */
function lowerFinally(src: Src, own: Owners, G: Graph): null {
  const { nodes, pieces, vars } = G, n = src.ids.length;
  interface Slot { kind: Var; value: Var | null; todo: Then[]; at: Map<Then, number> }
  const slots = new Map<number, Slot>();
  const slot = (f: number): Slot => {
    let s = slots.get(f);
    if (!s) { slots.set(f, s = { kind: new Var('next'), value: null, todo: [], at: new Map() }); vars.push(s.kind); }
    return s;
  };
  const valueOf = (f: number): Var => { const s = slot(f); if (!s.value) vars.push(s.value = new Var('value')); return s.value; };
  const undef = (): t.Expression => t.unaryExpression('void', t.numericLiteral(0));
  /** 记下 finalizer f 之后做什么 */
  const pend = (f: number, what: Then, value?: t.Expression): t.Statement[] => {
    const s = slot(f), out: t.Statement[] = [];
    if (!s.at.has(what)) { s.at.set(what, s.todo.length); s.todo.push(what); }
    if (value) out.push(assign(valueOf(f).get(), value));
    out.push(assign(s.kind.get(), t.numericLiteral(s.at.get(what)!)));
    return out;
  };
  /** 从 S 这些区域里做一件事：要先跑的 finalizer 都记下，返回记的语句和现在去哪。entered：已经是去跑 finalizer */
  const route = (S: Region[], x: number, what: number | 'return', value?: t.Expression, entered = false): { pre: t.Statement[]; to: number } => {
    const pre: t.Statement[] = [], done = new Set<Region>();
    for (;;) {
      let r: Region | null = null;
      for (let i = S.length - 1; i >= 0 && !r; i--) if (S[i].fin >= 0 && !done.has(S[i]) && (typeof what !== 'number' || !S[i].blocks.has(what))) r = S[i];
      if (!r) break;
      done.add(r);
      if (what === r.fin) continue;
      pre.push(...pend(r.fin, entered ? `run ${what as number}` : what, value));
      value = undefined;
      what = r.fin;
      entered = true;
    }
    if (typeof what === 'number' && !entered && own.enters(S, x, what)) pre.push(...pend(what, 'normal'));
    return { pre, to: what as number };
  };
  const stub = (from: Node, body: t.Statement[], end: End): number => nodes.push({ at: from.at, order: from.order + 0.1, name: from.name, body, end }) - 1;
  const reroute = (u: number, S: Region[], x: number): void => {
    const seen = new Map<number, number>();
    nodes[u].end = retarget(nodes[u].end, (c) => {
      let v = seen.get(c);
      if (v === undefined) { const r = route(S, x, c); seen.set(c, v = r.pre.length ? stub(nodes[u], r.pre, { k: 'goto', to: r.to }) : c); }
      return v;
    });
  };
  const covered = (S: Region[]): boolean => S.some((r) => r.fin >= 0);
  /** 返回、走到函数末尾：有 finalizer 的先存下返回值 */
  const leave = (u: number, S: Region[], x: number): void => {
    const m = nodes[u], last = m.body[m.body.length - 1];
    if (!covered(S) || t.isThrowStatement(last)) return;
    const back = t.isReturnStatement(last), r = route(S, x, 'return', back ? last.argument ?? undef() : undef());
    m.body = [...(back ? m.body.slice(0, -1) : m.body), ...r.pre];
    m.end = { k: 'goto', to: r.to };
  };

  /** finalizer → 它的 endfinally：节点、原来是哪块、写的 to */
  const ends = new Map<number, { u: number; b: number; to: number }[]>();
  for (let b = 0; b < n; b++) {
    const x = own.ctx[b], S = src.inside[b], node = nodes[b], e = node.end;
    if (x === NONE) continue;
    if (e.k === 'end' && x === ROOT) {
      G.why.push('endfinally（块 ' + src.ids[b] + '）不归任何一个 finally');
      node.end = e.to >= 0 ? { k: 'goto', to: e.to } : { k: 'exit' };
    }
    let u = b;
    if (covered(S) && innerReturn(node.body)) {
      // return 夹在语句里面：存下返回值，跳出这一块，再去 finalizer
      const hit = new Var('returned'), mark = new Var('L'), value = valueOf([...S].reverse().find((r) => r.fin >= 0)!.fin);
      vars.push(hit);
      G.marks.push(mark);
      u = nodes.push({ ...node, body: [] }) - 1;
      const swap = (s: t.ReturnStatement): t.Statement => t.blockStatement([assign(value.get(), s.argument ?? undef()), assign(hit.get(), t.booleanLiteral(true)), t.breakStatement(mark.get())]);
      const r = route(S, x, 'return');
      node.body = [assign(hit.get(), t.booleanLiteral(false)), t.labeledStatement(mark.get(), t.blockStatement(node.body.map((s) => replaceReturns(s, swap))))];
      node.end = { k: 'if', test: hit.get(), a: stub(node, r.pre, { k: 'goto', to: r.to }), b: u };
    }
    const end = nodes[u].end;
    if (end.k === 'end') { const l = ends.get(x), one = { u, b, to: end.to }; if (l) l.push(one); else ends.set(x, [one]); }
    else if (end.k === 'exit') leave(u, S, x);
    else reroute(u, S, x);
  }
  for (const p of pieces) {
    const r = p.region!, S = regionsAt(p.up!), c = nodes[p.clause];
    if (r.handler >= 0) { reroute(p.clause, S, own.whole(r)); continue; }
    const err = p.param = new Var('err'), first = pend(r.fin, 'throw', err.get()), { pre, to } = route(S, own.whole(r), r.fin, undefined, true);
    c.body = [...first, ...pre];
    c.end = { k: 'goto', to };
  }
  // endfinally：按记下的去。去的路上可能又要给别的 finalizer 记新的，做到没有新的为止
  const goes = new Map<number, number[]>();
  for (let more = true; more;) {
    more = false;
    for (const [f, s] of slots) for (const { u, b, to } of ends.get(f) ?? []) {
      const list = goes.get(u) ?? [], S = src.inside[b], node = nodes[u];
      goes.set(u, list);
      while (list.length < s.todo.length) {
        more = true;
        const what = s.todo[list.length];
        if (what === 'throw') { list.push(stub(node, [t.throwStatement(valueOf(f).get())], { k: 'exit' })); continue; }
        const other = typeof what === 'string' && what.startsWith('run ') ? Number(what.slice(4)) : -1;
        if (typeof what === 'number' || other >= 0 || (what === 'normal' && to >= 0)) {
          const r = route(S, own.up.get(f)!, typeof what === 'number' ? what : other >= 0 ? other : to, undefined, other >= 0);
          list.push(r.pre.length ? stub(node, r.pre, { k: 'goto', to: r.to }) : r.to);
          continue;
        }
        const v = stub(node, what === 'return' ? [t.returnStatement(valueOf(f).get())] : [], { k: 'exit' });
        leave(v, S, own.up.get(f)!);
        list.push(v);
      }
    }
  }
  for (const [f, es] of ends) for (const { u } of es) nodes[u].end = goes.has(u) ? choose(slot(f).kind, goes.get(u)!) : { k: 'exit' };
  return null;
}

/** 变量是几就去第几个 */
function choose(v: Var, list: number[]): End {
  if (list.length === 1) return { k: 'goto', to: list[0] };
  return { k: 'switch', on: v.get(), cases: list.slice(0, -1).map((to, i) => ({ test: t.numericLiteral(i), to })), def: list[list.length - 1] };
}

const PARTS = ['body', 'consequent', 'alternate', 'block', 'handler', 'finalizer', 'cases'] as const;
const closed = (n: t.Node): boolean => t.isFunction(n) || t.isClass(n);
/** 语句自己和里面的语句（不进函数）里有没有符合的 */
function someInner(s: t.Node, f: (n: t.Node) => boolean): boolean {
  const stack: t.Node[] = [s];
  while (stack.length) {
    const n = stack.pop()!;
    if (f(n)) return true;
    if (closed(n)) continue;
    for (const k of PARTS) {
      const c = (n as any)[k];
      if (Array.isArray(c)) { for (const x of c) stack.push(x); } else if (c && typeof c.type === 'string') stack.push(c);
    }
  }
  return false;
}
const innerReturn = (body: t.Statement[]): boolean => body.some((s) => !t.isReturnStatement(s) && someInner(s, (x) => t.isReturnStatement(x)));
/** 换掉语句里面的 return；只复制从外到里这一路 */
function replaceReturns<T extends t.Node>(s: T, f: (r: t.ReturnStatement) => t.Statement): T {
  if (t.isReturnStatement(s)) return f(s) as unknown as T;
  if (closed(s)) return s;
  let out: any = null;
  for (const k of PARTS) {
    const c = (s as any)[k];
    const d = Array.isArray(c) ? c.map((x) => replaceReturns(x, f)) : c && typeof c.type === 'string' ? replaceReturns(c, f) : c;
    if (Array.isArray(c) ? d.some((x: t.Node, i: number) => x !== c[i]) : d !== c) (out ??= { ...s })[k] = d;
  }
  return out ?? s;
}

/** 跳过只有跳转的空块；只有条件的块并进前一个条件：a && b、a || b、a ? b : c */
function tidy(G: Graph): void {
  const { nodes } = G, from = new Map<number, Set<number>>(), first = reach(G);
  for (const u of first) for (const v of succ(nodes[u].end)) { const s = from.get(v); if (s) s.add(u); else from.set(v, new Set([u])); }
  for (const v of first) {
    const { body, end: e, at } = nodes[v], us = from.get(v);
    if (e.k !== 'goto' || e.to === v || body.length || !us) continue;
    // 来路要么都改要么都不改：只改一部分，循环会多出一个入口。两头的 try 不同时，绕过去就少离开一次（finally 要跑）
    if (at !== nodes[e.to].at && [...us].some((u) => nodes[u].at !== at)) continue;
    for (const u of us) { nodes[u].end = retarget(nodes[u].end, (x) => (x === v ? e.to : x)); from.get(e.to)!.add(u); }
    from.get(e.to)!.delete(v);
    from.delete(v);
  }
  for (const u of first) Object.assign(nodes[u], settle(nodes[u].body, nodes[u].end));

  const live = reach(G).sort((a, b) => nodes[a].order - nodes[b].order), into = new Int32Array(nodes.length), tests = new Map<number, number>();
  for (const u of live) for (const v of succ(nodes[u].end)) into[v]++;
  const gone = new Set<number>(), size = (v: number): number => tests.get(v) ?? 1;
  const only = (u: number, v: number): (End & { k: 'if' }) | null => {
    const n = nodes[v];
    return v !== u && into[v] === 1 && n.at === nodes[u].at && !n.body.length && n.end.k === 'if' && size(u) + size(v) <= MAX_TESTS ? n.end : null;
  };
  const fold = (u: number): boolean => {
    const e = nodes[u].end;
    if (e.k !== 'if') return false;
    const p = only(u, e.a), q = only(u, e.b);
    const put = (test: t.Expression, a: number, b: number, eaten: number[], shared: number[]): boolean => {
      tests.set(u, eaten.reduce((s, v) => s + size(v), size(u)));
      nodes[u].end = { k: 'if', test, a, b };
      for (const v of eaten) gone.add(v);
      for (const v of shared) into[v]--;
      return true;
    };
    if (p && q && p.a === q.a && p.b === q.b) return put(t.conditionalExpression(e.test, p.test, q.test), p.a, p.b, [e.a, e.b], [p.a, p.b]);
    if (p && q && p.a === q.b && p.b === q.a) return put(t.conditionalExpression(e.test, p.test, not(q.test)), p.a, p.b, [e.a, e.b], [p.a, p.b]);
    if (p && p.b === e.b) return put(join('&&', e.test, p.test), p.a, e.b, [e.a], [e.b]);
    if (p && p.a === e.b) return put(join('&&', e.test, not(p.test)), p.b, e.b, [e.a], [e.b]);
    if (q && q.a === e.a) return put(join('||', e.test, q.test), e.a, q.b, [e.b], [e.a]);
    if (q && q.b === e.a) return put(join('||', e.test, not(q.test)), e.a, q.a, [e.b], [e.a]);
    return false;
  };
  for (let more = true; more;) {
    more = false;
    for (const u of live) while (!gone.has(u) && fold(u)) more = true;
  }
}

/** 每片 try 前面放一个 try 节点，外面进来的都先到它；外面进来的去处不止一个的，在 try 里面按状态变量分 */
function placeTries(G: Graph): void {
  const { nodes, pieces } = G;
  if (!pieces.length) return;
  for (const p of pieces) p.node = nodes.push({ at: p.up!, order: 0, name: '', body: [], end: { k: 'exit' } }) - 1;
  const doors = new Map<Piece, number[]>(), states = new Map<Piece, Var>();
  /** u → v 依次进入的几片，和进入以后去哪 */
  const way = (u: number, v: number): { p: Piece; to: number }[] => {
    const out: { p: Piece; to: number }[] = [], top = common(nodes[u].at, nodes[v].at);
    for (let p = nodes[v].at, to = v; p !== top; to = p.node, p = p.up!) out.push({ p, to });
    return out.reverse();
  };
  const reached = reach(G);
  for (const u of reached) for (const v of succ(nodes[u].end)) for (const { p, to } of way(u, v)) {
    const d = doors.get(p);
    if (!d) doors.set(p, [to]); else if (!d.includes(to)) d.push(to);
  }
  // 里层的先做：外层的去处可能是里层的 try 节点，要先知道它的先后
  for (const p of [...pieces].reverse()) {
    const d = doors.get(p);
    if (!d) continue;
    d.sort((a, b) => nodes[a].order - nodes[b].order);
    const { order, name } = nodes[d[0]];
    let body = d[0];
    if (d.length > 1) {
      const v = new Var('state');
      states.set(p, v);
      G.vars.push(v);
      G.why.push('try 有 ' + d.length + ' 个入口（块 ' + d.map((x) => nodes[x].name).join('、') + '）');
      body = nodes.push({ at: p, order: order - 0.1, name, body: [], end: choose(v, d) }) - 1;
    }
    Object.assign(nodes[p.node], { order: order - 0.2, name, end: { k: 'try', piece: p, body, clause: p.clause } });
  }
  for (const u of reached) {
    const seen = new Map<number, number>();
    nodes[u].end = retarget(nodes[u].end, (v) => {
      const w = way(u, v);
      if (!w.length) return v;
      let s = seen.get(v);
      if (s === undefined) {
        const pre = w.flatMap(({ p, to }) => { const st = states.get(p); return st ? [assign(st.get(), t.numericLiteral(doors.get(p)!.indexOf(to)))] : []; });
        s = w[0].p.node;
        if (pre.length) s = nodes.push({ at: nodes[u].at, order: nodes[v].order - 0.3, name: nodes[u].name, body: pre, end: { k: 'goto', to: s } }) - 1;
        seen.set(v, s);
      }
      return s;
    });
  }
}

// ── 分析 ──

interface Info {
  /** 逆后序 */
  list: number[];
  /** 在 list 里第几个；走不到的是 -1 */
  num: Int32Array;
  from: number[][];
  idom: Int32Array;
  kids: number[][];
  /** 支配树里的区间 */
  lo: Int32Array;
  hi: Int32Array;
}
const dominates = (A: Info, a: number, b: number): boolean => A.lo[a] <= A.lo[b] && A.hi[b] <= A.hi[a];

/** more：另外连的边（只影响放在哪） */
function analyse(G: Graph, more: number[][]): Info {
  const { nodes } = G, n = nodes.length, edges: number[][] = [];
  // 后面的先走，逆后序里就是前面的在前
  const list = reversePostorder(G.start, (u) => (edges[u] = [...new Set([...succ(nodes[u].end), ...(more[u] ?? [])])].sort((a, b) => nodes[b].order - nodes[a].order || b - a)));
  const num = new Int32Array(n).fill(-1), from: number[][] = Array.from({ length: n }, () => []), idom = new Int32Array(n).fill(-1);
  list.forEach((u, i) => { num[u] = i; });
  for (let i = list.length - 1; i >= 0; i--) for (const v of edges[list[i]]) from[v].push(list[i]);
  idom[G.start] = G.start;
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 1; i < list.length; i++) {
      const v = list[i];
      let d = -1;
      for (let p of from[v]) {
        if (idom[p] < 0) continue;
        if (d < 0) { d = p; continue; }
        while (p !== d) if (num[p] > num[d]) p = idom[p]; else d = idom[d];
      }
      if (idom[v] !== d) { idom[v] = d; changed = true; }
    }
  }
  const kids: number[][] = Array.from({ length: n }, () => []), lo = new Int32Array(n).fill(-1), hi = new Int32Array(n).fill(-2);
  for (let i = 1; i < list.length; i++) kids[idom[list[i]]].push(list[i]);
  let clock = 0;
  const stack: [number, number][] = [[G.start, 0]];
  lo[G.start] = clock++;
  while (stack.length) {
    const f = stack[stack.length - 1];
    if (f[1] === kids[f[0]].length) { hi[f[0]] = clock++; stack.pop(); continue; }
    const v = kids[f[0]][f[1]++];
    lo[v] = clock++;
    stack.push([v, 0]);
  }
  return { list, num, from, idom, kids, lo, hi };
}

/** try 节点连到所有离开这片 try 的去处 */
function tryExits(G: Graph): number[][] {
  const { nodes } = G, out: number[][] = [], sets = new Map<number, Set<number>>();
  if (!G.pieces.length) return out;
  for (const u of reversePostorder(G.start, (x) => succ(nodes[x].end))) for (const v of succ(nodes[u].end)) {
    const top = common(nodes[u].at, nodes[v].at);
    for (let p = nodes[u].at; p !== top; p = p.up!) { const s = sets.get(p.node); if (s) s.add(v); else sets.set(p.node, new Set([v])); }
  }
  for (const [u, s] of sets) out[u] = [...s];
  return out;
}

/** finally 照原样写，要求它的 endfinally 都只能从 finally 里到 */
function finallyProblem(G: Graph, A: Info): string | null {
  for (const u of A.list) {
    const e = G.nodes[u].end;
    if (e.k === 'fin' && !dominates(A, e.piece.clause, u)) return 'finally（块 ' + G.nodes[e.piece.clause].name + '）的 endfinally（块 ' + G.nodes[u].name + '）从别处也到得了';
  }
  return null;
}

/** 互相走得到的一组组（Tarjan，不递归） */
function components(nodes: number[], next: (u: number) => number[]): number[][] {
  const index = new Map<number, number>(), low = new Map<number, number>(), on = new Set<number>(), path: number[] = [], out: number[][] = [];
  for (const r of nodes) {
    if (index.has(r)) continue;
    const stack: { u: number; s: number[]; i: number }[] = [];
    const open = (u: number): void => { low.set(u, index.size); index.set(u, index.size); path.push(u); on.add(u); stack.push({ u, s: next(u), i: 0 }); };
    open(r);
    while (stack.length) {
      const f = stack[stack.length - 1];
      if (f.i < f.s.length) {
        const v = f.s[f.i++];
        if (!index.has(v)) open(v); else if (on.has(v)) low.set(f.u, Math.min(low.get(f.u)!, index.get(v)!));
        continue;
      }
      stack.pop();
      if (stack.length) { const p = stack[stack.length - 1].u; low.set(p, Math.min(low.get(p)!, low.get(f.u)!)); }
      if (low.get(f.u) !== index.get(f.u)) continue;
      const c: number[] = [];
      for (let v = -1; v !== f.u;) { v = path.pop()!; on.delete(v); c.push(v); }
      out.push(c);
    }
  }
  return out;
}

/** 有几个入口的循环：前面加一个按状态变量分的节点，所有去入口的都先到它。做完以后每个循环只有一个入口 */
function untangle(G: Graph): void {
  const { nodes } = G, next = (u: number): number[] => succ(nodes[u].end);
  const work = [{ part: reversePostorder(G.start, next), head: -1 }];
  while (work.length) {
    const { part, head } = work.pop()!, within = new Set(part);
    for (const c of components(part, (u) => next(u).filter((v) => v !== head && within.has(v)))) {
      if (c.length === 1) continue;
      const set = new Set(c), doors = new Set<number>(), all = reversePostorder(G.start, next);
      for (const u of all) if (!set.has(u)) for (const v of next(u)) if (set.has(v)) doors.add(v);
      if (doors.size < 2) { work.push({ part: c, head: [...doors][0] ?? c[0] }); continue; }
      const list = [...doors].sort((a, b) => nodes[a].order - nodes[b].order), v = new Var('state'), first = nodes[list[0]];
      G.vars.push(v);
      G.why.push('循环有 ' + list.length + ' 个入口（块 ' + list.map((d) => nodes[d].name).join('、') + '）');
      const hub = nodes.push({ at: first.at, order: first.order - 0.05, name: first.name, body: [], end: choose(v, list) }) - 1;
      c.push(hub);
      for (const u of all) {
        const e = nodes[u].end, made = new Map<number, number>();
        nodes[u].end = retarget(e, (x) => {
          if (!doors.has(x)) return x;
          let s = made.get(x);
          if (s === undefined) {
            const at = e.k === 'try' ? e.piece : nodes[u].at;
            made.set(x, s = nodes.push({ at, order: nodes[x].order - 0.04, name: nodes[u].name, body: [assign(v.get(), t.numericLiteral(list.indexOf(x)))], end: { k: 'goto', to: hub } }) - 1);
            if (set.has(u)) c.push(s);
          }
          return s;
        });
      }
      work.push({ part: c, head: hub });
    }
  }
}

/** 支配树里每个节点带着多少语句 */
function weigh(G: Graph, A: Info): Float64Array {
  const size = new Float64Array(G.nodes.length);
  for (let i = A.list.length - 1; i >= 0; i--) { const u = A.list[i]; size[u] += 1 + G.nodes[u].body.length; if (i) size[A.idom[u]] += size[u]; }
  return size;
}

/** 名字 → 用到它的节点 */
function mentions(G: Graph, A: Info, names: Set<string>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  if (names.size) for (const u of A.list) {
    const { body, end: e } = G.nodes[u], here = new Set<string>();
    const look = (n: t.Node): void => eachNode(n, (x) => { if (t.isIdentifier(x) && names.has(x.name)) here.add(x.name); });
    body.forEach(look);
    if (e.k === 'if') look(e.test);
    if (e.k === 'switch') { look(e.on); e.cases.forEach((c) => look(c.test)); }
    for (const x of here) { const l = out.get(x); if (l) l.push(u); else out.set(x, [u]); }
  }
  return out;
}

/**
 * try 节点 → 一定写在这个 try 语句里面的节点：try 里的块、finally 里通到 endfinally 的、catch 的第一块和用到参数的。
 * try 在循环里，它们就也在循环里，哪怕不再回到循环开头
 */
function holdings(G: Graph, A: Info): Map<number, number[]> {
  const { nodes } = G, out = new Map<number, number[]>();
  const pieces = G.pieces.filter((p) => A.num[p.node] >= 0);
  for (const p of pieces) out.set(p.node, [p.clause]);
  const used = mentions(G, A, new Set(pieces.flatMap((p) => (typeof p.param === 'string' ? [p.param] : []))));
  for (const u of pieces.length ? A.list : []) {
    const { at, end: e } = nodes[u];
    if (at.region) out.get(at.node)!.push(u);
    if (e.k === 'fin') out.get(e.piece.node)!.push(u);
  }
  for (const p of pieces) {
    if (p.region!.handler < 0) continue;
    for (const v of succ(nodes[p.clause].end)) if (A.from[v].length === 1) out.get(p.node)!.push(v);
    if (typeof p.param === 'string') for (const u of used.get(p.param) ?? []) if (dominates(A, p.clause, u)) out.get(p.node)!.push(u);
  }
  return out;
}

/** 每个循环前面放一个循环节点，连到应该写在循环后面的出口；返回连的边 */
function placeLoops(G: Graph, A: Info, more: number[][]): number[][] {
  const { nodes } = G, latches = new Map<number, number[]>(), real: number[][] = [];
  for (const u of A.list) for (const v of succ(nodes[u].end)) {
    (real[v] ??= []).push(u);
    if (A.num[v] <= A.num[u]) { const l = latches.get(v); if (l) l.push(u); else latches.set(v, [u]); }
  }
  if (!latches.size) return more;
  const size = weigh(G, A), follow = new Map<number, number[]>(), held = holdings(G, A);
  for (const [x, tails] of latches) {
    const loop = new Set([x]), stack = [...tails, ...(held.get(x) ?? [])], exits = new Set<number>();
    let last = nodes[x].order;
    while (stack.length) {
      const u = stack.pop()!;
      if (loop.has(u)) continue;
      loop.add(u);
      last = Math.max(last, nodes[u].order);
      for (const p of real[u] ?? []) stack.push(p);
      for (const p of held.get(u) ?? []) stack.push(p);
    }
    for (const u of loop) for (const v of succ(nodes[u].end)) if (!loop.has(v) && dominates(A, x, v)) exits.add(v);
    /** u 的条件一边留在循环里、一边去 v */
    const by = (u: number, v: number): boolean => { const e = nodes[u].end; return e.k === 'if' && (e.a === v ? loop.has(e.b) : e.b === v && loop.has(e.a)); };
    const tail = tails.length === 1 && tails[0] !== x ? tails[0] : -1;
    // 写在循环后面的选一个：排在循环所有块后面的优先，再看是不是开头（while）、末尾（do-while）的条件出去的。
    // 其余只有一条来路的（找到了就返回）留在循环里
    const score = (v: number): number => (nodes[v].order > last ? 1000 : 0) + (by(x, v) ? 200 : 0) + (tail >= 0 && by(tail, v) ? 100 : 0) + Math.min(size[v], 99);
    let best = -1;
    for (const v of exits) if (best < 0 || score(v) > score(best) || (score(v) === score(best) && nodes[v].order < nodes[best].order)) best = v;
    follow.set(x, [...exits].filter((v) => v === best || A.from[v].length > 1));
  }
  const at = new Map<number, number>(), old = nodes.length;
  for (const x of follow.keys()) at.set(x, nodes.push({ at: nodes[x].at, order: nodes[x].order - 0.01, name: nodes[x].name, body: [], end: { k: 'loop', head: x } }) - 1);
  const via = (u: number, v: number): number => (at.has(v) && !dominates(A, v, u) ? at.get(v)! : v);
  const out: number[][] = [];
  for (const u of A.list) if (u < old) { nodes[u].end = retarget(nodes[u].end, (v) => via(u, v)); if (more[u]) out[u] = more[u].map((v) => via(u, v)); }
  for (const [x, f] of follow) out[at.get(x)!] = f.map((v) => at.get(v) ?? v);
  return out;
}

// ── 中间形式 ──

/** after：某个汇合点（它写在块 of 的后面）；cont：某个循环的下一轮；exit：函数结束；fin：某个 finally 的末尾 */
type Jump = { k: 'jump'; how: 'after' | 'cont'; to: number } | { k: 'jump'; how: 'exit' } | { k: 'jump'; how: 'fin'; piece: Piece };
interface Clause { tests: (t.Expression | null)[]; body: IR[]; /** 上一段会落进来 */ chained: boolean }
/** 跳转全部写明，没有「顺着往下走」：if 里面的总是走不到后面，所以不用 else，一条链多长都是平的 */
type IR =
  | { k: 'raw'; stmts: t.Statement[] }
  | Jump
  | { k: 'if'; test: t.Expression; neg: boolean; body: IR[] }
  | { k: 'block'; of: number; body: IR[] }
  | { k: 'loop'; of: number; body: IR[] }
  | { k: 'try'; piece: Piece; body: IR[]; clause: IR[] }
  | { k: 'switch'; on: t.Expression; literal: boolean; clauses: Clause[] };

interface Group { to: number; tests: (t.Expression | null)[] }
interface Groups { literal: boolean; groups: Group[] }
/** 去同一处的 case 放在一段。都是不同的字面量时先后没有关系，可以挪到一起；否则只合并挨着的 */
function groupsOf(e: End & { k: 'switch' }): Groups {
  const keys = e.cases.map((c) => literalKey(c.test)), literal = keys.every((k) => k !== null) && new Set(keys).size === keys.length;
  const groups: Group[] = [], by = new Map<number, Group>();
  for (const c of [...e.cases, { test: null, to: e.def }]) {
    const last = groups[groups.length - 1], g = literal ? by.get(c.to) : last?.to === c.to ? last : undefined;
    if (g) { g.tests.push(c.test); continue; }
    const made = { to: c.to, tests: [c.test] };
    groups.push(made);
    by.set(c.to, made);
  }
  return { literal, groups };
}

function toIR(G: Graph, A: Info, more: number[][]): IR[] {
  const { nodes } = G, heads = new Map<number, number>(), switches = new Map<number, Groups>(), deg = new Int32Array(nodes.length), size = weigh(G, A);
  for (const u of A.list) {
    const e = nodes[u].end;
    if (e.k === 'loop') heads.set(e.head, u);
    let out = succ(e);
    if (e.k === 'switch') { const g = groupsOf(e); switches.set(u, g); out = g.groups.map((x) => x.to); }
    for (const v of [...out, ...(more[u] ?? [])]) if (!dominates(A, v, u)) deg[v]++;
  }
  /** 去 v 要写的跳转；null 是接着写在这里 */
  const jump = (u: number, v: number): Jump | null =>
    heads.has(v) && heads.get(v) !== u ? { k: 'jump', how: 'cont', to: v } : deg[v] > 1 ? { k: 'jump', how: 'after', to: v } : null;

  /** 一段 case 落进下一段：汇合点的来路除了 switch 自己，都在同一段里 */
  const chain = (u: number, { literal, groups }: Groups): { order: Group[]; prev: Map<number, number>; next: Map<number, number> } => {
    const prev = new Map<number, number>(), next = new Map<number, number>(), index = new Map<number, number>(), twice = new Set<number>();
    groups.forEach((g, i) => { if (index.has(g.to)) twice.add(g.to); index.set(g.to, i); });
    for (const v of A.kids[u]) {
      if (deg[v] < 2 || !index.has(v) || twice.has(v)) continue;
      let s = -1;
      for (let p of A.from[v]) {
        if (p === u || dominates(A, v, p)) continue;
        while (A.idom[p] !== u) p = A.idom[p];
        s = s === -1 || s === p ? p : -2;
      }
      // s 也得写在 switch 里：只从 switch 来，或者也是落进来的
      if (s < 0 || !index.has(s) || twice.has(s) || next.has(s) || (deg[s] > 1 && !prev.has(s)) || (!literal && index.get(v) !== index.get(s)! + 1)) continue;
      prev.set(v, s);
      next.set(s, v);
    }
    const order: Group[] = [];
    for (const g of groups) if (!prev.has(g.to)) for (let v: number | undefined = g.to, x = g; v !== undefined; v = next.get(v)) { if (v !== g.to) x = groups[index.get(v)!]; order.push(x); }
    return { order, prev, next };
  };

  const top: IR[] = [], work: [number, IR[]][] = [[G.start, top]];
  while (work.length) {
    let [u, list] = work.pop()!;
    for (let next = u; next >= 0;) {
      u = next;
      next = -1;
      const { body, end: e } = nodes[u];
      if (body.length) list.push({ k: 'raw', stmts: body });
      const plan = e.k === 'switch' ? chain(u, switches.get(u)!) : null;
      const merges = A.kids[u].filter((v) => deg[v] > 1 && !plan?.prev.has(v));
      for (let i = merges.length - 1; i >= 0; i--) {
        const into: IR[] = [];
        list.push({ k: 'block', of: merges[i], body: into });
        work.push([merges[i], list]);
        list = into;
      }
      const to = (v: number, l: IR[]): void => { const j = jump(u, v); if (j) l.push(j); else work.push([v, l]); };
      switch (e.k) {
        case 'goto': { const j = jump(u, e.to); if (j) list.push(j); else next = e.to; break; }
        case 'if': {
          // 里面放跳转或短的一边；差不多长时放 then，和字节码的先后一致
          const ja = jump(u, e.a), jb = jump(u, e.b), neg = ja || jb ? !ja : size[e.a] > 2 * size[e.b] + 8, inside: IR[] = [];
          list.push({ k: 'if', test: e.test, neg, body: inside });
          to(neg ? e.b : e.a, inside);
          const rest = neg ? ja : jb;
          if (rest) list.push(rest); else next = neg ? e.a : e.b;
          break;
        }
        case 'switch': {
          const clauses = plan!.order.map((g): Clause => {
            const c: Clause = { tests: g.tests, body: [], chained: plan!.prev.has(g.to) }, after = plan!.next.get(g.to);
            let l = c.body;
            if (after !== undefined) { const into: IR[] = []; l.push({ k: 'block', of: after, body: into }); l = into; }
            if (c.chained) work.push([g.to, l]); else to(g.to, l);
            return c;
          });
          list.push({ k: 'switch', on: e.on, literal: switches.get(u)!.literal, clauses });
          break;
        }
        case 'exit': if (!endsFlow(body)) list.push({ k: 'jump', how: 'exit' }); break;
        case 'fin': list.push({ k: 'jump', how: 'fin', piece: e.piece }); break;
        case 'try': {
          const s = { k: 'try' as const, piece: e.piece, body: [] as IR[], clause: [] as IR[] };
          list.push(s);
          work.push([e.body, s.body], [e.clause, s.clause]);
          break;
        }
        case 'loop': { const into: IR[] = []; list.push({ k: 'loop', of: e.head, body: into }); list = into; next = e.head; break; }
      }
    }
  }
  return top;
}

// ── 写成语句 ──

/** 可以 break / continue 的一层：after 是它后面的位置，cont 是下一轮的位置；block 只能带标签跳 */
interface Open { kind: 'loop' | 'switch' | 'block'; after: number; cont: number; label: string | null }
const EXIT = 0;

class Writer {
  /** 位置的编号：0 是函数末尾 */
  private last = EXIT;
  private after: number[] = [];
  private cont: number[] = [];
  private fin = new Map<Piece, number>();
  private open: Open[] = [];
  private tries = new WeakSet<t.Node>();
  constructor(private fresh: (base: string) => string, private nameOf: (v: Var) => string) {}

  run(list: IR[]): t.Statement[] { return this.write(list, 0, EXIT, 0); }

  private where(j: Jump): number {
    return (j.how === 'exit' ? EXIT : j.how === 'fin' ? this.fin.get(j.piece) : j.how === 'after' ? this.after[j.to] : this.cont[j.to]) ?? -1;
  }
  /** list 第 i 个之前的位置 */
  private posAt(list: IR[], i: number, end: number): number {
    const s = list[i];
    return !s ? end : s.k === 'jump' ? this.where(s) : ++this.last;
  }

  /** 写 list 从 from 起的；end 是写完以后顺着往下走到的位置 */
  private write(list: IR[], from: number, end: number, depth: number): t.Statement[] {
    const out: t.Statement[] = [];
    for (let i = from; i < list.length; i++) {
      const s = list[i];
      if (s.k === 'raw') { for (const x of s.stmts) out.push(x); continue; }
      if (s.k === 'jump') { const p = this.where(s); if (p !== end) out.push(this.jump(p)); break; }
      if (s.k === 'if') { if (this.writeIf(s, list, i, end, depth, out)) break; continue; }
      const next = this.posAt(list, i + 1, end);
      if (s.k === 'block') { this.after[s.of] = next; for (const x of this.labelled(s.body, next, depth)) out.push(x); }
      else if (s.k === 'loop') out.push(this.writeLoop(s, next, depth));
      else if (s.k === 'try') out.push(this.writeTry(s, next, depth));
      else out.push(...this.writeSwitch(s, next, depth));
    }
    return out;
  }

  /** 里面有带标签 break 到 end 的，从第一句用到的起套上带标签的块 */
  private labelled(list: IR[], end: number, depth: number): t.Statement[] {
    const o: Open = { kind: 'block', after: end, cont: -1, label: null };
    this.open.push(o);
    const body = this.write(list, 0, end, depth);
    this.open.pop();
    if (!o.label) return body;
    const k = body.findIndex((s) => someInner(s, (x) => t.isBreakStatement(x) && x.label?.name === o.label));
    return [...body.slice(0, k), t.labeledStatement(t.identifier(o.label), t.blockStatement(body.slice(k)))];
  }

  /** 不带标签就能到 p 的跳转 */
  private plain(p: number): 'break' | 'continue' | 'return' | null {
    if (p === EXIT) return 'return';
    let inner = false;
    for (let i = this.open.length - 1; i >= 0; i--) {
      const o = this.open[i];
      if (o.kind === 'block') continue;
      if (!inner && o.after === p) return 'break';
      if (o.kind === 'loop') return o.cont === p ? 'continue' : null;
      inner = true;
    }
    return null;
  }
  private jump(p: number): t.Statement {
    const how = this.plain(p);
    if (how) return how === 'return' ? t.returnStatement() : how === 'break' ? t.breakStatement() : t.continueStatement();
    let pick: Open | null = null;
    const rank = (o: Open): number => (o.label ? 2 : 0) + (o.kind === 'block' ? 0 : 1);
    for (let i = this.open.length - 1; i >= 0; i--) { const o = this.open[i]; if ((o.after === p || o.cont === p) && (!pick || rank(o) > rank(pick))) pick = o; }
    if (!pick) throw new Error('流程图还原：跳转的去处不在外面几层里');
    const label = t.identifier(pick.label ??= this.fresh('L'));
    return pick.after === p ? t.breakStatement(label) : t.continueStatement(label);
  }

  /** list 里有没有跳到 p 的：0 没有，1 有，2 有的在更里层的循环或 switch 里 */
  private hits(list: IR[], p: number): 0 | 1 | 2 {
    let found: 0 | 1 = 0;
    const stack: [IR[], boolean][] = [[list, false]];
    while (stack.length) {
      const [l, deep] = stack.pop()!;
      for (const s of l) {
        if (s.k === 'jump') { if (this.where(s) === p) { if (deep) return 2; found = 1; } }
        else if (s.k === 'if' || s.k === 'block') stack.push([s.body, deep]);
        else if (s.k === 'loop') stack.push([s.body, true]);
        else if (s.k === 'try') stack.push([s.body, deep], [s.clause, deep]);
        else if (s.k === 'switch') for (const c of s.clauses) stack.push([c.body, true]);
      }
    }
    return found;
  }
  /** 从第 i 个起有多少句（带结构的算 3 句），数到 max 为止 */
  private bulk(list: IR[], i: number, max: number): number {
    let n = 0;
    for (; i < list.length && n < max; i++) { const s = list[i]; n += s.k === 'raw' ? s.stmts.length : s.k === 'jump' ? 0 : 3; }
    return n;
  }

  /** 返回 true：后面的都写进 else 里了 */
  private writeIf(s: IR & { k: 'if' }, list: IR[], i: number, end: number, depth: number, out: t.Statement[]): boolean {
    const last = s.body[s.body.length - 1], rest = i + 1 < list.length;
    let wrap = false;
    if (rest && depth < MAX_DEPTH) {
      const plain = this.plain(end) !== null;
      if (last.k === 'jump' && this.where(last) === end) {
        // 提前 continue / break / return，还是 else：里面短、后面长的提前跳走，其余用 else
        wrap = !(plain && (s.body.length === 1 ? !s.neg && this.bulk(list, i + 1, 3) >= 3 : this.bulk(s.body, 0, 4) <= 3 && this.bulk(list, i + 1, 8) >= 8));
      } else if (last.k !== 'raw' && last.k !== 'jump') wrap = this.hits([last], end) > 0;
      if (!wrap) { const h = this.hits(s.body, end); wrap = h === 2 || (h === 1 && !plain); }
    }
    const a = this.write(s.body, 0, wrap || !rest ? end : this.posAt(list, i + 1, end), depth + 1);
    const b = wrap ? this.write(list, i + 1, end, depth + 1) : [];
    for (const x of makeIf(s.test, s.neg, a, b)) out.push(x);
    return wrap;
  }

  private writeLoop(s: IR & { k: 'loop' }, after: number, depth: number): t.Statement {
    const o: Open = { kind: 'loop', after, cont: this.cont[s.of] = ++this.last, label: null };
    let body = s.body, top: t.Expression | null = null, bottom: t.Expression | null = null;
    /** 条件成立就只是跳走的，跳到哪 */
    const goes = (x: IR | undefined): number => (x?.k === 'if' && x.body.length === 1 && x.body[0].k === 'jump' ? this.where(x.body[0]) : -1);
    // while：第一句就是「不成立就出去」（可能套在汇合点的块里）
    let l = s.body;
    while (l[0]?.k === 'block') l = l[0].body;
    const first = l[0], x = body[body.length - 2], y = body[body.length - 1], p = goes(x), q = y.k === 'jump' ? this.where(y) : -1;
    if (first.k === 'if' && goes(first) === after) {
      top = first.neg ? first.test : not(first.test);
      l.splice(0, 1);
    } else if (x?.k === 'if' && ((p === o.cont && q === after) || (p === after && q === o.cont)) && !this.hits(body.slice(0, -2), o.cont)) {
      // do-while：最后是「成立就下一轮，不成立就出去」，而且没有别的 continue（它会先去求条件）
      const test = (p === o.cont) === x.neg ? not(x.test) : x.test;
      body = body.slice(0, -2);
      if (body.length) { bottom = test; o.cont = ++this.last; } else top = test;
    }
    this.open.push(o);
    const block = t.blockStatement(this.write(body, 0, o.cont, depth + 1));
    this.open.pop();
    const loop = top ? t.whileStatement(top, block) : bottom ? t.doWhileStatement(bottom, block) : t.forStatement(null, null, null, block);
    return o.label ? t.labeledStatement(t.identifier(o.label), loop) : loop;
  }

  private writeTry(s: IR & { k: 'try' }, next: number, depth: number): t.Statement {
    const p = s.piece, body = this.write(s.body, 0, next, depth + 1), only = body[0];
    let made: t.TryStatement;
    if (p.region!.fin >= 0 && !p.param) {
      const end = ++this.last;
      this.fin.set(p, end);
      const fin = t.blockStatement(this.labelled(s.clause, end, depth + 1));
      // try { try { … } catch { … } } finally { … } 写成一个
      made = body.length === 1 && t.isTryStatement(only) && this.tries.has(only) && !only.finalizer ? t.tryStatement(only.block, only.handler, fin) : t.tryStatement(t.blockStatement(body), null, fin);
    } else {
      const param = p.param === null ? null : t.identifier(typeof p.param === 'string' ? p.param : this.nameOf(p.param));
      made = t.tryStatement(t.blockStatement(body), t.catchClause(param, t.blockStatement(this.write(s.clause, 0, next, depth + 1))));
    }
    this.tries.add(made);
    return made;
  }

  private writeSwitch(s: IR & { k: 'switch' }, next: number, depth: number): t.Statement[] {
    const o: Open = { kind: 'switch', after: next, cont: -1, label: null };
    /** 什么都不做就出去的 */
    const idle = (c: Clause): boolean => !c.chained && c.body.length === 1 && c.body[0].k === 'jump' && this.where(c.body[0]) === next;
    const other = s.clauses.find((c) => c.tests.includes(null))!;
    const clauses = idle(other) ? s.clauses.filter((c) => !(idle(c) && (s.literal || (c === other && c.tests.length === 1)))) : s.clauses;
    if (!clauses.length) return effect([], s.on);
    this.open.push(o);
    const cases: t.SwitchCase[] = [];
    clauses.forEach((c, i) => {
      const body = this.write(c.body, 0, i + 1 < clauses.length ? ++this.last : next, depth + 1);
      c.tests.forEach((x, j) => cases.push(t.switchCase(x, j + 1 < c.tests.length ? [] : body)));
    });
    this.open.pop();
    const made = t.switchStatement(s.on, cases);
    return [o.label ? t.labeledStatement(t.identifier(o.label), made) : made];
  }
}

function makeIf(test: t.Expression, neg: boolean, a: t.Statement[], b: t.Statement[]): t.Statement[] {
  if (!a.length && !b.length) return effect([], test);
  if (!a.length || !b.length) {
    const body = a.length ? a : b, s = body[0];
    const bare = body.length === 1 && (t.isBreakStatement(s) || t.isContinueStatement(s) || t.isReturnStatement(s) || t.isThrowStatement(s));
    return [t.ifStatement((a.length > 0) === neg ? not(test) : test, bare ? s : t.blockStatement(body))];
  }
  const [x, y] = neg ? [b, a] : [a, b];
  return [t.ifStatement(test, t.blockStatement(x), y.length === 1 && t.isIfStatement(y[0]) ? y[0] : t.blockStatement(y))];
}

// ── 名字 ──

/** 用到 catch 参数的块不都在自己的 catch 里，或者同名的 catch 套着：参数写成 var，catch 一开头赋值。返回这些名字 */
function spreadParams(G: Graph, A: Info, all: string[]): string[] {
  const catches = new Map(all.map((x): [string, Piece[]] => [x, []])), spread = new Set<string>();
  for (const p of G.pieces) if (typeof p.param === 'string' && A.num[p.clause] >= 0) catches.get(p.param)!.push(p);
  for (const [x, us] of mentions(G, A, new Set(catches.keys()))) if (us.some((u) => !catches.get(x)!.some((p) => dominates(A, p.clause, u)))) spread.add(x);
  for (const [x, ps] of catches) {
    if (ps.some((p) => ps.some((q) => p !== q && dominates(A, p.clause, q.clause)))) spread.add(x);
    if (spread.has(x)) for (const p of ps) { const err = p.param = new Var('err'), c = G.nodes[p.clause]; c.body = [assign(t.identifier(x), err.get()), ...c.body]; }
  }
  return [...spread];
}

/** 没有给 fresh 时：避开图里出现过的名字 */
function namer(g: FlowGraph): (base: string) => string {
  if (g.fresh) return g.fresh;
  let used: Set<string> | null = null;
  return (base) => {
    if (!used) {
      const names = used = new Set<string>(), look = (n: t.Node): void => eachNode(n, (x) => { if (t.isIdentifier(x)) names.add(x.name); });
      for (const { body, end: e } of g.blocks.values()) {
        body.forEach(look);
        if (e.kind === 'if') look(e.test);
        if (e.kind === 'switch') { look(e.on); e.cases.forEach((c) => look(c.test)); }
      }
      for (const r of g.tries ?? []) if (r.param) names.add(r.param);
    }
    for (let i = base.length > 1 ? 0 : 1; ; i++) { const x = i ? base + i : base; if (!used.has(x)) { used.add(x); return x; } }
  };
}

export function structure(g: FlowGraph): Structured {
  const src = read(g), own = owners(src), fresh = namer(g), why: string[] = [];
  interface Built { G: Graph; A: Info; more: number[][] }
  const build = (native: boolean): Built | string => {
    const G = assemble(src, own, native);
    if (typeof G === 'string') return G;
    const more = tryExits(G), A = analyse(G, more);
    return (native ? finallyProblem(G, A) : null) ?? { G, A, more };
  };
  let made = build(true);
  if (typeof made === 'string') { why.push(made); made = build(false) as Built; }
  let { A, more } = made;
  const { G } = made;
  // 有往回走的边，去的又不是支配它的节点：循环有几个入口
  if (A.list.some((u) => succ(G.nodes[u].end).some((v) => A.num[v] <= A.num[u] && !dominates(A, v, u)))) {
    untangle(G);
    A = analyse(G, more = tryExits(G));
  }
  why.push(...G.why);
  A = analyse(G, more = placeLoops(G, A, more));
  const spread = spreadParams(G, A, (g.tries ?? []).flatMap((r) => r.param ?? [])), names = new Map<Var, string>();
  const nameOf = (v: Var): string => { let x = names.get(v); if (x === undefined) { names.set(v, x = fresh(v.base)); for (const i of v.ids) i.name = x; } return x; };
  const body = new Writer(fresh, nameOf).run(toIR(G, A, more));
  G.marks.forEach(nameOf);
  const vars = [...spread, ...G.vars.map(nameOf)];
  if (vars.length) body.unshift(t.variableDeclaration('var', vars.map((x) => t.variableDeclarator(t.identifier(x)))));
  return why.length ? { body, fallback: true, reason: [...new Set(why)].join('；') } : { body, fallback: false };
}
