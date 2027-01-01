/**
 * 2027-01-01 JSVMP 升级：把抽象执行推出来的指令表（vm-ops.ts）接到 jsvmp.ts 的识别结果上。
 *   - 老规则认出的：结果照旧，补上每条指令的含义；几条指令挤在一个分支里的（嵌套三元），换成逐条的；
 *   - 老规则认不出、推得出而且过了门槛的：加进来；和认出的共用同一份写死的字节码的，也算；
 *   - 每条都看懂了、却几乎没有对程序的值做运算也不按它跳的：不是虚拟机，去掉（2027-01-01 反例里有 5 个是老规则误报的）。
 */
import * as t from '@babel/types';
import { Res, isPrim, type V } from './vm-machine.js';
import { scanVms, notVm, opText, type Found, type VmModel, type VmOp } from './vm-ops.js';
import type { Session } from './vm-find.js';
import type { VmHandler, VmInterpreter, VmOpKind } from './vm-types.js';

/** cell 的写法拆成变量名和后面的成员 */
const rootOf = (path: string): { root: string; rest: string } => { const m = /^([^.[]+)(.*)$/s.exec(path)!; return { root: m[1], rest: m[2] }; };

/** 在 at 这个位置、页面里的原名写法；那里看不到这个变量（被同名的遮住）就给 null */
function pageExpr(ses: Session, v: V, at: t.Node): string | null {
  const visible = (w: { layout: any; slot: number }): string | null => {
    const name = w.layout.names[w.slot] as string;
    const r = ses.unit.resolve(ses.unit.scopeAround(at), name);
    return r && r.scope.layout === w.layout && r.slot === w.slot ? name : null;
  };
  const go = (x: V): string | null => {
    if (isPrim(x)) return typeof x === 'string' ? JSON.stringify(x) : String(x);
    if (!(x instanceof Res)) return null;
    const two = (f: (a: string, b: string) => string): string | null => { const a = go(x.a[0]), b = go(x.a[1]); return a === null || b === null ? null : f(a, b); };
    switch (x.op) {
      case 'cell': { const { root, rest } = rootOf(x.x); if (root === 'this') return 'this' + rest; const w = ses.roots.get(root), n = w ? visible(w) : null; return n === null ? null : n + rest; }
      case 'lin': { const b = go(x.a[0]); return b === null ? null : b + (x.x < 0 ? '-' + -x.x : '+' + x.x); }
      case 'table': { const k = ses.tableName(x), w = k ? ses.roots.get(k) : null; return w ? visible(w) : null; }
      case 'elem': return two((a, b) => (x.x ? a + '.' + x.x + '(' + b + ')' : a + '[' + b + ']'));
      case 'part': return two((a, b) => a + '[' + b + ']');
      case 'bin': return two((a, b) => '(' + a + ' ' + x.x + ' ' + b + ')');
      case 'un': { const a = go(x.a[0]); return a === null ? null : x.x + (x.x.length > 1 ? ' ' : '') + a; }
      case 'num': { const a = go(x.a[0]); return a === null ? null : '+' + a; }
      case 'call': { const f = x.a[0]; if (!(f instanceof Res) || f.op !== 'builtin') return null; const args = x.a.slice(2).map(go); return args.some((a) => a === null) ? null : f.x + '(' + args.join(', ') + ')'; }
      default: return null;
    }
  };
  const s = go(v);
  return s && /^\(.*\)$/s.test(s) && balanced(s.slice(1, -1)) ? s.slice(1, -1) : s;
}
const balanced = (s: string): boolean => { let d = 0; for (const c of s) { if (c === '(') d++; else if (c === ')' && --d < 0) return false; } return d === 0; };

/** 选择值里取字节码的那个节点 */
function fetchNode(v: V): t.Node | null { const seen = new Set<number>(); const go = (x: V): t.Node | null => { if (!(x instanceof Res) || seen.has(x.id)) return null; seen.add(x.id); if (x.op === 'elem') return x.n; for (const y of x.a) { const r = go(y); if (r) return r; } return null; }; return go(v); }

/** 取指的那一句：停在它前面，指针还指着这条指令 */
function fetchStatement(ses: Session, f: Found): t.Statement | null {
  const u = ses.unit, loop = f.site.loop ?? f.site.fn;
  const inside = (n: t.Node): boolean => { for (let p: t.Node | null = n; p; p = u.parentOf(p)) if (p === loop) return true; return false; };
  const stmtOf = (n: t.Node): t.Statement | null => { for (let p: t.Node | null = n; p && p !== loop; p = u.parentOf(p)) if (t.isStatement(p) && !t.isBlockStatement(p)) return p; return null; };
  const n = fetchNode(f.model.sel);
  if (n && inside(n) && u.enclosingFunction(n) === f.site.fn) return stmtOf(n);
  // 取指写在别的函数里（next()、this.read()）：循环里调用它的那一句
  const fn: any = n ? u.enclosingFunction(n) : null;
  const holder: any = fn ? u.parentOf(fn) : null;
  const name = fn?.id?.name ?? (fn && t.isIdentifier(fn.key) ? fn.key.name : holder && t.isVariableDeclarator(holder) && t.isIdentifier(holder.id) ? holder.id.name : holder && t.isObjectProperty(holder) && t.isIdentifier(holder.key) ? holder.key.name : holder && t.isAssignmentExpression(holder) && t.isMemberExpression(holder.left) && t.isIdentifier(holder.left.property) ? holder.left.property.name : null);
  let hit: t.Node | null = null;
  const go = (x: any): void => {
    if (hit || !x || typeof x.type !== 'string') return;
    if (t.isCallExpression(x)) { const c = x.callee; if ((t.isIdentifier(c) && c.name === name) || (t.isMemberExpression(c) && t.isIdentifier(c.property) && !c.computed && c.property.name === name)) { hit = x; return; } }
    if (t.isFunction(x) && x !== loop) return;
    for (const k of t.VISITOR_KEYS[x.type] ?? []) { const v = x[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
  };
  if (name) go(loop);
  const s = hit ? stmtOf(hit) : null;
  if (s) return s;
  const at = f.site.at;
  return t.isStatement(at) && !t.isBlockStatement(at) ? at : stmtOf(at);
}

const stmtsOf = (n: t.Node | null): t.Node[] => (!n ? [] : t.isSwitchCase(n) ? n.consequent : t.isFunction(n) ? (t.isBlockStatement(n.body) ? n.body.body : [n.body]) : t.isBlockStatement(n) ? n.body : [n]);

/** 表分发：处理函数里状态对象叫什么 */
function stateParamOf(f: Found, node: t.Node | null, base: string | null): string | null {
  if (f.site.kind !== 'table' || !base || !node || !t.isFunction(node)) return null;
  if (base === 'this') return 'this';
  const p = node.params[0];
  return t.isIdentifier(p) ? p.name : null;
}

function handlerOf(ses: Session, f: Found, o: VmOp, base: string | null): VmHandler | null {
  const node = o.node ?? (f.site.at as t.Node);
  let stmts = stmtsOf(node);
  // 几个 case 共用一段：代码在后面那个 case 里
  if (t.isSwitchCase(node) && !stmts.length) { const sw = ses.unit.parentOf(node); if (t.isSwitchStatement(sw)) for (let i = sw.cases.indexOf(node); i < sw.cases.length && !stmts.length; i++) stmts = sw.cases[i].consequent; }
  const first = stmts[0], last = stmts[stmts.length - 1];
  return { labels: o.labels, node, kind: o.kind, detail: o.detail, detailNode: null, operands: o.operands, operandFrom: [], stateParam: stateParamOf(f, node, base),
    start: t.isFunction(node) ? node.start ?? null : first?.start ?? null, end: t.isFunction(node) ? node.end ?? null : last?.end ?? null, stmts, sem: semOf(ses, o) };
}
function semOf(ses: Session, o: VmOp): NonNullable<VmHandler['sem']> {
  return { text: opText(o.text), pops: o.pops, pushes: o.pushes, width: o.width, varies: o.varies, popsAs: o.popsAs, pushesAs: o.pushesAs, reads: o.reads,
    render: (show) => opText(o.text, (name) => { const w = ses.roots.get(name), d = w ? ses.outer.declOf(w.layout, w.slot) : null; return d ? show(d) : name.replace(/\$\d+$/, (m) => (w ? '' : m)); }) };
}

const count = (hs: VmHandler[]): Partial<Record<VmOpKind, number>> => { const r: Partial<Record<VmOpKind, number>> = {}; for (const h of hs) r[h.kind] = (r[h.kind] ?? 0) + 1; return r; };

function stackText(ses: Session, m: VmModel, at: t.Node): { arr: string | null; at: VmInterpreter['stackAt'] } {
  const k = m.stack;
  if (!k) return { arr: null, at: null };
  const arr = pageExpr(ses, k.arr, at);
  if (arr === null) return { arr: null, at: null };
  if (k.method) return { arr, at: null };
  const ptr = pageExpr(ses, k.ptr, at);
  if (ptr === null) return { arr, at: null };
  const off = (d: number): string => arr + '[' + ptr + (d === 0 ? '' : d < 0 ? '-' + -d : '+' + d) + ']';
  return { arr, at: { top: off(k.top), second: off(k.top - k.dir), depth: ptr } };
}

/** 岔路太多、步数用完，没有走完的指令：写出来是哪几条，别让人以为漏了 */
function unfinished(m: VmModel): string[] {
  const l = m.ops.filter((o) => o.leaves.some((x) => x.cut)).map((o) => o.labels.join('/') + '（' + o.why + '）');
  return l.length ? ['没有看懂的操作码：' + l.slice(0, 6).join('、') + (l.length > 6 ? ' 等 ' + l.length + ' 条' : '')] : [];
}

function build(ses: Session, f: Found, level: 'high' | 'medium'): VmInterpreter | null {
  const { model: m, site } = f;
  const fetch = fetchStatement(ses, f);
  if (!fetch) return null;
  const nodeOf = (v: V): t.Node => { if (v instanceof Res && v.op === 'cell') { const { root, rest } = rootOf(v.x); const w = ses.roots.get(root), d = w ? ses.outer.declOf(w.layout, w.slot) : null; if (!rest && d) return d; const s = d ? withRest(d, rest) : root === 'this' ? withRest(t.thisExpression(), rest) : null; if (s) return s; } if (v instanceof Res && v.op === 'table') { const k = ses.tableName(v), w = k ? ses.roots.get(k) : null; const d = w ? ses.outer.declOf(w.layout, w.slot) : null; if (d) return d; } return t.identifier(pageExpr(ses, v, fetch) ?? '…'); };
  const pc = pageExpr(ses, m.pc, fetch) ?? m.pc.x, program = pageExpr(ses, m.program, fetch) ?? '…', opcode = pageExpr(ses, m.opcode, fetch) ?? '';
  const base = /^(.*)\.[^.]+$/s.exec(pc)?.[1] ?? null;
  const handlers = m.ops.map((o) => handlerOf(ses, f, o, base)).filter((x): x is VmHandler => !!x);
  const st = stackText(ses, m, fetch);
  const length = m.program.op === 'table' ? (m.program.x as number) : ses.lengths.get(String(m.program.x)) ?? null;
  const fn: any = site.fn, holder: any = ses.unit.parentOf(fn);
  const name = fn.id?.name ?? (fn.key && t.isIdentifier(fn.key) ? fn.key.name : t.isVariableDeclarator(holder) && t.isIdentifier(holder.id) ? holder.id.name : t.isAssignmentExpression(holder) && t.isMemberExpression(holder.left) && t.isIdentifier(holder.left.property) ? holder.left.property.name : t.isAssignmentExpression(holder) && t.isIdentifier(holder.left) ? holder.left.name : null);
  const fa = f.facts;
  const evidence = ['取指 ' + (opcode || program + '[' + pc + ']'), fa.ops + ' 条指令，看懂 ' + fa.understood + ' 条', fa.operands + ' 条另外读操作数',
    ...(st.arr ? [fa.stackOps + ' 条用操作数栈 ' + st.arr] : []), ...(fa.regOps ? [fa.regOps + ' 条读写寄存器、变量'] : []),
    '对程序的值做 ' + fa.calcs + ' 种运算', fa.toOperand + ' 条跳到操作数给的位置，其中 ' + fa.onValue + ' 条看程序的值决定跳不跳',
    length === null ? '字节码运行时组装，长度未知' : '字节码是源码里写死的 ' + length + (m.program.a.length ? ' 项' : ' 个字符'), ...unfinished(m)];
  return hold({
    dispatch: site.kind === 'tree' ? 'if-tree' : site.kind, confidence: level, fnName: name, fn, loop: site.loop ?? fn, fetch, pc, program, opcode, stack: st.arr, stackAt: st.at,
    pcNode: nodeOf(m.pc), programNode: nodeOf(m.program), stackNode: m.stack ? nodeOf(m.stack.arr) : null, stateBase: site.kind === 'table' ? base : null,
    handlers, histogram: count(handlers), streams: [program + '[' + pc + ']', ...m.streams.map((x) => (pageExpr(ses, x.arr, fetch) ?? '…') + '[' + (pageExpr(ses, x.ptr, fetch) ?? '…') + ']')], operandHelpers: [], evidence, programLength: length, family: null, noteAt: fetchNode(m.sel),
  }, f);
}
/** 变量后面接成员：d 是声明处的名字节点，改名以后跟着变 */
function withRest(d: t.Expression, rest: string): t.Expression {
  let e: t.Expression = d;
  for (const x of rest.matchAll(/\.([^.[\]]+)|\[([^[\]]+)\]/g)) e = x[1] !== undefined ? t.memberExpression(e, t.identifier(x[1])) : t.memberExpression(e, /^\d+$/.test(x[2]) ? t.numericLiteral(Number(x[2])) : t.stringLiteral(x[2]), true);
  return e;
}

/** 推出来的模型带着整台机器：不可枚举，免得被打印、复制出去 */
function hold(v: VmInterpreter, f: Found): VmInterpreter { Object.defineProperty(v, 'model', { value: f, enumerable: false, configurable: true }); return v; }

export function attachModels(ast: t.File, old: VmInterpreter[]): VmInterpreter[] {
  let scan: ReturnType<typeof scanVms>;
  try { scan = scanVms(ast, new Set(old.map((v) => v.loop))); } catch { return old; }
  const { found, session } = scan;
  if (!session || !found.length) return old;
  const byLoop = new Map<t.Node, Found>();
  for (const f of found) { const k = f.site.loop ?? f.site.fn; if (!byLoop.get(k)?.level) byLoop.set(k, f); }
  const out: VmInterpreter[] = [];
  const programs = new Set<V>();
  const seen = new Set<t.Node>();
  for (const v of old) {
    // 同一个循环、同一个指针认了两次的（函数表在一句里取了两回），留一个
    if (seen.has(v.loop) && out.some((x) => x.loop === v.loop && x.pc === v.pc && x.program === v.program)) continue;
    seen.add(v.loop);
    const f = byLoop.get(v.loop);
    if (!f) { out.push(v); continue; }
    byLoop.delete(v.loop);
    // 同一组里跟着组长认的、字节码写死在源码里的，不否决
    if (notVm(f.facts) && !v.family?.lead && f.model.program.op !== 'table') continue;
    hold(v, f);
    programs.add(f.model.program);
    // 操作数另有一条流的、几个解释器成一组的（瑞数）：每个分支是一句普通语句，老规则写得更细，不动
    if (v.streams.length < 2 && !v.family?.lead) attach(session, v, f);
    out.push(v);
  }
  // 循环外面又套一层的（外层只管重新进来），老规则两层各认了一次：留推得出的那个
  for (let i = out.length - 1; i >= 0; i--) if (!out[i].model && out.some((x) => x.model && x.fn === out[i].fn && x.pc === out[i].pc && x.program === out[i].program)) out.splice(i, 1);
  const rest = [...byLoop.values()];
  for (const f of rest) if (f.level) programs.add(f.model.program);
  for (const f of rest) {
    const level = f.level ?? (f.model.program.op === 'table' && programs.has(f.model.program) && f.facts.understood >= f.facts.ops * 0.8 && f.facts.stackOps + f.facts.regOps > 0 ? 'medium' as const : null);
    const v = level ? build(session, f, level) : null;
    if (v) out.push(v);
  }
  return out.sort((a, b) => (a.loop.start ?? 0) - (b.loop.start ?? 0));
}

/** 老规则认出的：补上含义。推出来的更细（一个分支里挤着几条指令）就换成逐条的 */
function attach(ses: Session, v: VmInterpreter, f: Found): void {
  const ops = f.model.ops;
  if (f.facts.understood >= ops.length * 0.9 && ops.length > v.handlers.length) {
    const base = v.stateBase;
    v.handlers = ops.map((o) => handlerOf(ses, f, o, base)).filter((x): x is VmHandler => !!x);
    const fresh = build(ses, f, f.level ?? v.confidence);
    if (fresh) v.evidence = fresh.evidence;
  } else {
    v.evidence.push(...unfinished(f.model));
    for (const h of v.handlers) {
      const o = ops.find((x) => x.labels.some((l) => h.labels.includes(l)));
      if (!o || !o.understood) continue;
      h.sem = semOf(ses, o);
      if (h.kind === 'other' && o.kind !== 'other') { h.kind = o.kind; h.detail = o.detail; }
    }
  }
  // 两层分发的（switch (o & 3) 里面再 switch (o >> 2)），老规则给的取法只有外面一层：记录时 20 条指令只分得出 4 种
  if (f.model.opcode !== f.model.sel) { const e = pageExpr(ses, f.model.opcode, v.fetch); if (e) v.opcode = e; else v.evidence.push('分发有两层，记录到的操作码只是外面一层'); }
  v.histogram = count(v.handlers);
  if (f.level === 'high') v.confidence = 'high';
  v.noteAt = fetchNode(f.model.sel);
  // 栈是「数组 + 指针」的，老规则认不出来，有时还认成了别的数组
  if (f.model.stack && (!v.stack || !f.model.stack.method)) { const st = stackText(ses, f.model, v.fetch); if (st.arr) { v.stack = st.arr; v.stackAt = st.at; const { root, rest } = rootOf(f.model.stack.arr.x); const w = ses.roots.get(root), d = w ? ses.outer.declOf(w.layout, w.slot) : null; v.stackNode = d ? withRest(d, rest) : null; } }
}
