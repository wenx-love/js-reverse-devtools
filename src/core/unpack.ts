/**
 * 打包、编码类混淆的解包：把 eval(算出来的字符串)、Function(算出来的字符串)() 里要执行的代码算出来，放回原处（2026-12-26 功能缺口第 2 步）。
 *
 * P.A.C.K.E.R.、eval(atob(…))、eval(unescape(…))、eval(function(h,u,n,t,e,r){…}(…))、JSFuck、AAEncode、JJEncode 都是这一种，
 * 不逐个写规则：用 mini-interpreter.ts 算到要执行的那一步，拿到那段文字。一层套一层的接着解，最多 10 层。
 *
 * 两种找法：
 *   1. 从头执行（wholeProgram）：脚本最外层有一句「看着就是在执行算出来的东西」时，从第一句开始解释到那一句。前面的准备（字符串表、
 *      自定义解码函数、AAEncode 一连串的变量）都是真的算过的。
 *   2. 逐处看（eachSite）：别的地方的 eval(X) / Function(X)，X 用到的外面的名字要能证明值固定（写死的、只写一次、写在前面）。
 * 算不出来的保留原样，写明卡在哪。
 *
 * 放回去（place）：eval 单独成句、展开以后名字的归属不变的，换成代码；别的保留 eval，解出的代码写在后面的注释里。
 */
import * as t from '@babel/types';
import type { NodePath, Binding, Scope } from '@babel/traverse';
import { generate, traverse } from './transforms/_common.js';
import { parseCode } from './parser.js';
import { walk, traverseWhere } from './quick-walk.js';
import { evalMayWrite } from './api-roles.js';
import { iifeArgument, RunOrder, singleWrite, sub, treeOrder } from './run-order.js';
import { readsOnly } from './pure-decoder.js';
import { flattenLongSums } from './long-sums.js';
import { isJsfuck, runJsfuck } from './jsfuck.js';
import { HandOver, Interp } from './mini-interpreter.js';
import { GLOBAL_NAMES, GlobalFlow, shadowedIn, type Attached, type Scope as FlowScope } from './global-flow.js';
import { hoistTrouble } from './hoist-check.js';
import { Bail, bail, Env, Obj, Thrown, type Value } from './mini-values.js';

export interface UnpackSite {
  /** 执行那段文字的语句（或者调用）在这份代码里的范围 */
  start: number;
  end: number;
  /** 认出的打包方式，给人看的 */
  kind: string;
  /** 一共解了几层 */
  layers: number;
  /** 解到最里面的代码 */
  code: string;
  /** true：换成了代码；false：保留原样，代码在后面的注释里 */
  inlined: boolean;
  /** 没有展开的原因 */
  why?: string;
  /** 一起去掉的、只给解包做准备的语句有几句 */
  setup: number;
  /** 执行它的那个调用的起点 */
  at: number;
  /** 里面几层没有展开、只写在注释里的代码：也会执行 */
  hidden?: string[];
}
export interface Unpacked {
  code: string;
  /** 按位置排好、互不重叠 */
  splices: { start: number; end: number; replaced: string; /** 只是在后面加了注释 */ note?: boolean }[];
  sites: UnpackSite[];
  rejected: { start: number; reason: string }[];
}

const MAX_LAYERS = 10;
const TOTAL_MS = 8000;
/** 测试里改短 */
export const unpackLimit = { ms: TOTAL_MS };
/** 上次时间不够的 */
const tried = new Set<string>();
const END = '*' + '/';
const LATE = '时间不够：这份脚本太大或者电脑正忙，从这里开始没有看';

/** 值不值得解析一遍去找：正常脚本绝大多数在这里就走了 */
const hinted = (source: string): boolean => /\beval\b|\bFunction\b|\bconstructor\b|~\[\]|ﾟ/.test(source);

const cache = new Map<string, Unpacked | null>();
/**
 * 解一份代码。没有能解的、也没有要说明的：null。
 * verified：这些位置（"起点:终点"）的字面量是断点核对过、刚换上去的，原来不是写死的
 */
export function unpackScript(source: string, ast?: t.File | null, verified?: Set<string>): Unpacked | null {
  if (!hinted(source) && !isJsfuck(source)) return null;
  // 右栏在一次断点里会重建好几遍，内容相同的不重算
  const key = [...(verified ?? [])].join() + '\n' + source, had = cache.get(key);
  if (had !== undefined) return had;
  const u = new Unpacker(Date.now() + unpackLimit.ms, 0, verified ?? new Set()), out = u.run(source, ast ?? null);
  // 时间不够没有看完（电脑正忙）：下次再看一遍；第二次还不够就记住，不每次都等
  if (u.late && !tried.has(key)) { if (tried.size >= 6) tried.clear(); tried.add(key); return out; }
  if (cache.size >= 6) cache.delete(cache.keys().next().value as string);
  cache.set(key, out);
  return out;
}

/** 算不下去的原因；不是这几种异常的接着抛 */
function reasonOf(e: unknown): string {
  if (e instanceof Bail) return e.message;
  if (e instanceof Thrown) return '算到一半代码自己报错了' + (e.value instanceof Obj && typeof e.value.props.get('message') === 'string' ? '：' + String(e.value.props.get('message')).slice(0, 100) : '');
  if (e instanceof RangeError && /call stack/i.test(e.message)) return '嵌套太深';
  throw e;
}

const bare = (n: t.Node): t.Node => { let x = n; while (t.isParenthesizedExpression(x)) x = x.expression; return x; };
const keyName = (n: t.MemberExpression): string | null => (n.computed ? (t.isStringLiteral(n.property) ? n.property.value : null) : t.isIdentifier(n.property) ? n.property.name : null);
/** eval、window.eval、(0, eval) */
function isEvalCallee(n: t.Node): boolean {
  const c = bare(n);
  if (t.isIdentifier(c, { name: 'eval' })) return true;
  if (t.isSequenceExpression(c)) return isEvalCallee(c.expressions[c.expressions.length - 1]);
  return t.isMemberExpression(c) && keyName(c) === 'eval' && t.isIdentifier(c.object) && GLOBAL_NAMES.has(c.object.name);
}
/** 写死的、一眼能看懂的文字：不算打包（eval("…") 里的解码调用由 eval-annotate.ts 处理）。大半是转义的（"\x76\x61\x72"）算 */
function readable(n: t.Node, source: string, verified: Set<string>): boolean {
  const x = bare(n);
  if (t.isTemplateLiteral(x)) return x.expressions.length === 0;
  if (!t.isStringLiteral(x)) return false;
  if (verified.has(x.start + ':' + x.end)) return false;
  const raw = source.slice(x.start ?? 0, x.end ?? 0), escapes = raw.match(/\\x[\da-fA-F]{2}|\\u[\da-fA-F]{4}|\\[0-7]{2,3}/g);
  return !escapes || escapes.join('').length * 2 < raw.length;
}

/** 声明的名字：vars（var，不管写在哪个块里）、fns（最外层的函数声明）、lexical（最外层的 let / const / class） */
function declaredIn(body: t.Statement[]): { vars: Set<string>; fns: Set<string>; lexical: Set<string> } {
  const out = { vars: new Set<string>(), fns: new Set<string>(), lexical: new Set<string>() };
  for (const s of body) {
    if (t.isFunctionDeclaration(s) && s.id) out.fns.add(s.id.name);
    else if (t.isClassDeclaration(s) && s.id) out.lexical.add(s.id.name);
    else if (t.isVariableDeclaration(s) && s.kind !== 'var') for (const k of Object.keys(t.getBindingIdentifiers(s))) out.lexical.add(k);
  }
  const visit = (n: t.Node | null | undefined): void => {
    if (!n || t.isExpression(n) || t.isFunction(n) || t.isClass(n)) return;
    if (t.isVariableDeclaration(n) && n.kind === 'var') for (const k of Object.keys(t.getBindingIdentifiers(n))) out.vars.add(k);
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const c = (n as any)[k]; if (Array.isArray(c)) c.forEach(visit); else visit(c); }
  };
  body.forEach(visit);
  return out;
}
/** 一段代码里当变量用的名字（属性名不算）；多算几个只会更保守 */
function namesIn(n: t.Node): Set<string> {
  const out = new Set<string>();
  const visit = (x: any): void => {
    if (!x) return;
    if (t.isIdentifier(x)) { out.add(x.name); return; }
    for (const k of t.VISITOR_KEYS[x.type] ?? []) {
      if (((t.isMemberExpression(x) || t.isOptionalMemberExpression(x)) && k === 'property' && !x.computed) || (t.isObjectProperty(x) && k === 'key' && !x.computed && !x.shorthand)) continue;
      const c = x[k];
      if (Array.isArray(c)) c.forEach(visit); else visit(c);
    }
  };
  visit(n);
  return out;
}
/** 在函数外面（嵌套的箭头函数不算外面）用到了 this、arguments、return、super / new.target 没有 */
function usesOwn(body: t.Statement[]): { self: boolean; args: boolean; returns: boolean; meta: boolean } {
  const out = { self: false, args: false, returns: false, meta: false };
  const visit = (n: any): void => {
    if (!n || (t.isFunction(n) && !t.isArrowFunctionExpression(n))) return;
    if (t.isThisExpression(n) || t.isMetaProperty(n)) out.self = true;
    if (t.isSuper(n) || t.isMetaProperty(n)) out.meta = true;
    if (t.isIdentifier(n, { name: 'arguments' })) out.args = true;
    if (t.isReturnStatement(n)) out.returns = true;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const c = n[k]; if (Array.isArray(c)) c.forEach(visit); else visit(c); }
  };
  body.forEach(visit);
  return out;
}

interface Found { over: HandOver; parents: t.Node[] }

class Unpacker {
  private readonly rejected: Unpacked['rejected'] = [];
  /** 全局对象流到了哪里、这份代码改写过哪些内置功能：第一次要用的时候才走一遍 */
  private own: GlobalFlow | null = null;
  /** 逐处解出来的内容：第一遍解完才知道，知道以后放在一起再算一遍 */
  private attached: Attached[] = [];
  /** 每一处解的时候知道多少处改写：后来变多了的要重新看 */
  private readonly seen = new Map<t.Node, string>();
  private stateOf(flow: GlobalFlow, node: t.Node): string { const o = flow.overrides(node); return [o.paths.length, o.globals.size, o.unsure].join(); }
  /** 从头执行解出来的那一处 */
  private whole: Attached[] = [];
  private hoisted = false;
  /** 时间到了，后面的没有看 */
  late = false;
  /** 已经解开的 eval 语句，里面是什么代码 */
  private readonly known = new Map<t.Node, t.Node>();
  /** outside：外面几层改写过的内置功能，里面执行的时候已经不是原来的了；outsideUnsure：外面有说不准改了谁的写法 */
  constructor(private readonly deadline: number, private readonly depth: number, private readonly verified: Set<string>, private readonly outside: string[][] = [], private readonly outsideUnsure = '', private readonly around: { flow: GlobalFlow; at: FlowScope } | null = null) {}
  /** source：和 ast 的位置对得上的源码；对不上（长加法改写过）时为空 */
  private changed(ast: t.File, source: string | null): GlobalFlow {
    if (this.own) return this.own;
    // 属性名在只读的字符串表里、经过解码函数的：用同一个解释器算。几十个名字常常出自同一张表，表只算一次
    this.own = new GlobalFlow(ast, this.around, source === null ? undefined : (asks, blocked) => {
      const m = this.interp(this.left, [...this.outside, ...blocked]), table = new Map<Binding, Value>(), out: (string | null)[] = asks.map(() => null), at = new Set(asks.map((a) => a.at));
      const enter = (p: NodePath): void => asks.forEach((a, i) => {
        if (a.at !== p.node) return;
        try { const v = m.evaluate(a.n as t.Expression, new Lookup(m, source, p, new Set(), new Set(), table).envAt(p.scope), source); if (typeof v === 'string' || typeof v === 'number') out[i] = String(v); } catch (e) { reasonOf(e); }
      });
      traverseWhere(ast, (n) => at.has(n), { enter(p: NodePath) { if (at.has(p.node)) enter(p); } });
      return out;
    });
    if (this.whole.length) this.own.attach(this.whole);
    return this.own;
  }
  private interp(ms: number, blocked: string[][]): Interp { const m = new Interp({ ms }); for (const p of blocked) m.forbid(p); return m; }
  private get left(): number { return Math.max(50, this.deadline - Date.now()); }

  run(source: string, given: t.File | null): Unpacked | null {
    if (isJsfuck(source)) return this.jsfuck(source);
    let ast = given, flat: ReturnType<typeof flattenLongSums> = null;
    if (!ast) {
      try { ast = parseCode(source) as t.File; } catch (e: any) { if (!/call stack/i.test(String(e?.message))) return null; }
    }
    if (!ast) {
      flat = flattenLongSums(source);
      if (!flat) return null;
      try { ast = parseCode(flat.code) as t.File; } catch { return null; }
    }
    const splices: Unpacked['splices'] = [], sites: UnpackSite[] = [];
    const text = flat ? flat.code : source, back = flat ? flat.toOriginal : (p: number): number => p;
    const whole = this.wholeProgram(ast, text, !flat);
    if (whole) { sites.push({ ...whole.site, start: back(whole.site.start), end: back(whole.site.end) }); for (const s of whole.splices) splices.push({ ...s, start: back(s.start), end: back(s.end) }); }
    if (this.whole.length) this.own?.attach(this.whole);
    if (!flat) {
      const had = { sites: sites.slice(), splices: splices.slice(), rejected: this.rejected.slice() };
      this.eachSite(ast, source, sites, splices);
      // 几段 eval 里有一段换掉了内置功能（atob = …），别的几段就不能再当原来的算：把解出来的内容放在一起再看一遍
      if (this.own && this.attached.length + this.whole.length > 1) {
        const flow: GlobalFlow = this.own;
        flow.attach(this.attached);
        if (this.attached.some((a) => this.seen.get(a.node) !== this.stateOf(flow, a.node)) || (this.hoisted && flow.crossed)) {
          sites.splice(0, sites.length, ...had.sites);
          splices.splice(0, splices.length, ...had.splices);
          this.rejected.splice(0, this.rejected.length, ...had.rejected);
          this.eachSite(ast, source, sites, splices);
        }
      }
    }
    if (!sites.length && !this.rejected.length) return null;
    splices.sort((a, b) => a.start - b.start || a.end - b.end);
    let code = '', at = 0;
    for (const s of splices) { code += source.slice(at, s.start) + s.replaced; at = s.end; }
    return { code: code + source.slice(at), splices, sites, rejected: this.rejected.map((r) => ({ ...r, start: back(r.start) })) };
  }

  /** 交出来的代码里可能还有一层 */
  private deeper(over: HandOver, ast: t.File | null, source: string | null, noted: boolean): { code: string; layers: number; kinds: string[]; hidden: string[] } {
    const { code, node } = over, none = { code, layers: 0, kinds: [], hidden: [] };
    if (this.depth + 1 >= MAX_LAYERS || (!hinted(code) && !isJsfuck(code))) return none;
    const flow = ast ? this.changed(ast, source) : null, outer = flow?.overrides(node);
    // 外面这一层本来就只写在注释里（noted）：里面照样解开给人看，注释里已经写明说不准
    const inner = new Unpacker(this.deadline, this.depth + 1, new Set(), [...this.outside, ...(outer ? [...outer.paths, ...shadowedIn(ast!.program)] : [])], noted ? '' : this.outsideUnsure || outer?.unsure || '',
      flow ? { flow, at: flow.scopeOf(node, over.kind === 'eval' && over.direct) } : null), r = inner.run(code, null);
    if (inner.late) this.late = true;
    for (const x of r?.rejected ?? []) this.reject(node.start ?? 0, /^里面/.test(x.reason) ? x.reason : '里面一层没有解开：' + x.reason);
    if (!r || !r.sites.length) return none;
    return { code: r.code, layers: Math.max(...r.sites.map((s) => s.layers)), kinds: r.sites.map((s) => s.kind), hidden: r.sites.flatMap((s) => [...(s.inlined ? [] : [s.code]), ...(s.hidden ?? [])]) };
  }

  private reject(start: number, reason: string): void { if (!this.rejected.some((r) => r.start === start && r.reason === reason)) this.rejected.push({ start, reason }); }

  private jsfuck(source: string): Unpacked | null {
    const m = this.interp(this.left, this.outside);
    const reject = (reason: string): Unpacked => ({ code: source, splices: [], sites: [], rejected: [{ start: 0, reason: 'JSFuck：' + reason }] });
    let code: string, over: HandOver | null = null;
    try {
      const v = runJsfuck(source, m);
      if (typeof v !== 'string') return reject('算出来的不是一段代码');
      // 没有执行，只是拼出了一个字符串
      code = JSON.stringify(v) + ';';
    } catch (e) {
      if (!(e instanceof HandOver)) return reject(reasonOf(e));
      over = e;
      code = e.code;
    }
    const inner = over ? this.deeper(over, null, null, false) : { code, layers: 0, kinds: [] };
    const placed = over ? this.place(over, inner.code, [], [], true) : { inlined: true, text: code, why: undefined };
    if (!placed) return reject('解出来的内容不是能解析的代码');
    const site: UnpackSite = { start: 0, end: source.length, kind: ['JSFuck', ...inner.kinds].join(' → '), layers: 1 + inner.layers, code: inner.code, inlined: true, setup: 0, at: 0 };
    // 原来那几 MB 没有看头：展不开的也不保留，代码直接放上来
    const text = this.header(site) + (placed.inlined ? placed.text : inner.code);
    return { code: text, splices: [{ start: 0, end: source.length, replaced: text }], sites: [site], rejected: this.rejected };
  }

  // ---- 从头执行 ----
  private wholeProgram(ast: t.File, text: string, positions: boolean): { site: UnpackSite; splices: Unpacked['splices'] } | null {
    const body = ast.program.body;
    const index = body.slice(0, 200).findIndex((s) => t.isExpressionStatement(s) && this.executes(s.expression, text, body.length === 1));
    if (index < 0) return null;
    // 这份代码自己的改写会照着先后执行到，只有外面几层的要先挡掉
    const m = this.interp(Math.min(this.left, this.isIife((body[index] as t.ExpressionStatement).expression) ? 1500 : TOTAL_MS), this.outside);
    let at = 0, over: HandOver;
    try { m.run({ ...ast.program, body: body.slice(0, index + 1) } as t.Program, positions ? text : null, (i) => { at = i; }); return null; } catch (e) {
      if (!(e instanceof HandOver)) {
        const why = reasonOf(e);
        // 只有卡在那一句本身的才说：普通脚本前面几句碰页面环境很正常
        if (at === index && !this.isIife((body[index] as t.ExpressionStatement).expression)) this.reject(body[index].start ?? 0, why);
        return null;
      }
      over = e;
    }
    const parents = pathTo(ast.program, over.node);
    if (!parents) return null;
    if (this.depth === 0 && body.length > 1 && this.plainArguments(over.node, text)) return null;
    // 在循环里、会调用几次的函数里：只算到了第一次
    const loose = parents.slice(1).some((n, i, all) => t.isLoop(n) || (t.isFunction(n) && !this.isIife(all[i - 1] ?? n, n)));
    const stmt = parents.find((n) => t.isStatement(n) && body.includes(n)) as t.Statement;
    const got = this.finish({ over, parents }, text, ast, loose ? '写在循环或者会反复调用的函数里，这是第一次执行的内容' : this.outsideUnsure || undefined, new Set(), true);
    if (!got) return null;
    this.whole = [{ node: over.node, codes: [got.site.code, ...(got.site.hidden ?? [])], kind: over.kind === 'Function' ? 'Function' : over.direct ? 'eval' : 'global', called: true }];
    const splices = [got.splice];
    // AAEncode、JJEncode 自己的那几个变量，别处用不到的一起去掉。别的准备语句（字符串表、解码函数）留着：里面可能还做了别的事，
    // 最外层的变量别的脚本也看得到（2026-12-26 DeepSeek 复核 F2-07）
    if (got.site.inlined && !m.builtinsTouched && parents[parents.length - 2] === stmt) {
      const encoder = encoderNames(got.site.kind, body);
      const used = namesIn(stmt), elsewhere = new Set<string>(), drop: t.Statement[] = [];
      try { for (const k of outsideNames(parseCode(got.site.code) as t.File)) elsewhere.add(k); } catch { return { site: got.site, splices }; }
      body.slice(body.indexOf(stmt) + 1).forEach((s) => namesIn(s).forEach((k) => elsewhere.add(k)));
      for (const s of body.slice(0, body.indexOf(stmt)).reverse()) {
        const names = namesIn(s), writes = writtenBy(s);
        if (writes.size && [...writes].every(encoder) && ![...writes].some((k) => elsewhere.has(k))) { drop.push(s); names.forEach((k) => used.add(k)); } else names.forEach((k) => elsewhere.add(k));
      }
      // 留下的语句后来又用到了去掉的名字：都不去
      if (!drop.some((s) => [...writtenBy(s)].some((k) => elsewhere.has(k)))) {
        for (const s of drop) splices.push({ start: s.start!, end: s.end!, replaced: '' });
        got.site.setup = drop.length;
        got.splice.replaced = got.lead + this.header(got.site) + got.text;
      }
    }
    return { site: got.site, splices };
  }

  /** 这个表达式看着就是在执行算出来的东西；only：整份脚本只有这一句 */
  private executes(n: t.Expression, text: string, only: boolean): boolean {
    let e = bare(n);
    if (this.isIife(e)) return /\beval\b|\bFunction\b|\bconstructor\b/.test(text.slice(e.start ?? 0, e.end ?? 0));
    if (t.isUnaryExpression(e)) e = bare(e.argument);
    if (!t.isCallExpression(e)) return false;
    if (isEvalCallee(e.callee)) return e.arguments.length > 0 && (only || this.depth > 0 || !readable(e.arguments[0], text, this.verified));
    const c = bare(e.callee);
    return t.isCallExpression(c) || t.isNewExpression(c);
  }
  /** (function () {…})()、!function () {…}()、(() => {…})()、(function () {…}).call(this)；fn：而且就是调用这个函数 */
  private isIife(n: t.Node, fn?: t.Node): boolean {
    let e = bare(n);
    if (t.isExpressionStatement(e)) e = bare(e.expression);
    if (t.isUnaryExpression(e)) e = bare(e.argument);
    if (!t.isCallExpression(e)) return false;
    let c = bare(e.callee);
    if (t.isMemberExpression(c) && keyName(c) === 'call') c = bare(c.object);
    return (t.isFunctionExpression(c) || t.isArrowFunctionExpression(c)) && (!fn || c === fn);
  }
  /** 执行的内容是写死的、一眼能看懂的文字：Function("return this")() */
  private plainArguments(n: t.Node, text: string): boolean {
    if (!t.isCallExpression(n) && !t.isNewExpression(n)) return false;
    if (isEvalCallee(n.callee)) return !!n.arguments[0] && readable(n.arguments[0], text, this.verified);
    const c = bare(n.callee);
    return (t.isCallExpression(c) || t.isNewExpression(c)) && c.arguments.every((a) => readable(a, text, this.verified));
  }

  // ---- 逐处看 ----
  private eachSite(ast: t.File, source: string, sites: UnpackSite[], splices: Unpacked['splices']): void {
    const inside = (n: t.Node): boolean => splices.some((s) => n.start! >= s.start && n.end! <= s.end) || sites.some((s) => n.start! >= s.start && n.end! <= s.end);
    const builds = (n: any): boolean => (t.isCallExpression(n) || t.isNewExpression(n)) && n.arguments.length > 0
      && (isEvalCallee(n.callee) || t.isIdentifier(bare(n.callee), { name: 'Function' })) && n.arguments.some((a: t.Node) => !readable(a, source, this.verified));
    const found: { p: NodePath; over: HandOver; used: Set<string>; called: boolean }[] = [];
    let count = 0;
    const visit = (p: NodePath<any>): void => {
      const n = p.node as t.CallExpression;
      if (!builds(n) || inside(n) || ++count > 200) return;
      if (Date.now() > this.deadline) { this.late = true; if (!this.rejected.some((r) => r.reason === LATE)) this.reject(n.start!, LATE); return; }
      const isEval = isEvalCallee(n.callee), callee = bare(n.callee);
      const root = t.isMemberExpression(callee) ? (callee.object as t.Identifier).name : isEval ? 'eval' : 'Function';
      if (p.scope.getBinding(root)) return;
      const parent = p.parentPath, called = !isEval && parent && t.isCallExpression(parent.node) && bare(parent.node.callee) === n;
      const name = isEval ? 'eval' : 'Function', node = called ? parent.node : n;
      const compute = (blocked: string[][], globals: Set<string>, used: Set<string>): string[] | null => {
        const m = this.interp(Math.min(this.left, 2000), blocked), look = new Lookup(m, source, p, used, globals);
        const values = n.arguments.map((a) => (t.isExpression(a) ? m.evaluate(a, look.envAt(p.scope), source) : bail('other', '参数里有展开')));
        if (isEval ? typeof values[0] !== 'string' : !values.length) return null;
        return isEval ? [values[0] as string] : values.map((v) => m.str(v));
      };
      try {
        // 先当什么都没有改写过算一遍：算不出来的（多数）就不用看整份脚本改写了什么
        if (!compute(this.outside, new Set(), new Set())) return;
        const mine = this.changed(ast, source).overrides(node), blocked = [...this.outside, ...mine.paths];
        if (blocked.some((x) => x.length === 1 && x[0] === name)) { this.reject(n.start!, name + ' 在脚本里被换掉了，执行的不一定是这段文字'); return; }
        const used = new Set<string>(), list = compute(blocked, mine.globals, used);
        if (!list) return;
        const code = list.pop()!;
        found.push({ p: called ? parent : p, called: isEval || !!called, over: new HandOver(isEval ? 'eval' : 'Function', code, node, isEval && t.isIdentifier(n.callee, { name: 'eval' }), list.join(',')), used });
      } catch (e) {
        const why = reasonOf(e);
        // eval("(" + text + ")") 这种内容本来就从外面来的不说；带着一大段文字的，说明卡在哪
        if (encodedText(n)) this.reject(n.start!, why);
      }
    };
    traverseWhere(ast, builds, { CallExpression: visit, NewExpression: visit } as any);
    this.attached = [];
    for (const { p, over, used, called: runs } of found) {
      const parents = p.getAncestry().reverse().map((x) => x.node).filter((x) => !t.isFile(x));
      const called = over.kind === 'eval' || (t.isCallExpression(over.node) && !t.isIdentifier(bare(over.node.callee)));
      this.seen.set(over.node, this.stateOf(this.changed(ast, source), over.node));
      const got = this.finish({ over, parents }, source, ast, called ? this.outsideUnsure || this.changed(ast, source).overrides(over.node).unsure || undefined : '造出来的函数在别处才调用', used, false);
      this.attached.push({ node: over.node, codes: got ? [got.site.code, ...(got.site.hidden ?? [])] : [over.code], kind: over.kind === 'Function' ? 'Function' : over.direct ? 'eval' : 'global', called: runs });
      if (got) { sites.push(got.site); splices.push(got.splice); }
    }
  }

  // ---- 放回去 ----
  private finish(f: Found, text: string, ast: t.File, loose: string | undefined, used: Set<string>, proven: boolean): { site: UnpackSite; splice: Unpacked['splices'][number]; text: string; lead: string } | null {
    const { over, parents } = f, node = over.node;
    const inner = this.deeper(over, ast, text, !!loose);
    const stmt = [...parents].reverse().find((n) => t.isStatement(n))!;
    const placed = this.place(over, inner.code, parents, [...used], proven, loose, () => { this.hoisted = true; return this.changed(ast, text); });
    if (!placed) { this.reject(node.start ?? 0, '解出来的内容不是能解析的代码'); return null; }
    if (t.isExpressionStatement(stmt) && bare(stmt.expression) === node) try { this.known.set(stmt, (parseCode(inner.code) as t.File).program); } catch { /* 太长解析不了：当作不知道 */ }
    const site: UnpackSite = {
      start: placed.inlined ? stmt.start! : node.start!, end: placed.inlined ? stmt.end! : node.end!, kind: [kindOf(node, text), ...inner.kinds].join(' → '), layers: 1 + inner.layers,
      code: inner.code, inlined: placed.inlined, setup: 0, at: node.start ?? 0, ...(placed.why ? { why: placed.why } : {}), ...(inner.hidden.length ? { hidden: inner.hidden } : {}),
    };
    // Function("return (function() " + "{}…")()：几段写死的文字拼起来，右栏本来就会拼好，不另外写注释
    if (!placed.inlined && (t.isCallExpression(node) || t.isNewExpression(node)) && this.joined(node)) return null;
    if (!placed.inlined) {
      let shown = inner.code;
      try { shown = generate(parseCode(shown) as any, { comments: false }).code; } catch { /* 太长生成不了的，原样放 */ }
      const note = '/* ' + this.title(site) + '，' + placed.why + '。执行的代码：\n' + shown.split(END).join('*\\/').split('\n').map((l) => '   ' + l).join('\n') + '\n*/';
      return { site, splice: { start: stmt.end!, end: stmt.end!, replaced: ' ' + note + '\n', note: true }, text: note, lead: '' };
    }
    // 前后的语句靠换行分开、没有写分号时，换上来的代码不能和它们连成一句
    const before = text.slice(0, site.start).trimEnd().slice(-1), after = /^\s*[([+\-/`]/.test(text.slice(site.end));
    const done = placed.text.trimEnd(), last = done.slice(-1), tail = done.slice(done.lastIndexOf('\n') + 1).includes('//') ? '\n;' : ';\n';
    const lead = before && !/[;{}]/.test(before) && /^\s*[([+\-/`]/.test(placed.text) ? ';' : '', body = done + (last === ';' || (last === '}' && !after) ? '\n' : tail);
    return { site, splice: { start: site.start, end: site.end, replaced: lead + this.header(site) + body }, text: body, lead };
  }

  /** 参数（和造函数时的参数）都是写死的文字，或者几段写死的文字相加 */
  private joined(n: t.CallExpression | t.NewExpression): boolean {
    const plain = (x: t.Node): boolean => { const b = bare(x); return t.isBinaryExpression(b, { operator: '+' }) ? plain(b.left) && plain(b.right) : t.isStringLiteral(b); };
    const c = bare(n.callee);
    return [...n.arguments, ...(t.isCallExpression(c) || t.isNewExpression(c) ? c.arguments : [])].every(plain);
  }

  private title(s: UnpackSite): string { return s.kind + (s.layers > 1 ? '，一共 ' + s.layers + ' 层' : ''); }
  private header(s: UnpackSite): string { return '/* 解包：' + this.title(s) + (s.setup ? '，前面只给它做准备的 ' + s.setup + ' 句一起去掉了' : '') + ' */\n'; }

  /**
   * 能不能把 code 直接写在调用的位置。parents：从 Program 到那个调用（JSFuck 整份就是一句，给空的）。used：算的时候用到的外面的名字。
   * 要求展开以后执行的结果不变（2026-12-26 DeepSeek 复核 F2-04～F2-06）：
   *   - 严格模式的 eval，里面声明的名字出不来：包一层函数；
   *   - 里面的 let / const 只在 eval 里有效：包一层大括号；
   *   - var、函数声明会提前到开头：别处看得出差别的不展开（hoist-check.ts）；
   *   - 没有大括号的 if / else / for 里：一律补上大括号。
   * 返回 null：code 解析不了
   */
  private place(over: HandOver, code: string, parents: t.Node[], used: string[], proven: boolean, loose?: string, flow?: () => GlobalFlow): { inlined: boolean; text: string; why?: string } | null {
    let file: t.File;
    try { file = parseCode(code) as t.File; } catch (e: any) { return /call stack/i.test(String(e?.message)) ? { inlined: false, text: code, why: '代码太长，没有展开' } : null; }
    const no = (why: string): { inlined: boolean; text: string; why: string } => ({ inlined: false, text: code, why });
    if (loose) return no(loose);
    const program = parents[0] as t.Program | undefined, body = file.program.body;
    const stmt = parents[parents.length - 2], around = parents[parents.length - 3];
    if (program && !(t.isExpressionStatement(stmt) && bare(stmt.expression) === over.node)) return no('它的结果还要用，保留原来的调用');
    const holders = parents.filter((n) => t.isFunction(n)) as t.Function[];
    // 类里面的代码总是严格模式，不用写 "use strict"（2026-12-26 DeepSeek 复核 R3-01）
    const strictOutside = !!program && (parents.some((n) => t.isClass(n)) || [program, ...holders.map((f) => f.body)].some((b) => (b as t.Program).directives?.some((d) => d.value.value === 'use strict')));
    const strictInside = file.program.directives.some((d) => d.value.value === 'use strict');
    const own = usesOwn(body), names = declaredIn(body), declared = new Set([...names.vars, ...names.fns, ...names.lexical]);
    if (body.some((s) => t.isImportDeclaration(s) || t.isExportDeclaration(s))) return no('里面有 import / export');

    /** 调用处看得到的、外面声明的名字 */
    const outer = new Set<string>();
    for (const f of holders) {
      f.params.forEach((p) => Object.keys(t.getBindingIdentifiers(p)).forEach((k) => outer.add(k)));
      if (t.isBlockStatement(f.body)) walk(f.body, (n) => { if (t.isVariableDeclaration(n) || t.isFunctionDeclaration(n) || t.isClassDeclaration(n)) for (const k of Object.keys(t.getBindingIdentifiers(n))) outer.add(k); });
    }
    // 一层层的块里声明的，和 catch (e)、for (let i …) 的
    for (const n of parents.slice(1)) {
      if (t.isCatchClause(n) && n.param) Object.keys(t.getBindingIdentifiers(n.param)).forEach((k) => outer.add(k));
      const heads: any[] = t.isBlockStatement(n) ? n.body : t.isForStatement(n) ? [n.init] : t.isForXStatement(n) ? [n.left] : [];
      for (const s of heads) if (t.isVariableDeclaration(s) || t.isFunctionDeclaration(s) || t.isClassDeclaration(s)) for (const k of Object.keys(t.getBindingIdentifiers(s))) outer.add(k);
    }
    const direct = over.kind === 'eval' && over.direct;
    if (!direct) {
      if (strictOutside) return no('外面是严格模式，它在全局按普通模式执行');
      if (holders.length && own.self) return no('它在全局执行，里面的 this 和这里的不同');
      const clash = [...namesIn(file.program)].find((k) => outer.has(k));
      if (clash) return no('它在全局执行，里面的 ' + clash + ' 和这里的同名变量不是一个');
      if (holders.length && over.kind === 'eval' && declared.size) return no('它在全局执行，里面声明的是全局变量');
    }
    /** 外面不是一串语句（if (a) eval(…); else …）：补上大括号，else 不会跟错，也不会只有第一句算在里面 */
    const braces = !!program && !t.isProgram(around) && !t.isBlockStatement(around) && !t.isSwitchCase(around) && !t.isStaticBlock(around);
    const plain = (): string => (braces ? '{\n' + code + '\n}' : code);
    if (over.kind === 'Function') {
      if (over.params || own.args) return no('造出来的函数用到了参数');
      // Function 里声明的只在它自己里面有效
      if (declared.size || own.returns || strictInside) return { inlined: true, text: '(function () {\n' + code + '\n})();' };
      return { inlined: true, text: plain() };
    }
    if (own.returns) return null;
    const changed = used.find((k) => [...writtenNames(body)].includes(k));
    if (changed) return no('里面改了 ' + changed + '，再执行一次内容可能不同');
    if (strictInside || (strictOutside && declared.size)) {
      if (own.args || own.meta) return no('严格模式的 eval，里面用到了外面那个函数的 arguments / super / new.target');
      return { inlined: true, text: '(function () {\n' + code + '\n})' + (own.self ? '.call(this);' : '();') };
    }
    if (program) { const top = declaredIn(program.body); for (const k of [...top.vars, ...top.fns, ...top.lexical]) if (!holders.length || declared.has(k)) outer.add(k); }
    const same = [...declared].find((k) => outer.has(k));
    if (same) return no('里面声明的 ' + same + ' 和外面的同名');
    const moved = program && hoistTrouble({ vars: names.vars, fns: names.fns, parents, stmt, proven, known: this.known, code: file.program, flow: flow! });
    if (moved) return no(moved);
    if (names.lexical.size) {
      // 函数声明写在大括号里，外面仍然看得到（普通模式）；重新赋过值的、async / 生成器的不是这样
      const plainFns = body.every((s) => !t.isFunctionDeclaration(s) || (!s.async && !s.generator)) && ![...assignedNames(body)].some((k) => names.fns.has(k));
      return plainFns ? { inlined: true, text: '{\n' + code + '\n}' } : no('里面的 let / const 只在 eval 里有效');
    }
    return { inlined: true, text: plain() };
  }
}

/** 一句话写了哪些名字：声明的、赋值的（o.x = … 算写了 o） */
function writtenBy(s: t.Statement): Set<string> { return writtenNames([s]); }
function writtenNames(body: t.Statement[]): Set<string> {
  const d = declaredIn(body);
  return new Set([...d.vars, ...d.fns, ...d.lexical, ...assignedNames(body)]);
}
function assignedNames(body: t.Statement[]): Set<string> {
  const out = new Set<string>();
  for (const s of body) walk(s, (n) => {
    let x: t.Node | null = t.isAssignmentExpression(n) ? n.left : t.isUpdateExpression(n) ? n.argument : null;
    while (x && (t.isMemberExpression(x) || t.isParenthesizedExpression(x))) x = t.isMemberExpression(x) ? x.object : x.expression;
    if (x) for (const k of Object.keys(t.getBindingIdentifiers(x))) out.add(k);
  });
  return out;
}

/** AAEncode、JJEncode 自己用的变量名；别的打包方式：都不是 */
function encoderNames(kind: string, body: t.Statement[]): (name: string) => boolean {
  if (/^AAEncode/.test(kind)) return (k) => k.includes('ﾟ') || k === 'o' || k === 'c' || k === '_';
  if (/^JJEncode/.test(kind)) {
    // 第一句 $=~[]; 里的那个名字（可以自己指定）
    for (const s of body) {
      const e = t.isExpressionStatement(s) ? bare(s.expression) : null;
      if (t.isAssignmentExpression(e, { operator: '=' }) && t.isIdentifier(e.left) && t.isUnaryExpression(e.right, { operator: '~' }) && t.isArrayExpression(e.right.argument)) { const name = e.left.name; return (k) => k === name; }
    }
  }
  return () => false;
}

/** 从 root 到 target 一路的节点（含两头）；不在里面：null */
function pathTo(root: t.Node, target: t.Node): t.Node[] | null {
  const out: t.Node[] = [];
  const visit = (n: any): boolean => {
    out.push(n);
    if (n === target) return true;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const c = n[k]; if (Array.isArray(c) ? c.some((x) => x && visit(x)) : c && visit(c)) return true; }
    out.pop();
    return false;
  };
  return visit(root) ? out : null;
}

/** 参数里带着一大段编码过的文字，或者用到了解码函数 */
function encodedText(n: t.CallExpression): boolean {
  let hit = false;
  n.arguments.forEach((a) => walk(a, (x) => { if ((t.isStringLiteral(x) && x.value.length >= 60) || (t.isIdentifier(x) && /^(?:atob|unescape|decodeURIComponent|fromCharCode)$/.test(x.name))) hit = true; }));
  return hit;
}

/** 给人看的名字 */
function kindOf(n: t.Node, text: string): string {
  const src = text.slice(0, 4000);
  if (/ﾟωﾟﾉ\s*=/.test(src)) return 'AAEncode';
  if (/=\s*~\[\]\s*;/.test(src) && /\{___\s*:\s*\+\+/.test(src)) return 'JJEncode';
  if (!t.isCallExpression(n) && !t.isNewExpression(n)) return 'Function';
  if (isEvalCallee(n.callee)) {
    const a = n.arguments[0] && bare(n.arguments[0]), f = t.isCallExpression(a) ? bare(a.callee) : null;
    if (t.isFunctionExpression(f)) {
      const names = f.params.map((p) => (t.isIdentifier(p) ? p.name : '')).join('');
      if (/^pack[a-z]*$/.test(names) || (f.params.length >= 4 && /\.split\(\s*['"]\|['"]\s*\)/.test(text.slice(a!.start ?? 0, a!.end ?? 0)))) return 'P.A.C.K.E.R. 打包的 eval';
    }
    return 'eval 执行算出来的代码';
  }
  return 'Function 执行算出来的代码';
}

/** 一段代码里的直接 eval 和 with。一份代码里有很多处要看，每一块只走一遍 */
const dynamicOf = new WeakMap<t.Node, { evals: t.Node[]; withs: boolean }>();
function dynamicIn(block: t.Node): { evals: t.Node[]; withs: boolean } {
  let r = dynamicOf.get(block);
  if (!r) {
    const made = { evals: [] as t.Node[], withs: false };
    walk(block, (n) => { if (n.type === 'WithStatement') made.withs = true; else if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'eval') made.evals.push(n); });
    dynamicOf.set(block, (r = made));
  }
  return r;
}
/** 一段代码里没有声明、从外面来的名字，和它在最外层声明的（写到外面去的） */
function outsideNames(file: t.File): Set<string> {
  const out = new Set<string>();
  traverse(file, { Program(p: NodePath<t.Program>) { for (const k of Object.keys((p.scope as any).globals)) out.add(k); for (const k of Object.keys(p.scope.bindings)) out.add(k); p.stop(); } });
  return out;
}

/** 逐处看时，参数里用到的外面的名字怎么取值 */
class Lookup {
  private readonly envs = new Map<Scope, Env>();
  private readonly values = new Map<Binding, { v: Value }>();
  private readonly order = new RunOrder();
  /** 那个 eval 自己所在的函数里只有它一个 eval、没有 with：第一次执行时别人改不了这些变量 */
  constructor(private readonly m: Interp, private readonly source: string, private readonly site: NodePath, private readonly used: Set<string>, private readonly globals: Set<string>, private readonly table: Map<Binding, Value> | null = null) {}

  private readonly mayWrite = (block: t.Node, name: string): boolean => {
    const d = dynamicIn(block);
    return (d.withs || d.evals.some((n) => n !== this.site.node)) && evalMayWrite(block, name);
  };

  envAt(scope: Scope): Env {
    let e = this.envs.get(scope);
    if (!e) {
      e = new Env(this.m.root);
      e.resolve = (name) => {
        const b = scope.getBinding(name);
        if (b) { this.used.add(name); return this.valueOf(b); }
        return undefined;
      };
      this.envs.set(scope, e);
    }
    return e;
  }

  private valueOf(b: Binding): { v: Value } {
    const had = this.values.get(b);
    if (had) return had;
    const name = b.identifier.name, n = b.path.node;
    let v: Value;
    if (t.isProgram(b.scope.block) && this.globals.has(name)) bail('other', '变量 ' + name + ' 当成 window 的属性改过');
    if (b.kind === 'hoisted' && t.isFunctionDeclaration(n)) {
      if (b.constantViolations.length || this.mayWrite(b.scope.block, name)) bail('other', '函数 ' + name + ' 会被重新赋值');
      v = this.m.closure(n, this.envAt(b.path.parentPath!.scope), this.source.slice(n.start!, n.end!));
    } else {
      const at = this.definition(b);
      if (!at) return bail('other', '变量 ' + name + ' 的值不固定');
      // table：几处共用的。能不能用（写在这一处前面、只写一次）上面每一处都查过，只有值不用再算
      v = this.table?.has(b) ? this.table.get(b) : this.m.evaluate(at.node, this.envAt(at.scope), this.source);
      this.table?.set(b, v);
      // 数组、对象可能在别处改过：只收整个脚本里只读的数组
      if (v instanceof Obj && !v.callable && !(v.cls === 'Array' && b.referencePaths.every(readsOnly))) return bail('other', name + ' 的内容可能在别处改过');
    }
    const out = { v };
    this.values.set(b, out);
    return out;
  }
  private definition(b: Binding): NodePath | null {
    if (b.kind === 'param') return iifeArgument(b, this.mayWrite);
    const w = singleWrite(b, this.mayWrite);
    if (w) return this.order.after(w, this.site) ? w.value : null;
    // 脚本最外层的变量：别的脚本能改。这一句和它在同一次执行里（外面没有要等以后才调用的函数）才算
    const d = b.path.node;
    if (!t.isProgram(b.scope.block) || !t.isVariableDeclarator(d) || !d.init || !t.isIdentifier(d.id) || b.constantViolations.length || this.mayWrite(b.scope.block, b.identifier.name)) return null;
    if (this.site.getFunctionParent() || treeOrder(b.path, this.site) !== -1) return null;
    return sub(b.path, 'init');
  }
}
