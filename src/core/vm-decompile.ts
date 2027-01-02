/**
 * 2027-01-01 JSVMP 升级第 4 步：把字节码翻成 JS 代码（docs/OB-Recover-JSVMP升级-开发流程.md）。
 *
 * 1. 认出解释器、推出每条指令做什么（vm-ops.ts）。
 * 2. 找从哪里开始执行字节码：调用解释器的地方，从里往外试，参数够用（知道从第几格开始）的那一处就是。
 *    解释器就写在程序函数里的（京东），函数自己就是。
 * 3. 沿字节码走一遍，得到一块块残余运算（vm-lift.ts），拼成式子（vm-exprs.ts），还原 if / while / try（vm-structure.ts）。
 * 4. 写回原来的脚本：调用解释器的地方换成翻出来的函数，不再用到的解释器、字节码删掉。别的代码不动。
 *
 * 5. 和原来的脚本各执行一遍，做的事一样的才算核对过（vm-verify.ts）。
 *
 * 翻不出来的函数写明原因，调用它会抛错，不猜。
 */
import * as t from '@babel/types';
import { fillCalls, type KnownCalls } from './known-calls.js';
import { parseCode } from './parser.js';
import { generateCode } from './generator.js';
import { Unit, Unsupported } from './vm-code.js';
import { Fail, Ref, Res, Var, type Finder, type State, type V, type VarTable } from './vm-machine.js';
import { companions, scanVms } from './vm-ops.js';
import type { Found } from './vm-types.js';
import { World, atEntry, type Lifted } from './vm-lift.js';
import { paramVars, toFlow, type ExprCtx } from './vm-exprs.js';
import { structure } from './vm-structure.js';
import { polish } from './vm-polish.js';
import { applyReadableNames } from './readable-names.js';
import { decoded, isBrowserName, slotsOf, verifyVm, type Origin } from './vm-verify.js';
import { missing, plant, type VmNeed } from './vm-given.js';
import { prune } from './vm-prune.js';
import { debugOf, type Placed } from './vm-debug.js';
import type { VmDebug } from './vm-places.js';

export interface VmDecompileResult {
  /** 能单独运行的脚本：代替原来的脚本运行，效果一样 */
  code: string;
  functions: { id: string; name: string; line: number; cells: number; /** differs：和原来的做的事不一样，翻错了 */ state: 'checked' | 'unchecked' | 'partial' | 'failed' | 'differs'; why: string }[];
  /** 源码里没有字节码：要在取指那一句（源码里的位置，从 0 数）从页面读什么 */
  needs: { offset: number; items: VmNeed[] } | null;
  notes: string[];
  reason?: string;
  /** 翻出来的代码和字节码怎么对上：下断点、停下时看变量用（vm-places.ts） */
  debug?: VmDebug;
}

export interface VmDecompileOptions {
  /**
   * 混淆器的取字符串函数算出来的值：那次调用在源码里的开头 → 值。分发就要用到它们的（if (表[f(0x209, 'Q&F*')](操作码, 29))），没有这些认不出解释器；
   * 它第一次调用时把自己换掉、字符串表还要先转到位，在这里算太慢。只换掉那次调用，别的位置不变
   */
  strings?: KnownCalls;
  /** 最多用多久 */
  ms?: number;
  /** 翻完以后核对最多用多久；0：不核对 */
  checkMs?: number;
  /** 做到哪一步了。all 是 0：还不知道一共有几个 */
  onStep?: (text: string, done: number, all: number) => void;
  /** 代码写好了、还没核对的时候先给一份：核对完代码不变，只有每个函数的状态变 */
  onCode?: (r: VmDecompileResult) => void;
}

/** 一个翻出来的函数：写在语法树的哪个节点上 */
interface Made { node: t.Node; /** 在哪个开始的地方里面（见 Root.at） */ home: t.Node | null; /** 从第几格开始；它的字节码是总表里的第几份（每个函数一份字节码的） */ entry: number | null; table: number | null; /** 在源码哪里造的、带着哪些固定的值：核对时用来和原来那边的对上 */ born: Omit<Origin, 'fn'> | null; cells: number; state: 'unchecked' | 'partial' | 'failed'; why: string }

/** 从哪里开始的一段：at 是原来调用解释器的地方（或者自带解释器的函数）；ran：执行它用到了哪些解释器 */
interface Root { at: t.Node; got: Lifted; ran: Set<t.Node> }

const FN = (n: any): n is t.Function => t.isFunction(n);
/** 只说明「这里不是入口」，不说明翻不了的原因：后面有更具体的就用后面的 */
const VAGUE = /^(?:按算不出来的值分发|没有走到字节码|走了很久没有走到字节码)$/;

export function decompileVms(source: string, values?: Record<string, unknown>, { ms = 60_000, checkMs = 30_000, onStep = () => undefined, onCode, strings }: VmDecompileOptions = {}): VmDecompileResult {
  const none = (reason: string): VmDecompileResult => ({ code: '', functions: [], needs: null, notes: [], reason });
  let ast: t.File;
  try { ast = parseCode(source); } catch (e) { return none('源码解析不了：' + String((e as Error).message ?? e).slice(0, 120)); }
  if (strings) fillCalls(ast, strings);
  const held = values ? plant(ast, values) : null;
  onStep('认解释器', 0, 0);
  const { found, session } = scanVms(ast);
  // 至少有一个够得上标准；同一份脚本里别的（每个函数自带一个解释器，用到的指令少）也一起翻
  const vms = session && found.some((f) => f.level) ? [...found, ...companions(ast, found, session)] : [];
  if (!session || !vms.length) return none('没有认出字节码解释器');
  const world = new World(session, vms.map((f) => f.model), held?.given ?? null);
  world.deadline = Date.now() + ms;
  onStep('走字节码', 0, 0);
  world.onLift = (n) => onStep('走字节码', n, 0);
  const work = new Work(world, vms, ast, onStep);
  return work.run(source, checkMs, values, held, onCode);
}

class Work {
  private readonly unit: Unit;
  private readonly made: Made[] = [];
  private readonly notes = new Set<string>();
  private readonly names: Names;
  private readonly interps: Set<t.Node>;
  constructor(private readonly w: World, private readonly vms: Found[], private readonly ast: t.File, private readonly onStep: NonNullable<VmDecompileOptions['onStep']>) {
    this.unit = w.unit;
    this.names = new Names(ast);
    this.interps = new Set(vms.map((v) => v.site.fn));
  }

  run(source: string, checkMs: number, values?: Record<string, unknown>, held: ReturnType<typeof plant> | null = null, onCode?: VmDecompileOptions['onCode']): VmDecompileResult {
    const before = prune.defs(this.unit, this.ast, this.w);
    const early = values ? null : this.needs(true);
    if (early) return { code: '', functions: [], needs: early, notes: [] };
    const roots = this.roots();
    if (!roots.length) {
      const why = this.why || '找不到从哪里开始执行字节码', needs = values || !this.blind ? null : this.needs();
      return { code: '', functions: [], needs, notes: [...this.notes], ...(needs ? {} : { reason: values ? '读到了网页里的数据，还是走不通：' + why : why }) };
    }
    this.onStep('写代码', 0, roots.length);
    for (const [i, r] of roots.entries()) { this.replace(r); this.onStep('写代码', i + 1, roots.length); }
    before.sweep();
    this.leftover(new Set(roots.flatMap((r) => [...r.ran])));
    this.strings(roots, source);
    const ids = this.identifiers();
    applyReadableNames(this.ast, { counters: true, only: this.names.made });
    this.named = new Map([...ids].map(([n, x]) => [n, x.name]));
    // 核对用的那份还留着占位的名字：两边读到的是同一份数据
    const draft = held ? generateCode(this.ast) : '';
    held?.restore(this.ast.program);
    const code = generateCode(this.ast), { functions, starts, born, root } = this.lines(code), debug = this.debug(root);
    if (checkMs > 0) onCode?.({ code, functions: functions.map((f) => ({ ...f })), needs: null, notes: [...this.notes], debug });
    if (checkMs > 0) this.check(source, draft || code, functions, draft ? this.lines(draft).starts : starts, born, checkMs, values);
    return { code, functions, needs: null, notes: [...this.notes], debug };
  }

  /** 写好的各段；翻译时编的名字 → 最后显示的名字 */
  private readonly placed: Gen['placed'] = [];
  private named = new Map<string, string>();
  /** 编的名字各不相同：每个找一处，改名以后看它变成什么 */
  private identifiers(): Map<string, t.Identifier> {
    const out = new Map<string, t.Identifier>(), mine = this.names.made;
    const go = (n: any): void => { if (!n || typeof n.type !== 'string') return; if (n.type === 'Identifier' && mine.has(n.name) && !out.has(n.name)) out.set(n.name, n); for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); } };
    go(this.ast.program);
    return out;
  }
  /** 下断点、停下时看变量要用的。造不出来不影响代码 */
  private debug(root: t.Node): VmDebug | undefined {
    const ids = idsOf(this.made);
    try { return debugOf(this.w, this.ast, root, this.placed.map(({ slot, ...x }) => ({ ...x, id: slot ? ids.get(slot) ?? '' : '', node: slot?.node ?? null })), this.named); } catch { return undefined; }
  }

  /** 还留在脚本里的解释器：它执行的字节码没有翻。翻过的还留着，是因为挂在全局对象上，别的脚本可能还要用 */
  private leftover(ran: Set<t.Node>): void {
    const go = (n: any): void => {
      if (!n || typeof n.type !== 'string') return;
      if (this.interps.has(n) && ran.has(n)) { this.notes.add('解释器还留在脚本里：它挂在全局对象上，别的脚本可能也要用它执行字节码'); return; }
      if (this.interps.has(n) && !this.made.some((m) => m.node === n)) this.made.push({ home: null, node: n, entry: null, table: null, born: null, cells: 0, state: 'failed', why: this.whys.get(n) ?? (this.why || '找不到从哪里开始执行') });
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
    };
    go(this.ast.program);
  }

  /** 字节码不在这个脚本里：要从网页读什么 */
  private needs(first = false): VmDecompileResult['needs'] {
    const { outer, m, ses } = this.w, calls = (f: t.Function): t.Node[] => [...this.callsOf(new Set(this.namesOf(f)))];
    const at = (...[layout, slot]: Parameters<typeof outer.value> extends [unknown, ...infer R] ? R : never): V | null => { try { return outer.value(m, layout, slot)?.v ?? null; } catch (e) { if (e instanceof Fail || e instanceof Unsupported) return null; throw e; } };
    const empty = (v: V | null): boolean => { const h = v instanceof Ref ? m.base.get(v.id) : null; return h?.cls === 'arr' && !m.lengthOf(h); };
    return missing({
      unit: this.unit, outer, vms: this.vms, rootOf: (name) => ses.roots.get(name) ?? null, calls: this.tried,
      callsTo: (f) => { const c = this.iife(f); return [...(c ? [c] : []), ...calls(f)]; }, once: (f) => !!this.iife(f) || !calls(f).length,
      known: (layout, slot) => { const v = at(layout, slot); return v !== null && !(v instanceof Res) && !empty(v); }, hollow: (layout, slot) => empty(at(layout, slot)),
      text: (k) => this.text(k), standard: isBrowserName,
    }, first);
  }

  // ---- 从哪里开始 ----
  /** 试过的调用 */
  private readonly tried = new Set<t.Node>();
  private why = '';
  /** 每个解释器翻不了的原因 */
  private readonly whys = new Map<t.Node, string>();
  private roots(): Root[] {
    const out: Root[] = [], done = new Set<t.Node>();
    // 解释器就写在程序函数里的：函数自己就是
    for (const f of [...this.interps].sort((a, b) => (a.start ?? 0) - (b.start ?? 0))) if (FN(f) && !this.inside(f, done)) { const got = this.attempt(() => { const c = this.unit.codeOf(f as t.Function); return this.w.fromFunction(c, this.w.m.outerEnv(c.layout.up!), undefined, null); }); if (got) { out.push({ at: f, got, ran: this.w.ran }); done.add(f); } else this.whys.set(f, this.last); }
    // 别的：调用它的地方，从里往外试
    const lead = new Set<string>(), seen = this.tried;
    /** 立即执行的函数（字节码当参数传进去）：那次调用本身 */
    const now = new Set<t.Expression>();
    const up = (from: t.Node): void => { for (let f = from; FN(f); f = this.unit.enclosingFunction(f)) { for (const n of this.namesOf(f)) lead.add(n); const c = this.iife(f); if (c) now.add(c); } };
    for (const f of this.interps) if (!done.has(f)) up(f);
    for (let size = -1; size !== lead.size + now.size && seen.size < 4000;) {
      size = lead.size + now.size;
      for (const c of [...this.callsOf(lead), ...now]) {
        if (seen.has(c) || this.inside(c, done) || [...done].some((d) => this.inside(d, new Set([c])))) continue;
        seen.add(c);
        const got = this.attempt(() => this.w.fromExpression(c));
        if (got) { out.push({ at: c, got, ran: this.w.ran }); done.add(c); continue; }
        // 这里的参数不够用：再看外面哪里调用了它（函数先存进变量再返回的，外面几层都算）
        up(this.unit.enclosingFunction(c));
      }
    }
    return out;
  }
  /** (function (…) { … })(字节码…)、.call(…)：返回那次调用 */
  private iife(f: t.Node): t.Expression | null {
    let p = this.unit.parentOf(f), from = f;
    while (t.isParenthesizedExpression(p)) { from = p; p = this.unit.parentOf(p); }
    if (t.isCallExpression(p) && p.callee === from) return p;
    const q = p && t.isMemberExpression(p) && p.object === from && t.isIdentifier(p.property) && ['call', 'apply'].includes(p.property.name) ? this.unit.parentOf(p) : null;
    return q && t.isCallExpression(q) && q.callee === p ? q : null;
  }
  private attempt(f: () => Lifted): Lifted | null {
    this.last = '没有走到字节码';
    this.w.ran = new Set();
    try { const got = f(); return reached(got) ? got : null; } catch (e) { if (e instanceof Fail || e instanceof Unsupported) { this.last = e instanceof Fail ? e.what : e.message; if (!this.why || VAGUE.test(this.why)) this.why = this.last; this.blind ||= /算不出来的(?:位置|值)|操作码/.test(this.last); return null; } throw e; }
  }
  private last = '';
  /** 有走不通的是因为操作码、下一步在哪算不出来：字节码多半不在这个脚本里 */
  private blind = false;
  /** 在这些节点里面的 */
  private inside(n: t.Node, all: Set<t.Node>): boolean { for (let p: t.Node | null = n; p; p = this.unit.parentOf(p)) if (all.has(p)) return true; return false; }
  /** 名字是哪个变量：层:格；全局的直接用名字 */
  private bound(name: string, at: t.Node): string { const r = this.unit.resolve(this.unit.scopeAround(at), name); return r ? r.scope.layout.id + ':' + r.slot : '全局 ' + name; }
  private readonly texts = new Map<t.Node, string | null>();
  /** 属性名是一个字符串，或者混淆器的取字符串函数（_0xe762c0(0x73)）：算出来 */
  private text(k: t.Node): string | null {
    if (t.isStringLiteral(k)) return k.value;
    if (!t.isCallExpression(k) && !t.isBinaryExpression(k)) return null;
    const was = this.texts.get(k);
    if (was !== undefined || this.texts.size > 4000) return was ?? null;
    let r: string | null = null;
    try { const scope = this.unit.scopeAround(k), v = this.w.m.evalBase(this.unit.snippet(k, scope), this.w.m.outerEnv(scope.layout)); if (typeof v === 'string') r = v; } catch (e) { if (!(e instanceof Fail) && !(e instanceof Unsupported)) throw e; }
    this.texts.set(k, r);
    return r;
  }
  /** 函数存在哪：声明的名字、赋给的变量（按绑定）、属性名（写成 .名字） */
  private namesOf(f: t.Function): string[] {
    const out: string[] = [];
    if (t.isFunctionDeclaration(f) && f.id) out.push(this.bound(f.id.name, f));
    const key = (k: t.Node, computed: boolean): void => { if (t.isIdentifier(k) && !computed) out.push('.' + k.name); else { const s = this.text(k); if (s !== null) out.push('.' + s); } };
    if (t.isObjectMethod(f) || t.isClassMethod(f)) {
      if (t.isClassMethod(f) && f.kind === 'constructor') { const c = this.unit.parentOf(this.unit.parentOf(f)!) as t.Class; if (c.id) out.push(this.bound(c.id.name, c)); } else key(f.key, f.computed);
      return out;
    }
    let p: t.Node | null = this.unit.parentOf(f), from: t.Node = f;
    for (; p; from = p, p = this.unit.parentOf(p)) {
      if (t.isVariableDeclarator(p)) { if (t.isIdentifier(p.id)) out.push(this.bound(p.id.name, p)); break; }
      if (t.isAssignmentExpression(p) && p.right === from) { if (t.isIdentifier(p.left)) out.push(this.bound(p.left.name, p)); else if (t.isMemberExpression(p.left)) { const n = out.length; key(p.left.property, p.left.computed); if (out.length > n && FN(f) && from === f) this.w.globalFn(p.left, out[n].slice(1), f); } continue; }
      if (t.isObjectProperty(p) && p.value === from) { key(p.key, p.computed); break; }
      // 立即执行的、返回出来的：结果存在哪，函数就在哪
      if ((t.isCallExpression(p) && p.callee === from) || t.isParenthesizedExpression(p) || t.isConditionalExpression(p) || t.isLogicalExpression(p) || t.isSequenceExpression(p)) continue;
      if (t.isReturnStatement(p)) { const g = this.unit.enclosingFunction(p); if (FN(g)) { out.push(...this.namesOf(g)); } break; }
      break;
    }
    return out;
  }
  /** 提到这些名字的调用，里面的在前 */
  private callsOf(names: Set<string>): t.Expression[] {
    const out: t.Expression[] = [], props = [...names].some((x) => x.startsWith('.'));
    const go = (n: any): boolean => {
      if (!n || typeof n.type !== 'string' || this.interps.has(n)) return false;
      if (n.type === 'Identifier') { const p = this.unit.parentOf(n); if (t.isMemberExpression(p) && p.property === n && !p.computed) return names.has('.' + n.name); if (t.isObjectProperty(p) && p.key === n && !p.computed) return false; return names.has(this.bound(n.name, n)) && !(t.isFunction(p) && ((p as any).id === n || p.params.includes(n as any))) && !(t.isVariableDeclarator(p) && p.id === n) && !(t.isAssignmentExpression(p) && p.left === n); }
      if (n.type === 'StringLiteral') return false;
      let hit = false;
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) { for (const e of v) if (go(e)) hit = true; } else if (go(v)) hit = true; }
      if (!hit && props && n.type === 'MemberExpression' && n.computed) { const s = this.text(n.property); if (s !== null && names.has('.' + s)) hit = true; }
      if (n.type === 'CallExpression' || n.type === 'NewExpression') { if (hit) out.push(n); return hit; }
      // 函数里面提到的，不算外面提到
      return hit && !FN(n) && !t.isStatement(n);
    };
    go(this.ast.program);
    return out;
  }

  // ---- 混淆器藏起来的字符串 ----
  /** 变量指的是脚本里的哪个函数声明：Ca = a0ce9faV 这样倒手的顺着找 */
  private declared(scope: ReturnType<Unit['scopeAround']>, name: string): t.FunctionDeclaration | null {
    for (let deep = 0; deep < 6; deep++) {
      const r = this.unit.resolve(scope, name), ws = r ? this.w.outer.writes(r.scope.layout.at[r.slot]).get(name) ?? [] : [], f = ws.find((w) => w.kind === 'fn');
      if (f) return t.isFunctionDeclaration(f.node) ? f.node : null;
      if (ws.length !== 1 || ws[0].kind !== 'init' || !t.isIdentifier(ws[0].value)) return null;
      scope = this.unit.scopeAround(ws[0].node); name = ws[0].value.name;
    }
    return null;
  }
  /**
   * 翻出来的函数里还调用着脚本自己的取字符串函数（ca = Ca; ca(631)）、读着写死的字符串表（_$p.ZrdFA）的：直接写那个字符串，
   * 密钥、盐才看得到。只改翻出来的函数：这时它们自己的变量名都是编的，不重名，剩下的名字都是脚本外层的
   */
  private strings(roots: Root[], source: string): void {
    const mine = this.names.made, u = this.unit, asks: { fn: number; args: (string | number)[]; put(s: string): void }[] = [], ends: (() => void)[] = [];
    /** f 返回 false：里面不看了；返回一个节点：换成了它，接着看它里面 */
    const eachIn = (root: t.Node, f: (n: any, up: any, k: string, i: number) => false | t.Node | void): void => { const go = (n: any, up: any, k: string, i: number): void => { if (!n || typeof n.type !== 'string') return; const r = f(n, up, k, i); if (r === false) return; if (r) n = r; for (const q of t.VISITOR_KEYS[n.type] ?? []) { const v = n[q]; if (Array.isArray(v)) v.forEach((x, j) => go(x, n, q, j)); else go(v, n, q, -1); } }; go(root, null, '', -1); };
    for (const m of this.made) {
      if (!m.home || !FN(m.node) || !roots.some((r) => r.at === m.home)) continue;
      const scope = u.scopeAround(m.home);
      // ca = Ca：只赋这一次的
      const alias = new Map<string, string | null>(), set = (n: string, v: t.Node | null | undefined): void => { alias.set(n, !alias.has(n) && t.isIdentifier(v) && !mine.has(v.name) ? v.name : null); };
      eachIn(m.node, (n) => { if (t.isVariableDeclarator(n) && t.isIdentifier(n.id) && n.init) set(n.id.name, n.init); else if (t.isAssignmentExpression(n) && t.isIdentifier(n.left)) set(n.left.name, n.right); else if (t.isUpdateExpression(n) && t.isIdentifier(n.argument)) alias.set(n.argument.name, null); });
      const outer = (n: t.Node): string | null => { if (!t.isIdentifier(n)) return null; const x = mine.has(n.name) ? alias.get(n.name) ?? null : n.name; return x && u.resolve(scope, x) ? x : null; };
      const fixed = (x: any): boolean => t.isNumericLiteral(x) || t.isStringLiteral(x) || (t.isUnaryExpression(x, { operator: '-' }) && t.isNumericLiteral(x.argument));
      let done = false;
      const value = (x: any): string | number => (t.isUnaryExpression(x) ? -value(x.argument) : x.value), write = (up: any, k: string, i: number, s: string): void => { done = true; const lit = t.stringLiteral(s); if (i < 0) up[k] = lit; else up[k][i] = lit; };
      /** 写死的表里的一项：表.ZrdFA */
      const entry = (n: t.Node): t.Expression | null => {
        if (!t.isMemberExpression(n) || !(n.computed ? t.isStringLiteral(n.property) : t.isIdentifier(n.property))) return null;
        const o = outer(n.object), r = o && this.still(scope, o) ? u.resolve(scope, o)! : null, name = t.isIdentifier(n.property) ? n.property.name : (n.property as t.StringLiteral).value;
        const one = r ? (this.w.outer.writes(r.scope.layout.at[r.slot]).get(o!)![0].value as t.ObjectExpression).properties.filter((x) => t.isObjectProperty(x) && !x.computed && (t.isIdentifier(x.key, { name }) || t.isStringLiteral(x.key, { value: name }))) : [];
        return one.length === 1 ? (one[0] as t.ObjectProperty).value as t.Expression : null;
      };
      const ask = (c: t.Node | null, names: (f: t.Node) => t.FunctionDeclaration | null, put: (s: string) => void): boolean => { if (!t.isCallExpression(c) || !c.arguments.length || c.arguments.length > 3 || !c.arguments.every(fixed)) return false; const f = names(c.callee); if (!f || typeof f.start !== 'number') return false; asks.push({ fn: f.start, args: c.arguments.map(value), put }); return true; };
      const here = (f: t.Node): t.FunctionDeclaration | null => { const x = outer(f); return x ? this.declared(scope, x) : null; };
      eachIn(m.node, (n, up, k, i) => {
        // 代理函数：表.aqTjM(x, y)，aqTjM 是 function (a, b) { return a + b; }
        for (let c = n; t.isCallExpression(c);) { const e = wrapped(entry(c.callee), c.arguments); if (!e) break; done = true; if (i < 0) up[k] = e; else up[k][i] = e; n = c = e; }
        if (ask(n, here, (s) => write(up, k, i, s))) return false;
        // 在写它的地方不动：表.x = …、表.x++、delete 表.x
        if (k === 'callee' || (k === 'left' && !t.isBinaryExpression(up) && !t.isLogicalExpression(up)) || (k === 'argument' && (t.isUpdateExpression(up) || t.isUnaryExpression(up, { operator: 'delete' })))) return n;
        const e = entry(n);
        if (t.isStringLiteral(e)) { write(up, k, i, e.value); return false; }
        // 表里的这一项也是取字符串函数给的
        if (e && ask(e, (f) => (t.isIdentifier(f) ? this.declared(u.scopeAround(e), f.name) : null), (s) => write(up, k, i, s))) return false;
        return n;
      });
      ends.push(() => {
        // ["app", "id"].join("")、"app" + "id"：拼起来的全是写死的，直接写拼好的。从里往外
        const glue = (n: any, up: any, k: string, i: number): void => {
          if (!n || typeof n.type !== 'string') return;
          for (const q of t.VISITOR_KEYS[n.type] ?? []) { const v = n[q]; if (Array.isArray(v)) v.forEach((x, j) => glue(x, n, q, j)); else glue(v, n, q, -1); }
          if (!up) return;
          const c = t.isCallExpression(n) && t.isMemberExpression(n.callee) && !n.callee.computed && t.isIdentifier(n.callee.property, { name: 'join' }) && t.isArrayExpression(n.callee.object) ? n.callee.object.elements : null, by = c && t.isStringLiteral((n as t.CallExpression).arguments[0]) ? ((n as t.CallExpression).arguments[0] as t.StringLiteral).value : null;
          if (c && by !== null && c.length > 1 && c.every((x) => t.isStringLiteral(x))) write(up, k, i, (c as t.StringLiteral[]).map((x) => x.value).join(by));
          else if (t.isBinaryExpression(n, { operator: '+' }) && t.isStringLiteral(n.left) && t.isStringLiteral(n.right)) write(up, k, i, n.left.value + n.right.value);
        };
        glue(m.node, null, '', -1);
        if (!done) return;
        // 写死的字符串只用一次的，不用先存进变量
        const sets = new Map<string, number>(), reads = new Map<string, { up: any; k: string; i: number }[]>(), fixedOnes = new Map<string, string>();
        eachIn(m.node, (n, up, k, i) => { if (!t.isIdentifier(n) || !mine.has(n.name)) return; if ((t.isVariableDeclarator(up) && k === 'id') || ((t.isAssignmentExpression(up) || t.isForInStatement(up) || t.isForOfStatement(up)) && k === 'left') || t.isUpdateExpression(up) || t.isFunction(up) || t.isCatchClause(up)) sets.set(n.name, (sets.get(n.name) ?? 0) + 1); else (reads.get(n.name) ?? reads.set(n.name, []).get(n.name)!).push({ up, k, i }); });
        eachIn(m.node, (n) => { if (t.isVariableDeclarator(n) && t.isIdentifier(n.id) && t.isStringLiteral(n.init) && sets.get(n.id.name) === 1 && reads.get(n.id.name)?.length === 1 && !t.isObjectProperty(reads.get(n.id.name)![0].up, { shorthand: true })) fixedOnes.set(n.id.name, n.init.value); });
        for (const [name, s] of fixedOnes) { const { up, k, i } = reads.get(name)![0]; write(up, k, i, s); alias.set(name, name); }
        if (fixedOnes.size) glue(m.node, null, '', -1);
        // ca = Ca 没有人用了的去掉
        const used = new Map<string, number>();
        eachIn(m.node, (n) => { if (t.isIdentifier(n)) used.set(n.name, (used.get(n.name) ?? 0) + 1); });
        eachIn(m.node, (n) => { if (t.isBlockStatement(n)) n.body = n.body.filter((x) => { if (!t.isVariableDeclaration(x)) return true; x.declarations = x.declarations.filter((d) => !(t.isIdentifier(d.id) && alias.get(d.id.name) && used.get(d.id.name) === 1)); return x.declarations.length > 0; }); });
      });
    }
    if (asks.length) decoded(source, asks).forEach((s, i) => { if (s !== null && s.length < 4000) asks[i].put(s); });
    for (const f of ends) f();
  }
  /** 这个名字指的就是那一格变量。新写出来的节点不在原来的语法树里：看它所在的函数原来在哪（home）；不知道的，名字相同就当是 */
  private same(n: t.Identifier, layout: number, slot: number, home: t.Node | null): boolean { const at = typeof n.start === 'number' ? n : home; if (!at) return true; const r = this.unit.resolve(this.unit.scopeAround(at), n.name); return !!r && r.scope.layout.id === layout && r.slot === slot; }
  private readonly stills = new Map<string, boolean>();
  /**
   * 这张表只在声明时给过，之后没有人改得到它：名字只出现在读「表.x」的地方。传给别的函数、放进别的东西、另起名字的，都可能在别处改。
   * 翻出来的函数里 x = 表 的不算另起名字（变量名是编的，不重名）：x 照样只能拿来读，或者 f = x.y; f.call(x, …)。
   * 脚本最外层声明的，还能从 window 上拿到：别处有叫这个名字的属性就不算
   */
  private still(scope: ReturnType<Unit['scopeAround']>, name: string): boolean {
    const r = this.unit.resolve(scope, name)!, key = r.scope.layout.id + ':' + r.slot, had = this.stills.get(key);
    if (had !== undefined) return had;
    const ws = this.w.outer.writes(r.scope.layout.at[r.slot]).get(name) ?? [], table = ws.length === 1 && ws[0].kind === 'init' && t.isObjectExpression(ws[0].value) ? ws[0].value : null, also = new Set<string>(), mine = this.names.made;
    const homes = new Map(this.made.map((m) => [m.node, m.home])), isIt = (n: any, home: t.Node | null): boolean => t.isIdentifier(n) && ((n.name === name && this.same(n, r.scope.layout.id, r.slot, home)) || also.has(n.name));
    /** 翻出来的函数里只赋过一次的变量：赋的是什么 */
    const once = new Map<string, t.Node | null>();
    const note = (n: any): void => { if (!n || typeof n.type !== 'string') return; const [to, v] = t.isVariableDeclarator(n) && n.init ? [n.id, n.init] : t.isAssignmentExpression(n) ? [n.left, n.operator === '=' ? n.right : null] : [null, null]; if (t.isIdentifier(to) && mine.has(to.name)) once.set(to.name, once.has(to.name) ? null : v); for (const q of t.VISITOR_KEYS[n.type] ?? []) { const v2 = n[q]; if (Array.isArray(v2)) v2.forEach(note); else note(v2); } };
    let ok = !!table && table.properties.every((x) => t.isObjectProperty(x) && !x.computed);
    /** 在表里是一个小函数（不用 this 的），表.x(…) 就改不到表 */
    const plain = (m: t.MemberExpression): boolean => { const k = t.isIdentifier(m.property) && !m.computed ? m.property.name : t.isStringLiteral(m.property) ? m.property.value : null, v = (table!.properties as t.ObjectProperty[]).find((x) => (t.isIdentifier(x.key) ? x.key.name : (x.key as t.StringLiteral).value) === k)?.value; return t.isArrowFunctionExpression(v) || (t.isFunctionExpression(v) && !usesThis(v.body)); };
    const outermost = t.isProgram(r.scope.layout.at[r.slot]);
    const go = (n: any, up: any, k: string, top: any, topKey: string, home: t.Node | null): void => {
      if (!ok || !n || typeof n.type !== 'string') return;
      if (outermost && k === 'property' && (up.computed ? t.isStringLiteral(n, { value: name }) : t.isIdentifier(n, { name }))) { ok = false; return; }
      home = homes.get(n) ?? home;
      if (isIt(n, home) && !((k === 'property' || k === 'key') && !up.computed) && !(t.isVariableDeclarator(up) && k === 'id')) {
        const named = t.isVariableDeclarator(up) && k === 'init' ? up.id : t.isAssignmentExpression(up, { operator: '=' }) && k === 'right' && t.isExpressionStatement(top) ? up.left : null;
        if (t.isIdentifier(named) && mine.has(named.name)) also.add(named.name);
        else if (t.isAssignmentExpression(up) && k === 'left' && also.has(n.name)) { /* 另起的名字后来装了别的 */ }
        else if (t.isCallExpression(up) && up.arguments[0] === n && t.isMemberExpression(up.callee) && !up.callee.computed && t.isIdentifier(up.callee.property, { name: 'call' }) && t.isIdentifier(up.callee.object)) { const f = once.get(up.callee.object.name); ok = t.isMemberExpression(f) && isIt(f.object, home) && plain(f); }
        else ok = t.isMemberExpression(up) && k === 'object' && !(topKey === 'left' && !t.isBinaryExpression(top) && !t.isLogicalExpression(top)) && !t.isUpdateExpression(top) && !t.isUnaryExpression(top, { operator: 'delete' }) && !t.isPattern(top) && !t.isRestElement(top) && !(topKey === 'callee' && !plain(up)) && !(topKey === 'value' && t.isPattern(n));
        return;
      }
      for (const q of t.VISITOR_KEYS[n.type] ?? []) { const v = n[q]; if (Array.isArray(v)) v.forEach((x) => go(x, n, q, up, k, home)); else go(v, n, q, up, k, home); }
    };
    if (ok) note(this.ast.program);
    for (let n = -1; ok && n !== also.size;) { n = also.size; go(this.ast.program, null, '', null, '', null); }
    this.stills.set(key, ok);
    return ok;
  }

  // ---- 写回去 ----
  /** 翻出来的代码要用的小函数：在这一段所在的最外层函数里（没有就在脚本开头）加一份，一处只加一次 */
  private readonly helpers = new Map<string, { name: string; at: Set<t.Node> }>();
  private helper(at: t.Node, base: string, key: string, note: string, text: (name: string) => string): string {
    let home: t.Node = this.ast.program, x = this.helpers.get(key);
    // at 是函数时它的函数体要换掉，不能放在里面
    for (let p: t.Node | null = FN(at) ? this.unit.parentOf(at) : at; p; p = this.unit.parentOf(p)) if (FN(p) && t.isBlockStatement(p.body)) home = p.body;
    if (!x) this.helpers.set(key, x = { name: this.names.plain(base), at: new Set() });
    if (!x.at.has(home)) { x.at.add(home); const f = (parseCode(text(x.name)) as t.File).program.body[0]; (home as t.Program | t.BlockStatement).body.unshift(note ? t.addComment(f, 'leading', ' ' + note, true) : f); }
    return x.name;
  }
  /** 沿原型找有这个成员的那一层：解释器赋值以前都先问一遍，原型上有同名的就写在原型上 */
  private ownerIn(at: t.Node, how: Finder): string {
    const has = how.own === 'method' ? 'o.hasOwnProperty(k)' : 'Object.prototype.hasOwnProperty.call(o, k)', go = how.stop === null ? 'o' : 'o && k != ' + JSON.stringify(how.stop);
    return this.helper(at, 'ownerOf', 'owner ' + JSON.stringify(how), '解释器给成员赋值以前，先沿原型找已经有这个成员的那一层，没有才写在自己上', (name) => (how.self ? `function ${name}(o, k) { var from = o; for (; ${go}; o = Object.getPrototypeOf(o)) if (${has}) return o; return from; }` : `function ${name}(o, k) { for (; ${go}; o = Object.getPrototypeOf(o)) if (${has}) return o; return null; }`));
  }
  /** 把对象变成「for in 走到的键」的清单 */
  private keysIn(at: t.Node): string { return this.helper(at, 'keysOf', 'keys', '', (name) => `function ${name}(o) { var keys = []; for (var k in o) keys.push(k); return keys; }`); }
  private replace({ at, got }: Root): void {
    share(got);
    const g = new Gen(this.w, this.names, this.made, this.notes, () => this.keysIn(at), (how) => this.ownerIn(at, how)), had = this.made.length;
    try { this.put(at, got, g); } finally { for (const m of this.made.slice(had)) m.home = at; this.placed.push(...g.placed); }
  }
  private put(at: t.Node, got: Lifted, g: Gen): void {
    if (FN(at)) {
      const f = g.fn(got) as t.FunctionExpression;
      (at as any).params = f.params; (at as any).body = f.body;
      const m = this.made.find((x) => x.node === f);
      // 自带解释器的函数：原来就写在脚本里，造它的地方就是它自己
      if (m) { m.node = at; if (typeof at.start === 'number') m.born = { at: at.start, slots: [] }; }
      return;
    }
    const body = g.body(got, true);
    if (g.last) g.placed.push({ ...g.last, slot: null, list: body });
    const p = this.unit.parentOf(at)!;
    const only = body.length === 1 && t.isReturnStatement(body[0]) ? body[0].argument ?? t.unaryExpression('void', t.numericLiteral(0)) : null;
    let to: t.Expression;
    if (only) to = only;
    else if (t.isReturnStatement(p)) {
      // return run(…)：直接写成这个函数的语句
      const up = this.unit.parentOf(p) as any, list: t.Statement[] | null = t.isBlockStatement(up) ? up.body : null;
      if (list && list.includes(p)) { list.splice(list.indexOf(p), 1, ...body); return; }
      to = t.callExpression(t.arrowFunctionExpression([], t.blockStatement(body)), []);
    } else to = t.callExpression(t.arrowFunctionExpression([], t.blockStatement(body)), []);
    for (const k of t.VISITOR_KEYS[p.type] ?? []) { const v = (p as any)[k]; if (v === at) (p as any)[k] = to; else if (Array.isArray(v)) { const i = v.indexOf(at); if (i >= 0) v[i] = to; } }
  }

  /** 翻出来的和原来的各执行一遍，给每个函数写上核对到什么程度 */
  private check(source: string, code: string, functions: VmDecompileResult['functions'], starts: (number | null)[], born: Made['born'][], ms: number, values?: Record<string, unknown>): void {
    const mine = starts.filter((x, i): x is number => x !== null && functions[i].state === 'unchecked'), all = mine.length;
    if (!all) return;
    this.onStep('核对', 0, all);
    const inner = born.flatMap((b, i): Origin[] => (b && starts[i] !== null ? [{ ...b, fn: starts[i]! }] : []));
    const v = verifyVm(source, code, { ms, values, focus: mine, inner, scopeThis: this.w.m.scopeAsThis, zeroThis: this.w.zeroThis, onStep: (n) => this.onStep('核对', n, all) });
    const call = v.diff?.call ? '（' + v.diff.call.slice(0, 160) + '）' : '', where = v.diff ? functions[starts.indexOf(v.diff.fn)] ?? null : null;
    if (v.diff) this.notes.add('核对出不一样的地方，翻出来的代码不能全信：' + (where ? '函数 ' + where.name + '：' : '') + v.diff.why + call);
    for (const [i, f] of functions.entries()) {
      const at = starts[i];
      if (f.state !== 'unchecked' || at === null) continue;
      const ran = v.ran.get(at) ?? 0, { hit, all: forks } = v.cover.get(at) ?? { hit: 0, all: 0 };
      if (f === where) { f.state = 'differs'; f.why = '和原来的不一样：' + v.diff!.why + call; } else if (!ran) f.why = '核对时没有执行到'; else if (v.diff) f.why = '核对到一半停了：别的地方和原来的不一样'; else if (hit < forks) f.why = '没有发现不同，但只走到 ' + hit + '/' + forks + ' 处'; else f.state = 'checked';
    }
  }

  /** 每个函数在翻出来的代码里的第几行、第几个字符：按先后对上 */
  private lines(code: string): { functions: VmDecompileResult['functions']; starts: (number | null)[]; born: Made['born'][]; root: t.Node } {
    const walk = (root: any): t.Node[] => { const out: t.Node[] = []; const go = (n: any): void => { if (!n || typeof n.type !== 'string') return; if (FN(n)) out.push(n); for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); } }; go(root); return out; };
    const root = parseCode(code).program, mine = walk(this.ast.program), theirs = walk(root), at = new Map(mine.map((n, i) => [n, theirs[i]]));
    const names = nameFunctions(this.ast.program), ids = idsOf(this.made);
    const there = this.made.filter((m) => at.has(m.node));
    return { functions: there.map((m) => ({ id: ids.get(m)!, name: names.get(m.node) ?? 'function', line: at.get(m.node)?.loc?.start.line ?? 1, cells: m.cells, state: m.state, why: m.why })), starts: there.map((m) => at.get(m.node)?.start ?? null), born: there.map((m) => m.born), root };
  }
}

/** 里面走到了字节码 */
function reached(l: Lifted): boolean { return l.cells.size > 0 || [...l.inner.values()].some((x) => !('failed' in x) && reached(x)); }

/**
 * 每个函数的编号，说得出它在字节码的哪里：vm#1234 从第 1234 格开始。几个函数都从第 0 格开始的（每个函数一份字节码）：vm#150 是总表里的第 150 份，
 * 最外面那段不在表里的叫 vm#入口；写在脚本里、不是字节码翻出来的叫 js
 */
function idsOf(made: Made[]): Map<Made, string> {
  const count = new Map<number, number>(), used = new Map<string, number>();
  for (const m of made) if (m.entry !== null && m.entry >= 0) count.set(m.entry, (count.get(m.entry) ?? 0) + 1);
  const shared = [...count.values()].some((n) => n > 1) && made.some((m) => m.table !== null);
  return new Map(made.map((m) => {
    const base = m.entry === null ? 'vm#?' : m.entry < 0 ? 'js' : !shared ? 'vm#' + m.entry : m.table === null ? 'vm#入口' : 'vm#' + m.table + (m.entry ? ':' + m.entry : ''), n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return [m, m.entry === null || n === 1 ? base : base + '（' + n + '）'];
  }));
}

/** 函数叫什么：赋给的变量、属性名 */
function nameFunctions(root: t.Node): Map<t.Node, string> {
  const out = new Map<t.Node, string>();
  const go = (n: any, name: string | null): void => {
    if (!n || typeof n.type !== 'string') return;
    if (FN(n)) { const own = (n as any).id?.name ?? name; if (own) out.set(n, own); }
    for (const k of t.VISITOR_KEYS[n.type] ?? []) {
      const v = n[k];
      let give: string | null = null;
      if (n.type === 'VariableDeclarator' && k === 'init' && t.isIdentifier(n.id)) give = n.id.name;
      else if (n.type === 'AssignmentExpression' && k === 'right') give = t.isIdentifier(n.left) ? n.left.name : t.isMemberExpression(n.left) ? (t.isIdentifier(n.left.property) && !n.left.computed ? n.left.property.name : t.isStringLiteral(n.left.property) ? n.left.property.value : null) : null;
      else if (n.type === 'ObjectProperty' && k === 'value') give = t.isIdentifier(n.key) && !n.computed ? n.key.name : t.isStringLiteral(n.key) ? n.key.value : null;
      if (Array.isArray(v)) v.forEach((x) => go(x, null)); else go(v, give);
    }
  };
  go(root, null);
  return out;
}

const usesThis = (n: any): boolean => !!n && typeof n.type === 'string' && (t.isThisExpression(n) || (!(t.isFunctionExpression(n) || t.isFunctionDeclaration(n)) && (t.VISITOR_KEYS[n.type] ?? []).some((k) => (Array.isArray(n[k]) ? n[k].some(usesThis) : usesThis(n[k])))));
/** 只是把参数算一下的小函数（混淆器的代理函数）：return a + b、return a(b)、return a。参数各用一次、先后不变的，写成那个式子 */
function wrapped(f: t.Node | null, args: t.Node[]): t.Expression | null {
  if (!t.isFunctionExpression(f) || f.params.length !== args.length || !f.params.every((p) => t.isIdentifier(p)) || !args.every((x) => t.isExpression(x)) || f.body.body.length !== 1) return null;
  const r = f.body.body[0], e = t.isReturnStatement(r) ? r.argument : null, names = f.params.map((p) => (p as t.Identifier).name), is = (x: t.Node | null | undefined, i: number): boolean => t.isIdentifier(x, { name: names[i] });
  const a = args as t.Expression[];
  if (names.length === 2 && t.isBinaryExpression(e) && is(e.left, 0) && is(e.right, 1)) return t.binaryExpression(e.operator, a[0], a[1]);
  // 取出来的方法直接调用，this 就不同了
  if (t.isCallExpression(e) && is(e.callee, 0) && e.arguments.length === names.length - 1 && e.arguments.every((x, i) => is(x, i + 1)) && !t.isMemberExpression(a[0])) return t.callExpression(a[0], a.slice(1));
  return null;
}

/** 取名字：不和脚本里的、翻出来的重名 */
class Names {
  private readonly used = new Set<string>();
  /** 编出来的名字：写完以后换成读得懂的 */
  readonly made = new Set<string>();
  /** 脚本里声明过的名字：直接写名字可能指的是它，不是全局变量 */
  readonly local = new Set<string>();
  private readonly next = new Map<string, number>();
  constructor(ast: t.File) {
    const go = (n: any): void => { if (!n || typeof n.type !== 'string') return; if (n.type === 'Identifier' || n.type === 'JSXIdentifier') this.used.add(n.name);
      if (t.isVariableDeclarator(n) || t.isFunction(n) || t.isClass(n) || t.isCatchClause(n)) for (const x of t.isVariableDeclarator(n) ? [n.id] : t.isCatchClause(n) ? [n.param] : [(n as any).id, ...(t.isFunction(n) ? n.params : [])]) if (x) for (const k of Object.keys(t.getBindingIdentifiers(x))) this.local.add(k);
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = (n as any)[k]; if (Array.isArray(v)) v.forEach(go); else go(v); } };
    go(ast.program);
  }
  /** 没有用过的话就用这个名字，用过了后面加数字 */
  plain(name: string): string { if (this.used.has(name)) return this.make(name); this.used.add(name); return name; }
  /** 翻出来的代码直接用到的全局变量，不能再拿来取名 */
  take(name: string): void { this.used.add(name); }
  make(base: string): string {
    for (let i = this.next.get(base) ?? 1; ; i++) { const n = base + i; if (!this.used.has(n) && !t.toIdentifier(n).startsWith('_')) { this.next.set(base, i + 1); this.used.add(n); this.made.add(n); return n; } if (i > 1e6) throw new Error('名字用完了'); }
  }
}

/** 把翻出来的函数写成语法树 */
class Gen {
  private readonly varNames: Map<Var, string>;
  /** 写好的各段：下断点、停下时看变量用（vm-debug.ts） */
  readonly placed: (Omit<Placed, 'id' | 'node'> & { slot: Made | null })[] = [];
  /** 刚写好的一段 */
  last: Omit<Placed, 'id' | 'node'> | null = null;
  /** keys：把对象变成「for in 走到的键」的清单的那个函数叫什么（第一次用到时才写进脚本） */
  constructor(private readonly w: World, private readonly names: Names, private readonly made: Made[], private readonly notes: Set<string>, private readonly keys: () => string, private readonly owner: (how: Finder) => string) { this.varNames = new Map(); }

  nameOf(v: Var): string {
    if (!v.own) return v.name;
    let n = this.varNames.get(v);
    if (!n) this.varNames.set(v, n = this.names.make(v.name || 'v'));
    return n;
  }

  /** 总表：里面的每一份字节码 → 第几份 */
  private index: Map<number, number> | null = null;
  /** 造函数的时候带着哪份字节码：它是一张表的第几项 */
  private placeOf(r: Res | null): number | null {
    const m = this.w.m, st = r?.x?.st as State | undefined;
    if (!r || !st) return null;
    if (!this.index) {
      this.index = new Map();
      const size = new Map<number, number>();
      for (const h of m.base.values()) {
        const n = h.cls === 'arr' && h.list ? h.list.length : 0;
        if (n > 1) h.list!.forEach((v, i) => { if (v instanceof Ref && (size.get(v.id) ?? 0) < n) { size.set(v.id, n); this.index!.set(v.id, i); } });
      }
    }
    const own = m.h(st, m.h(st, r.x.ref).env).list ?? [], at = own.map((v) => (v instanceof Ref ? this.index!.get(v.id) : undefined)).filter((x): x is number => x !== undefined);
    // 有几个的：序号自己也带着的那个
    return at.find((i) => own.includes(i)) ?? at[0] ?? null;
  }

  private bornAt(r: Res | null): Made['born'] {
    const st = r?.x?.st as State | undefined, h = st && this.w.m.h(st, r!.x.ref), at = h?.code?.node.start;
    return h && typeof at === 'number' ? { at, slots: slotsOf(this.w.m, st!, h) } : null;
  }

  fn(l: Lifted, from: Res | null = null): t.Expression {
    const slot: Made = { home: null, node: null as any, entry: l.entry, table: this.placeOf(from), born: this.bornAt(from), cells: l.cells.size, state: 'unchecked', why: '' };
    this.made.push(slot);
    const params: string[] = [];
    let body: t.Statement[];
    try { body = this.body(l, false, params); } catch (e) {
      // 拼不成式子的：这一个函数翻不出来，别的照常
      if (e instanceof RangeError) throw e;
      const why = String((e as Error).message ?? e);
      slot.state = 'failed'; slot.why = why;
      const s = this.stubOf(why);
      slot.node = s;
      return s;
    }
    const f = t.functionExpression(null, params.map((n) => t.identifier(n)), t.blockStatement(body));
    slot.node = f;
    if (this.last) this.placed.push({ ...this.last, slot });
    const bad = [...l.inner.values()].filter((x) => 'failed' in x).length;
    if (bad) { slot.state = 'partial'; slot.why = `里面有 ${bad} 个函数翻不出来`; }
    return f;
  }
  /** 函数体。inline：写在原来的函数里的一段（参数、this 都是外面的） */
  body(l: Lifted, inline: boolean, params: string[] = []): t.Statement[] {
    for (const n of l.notes) this.notes.add(n);
    this.scopes(l);
    this.captured(l);
    const used = usedIn(l), argNames = new Map<number, string>(), mine = new Set<Var>([...l.own, ...[...l.tables].flatMap((x) => [...x.values()])]);
    if (!inline) {
      this.copyParams(l);
      let n = 0;
      // 一进来就存进自己的变量、以后只用那个变量的参数：就叫那个名字
      const named = new Map([...paramVars(l.func)].filter(([i, v]) => !l.params.has(i) && mine.has(v) && !l.caps.has(v)));
      for (const [i, v] of l.params) if (used.vars.has(v)) n = Math.max(n, i + 1);
      for (const i of used.args) n = Math.max(n, i + 1);
      for (let i = 0; i < n; i++) { const v = l.params.get(i) ?? named.get(i), name = v ? (v.name ||= 'a', this.nameOf(v)) : this.names.make('a'); params.push(name); argNames.set(i, name); }
    }
    const failed = new Map<Res, string>();
    for (const [r, x] of l.inner) if ('failed' in x) failed.set(r, x.failed);
    const ctx: ExprCtx = {
      closure: (r: Res): t.Expression => {
        const q = this.factories.get(r);
        if (q) { const f = this.fn(q.inner, r); return t.functionExpression(null, q.caps.map((c) => t.identifier(this.nameOf(c))), t.blockStatement([t.returnStatement(f)])); }
        const x = l.inner.get(r);
        if (!x || 'failed' in x) return this.stub(x?.failed ?? '没有翻');
        return this.fn(x, r);
      },
      nameOf: (v: Var): string => this.nameOf(v),
      fresh: (base: string): string => this.names.make(base),
      paramName: (i: number): string => argNames.get(i) ?? 'arguments[' + i + ']',
      global: (name: string): t.Expression => { this.names.take(name); return t.identifier(name); },
      local: (name: string): boolean => this.names.local.has(name),
      keys: (o: t.Expression): t.Expression => t.callExpression(t.identifier(this.keys()), [o]),
      owner: (o, k, how) => t.callExpression(t.identifier(this.owner(how)), [o, k]),
    };
    const { graph, declare, named: called, dropped } = toFlow(l.func, ctx);
    const s = structure(graph);
    if (s.fallback) this.notes.add('有的地方还原不成 if / while，写成了「循环 + 状态变量」：' + (s.reason ?? ''));
    // 在这里声明的：自己的变量里用到的（里面的函数用到的也算），减去参数；拼式子时新加的
    for (const v of [...l.own, ...[...l.tables].flatMap((x) => [...x.values()])]) mine.add(v);
    const owned = new Set([...this.varNames].map(([, n]) => n));
    const list = new Set<string>(), skip = new Set(params);
    for (const v of used.vars) if (mine.has(v) && this.varNames.has(v) && !skip.has(this.nameOf(v))) list.add(this.nameOf(v));
    for (const n of declare) if (!owned.has(n) && !skip.has(n)) list.add(n);
    // 处理异常的变量由 catch 声明
    const caught = new Set((graph.tries ?? []).map((x) => x.param).filter((x): x is string => !!x));
    for (const c of caught) if (list.has(c) && !declare.includes(c)) list.delete(c);
    const out = polish(s.body, [...list], (base) => this.names.make(base));
    const last = out[out.length - 1];
    if (t.isReturnStatement(last) && (!last.argument || (t.isIdentifier(last.argument, { name: 'undefined' }))) && !inline) out.pop();
    this.last = { list: [], l, named: called, dropped, args: argNames, vars: this.varNames };
    return out;
  }
  private stubOf(why: string): t.FunctionExpression { return t.functionExpression(null, [], t.blockStatement([t.throwStatement(t.newExpression(t.identifier('Error'), [t.stringLiteral('这个函数翻不出来：' + why)]))])); }
  private stub(why: string): t.Expression {
    const f = this.stubOf(why);
    this.made.push({ home: null, node: f, entry: null, table: null, born: null, cells: 0, state: 'failed', why });
    return f;
  }

  /** 参数改过、又用到原来的参数（arguments 也算）：参数另外取名，进函数时抄一份 */
  private copyParams(l: Lifted): void {
    // 解释器就是这样实现的：改参数、改 arguments 是一回事，和翻出来的（不是严格模式）一样
    if (l.aliased) return;
    const used = usedIn(l);
    const ops: Res[] = [];
    for (const [i, v] of [...l.params]) {
      if (!used.written.has(v) || !(used.args.has(i) || used.arguments)) continue;
      l.params.delete(i);
      const a = this.w.m.res('arg', [], i);
      const s = this.w.m.res('setv', [a], v);
      a.pc = s.pc = l.entry;
      ops.push(a, s);
    }
    if (ops.length) atEntry(l, ops);
  }
  // ---- 造函数时带进去的值 ----
  /** 带着值造的函数：外面套一层 function (值) { return function … } */
  private readonly factories = new Map<Res, { caps: Var[]; inner: Lifted }>();
  private captured(l: Lifted): void {
    const first: Res[] = [], done = new Map<Res, Var>();
    for (const b of l.func.blocks.values()) for (let i = 0; i < b.ops.length; i++) {
      const r = b.ops[i], x = r.op === 'closure' ? l.inner.get(r) : undefined;
      if (!x || 'failed' in x) continue;
      const caps = [...x.caps].filter(([v]) => x.need.has(v) && !l.caps.has(v));
      if (!caps.length) continue;
      const wrap: [Var, Res][] = [];
      for (const [v, from] of caps) {
        v.name = 'c'; v.shared = true;
        // this、参数：在这个函数里一直不变，开头存一次
        if (['this', 'arguments', 'arglen', 'arg'].includes(from.op)) { if (!done.has(from)) { const s = this.w.m.res('setv', [from], v); s.pc = l.entry; first.push(from, s); done.set(from, v); } else this.varNames.set(v, this.nameOf(done.get(from)!)); l.own.add(v); } else if (l.cyclic.has(b.id)) wrap.push([v, from]); else { const s = this.w.m.res('setv', [from], v); s.pc = r.pc; b.ops.splice(i++, 0, s); l.own.add(v); }
      }
      if (wrap.length) {
        const f = this.w.m.res('closure', [], r.x);
        f.pc = r.pc;
        this.factories.set(f, { caps: wrap.map(([v]) => v), inner: x });
        l.inner.delete(r); l.inner.set(f, x);
        Object.assign(r as any, { op: 'call', a: [f, undefined, ...wrap.map(([, v]) => v)], x: undefined });
        b.ops.splice(i++, 0, f);
      }
    }
    if (first.length) atEntry(l, first.filter((r, i) => r.op === 'setv' || first.indexOf(r) === i));
  }

  // ---- 中途新建的作用域 ----
  private scopes(l: Lifted): void {
    if (!l.scopes.size) return;
    const inner = new Set<Var>();
    for (const x of l.inner.values()) if (!('failed' in x)) for (const v of usedIn(x).vars) inner.add(v);
    for (const b of l.func.blocks.values()) for (let i = 0; i < b.ops.length; i++) {
      const r = b.ops[i];
      if (r.op !== 'newscope') continue;
      const table = r.x as VarTable, vars = [...table.values()], loop = l.cyclic.has(b.id);
      if (loop && vars.some((v) => inner.has(v))) { this.box(l, table); continue; }
      // 在循环里的：每次进来都从头开始
      const reset = loop ? vars.map((v) => { const s = this.w.m.res('setv', [undefined], v); s.pc = r.pc; return s; }) : [];
      b.ops.splice(i, 1, ...reset);
      i += reset.length - 1;
    }
  }
  /** 循环里每一圈一份、又被里面的函数用到的变量：放进一个对象，造函数时把当时的那个对象带进去 */
  private box(l: Lifted, table: VarTable): void {
    const m = this.w.m, keys = new Map([...table].map(([k, v]) => [v, t.isValidIdentifier(k) ? k : 'v' + k])), home = new Var(++m.varIds, 'scope', true);
    l.own.add(home);
    const rewrite = (x: Lifted, at: Var): void => {
      for (const b of x.func.blocks.values()) for (let i = 0; i < b.ops.length; i++) {
        const r = b.ops[i] as any;
        if (r.op === 'newscope' && r.x === table) { const o = m.res('object', [...keys].map(() => undefined), { keys: [...keys.values()], proto: undefined }), s = m.res('setv', [o], at); o.pc = s.pc = r.pc; b.ops.splice(i, 1, o, s); i++; continue; }
        if ((r.op !== 'getv' && r.op !== 'setv') || !keys.has(r.x)) continue;
        const s = m.res('getv', [], at), k = keys.get(r.x)!;
        s.pc = r.pc;
        if (r.op === 'getv') Object.assign(r, { op: 'get', a: [s, k], x: 'lit' }); else Object.assign(r, { op: 'set', a: [s, k, r.a[0]], x: undefined });
        b.ops.splice(i++, 0, s);
      }
      for (const [r, y] of x.inner) {
        if ('failed' in y) continue;
        const used = usedIn(y).vars;
        if (![...keys.keys()].some((v) => used.has(v))) continue;
        if (at !== home) { rewrite(y, at); continue; }
        // 里面的函数：用造它的时候的那个对象
        const c = new Var(++m.varIds, 'scope', true), now = m.res('getv', [], home);
        now.pc = r.pc; c.of = now;
        for (const b of x.func.blocks.values()) { const i = b.ops.indexOf(r); if (i >= 0) b.ops.splice(i, 0, now); }
        y.caps.set(c, now); y.need.add(c);
        rewrite(y, c);
      }
    };
    rewrite(l, home);
  }
}

/**
 * 几个函数都用到的变量（别的函数一调用就可能变）。只有一个函数用、也就是它自己声明的才不算：
 * 外面那个函数声明、只有里面一个函数用的，那个函数再被调用时，上次写的还在
 */
function share(root: Lifted): void {
  const by = new Map<Var, Lifted>();
  const go = (l: Lifted): void => {
    const mine = new Set<Var>([...l.own, ...[...l.tables].flatMap((x) => [...x.values()]), ...l.params.values()]);
    for (const b of l.func.blocks.values()) if (b.exc) mine.add(b.exc);
    for (const v of usedIn(l, false).vars) { const was = by.get(v); if (!was) by.set(v, l); if ((was && was !== l) || !mine.has(v)) v.shared = true; }
    for (const x of l.inner.values()) if (!('failed' in x)) go(x);
  };
  go(root);
}
/** 一个函数（deep：连里面的）用到、写过哪些变量，直接用到第几个参数、arguments */
function usedIn(l: Lifted, deep = true): { vars: Set<Var>; written: Set<Var>; args: Set<number>; arguments: boolean } {
  const out = { vars: new Set<Var>(), written: new Set<Var>(), args: new Set<number>(), arguments: false };
  const val = (v: V, top: boolean): void => { if (!(v instanceof Res) || !top) return; if (v.op === 'arg') out.args.add(v.x); else if (v.op === 'arguments' || v.op === 'arglen' || v.op === 'restargs') out.arguments = true; };
  const go = (x: Lifted, top: boolean): void => {
    for (const b of x.func.blocks.values()) {
      if (b.exc) out.vars.add(b.exc);
      for (const r of b.ops) {
        if (r.op === 'getv') out.vars.add(r.x); else if (r.op === 'setv') { out.vars.add(r.x); out.written.add(r.x); }
        val(r, top);
        for (const v of r.a) val(v, top);
      }
      const edge = (e: { moves: { to: Var; v: V }[] }): void => { for (const m of e.moves) { out.vars.add(m.to); out.written.add(m.to); val(m.v, top); } };
      if (b.end.k === 'goto') edge(b.end.to); else if (b.end.k === 'if') { val(b.end.cond, top); edge(b.end.yes); edge(b.end.no); } else val(b.end.v, top);
    }
    if (deep) for (const y of x.inner.values()) if (!('failed' in y)) go(y, false);
  };
  go(l, true);
  return out;
}
