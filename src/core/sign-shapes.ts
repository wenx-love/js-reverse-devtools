/**
 * 2027-01-02 用户：「字段分析……也升级一下」。拿 35 个真实网站首页自己发的请求量过（scripts/p72-field-bench.ts）：100 个签名样子的字段，
 * 「用请求里的值在本地重算」一个都没算出来——淘宝 MD5(token&t&appKey&data)、爱奇艺 MD5(参数排序拼好 + "&secret_key=demo-key")、
 * 51job HMAC(路径加查询串，写死的密钥)、B 站 hexsign = HMAC("ts" + 时间戳，写死的密钥)……算法都是标准的，代码也在眼前，
 * 只是 string-shapes.ts 读出来的拼法只有字面量和空位，空位里填什么要盲试，三四个空位就试不过来；字面量当参数传进公共函数的（createSign(e, "secret_key", "demo-key", true)）也接不上。
 *
 * 这里找到像在算签名的那次调用，把实参拆成「字面量 + 空位」，并说出每个空位是什么：
 *   - names：它在代码里叫什么（c.data → data；"&mysticTime=" 后面的空位 → mysticTime；Cookies.get("token") → token），重算时按名字去配请求里的值；
 *   - lits：顺着变量、函数的参数、对象的属性找到的字面量（在调用的地方写的也算）；now：取的是当前时间；list：是一串参数拼起来的。
 * 变量顺着它在这个函数里的赋值往回找，函数的参数顺着调用它的地方找，都有层数上限。只读语法树，不执行页面的代码；找错了也没关系——算出来和线上的值逐字相同才算数
 */
import type { File } from '@babel/types';
import { Interp } from './mini-interpreter.js';
import { Env, type Value } from './mini-values.js';
import { parseCode } from './parser.js';
import { walkUp } from './quick-walk.js';

/**
 * via：是同一个脚本里的一个小函数算出来的（只靠自己的参数，js 是它的源码，n 个参数），参数写死的时候已经直接算好放在 lits 里。
 * 参数要从服务器给的值来的（B 站 w_rid 的密钥 = 导航接口给的两段文字连起来，按函数里的 64 个数重排取前 32 个），重算时拿更早的返回内容里的值去算
 */
export interface SignHole { names?: string[]; lits?: string[]; now?: true; list?: true; via?: { name: string; js: string; n: 1 | 2 } }
/** texts 比 holes 多一个；key：同一次调用里的另一个实参（HMAC 的密钥多半是它）；score：有多像在算签名 */
export interface SignShape { texts: string[]; holes: SignHole[]; key?: SignHole; at: number; score: number }
/** hot：摘要、签名的调用里直接写着的字面量（createSign(e, "secret_key", "demo-key", true)），拿它们当盐、密钥先试 */
export interface SignCode { shapes: SignShape[]; hot: string[]; /** 整个脚本里像密钥的字面量（离写入位置多远都算）：消息只有一两种拼法时才全试一遍 */ far: string[] }

interface Fn { node: any; start: number; end: number; names: string[]; params: any[]; up: Fn | null; returns: any[] }
interface Def { at: number; end: number; value: any; fn: Fn | null; add?: true; /** 在循环里（接上去的是一串参数） */ loop?: true }
interface Call { n: any; fn: Fn | null }
interface Index { fns: Fn[]; defs: Map<string, Def[]>; props: Map<string, any[]>; named: Map<string, Fn[]>; calls: Map<string, Call[]>; all: Call[]; alias: Map<string, { name: string; fn: Fn | null }[]>;
  texts: Set<string>;
  /** 打包模块：编号 → 它的函数；exported：别的写法导出的（t.a = …、exports.key = …） */
  modules: Map<string, Fn>; exported: Map<string, { e: any; fn: Fn | null }[]> }

const isFn = (n: any): boolean => !!n && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression' || n.type === 'ObjectMethod' || n.type === 'ClassMethod' || n.type === 'ClassPrivateMethod');
/** 对象的键、成员访问的名字 */
const keyName = (k: any, computed: boolean): string => (k?.type === 'StringLiteral' ? k.value : !computed && k?.type === 'Identifier' ? k.name : '');
const memberName = (n: any): string => keyName(n.property, n.computed);
/** 去掉括号、(0, x.y) 这种写法 */
function bare(n: any): any {
  while (n) {
    if (n.type === 'ParenthesizedExpression' || n.type === 'AwaitExpression' || n.type === 'TSAsExpression' || n.type === 'TSNonNullExpression') n = n.expression ?? n.argument;
    else if (n.type === 'SequenceExpression') n = n.expressions[n.expressions.length - 1];
    else return n;
  }
  return n;
}
/** 被调用的最后那个名字：a.b.md5(…)、(0, n.md5)(…)、md5(…)、f.call(this, …) 的 f */
function calleeName(n: any): string {
  const c = bare(n.callee);
  if (c?.type === 'Identifier') return c.name;
  if (c?.type !== 'MemberExpression' && c?.type !== 'OptionalMemberExpression') return '';
  const m = memberName(c);
  return (m === 'call' || m === 'apply') && bare(c.object)?.type !== 'FunctionExpression' ? calleeName({ callee: c.object }) : m;
}

/** 像密钥、盐的：字母和数字都有（或者一长串不像单词的字母），没有空白、路径、样式 */
const secretish = (s: string): boolean => /^[\x21-\x7e]+$/.test(s) && !/^[#./]|[\s<>{}()]|:\/\/|\.(js|css|png|jpe?g|gif|svg|html?|vue|json|webp)\b|^(data|http|image|text|application|rgba?|translate|scale)|--|__|px$|^M\d|^\d+(\.\d+)?%?$/i.test(s) && ((/\d/.test(s) && /[A-Za-z]/.test(s)) || (s.length >= 16 && /[A-Z]/.test(s) && /[a-z]/.test(s) && !/[-_ ]/.test(s)));
const kept = new WeakMap<object, Index>();
function indexOf(ast: File): Index {
  const had = kept.get(ast);
  if (had) return had;
  const x: Index = { fns: [], defs: new Map(), props: new Map(), named: new Map(), calls: new Map(), all: [], alias: new Map(), modules: new Map(), exported: new Map(), texts: new Set() };
  const push = <V>(m: Map<string, V[]>, k: string, v: V, max = 400): void => { const l = m.get(k); if (!l) m.set(k, [v]); else if (l.length < max) l.push(v); };
  let fn: Fn | null = null, loops: { end: number; fn: Fn | null }[] = [];
  const looped = (at: number): boolean => loops.some((l) => l.end > at && l.fn === fn);
  walkUp(ast as any, (n: any, parent: any) => {
    if (n.start == null) return;
    while (fn && !(n.start >= fn.start && n.end <= fn.end)) fn = fn.up;
    if (isFn(n)) {
      const names: string[] = [];
      if (n.id?.name) names.push(n.id.name);
      if (n.key) { const k = keyName(n.key, n.computed); if (k) names.push(k); }
      if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier') names.push(parent.id.name);
      else if (parent?.type === 'AssignmentExpression' && parent.right === n) { const l = parent.left, k = l.type === 'Identifier' ? l.name : l.type === 'MemberExpression' ? memberName(l) : ''; if (k) names.push(k); }
      else if (parent?.type === 'ObjectProperty' && parent.value === n) { const k = keyName(parent.key, parent.computed); if (k) names.push(k); }
      const id = parent?.type === 'ObjectProperty' ? parent.key : n.type === 'ObjectMethod' ? n.key : null;
      const f: Fn = { node: n, start: n.start, end: n.end, names: [...new Set(names)], params: n.params, up: fn, returns: [] };
      if (n.type === 'ArrowFunctionExpression' && n.body.type !== 'BlockStatement') f.returns.push(n.body);
      x.fns.push(f);
      // {"0fea": function (e, t, n) {…}, 47539: (e, t, i) => {…}}
      if (id && n.params.length >= 1 && n.params.length <= 3 && (id.type === 'NumericLiteral' || id.type === 'StringLiteral' || /^[0-9a-f]{4,6}$/.test(id.name ?? ''))) { const k = String(id.value ?? id.name); if (!x.modules.has(k)) x.modules.set(k, f); }
      for (const k of f.names) push(x.named, k, f, 24);
      fn = f;
      return;
    }
    switch (n.type) {
      case 'StringLiteral': if (n.value.length >= 8 && n.value.length <= 80 && x.texts.size < 4000 && secretish(n.value)) x.texts.add(n.value); break;
      case 'TemplateElement': { const v = n.value.cooked ?? ''; if (v.length >= 8 && v.length <= 80 && x.texts.size < 4000 && secretish(v)) x.texts.add(v); break; }
      case 'ForStatement': case 'ForInStatement': case 'ForOfStatement': case 'WhileStatement': case 'DoWhileStatement':
        loops = [...loops.filter((l) => l.end > n.start), { end: n.end, fn }];
        break;
      case 'VariableDeclarator':
        if (n.init && n.id.type === 'Identifier') push(x.defs, n.id.name, { at: n.start, end: n.end, value: n.init, fn });
        break;
      case 'AssignmentExpression': {
        const l = n.left;
        if (l.type === 'Identifier') { if (n.operator === '=' || n.operator === '+=') push(x.defs, l.name, { at: n.start, end: n.end, value: n.right, fn, ...(n.operator === '+=' ? { add: true as const, ...(looped(n.start) ? { loop: true as const } : {}) } : {}) }); }
        else if (l.type === 'MemberExpression' && n.operator === '=') { const k = memberName(l); if (k.length > 1) push(x.props, k, n.right, 24); if (k && l.object.type === 'Identifier') push(x.exported, k, { e: n.right, fn }, 200); }
        break;
      }
      case 'ObjectProperty': {
        const k = keyName(n.key, n.computed);
        if (k.length > 1) push(x.props, k, n.value, 24);
        if (k && n.value?.type === 'Identifier' && n.value.name !== k) push(x.alias, n.value.name, { name: k, fn }, 2000);
        break;
      }
      case 'ReturnStatement': if (fn && n.argument && fn.returns.length < 6) fn.returns.push(n.argument); break;
      case 'CallExpression': case 'OptionalCallExpression': {
        const c: Call = { n, fn };
        x.all.push(c);
        const k = calleeName(n);
        // n.d(t, "a", …) 是打包工具写导出的，一个脚本里有几千处
        if (k) push(x.calls, k, c, k === 'd' ? 50_000 : 400);
        break;
      }
    }
  });
  kept.set(ast, x);
  return x;
}

/** 名字像在做摘要、签名 */
const HASHY = /md5|sha_?(1|2|3|224|256|384|512)|sm3|hmac|digest|crc32|^(hash|sign)|(hash|sign|signature)$|^get_?(sign|hash|sig|token)|sign(data|param|str|request|api|ature)/i;
/** 不是在算东西的调用 */
const DULL = new Set(['push', 'unshift', 'log', 'error', 'warn', 'info', 'debug', 'test', 'exec', 'match', 'indexOf', 'includes', 'startsWith', 'endsWith', 'replace', 'replaceAll', 'split', 'concat', 'join', 'slice', 'substr', 'substring', 'setItem', 'getItem', 'removeItem',
  'querySelector', 'querySelectorAll', 'getElementById', 'addEventListener', 'removeEventListener', 'require', 'parse', 'stringify', 'parseInt', 'parseFloat', 'encodeURIComponent', 'encodeURI', 'decodeURIComponent', 'escape', 'unescape', 'String', 'Number', 'Error', 'TypeError', 'RegExp',
  'open', 'send', 'fetch', 'setRequestHeader', 'append', 'set', 'get', 'has', 'delete', 'charCodeAt', 'fromCharCode', 'setTimeout', 'setInterval', 'keys', 'assign', 'map', 'forEach', 'filter', 'reduce', 'sort', 'then', 'catch', 'toString', 'trim', 'isArray', 'getAttribute', 'setAttribute', 'createElement', 'emit', '$emit', 'on', 'post', 'request', 'ajax', '$t']);
const TIME_CALL = new Set(['getTime', 'now', 'valueOf']);
const THROUGH = new Set(['toString', 'trim', 'toUpperCase', 'toLowerCase', 'toLocaleLowerCase', 'toLocaleUpperCase', 'replace', 'toFixed', 'valueOf']);
const WRAP = new Set(['String', 'encodeURIComponent', 'encodeURI', 'parseInt', 'Number', 'floor', 'round', 'ceil', 'parse', 'unescape', 'escape', 'btoa', 'utf8', 'Utf8']);
/** 像给人看的话、HTML、网址的，不是签名用的 */
const PROSE = /[\s<>{}]|:\/\//;
const NAME_MAX = 12, LIT_MAX = 12;

const BUDGET_MS = 400;
class Reader {
  /** 一次分析里最多看这么多个节点（混淆过的大函数会绕很久） */
  private left = 60_000;
  /** 写死的参数交给同一个脚本里的小函数算的（B 站的 gk("YhxToH[2q")：每个字符减 1）：最多算这么多次 */
  private sums = 40;
  /** 一个脚本最多看这么久：先看的是最像签名的，后面的少看几个没关系 */
  private readonly until = Date.now() + BUDGET_MS;
  constructor(private readonly x: Index, private readonly code: string) {}
  private spend(): boolean { if ((--this.left & 255) === 0 && this.late()) this.left = 0; return this.left > 0; }
  late(): boolean { return Date.now() > this.until; }
  /** 名字 → 值：只写过一次的变量、函数；别的（参数、写过几次的）不算 */
  private scope(fn: Fn | null, m: Interp, deep: number): Env {
    const env = new Env(null);
    env.resolve = (name) => {
      if (deep > 6) throw new Error('太深');
      for (let f = fn; ; f = f!.up) {
        const own = (this.x.defs.get(name) ?? []).filter((d) => d.fn === f), fns = (this.x.named.get(name) ?? []).filter((g) => g.up === f && g.node.id?.name === name && g.node.type === 'FunctionDeclaration');
        if (fns.length === 1 && !own.length) return { v: m.closure(fns[0].node, this.scope(f, m, deep + 1)) };
        if (own.length) { if (own.length > 1 || own[0].add) throw new Error('写过几次'); return { v: m.evaluate(own[0].value, this.scope(f, m, deep + 1), null) }; }
        if (!f) return undefined;
        if (f.params.some((p: any) => p.name === name || p.left?.name === name)) throw new Error('是参数');
      }
    };
    return env;
  }
  /** 全靠写死的字算得出来的一次调用：算出来的字 */
  private calc(e: any, fn: Fn | null): string | null {
    if (this.sums-- <= 0 || this.late()) return null;
    try {
      const m = new Interp({ ms: 15, steps: 20_000, chars: 20_000 }), v: Value = m.evaluate(e, this.scope(fn, m, 0), null);
      return typeof v === 'string' && v.length >= 4 && v.length <= 256 && /^[\x20-\x7e]+$/.test(v) ? v : null;
    } catch { return null; }
  }
  /** 这个名字在这里是什么：离得最近的那个函数的参数，或者变量的各处赋值（在 pos 以前的，照先后） */
  private look(name: string, fn: Fn | null, pos: number): { param: { fn: Fn; i: number } } | { defs: Def[] } | null {
    const list = this.x.defs.get(name) ?? [];
    for (let f: Fn | null = fn; ; f = f.up) {
      // n.forEach(k => { s += k + e[k] })：接上去的写在里面的函数里
      const here = list.flatMap((d) => (d.fn === f ? [d] : d.add && f && d.fn && d.fn.start >= f.start && d.fn.end <= f.end ? [{ ...d, loop: true as const }] : []));
      const before = here.filter((d) => d.end <= pos), own = before.length ? before : f === fn ? [] : here;
      if (own.length) return { defs: own };
      if (!f) return here.length ? { defs: [] } : null;
      // t = t || "key" 右边的 t：还没赋过值，就是参数
      const i = f.params.findIndex((p: any) => (p.type === 'AssignmentPattern' ? p.left : p).type === 'Identifier' && (p.type === 'AssignmentPattern' ? p.left : p).name === name);
      if (i >= 0) return { param: { fn: f, i } };
      if (here.length) return { defs: [] };
      // 解构出来的参数：({ token, data }) => …
      if (f.params.some((p: any) => p.type === 'ObjectPattern' && p.properties.some((q: any) => q.value?.name === name || q.value?.left?.name === name))) return null;
    }
  }
  /** 函数的名字，连同把它放进对象时的名字（{ getSign: d }） */
  allNames(fn: Fn): string[] { return [...fn.names, ...fn.names.flatMap((k) => (this.x.alias.get(k) ?? []).filter((a) => k.length > 2 || a.fn === fn.up).map((a) => a.name))]; }
  /** 调用这个函数的地方 */
  callers(fn: Fn, max: number): Call[] {
    const out: Call[] = [], names = new Set(this.allNames(fn));
    for (const k of names) for (const c of this.x.calls.get(k) ?? []) {
      if (out.length >= max) return out;
      // 一两个字母的名字到处都是：只认同一层里的
      if (k.length < 3 && fn.up && !(c.n.start >= fn.up.start && c.n.end <= fn.up.end)) continue;
      if (!(c.n.start >= fn.start && c.n.end <= fn.end)) out.push(c);
    }
    return out;
  }
  /** r = n("0fea") 之后的 r.a：那个模块导出的 a 是什么 */
  private fromModule(obj: any, name: string, fn: Fn | null): { e: any; fn: Fn | null } | null {
    const o = bare(obj);
    if (o?.type !== 'Identifier') return null;
    const at = this.look(o.name, fn, o.start), v = at && 'defs' in at && at.defs.length ? bare(at.defs[at.defs.length - 1].value) : null, id = v?.type === 'CallExpression' && v.arguments.length === 1 ? bare(v.arguments[0]) : null;
    const m = id && (id.type === 'NumericLiteral' || id.type === 'StringLiteral') ? this.x.modules.get(String(id.value)) : undefined;
    if (!m) return null;
    const inside = (n: any): boolean => n.start >= m.start && n.end <= m.end;
    // n.d(t, "a", function () { return u })、n.d(t, { a: () => u })
    for (const c of this.x.calls.get('d') ?? []) {
      if (!inside(c.n)) continue;
      const [, a, b] = c.n.arguments, get = a?.type === 'StringLiteral' && a.value === name ? b : a?.type === 'ObjectExpression' ? a.properties.find((p: any) => keyName(p.key, p.computed) === name) : null, g = get?.type === 'ObjectProperty' ? get.value : get;
      const f = isFn(g) ? this.x.fns.find((y) => y.node === g) : undefined;
      if (f?.returns.length) return { e: f.returns[0], fn: f };
    }
    const set = (this.x.exported.get(name) ?? []).find((y) => inside(y.e));
    return set ?? null;
  }
  private addName(h: SignHole, name: string): void { const l = (h.names ??= []); if (name && name.length < 48 && l.length < NAME_MAX && !l.includes(name)) l.push(name); }
  private addLit(h: SignHole, text: string, max = LIT_MAX): void { const l = (h.lits ??= []); if (text.length <= 256 && l.length < max && !l.includes(text)) l.push(text); }
  /** 这个表达式可能是哪几个写死的字（a + b：各自可能的几种互相组合），最多 36 个；有一段说不出就没有 */
  private textsOf(e: any, fn: Fn | null, depth: number): string[] {
    const list: (string | SignHole)[] = [];
    this.pieces(e, fn, list, depth);
    let out = [''];
    for (const x of list) { const some = typeof x === 'string' ? [x] : (x.lits ?? []).filter((l) => l.length >= 4).slice(0, 6); out = out.flatMap((a) => some.map((b) => a + b)).slice(0, 36); }
    return out.filter((x) => x);
  }
  /** 说出这个表达式是什么 */
  hole(e: any, fn: Fn | null, h: SignHole, depth = 0): SignHole {
    e = bare(e);
    if (!e || depth > 7 || !this.spend()) return h;
    switch (e.type) {
      case 'StringLiteral': this.addLit(h, e.value); break;
      case 'NumericLiteral': this.addLit(h, String(e.value)); break;
      case 'TemplateLiteral': if (!e.expressions.length) this.addLit(h, e.quasis[0].value.cooked ?? ''); else for (const q of e.expressions) this.hole(q, fn, h, depth + 1); break;
      case 'Identifier': {
        if (e.name.length > 1) this.addName(h, e.name);
        const at = this.look(e.name, fn, e.start);
        if (!at) break;
        if ('defs' in at) { for (const d of at.defs.slice(-4)) this.hole(d.value, d.fn, h, depth + 1); break; }
        const p = at.param.fn.params[at.param.i];
        if (p.type === 'AssignmentPattern') this.hole(p.right, at.param.fn.up, h, depth + 1);
        for (const c of this.callers(at.param.fn, 12)) { const a = c.n.arguments[at.param.i]; if (a && a.type !== 'SpreadElement') this.hole(a, c.fn, h, depth + 1); }
        break;
      }
      case 'MemberExpression': case 'OptionalMemberExpression': {
        const k = memberName(e);
        if (!k) break;
        this.addName(h, k);
        const far = this.fromModule(e.object, k, fn);
        if (far) { this.hole(far.e, far.fn, h, depth + 1); break; }
        // 配置对象里写着的字面量：config.appSecret
        if (k.length > 1) for (const v of (this.x.props.get(k) ?? []).slice(0, 12)) { const b = bare(v); if (b?.type === 'StringLiteral' && b.value) this.addLit(h, b.value); else if (b?.type === 'LogicalExpression' || b?.type === 'ConditionalExpression') this.hole(b, null, h, depth + 3); }
        break;
      }
      case 'NewExpression': if (e.callee?.name === 'Date') h.now = true; break;
      case 'CallExpression': case 'OptionalCallExpression': {
        const c = bare(e.callee), k = calleeName(e), own = c?.type === 'MemberExpression' || c?.type === 'OptionalMemberExpression' ? bare(c.object) : null, a0 = bare(e.arguments[0]);
        if (TIME_CALL.has(k) && (own?.name === 'Date' || (own?.type === 'NewExpression' && own.callee?.name === 'Date'))) { h.now = true; break; }
        if (k === 'parse' && own?.name === 'Date') { h.now = true; break; }
        if (k === 'join' || k === 'keys' || k === 'entries' || k === 'reduce') { h.list = true; break; }
        if (k === 'stringify') { h.list = true; this.hole(a0, fn, h, depth + 1); break; }
        if (own && THROUGH.has(k)) { this.hole(own, fn, h, depth + 1); break; }
        if (WRAP.has(k) && a0) { this.hole(a0, fn, h, depth + 1); break; }
        // Cookies.get("token")、localStorage.getItem("sid")、getCookie("_m_h5_tk")
        if (a0?.type === 'StringLiteral' && /^(get\w*|read|load|fetch|cookie)$/i.test(k) && a0.value.length < 48) this.addName(h, a0.value);
        this.addName(h, k.replace(/^(get|fetch|read)(?=[A-Z_])_?/, ''));
        const f = k ? (this.x.named.get(k) ?? []).slice(0, 3) : [];
        if (f.length && e.arguments.length && f[0].end - f[0].start < 1500) {
          const v = this.calc(e, fn);
          if (v !== null) { this.addLit(h, v); break; }
          const g = f[0].node, n = e.arguments.length, js = '(' + this.code.slice(f[0].start, f[0].end) + ')';
          if (!h.via && !this.late() && f.length === 1 && g.type !== 'ObjectMethod' && g.type !== 'ClassMethod' && (n === 1 || n === 2) && g.params.length === n && viaValue({ js, n }, DUMMY.slice(0, n))) {
            h.via = { name: k, js, n };
            // 参数有几种写死的可能（默认的两段密钥、配置里的两段）：都算一遍
            const sets = e.arguments.map((a: any) => this.textsOf(a, fn, depth + 1)), all = sets.reduce((q: number, l: string[]) => q * l.length, 1);
            for (let i = 0; i < Math.min(all, 40) && !this.late(); i++) { let q = i; const v2 = viaValue({ js, n }, sets.map((l: string[]) => { const x = l[q % l.length]; q = Math.floor(q / l.length); return x; })); if (v2) this.addLit(h, v2, 40); }
          }
        }
        for (const g of f) for (const r of g.returns.slice(0, 3)) this.hole(r, g, h, depth + 2);
        if (!f.length && a0) this.hole(a0, fn, h, depth + 2);
        break;
      }
      case 'UnaryExpression': this.hole(e.argument, fn, h, depth + 1); break;
      case 'BinaryExpression': this.hole(e.left, fn, h, depth + 1); if (e.operator === '+') this.hole(e.right, fn, h, depth + 1); break;
      case 'LogicalExpression': this.hole(e.left, fn, h, depth + 1); this.hole(e.right, fn, h, depth + 1); break;
      case 'ConditionalExpression': this.hole(e.consequent, fn, h, depth + 1); this.hole(e.alternate, fn, h, depth + 1); break;
      case 'AssignmentExpression': this.hole(e.right, fn, h, depth + 1); break;
    }
    return h;
  }
  /** 是拼出来的一串（不是单个变量） */
  private built(e: any, deep = 0): boolean {
    e = bare(e);
    if (!e || deep > 4) return false;
    if (e.type === 'TemplateLiteral') return e.expressions.length > 0;
    // a + b 也可能是两个数相加：展开了也没关系，算不出来就是了
    if (e.type === 'BinaryExpression') return e.operator === '+' && !(e.left.type === 'NumericLiteral' || e.right.type === 'NumericLiteral');
    if (e.type !== 'CallExpression') return false;
    const k = calleeName(e), own = bare(bare(e.callee)?.object);
    return (k === 'concat' && (this.texty(own) || this.built(own, deep + 1))) || (k === 'join' && own?.type === 'ArrayExpression' && own.elements.length > 1);
  }
  private texty(e: any): boolean { e = bare(e); return e?.type === 'StringLiteral' || e?.type === 'TemplateLiteral'; }
  /** 拆成字面量和空位；变量是由字面量拼出来的，就地展开 */
  pieces(e: any, fn: Fn | null, out: (string | SignHole)[], depth = 0): void {
    e = bare(e);
    if (!e || out.length > 24 || !this.spend()) return;
    if (e.type === 'StringLiteral') { out.push(e.value); return; }
    if (e.type === 'TemplateLiteral') { e.quasis.forEach((q: any, i: number) => { out.push(q.value.cooked ?? ''); if (i < e.expressions.length) this.pieces(e.expressions[i], fn, out, depth + 1); }); return; }
    if (e.type === 'BinaryExpression' && e.operator === '+') { this.pieces(e.left, fn, out, depth); this.pieces(e.right, fn, out, depth); return; }
    if (e.type === 'CallExpression') {
      const k = calleeName(e), own = bare(bare(e.callee)?.object);
      if (k === 'concat' && own && (this.texty(own) || this.built(own))) { this.pieces(own, fn, out, depth); for (const a of e.arguments) this.pieces(a, fn, out, depth); return; }
      if (k === 'join' && own?.type === 'ArrayExpression' && own.elements.length > 1) {
        const sep = e.arguments.length ? (bare(e.arguments[0])?.type === 'StringLiteral' ? bare(e.arguments[0]).value : null) : ',';
        if (sep !== null) { own.elements.forEach((x: any, i: number) => { if (i && sep) out.push(sep); this.pieces(x, fn, out, depth + 1); }); return; }
      }
      if (THROUGH.has(k) && own && this.built(own)) { this.pieces(own, fn, out, depth); return; }
    }
    if (e.type === 'Identifier' && depth < 6) {
      const at = this.look(e.name, fn, e.start);
      if (at && 'defs' in at && at.defs.length) {
        // s = …; s += …; s += …：从最后一次整个赋值往后接
        const from = at.defs.map((d) => !d.add).lastIndexOf(true), run = at.defs.slice(Math.max(from, 0));
        if ((run.length > 1 && run.length <= 8) || (run.length === 1 && this.built(run[0].value))) {
          for (const d of run) { const last = out[out.length - 1]; if (!d.loop) this.pieces(d.value, d.fn, out, depth + 1); else if (!(last && typeof last === 'object' && last.list)) out.push({ list: true }); }
          return;
        }
      }
    }
    // 层数接着算：小函数的参数里又用到小函数的（hole → textsOf → pieces），不接着算会绕不出来
    out.push(this.hole(e, fn, {}, depth));
  }
  /** 一个实参写成拼法；是函数自己的参数时，到调用它的地方去看传的是什么 */
  shapesOf(e: any, fn: Fn | null, depth = 0): { texts: string[]; holes: SignHole[] }[] {
    e = bare(e);
    if (!e || e.type === 'SpreadElement') return [];
    // e.toString()、String(e)：看里面的
    if (e.type === 'CallExpression') { const k = calleeName(e), own = bare(bare(e.callee)?.object); if (own && THROUGH.has(k) && k !== 'replace') return this.shapesOf(own, fn, depth); if (k === 'String' && e.arguments.length === 1) return this.shapesOf(e.arguments[0], fn, depth); }
    if (e.type === 'Identifier' && depth < 3) {
      const at = this.look(e.name, fn, e.start);
      if (at && 'param' in at) {
        const far = this.callers(at.param.fn, 6).flatMap((c) => this.shapesOf(c.n.arguments[at.param.i], c.fn, depth + 1));
        if (far.length) return far.slice(0, 8);
      }
    }
    const list: (string | SignHole)[] = [];
    this.pieces(e, fn, list);
    const texts = [''], holes: SignHole[] = [];
    for (const x of list) { if (typeof x === 'string') texts[texts.length - 1] += x; else { holes.push(x); texts.push(''); } }
    return holes.length && holes.length <= 9 ? [{ texts, holes }] : [];
  }
}
const DUMMY = ['7cd084941338484aae1ad9425b84077c4932caff0ff746eab6f01bf08b70ac45', 'f01bf08b70ac45d084941338484aae1a'];
/** 只靠参数的小函数在本地算一次（小解释器，不执行页面的代码）；用到了外面的东西、算出来不是文字、和参数一样的：空 */
export function viaValue(via: { js: string; n: number }, args: readonly string[]): string {
  try {
    const m = new Interp({ ms: 20, steps: 60_000, chars: 20_000 }), file = parseCode(via.js) as any, f = file.program.body[0]?.expression;
    const v = f ? m.call(m.evaluate(f, m.root, null), undefined, [...args]) : null;
    return typeof v === 'string' && v.length >= 4 && v.length <= 256 && !args.includes(v) && /^[\x20-\x7e]+$/.test(v) ? v : '';
  } catch { return ''; }
}
/** 空位前面写着名字的（"&mysticTime="、"ts:"）：名字放在最前面 */
function namedBefore(text: string): string {
  return /(?:^|[&?,;|"'{\s])["']?([A-Za-z_$][\w$.-]{0,40})["']?\s*[=:]\s*["']?$/.exec(text)?.[1] ?? '';
}

/** 像盐、密钥的字面量 */
const keyish = (l: string): boolean => l.length >= 8 && /\d/.test(l) && /[A-Za-z]/.test(l) && !/[/\s]/.test(l);
const SHAPES_MAX = 48;
/**
 * ranges：写入位置和摘要调用附近的范围；offsets：写这个字段的各处。
 * 先后：名字就像摘要、写这个字段的函数里的在前
 */
export function signShapes(ast: File, code: string, offsets: number[], ranges: readonly { start: number; end: number }[] = []): SignCode {
  const x = indexOf(ast), r = new Reader(x, code), out: SignShape[] = [], seen = new Set<string>(), hot = new Set<string>();
  const inner = new Set<Fn>();
  for (const o of offsets) { let best: Fn | null = null; for (const f of x.fns) if (o >= f.start && o < f.end && (!best || f.start >= best.start)) best = f; if (best && best.end - best.start < 60_000) { inner.add(best); if (best.up && best.up.end - best.up.start < 12_000) inner.add(best.up); } }
  // sign: C(o, e)：C 在里面拼字、再交给别的小函数算摘要。写这个字段的函数里调用的小函数（同一个脚本、看得到的）也看，往里最多 3 层
  let edge = [...inner];
  const reach = new Set<Fn>();
  for (let deep = 0; deep < 3 && edge.length && reach.size < 40; deep++) {
    const next: Fn[] = [];
    for (const c of x.all) {
      if (!c.fn || !edge.includes(c.fn)) continue;
      const k = calleeName(c.n);
      if (!k || DULL.has(k)) continue;
      for (const f of (x.named.get(k) ?? []).slice(0, 4)) if (f.end - f.start < 4000 && !inner.has(f) && !reach.has(f) && reach.size < 40 && (k.length > 2 || (!!f.up && c.n.start >= f.up.start && c.n.end <= f.up.end) || !f.up)) { reach.add(f); next.push(f); }
    }
    edge = next;
  }
  const near = (n: any): boolean => ranges.some((g) => n.start >= g.start && n.start < g.end);
  const list: { c: Call; score: number }[] = [];
  for (const c of x.all) {
    if (!c.n.arguments.length || c.n.arguments.length > 6) continue;
    // createHash("md5").update(x)、CryptoJS.algo.MD5.create().update(x)
    const k = calleeName(c.n), chain = k === 'update' ? bare(bare(c.n.callee)?.object) : null, hashy = HASHY.test(k) || (chain?.type === 'CallExpression' && /^(createHash|createHmac|create|getHasher)$/.test(calleeName(chain))), owner = !!c.fn && r.allNames(c.fn).some((m) => HASHY.test(m)), mine = !c.fn ? 0 : inner.has(c.fn) ? 3 : reach.has(c.fn) ? 2 : 0;
    if (!hashy && (DULL.has(k) || !(owner || mine))) continue;
    if (hashy && /^(sign(in|up|out|al)|assign|design|resign|hash(change|history|router|map|table))/i.test(k)) continue;
    const score = (hashy ? 4 : 0) + (owner ? 3 : 0) + mine + (near(c.n) ? 1 : 0);
    if (score >= 2) list.push({ c, score });
  }
  list.sort((a, b) => b.score - a.score || a.c.n.start - b.c.n.start);
  for (const { c, score } of list.slice(0, 160)) {
    const args = c.n.arguments;
    for (const a of args) { const b = bare(a); if (b?.type === 'StringLiteral' && !/^\d+$/.test(b.value) && b.value.length >= 3 && b.value.length <= 128 && !PROSE.test(b.value) && !x.modules.has(b.value) && hot.size < 40) hot.add(b.value); }
    // md5(消息)、HmacSHA256(消息, 密钥)、hmac(密钥, 消息)
    const maker = calleeName(c.n) === 'update' ? bare(bare(c.n.callee)?.object) : null, macKey = maker?.type === 'CallExpression' && /hmac/i.test(calleeName(maker)) ? maker.arguments[1] : null;
    for (const [m, k] of args.length === 1 || maker ? [[0, -1]] : [[0, 1], [1, 0]]) {
      for (const s of r.shapesOf(args[m], c.fn)) {
        const key = macKey ? r.hole(macKey, c.fn, {}) : k < 0 || args[k].type === 'SpreadElement' ? null : r.hole(args[k], c.fn, {}), useful = key && ((key.lits?.length ?? 0) > 0 || (key.names?.length ?? 0) > 0);
        const letters = s.texts.join('').replace(/[^\p{L}\p{N}]/gu, '').length, known = s.holes.some((h) => h.names?.length || h.lits?.length || h.now || h.list || h.via);
        if (s.texts.some((v) => v.length > 200 || PROSE.test(v)) || (!letters && !known)) continue;
        // 只有一个空位、没有字面量：单个的值重算时本来就会试；是一串参数、写死的字、带着密钥的，或者函数名字就像摘要的才留
        const only = s.holes[0], alone = s.holes.length === 1 && !s.texts.some((v) => v);
        if (alone && !only.list && !only.via && !(useful && score >= 4) && !(score >= 4 && (only.lits?.some(keyish) || (only.names?.length ?? 0) > 1))) continue;
        s.texts.forEach((v, i) => { const n = i < s.holes.length ? namedBefore(v) : ''; if (n) s.holes[i] = { ...s.holes[i], names: [n, ...(s.holes[i].names ?? []).filter((y) => y !== n)] }; });
        const id = JSON.stringify([s.texts, s.holes, useful ? key : 0]);
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({ texts: s.texts, holes: s.holes, ...(useful ? { key: key! } : {}), at: c.n.start, score: score + (letters ? 1 : 0) + (s.holes.length > 1 ? 1 : 0) + (s.texts.some((v) => v) ? 1 : 0) + (s.holes.some((h) => h.list) && [...s.holes, ...(key ? [key] : [])].some((h) => h.lits?.some(keyish)) ? 2 : 0) + (/key|secret|salt|token/i.test(s.texts.join('')) ? 1 : 0) });
      }
    }
    if (out.length >= SHAPES_MAX * 2 || r.late()) break;
  }
  const shapes = out.sort((a, b) => b.score - a.score).slice(0, SHAPES_MAX);
  for (const s of shapes) for (const h of [...s.holes, ...(s.key ? [s.key] : [])]) for (const l of h.lits ?? []) if (l.length >= 3 && !/^\d+$/.test(l) && hot.size < 80) hot.add(l);
  return { shapes, hot: [...hot], far: [...x.texts].filter((s) => !hot.has(s)).slice(0, 3000) };
}
