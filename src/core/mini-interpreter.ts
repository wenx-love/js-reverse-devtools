/**
 * 一个小的 JS 解释器：自己走语法树，把「算出一段代码再执行它」的写法算到要执行的那一步为止（unpack.ts 用）。
 *
 * 2026-12-26 功能缺口第 2 步。P.A.C.K.E.R.、JSFuck、AAEncode 这些打包，最后都是 eval(算出来的字符串) 或 Function(算出来的字符串)()。
 * 右栏在扩展页面里生成，不能执行文件里的代码（扩展的安全策略不许 eval，也不该执行），所以自己解释：
 *   - 值只有基本类型和这里的 Obj，文件里的代码摸不到真正的对象；内置函数只有确定性的（mini-builtins.ts）；
 *   - 读到页面环境（document、location、时间、随机数）、没有实现的写法，一律放弃（Bail），带上原因，不猜；
 *   - eval / Function 不执行，把那段文字交出来（HandOver）。算到一半用到的（Function("return escape")() 这种）接着在这里解释；
 *   - 步数、时间、字符串长度都有上限。
 * 语义以能证明一致为准：和浏览器会不同的地方放弃，不给近似的结果。
 */
import * as t from '@babel/types';
import { parseCode } from './parser.js';
import { installBuiltins, LANGUAGE_GLOBALS, type Builtins } from './mini-builtins.js';
import { Bail, bail, Env, Obj, Thrown, TimeText, type Closure, type Machine, type Slot, type Value } from './mini-values.js';

/** 走到了要执行一段文字的地方：code 就是那段文字 */
export class HandOver {
  constructor(
    readonly kind: 'eval' | 'Function',
    readonly code: string,
    /** 执行它的那个调用 */
    readonly node: t.Node,
    /** eval 直接写成 eval(…)：在调用处的作用域里执行；不是的在全局 */
    readonly direct: boolean,
    /** Function 的形参 */
    readonly params: string,
  ) {}
}

type Done = { t: 'break' | 'continue'; label: string | null } | { t: 'return'; v: Value } | null;

/** long-sums.ts 把几千项的 a + b + c 改写成这个名字的调用 */
export const SUM = '__ob_sum__';

const isIndex = (k: string): boolean => /^(?:0|[1-9]\d{0,9})$/.test(k);
const MAX_LIST = 5_000_000;

export interface InterpLimits { steps?: number; ms?: number; chars?: number }

export class Interp implements Machine {
  readonly global: Obj;
  readonly root: Env;
  readonly b: Builtins;
  /** 写过的全局名字；内置对象被改过没有 */
  readonly globalsWritten = new Set<string>();
  builtinsTouched = false;
  private steps = 0;
  private depth = 0;
  private readonly maxSteps: number;
  private readonly deadline: number;
  private readonly maxChars: number;
  private setup = true;
  private readonly infos = new WeakMap<t.Node, { vars: string[]; fns: t.FunctionDeclaration[] }>();
  private readonly texts = new WeakMap<t.Node, string>();
  private readonly compiled = new Map<string, Closure>();
  /** 正在解释的这份代码的文字：函数的 toString 要用；改写过、对不上的给 null */
  private text: string | null = null;

  constructor(limits: InterpLimits = {}) {
    this.maxSteps = limits.steps ?? 30_000_000;
    this.deadline = Date.now() + (limits.ms ?? 4000);
    this.maxChars = limits.chars ?? 20_000_000;
    this.global = new Obj(null, 'Window');
    this.b = installBuiltins(this);
    this.root = new Env(null);
    this.setup = false;
  }

  /**
   * 脚本别处改写过的内置功能（window.atob = …、String.prototype.split = …）：不能再当内置的算，用到就放弃。
   * path 从全局对象开始：["atob"]、["String", "prototype", "split"]
   */
  forbid(path: string[]): void {
    let o: Value = this.global;
    for (const k of path.slice(0, -1)) o = o instanceof Obj ? o.props.get(k) : undefined;
    if (o instanceof Obj) (o.blocked ??= new Set()).add(path[path.length - 1]);
  }

  /** 记 n 步；到了上限就放弃 */
  spend(n = 1): void {
    const was = this.steps;
    this.steps += n;
    if (this.steps > this.maxSteps) bail('limit', '算的步数太多');
    if ((was >> 12) !== (this.steps >> 12) && Date.now() > this.deadline) bail('limit', '算的时间太长');
  }
  /** 字符串长度的上限；长字符串上的操作按长度记步数 */
  text_(s: string): string {
    if (s.length > this.maxChars) bail('limit', '字符串太长');
    if (s.length > 256) this.spend(s.length >> 8);
    return s;
  }

  // ---- 对象 ----
  object(): Obj { return new Obj(this.b.ObjectProto); }
  array(list: Value[]): Obj {
    if (list.length > MAX_LIST) bail('limit', '数组太长');
    this.spend(1 + (list.length >> 4));
    const o = new Obj(this.b.ArrayProto, 'Array');
    o.list = list;
    return o;
  }
  regexp(re: RegExp): Obj { const o = new Obj(this.b.RegExpProto, 'RegExp'); o.re = re; return o; }
  error(name: string, message: string): Obj {
    const o = new Obj(this.b.errorProto(name), 'Error');
    o.hide('message', message);
    return o;
  }
  fail(name: string, message: string): never { throw new Thrown(this.error(name, message)); }
  closure(node: t.Function, env: Env, src: string | null = this.sourceOf(node)): Obj {
    if (node.async || node.generator) bail('other', '用到了 async / 生成器函数');
    const o = new Obj(this.b.FunctionProto, 'Function');
    const strict = env.strict || (t.isBlockStatement(node.body) && node.body.directives.some((d) => d.value.value === 'use strict'));
    o.closure = { node, env, strict, src };
    return o;
  }
  /** 半路解析出来的代码（Function(…)、eval(…) 里的）先记在 texts，其余按下标从这份代码里取 */
  private sourceOf(n: t.Node): string | null { return this.texts.get(n) ?? (this.text !== null && n.start != null && n.end != null ? this.text.slice(n.start, n.end) : null); }

  get(o: Value, key: string): Value {
    if (o === null || o === undefined) return this.fail('TypeError', `Cannot read properties of ${o} (reading '${key}')`);
    if (typeof o === 'string') return key === 'length' ? o.length : isIndex(key) ? o[Number(key)] : this.lookup(this.b.StringProto, key);
    if (typeof o === 'number') return this.lookup(this.b.NumberProto, key);
    if (typeof o === 'boolean') return this.lookup(this.b.BooleanProto, key);
    if (o instanceof TimeText) return isIndex(key) ? o.at(Number(key)) : bail('env', '用到了当前时间');
    if (o.list) {
      if (key === 'length') return o.list.length;
      if (isIndex(key)) return o.list[Number(key)];
    }
    if (o.cls === 'Error' && key === 'stack') return bail('env', '读了报错的调用栈');
    if (o.boxed && typeof o.boxed.v === 'string') {
      if (key === 'length') return o.boxed.v.length;
      if (isIndex(key)) return o.boxed.v[Number(key)];
    }
    if (o.re) {
      if (key === 'lastIndex') return o.re.lastIndex;
      if (key === 'source' || key === 'flags' || key === 'global' || key === 'ignoreCase' || key === 'multiline' || key === 'sticky' || key === 'unicode') return o.re[key];
    }
    return this.lookup(o, key);
  }

  private lookup(from: Obj, key: string): Value {
    for (let p: Obj | null = from; p; p = p.proto) {
      if (p.blocked?.has(key)) return bail('other', '脚本改写了内置的 ' + key);
      if (p.props.has(key)) return p.props.get(key);
      if (p.callable) {
        const own = this.functionProp(p, key);
        if (own) return own.v;
      }
      if (p === this.global) return bail('env', '用到了页面环境：' + key);
      if (p.real && Object.prototype.hasOwnProperty.call(p.real, key)) return bail('other', '用到了没有实现的内置功能：' + key);
    }
    return undefined;
  }

  private functionProp(f: Obj, key: string): { v: Value } | null {
    if (key !== 'prototype' && key !== 'length' && key !== 'name') return null;
    if (f.native) return key === 'length' ? { v: f.native.length } : key === 'name' ? { v: f.native.name } : null;
    if (f.made) return bail('other', '读了 Function(…) 造出的函数的 ' + key);
    const n = f.closure!.node;
    if (key === 'prototype') {
      if (t.isArrowFunctionExpression(n) || t.isObjectMethod(n)) return { v: undefined };
      const p = this.object();
      p.hide('constructor', f);
      f.hide('prototype', p);
      return { v: p };
    }
    if (key === 'length') { const i = n.params.findIndex((x) => t.isAssignmentPattern(x) || t.isRestElement(x)); return { v: i < 0 ? n.params.length : i }; }
    const id = (n as t.FunctionExpression).id;
    return id ? { v: id.name } : bail('other', '读了匿名函数的名字');
  }

  has(o: Obj, key: string): boolean {
    if (o instanceof TimeText) return bail('env', '用到了当前时间');
    for (let p: Obj | null = o; p; p = p.proto) if (this.hasOwn(p, key)) return true;
    return false;
  }
  hasOwn(o: Obj, key: string): boolean {
    if (o.props.has(key)) return true;
    if (o.list && (key === 'length' || (isIndex(key) && Number(key) in o.list))) return true;
    if (o.boxed && typeof o.boxed.v === 'string' && (key === 'length' || (isIndex(key) && Number(key) < o.boxed.v.length))) return true;
    if (o.re && key === 'lastIndex') return true;
    if (o.callable && (key === 'length' || key === 'name' || key === 'prototype')) return bail('other', '查了函数的 ' + key);
    if (o === this.global) return bail('env', '用到了页面环境：' + key);
    if (o.real && Object.prototype.hasOwnProperty.call(o.real, key)) return bail('other', '用到了没有实现的内置功能：' + key);
    return false;
  }

  set(o: Value, key: string, v: Value): void {
    if (o === null || o === undefined) this.fail('TypeError', `Cannot set properties of ${o} (setting '${key}')`);
    if (!(o instanceof Obj)) return;
    if (o instanceof TimeText) bail('env', '用到了当前时间');
    if (o.frozen) bail('other', '改了冻结的对象');
    if (o.real && !this.setup) this.builtinsTouched = true;
    if (o === this.global) this.globalsWritten.add(key);
    if (o.list) {
      if (o.cls === 'Arguments') bail('other', '改了 arguments');
      if (isIndex(key)) {
        const i = Number(key);
        if (i > MAX_LIST) bail('limit', '数组太长');
        if (o.cls === 'Uint8Array') { if (i < o.list.length) o.list[i] = this.num(v) & 255; } else o.list[i] = v;
        return;
      }
      if (key === 'length') {
        const n = this.num(v);
        if (o.cls !== 'Array' || !Number.isInteger(n) || n < 0 || n > MAX_LIST) bail('other', '改了 length');
        o.list.length = n;
        return;
      }
    }
    if (o.re && key === 'lastIndex') { o.re.lastIndex = this.num(v); return; }
    if (key === '__proto__') bail('other', '改了原型');
    if (o.callable && (key === 'name' || key === 'length')) return;
    if (!o.props.has(key) && o.props.size > MAX_LIST) bail('limit', '对象太大');
    o.props.set(key, v);
  }

  /** 自己的、可枚举的属性名，顺序和浏览器一样：整数在前、从小到大，其余按加进去的先后 */
  keys(o: Obj): string[] {
    if (o === this.global) bail('env', '列了全局对象的属性');
    const ints: string[] = [], rest: string[] = [];
    if (o.list) for (const i in o.list) ints.push(i);
    if (o.boxed && typeof o.boxed.v === 'string') for (let i = 0; i < o.boxed.v.length; i++) ints.push(String(i));
    const extra: string[] = [];
    for (const k of o.props.keys()) if (!o.hidden?.has(k)) (isIndex(k) ? extra : rest).push(k);
    this.spend(ints.length + extra.length + rest.length);
    return [...ints, ...extra.sort((a, b) => Number(a) - Number(b)), ...rest];
  }

  // ---- 转换 ----
  private primitive(v: Value, hint: 'string' | 'number'): string | number | boolean | null | undefined {
    if (!(v instanceof Obj)) return v;
    if (v instanceof TimeText) return bail('env', '用到了当前时间');
    for (const k of hint === 'string' ? ['toString', 'valueOf'] : ['valueOf', 'toString']) {
      const f = this.get(v, k);
      if (f instanceof Obj && f.callable) { const r = this.call(f, v, []); if (!(r instanceof Obj)) return r; if (r instanceof TimeText) return bail('env', '用到了当前时间'); }
    }
    return this.fail('TypeError', 'Cannot convert object to primitive value');
  }
  str(v: Value): string { return typeof v === 'string' ? v : String(this.primitive(v, 'string')); }
  num(v: Value): number { return typeof v === 'number' ? v : Number(this.primitive(v, 'number')); }
  truthy(v: Value): boolean { return v instanceof Obj ? true : !!v; }
  /** 当数组用：数组、arguments；字符串拆成一个个字符 */
  listOf(v: Value): Value[] {
    if (typeof v === 'string') { this.spend(v.length); return v.split(''); }
    return v instanceof Obj && v.list ? v.list : bail('other', '数组的方法用在了不是数组的东西上');
  }
  /** for…of、展开、Array.from 用的 */
  iterate(v: Value): Value[] {
    if (typeof v === 'string') { this.spend(v.length); return [...v]; }
    return v instanceof Obj && v.list ? Array.from(v.list) : bail('other', '遍历了不认识的东西');
  }

  binary(op: string, a: Value, b: Value): Value {
    if (op === '===' || op === '!==') return (a === b) === (op === '===');
    if (op === '+') {
      if (typeof a === 'string' && typeof b === 'string') return this.text_(a + b);
      if (typeof a === 'number' && typeof b === 'number') return a + b;
      if (a instanceof TimeText || b instanceof TimeText) return a instanceof TimeText ? (b instanceof TimeText ? bail('env', '用到了当前时间') : new TimeText(a.before, a.after + this.str(b))) : new TimeText(this.str(a) + (b as TimeText).before, (b as TimeText).after);
      const x = this.primitive(a, 'number'), y = this.primitive(b, 'number');
      return typeof x === 'string' || typeof y === 'string' ? this.text_(String(x) + String(y)) : Number(x) + Number(y);
    }
    switch (op) {
      case '-': return this.num(a) - this.num(b);
      case '*': return this.num(a) * this.num(b);
      case '/': return this.num(a) / this.num(b);
      case '%': return this.num(a) % this.num(b);
      case '**': return this.num(a) ** this.num(b);
      case '|': return this.num(a) | this.num(b);
      case '&': return this.num(a) & this.num(b);
      case '^': return this.num(a) ^ this.num(b);
      case '<<': return this.num(a) << this.num(b);
      case '>>': return this.num(a) >> this.num(b);
      case '>>>': return this.num(a) >>> this.num(b);
      case '<': case '<=': case '>': case '>=': {
        const x = this.primitive(a, 'number') as any, y = this.primitive(b, 'number') as any;
        return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
      }
      case '==': case '!=': {
        let same: boolean;
        if (a instanceof Obj && b instanceof Obj) same = a === b;
        else if (a === null || a === undefined || b === null || b === undefined) same = (a === null || a === undefined) && (b === null || b === undefined);
        // eslint-disable-next-line eqeqeq
        else same = (this.primitive(a, 'number') as any) == (this.primitive(b, 'number') as any);
        return same === (op === '==');
      }
      case 'in': return b instanceof Obj ? this.has(b, this.str(a)) : this.fail('TypeError', "Cannot use 'in' operator");
      case 'instanceof': {
        if (!(b instanceof Obj) || !b.callable) return this.fail('TypeError', "Right-hand side of 'instanceof' is not callable");
        const p = this.get(b, 'prototype');
        for (let x = a instanceof Obj ? a.proto : null; x; x = x.proto) if (x === p) return true;
        return false;
      }
      default: return bail('other', '没有实现的运算符：' + op);
    }
  }

  // ---- 名字 ----
  private find(name: string, env: Env): Slot | null {
    for (let e: Env | null = env; e; e = e.parent) {
      const s = e.vars.get(name);
      if (s) return s;
      if (e.resolve) { const r = e.resolve(name); if (r) { const slot = { v: r.v, ready: true, fixed: true }; e.vars.set(name, slot); return slot; } }
    }
    return null;
  }
  private read(name: string, env: Env): Value {
    const s = this.find(name, env);
    if (s) return s.ready ? s.v : this.fail('ReferenceError', `Cannot access '${name}' before initialization`);
    if (name === 'undefined') return undefined;
    if (name === 'arguments') return this.argumentsOf(env);
    if (this.global.blocked?.has(name)) return bail('other', '脚本改写了内置的 ' + name);
    return this.global.props.has(name) ? this.global.props.get(name) : LANGUAGE_GLOBALS.has(name) ? bail('other', '用到了没有实现的内置功能：' + name) : bail('env', '用到了页面环境：' + name);
  }
  private argumentsOf(env: Env): Value {
    for (let e: Env | null = env; e; e = e.parent) {
      if (!e.fn) continue;
      const n = e.fn.callee.closure!.node, names = new Set(n.params.flatMap((p) => Object.keys(t.getBindingIdentifiers(p))));
      // 非严格模式下改形参会连 arguments 一起改，这里不模拟
      let written = n.params.some((p) => !t.isIdentifier(p));
      t.traverseFast(n.body, (x) => {
        const target = t.isAssignmentExpression(x) ? x.left : t.isUpdateExpression(x) ? x.argument : null;
        if (target && t.isIdentifier(target) && names.has(target.name)) written = true;
      });
      if (written) return bail('other', '函数改了形参，又用到 arguments');
      const o = new Obj(this.b.ObjectProto, 'Arguments');
      o.list = e.fn.args.slice();
      o.hide('callee', e.fn.callee);
      e.declare('arguments', o);
      return o;
    }
    return bail('env', '用到了页面环境：arguments');
  }
  private write(name: string, v: Value, env: Env): void {
    const s = this.find(name, env);
    if (s) {
      if (!s.ready) this.fail('ReferenceError', `Cannot access '${name}' before initialization`);
      if (s.fixed) bail('other', '给常量或外面的变量 ' + name + ' 赋值');
      s.v = v;
      return;
    }
    if (env.strict && !this.global.props.has(name)) this.fail('ReferenceError', name + ' is not defined');
    if (name === 'undefined' || name === 'NaN' || name === 'Infinity') return;
    if (this.global.hidden?.has(name)) this.builtinsTouched = true;
    this.set(this.global, name, v);
  }

  // ---- 调用 ----
  call(f: Value, self: Value, args: Value[]): Value {
    if (!(f instanceof Obj) || !f.callable) return this.fail('TypeError', 'not a function');
    this.spend();
    if (f === this.b.evalFn) {
      if (typeof args[0] !== 'string') return args[0];
      return bail('other', '间接调用了 eval');
    }
    if (f.native) return this.guard(() => f.native!.call(self, args, false));
    if (f.made) f.closure ??= this.compile(f.made.params, f.made.code);
    return this.invoke(f, self, args);
  }
  construct(f: Value, args: Value[]): Value {
    if (!(f instanceof Obj) || !f.callable) return this.fail('TypeError', 'not a constructor');
    this.spend();
    if (f.native) return this.guard(() => f.native!.call(undefined, args, true));
    if (f.made || t.isArrowFunctionExpression(f.closure!.node) || t.isObjectMethod(f.closure!.node)) return bail('other', '用 new 调用了不认识的函数');
    const p = this.get(f, 'prototype'), o = new Obj(p instanceof Obj ? p : this.b.ObjectProto);
    const r = this.invoke(f, o, args);
    return r instanceof Obj ? r : o;
  }
  /** 内置函数里真正的引擎抛的错（normalize 的参数不对、decodeURIComponent 解不了）变成被解释的代码的异常 */
  private guard(run: () => Value): Value {
    try { return run(); } catch (e) {
      if (e instanceof Bail || e instanceof Thrown || e instanceof HandOver || !(e instanceof Error)) throw e;
      if (/call stack/i.test(e.message)) return bail('limit', '嵌套太深');
      return this.fail(e.name, e.message);
    }
  }
  private invoke(f: Obj, self: Value, args: Value[]): Value {
    const c = f.closure!, n = c.node, arrow = t.isArrowFunctionExpression(n);
    if (++this.depth > 300) { this.depth = 0; bail('limit', '调用层数太多'); }
    const env = new Env(c.env, c.strict);
    // 普通模式：没有 this 的是全局对象，5、"a"、true 包成对象
    if (!arrow) env.fn = { self: c.strict || self instanceof TimeText || self instanceof Obj ? self : self === undefined || self === null ? this.global : this.box(self as string | number | boolean), args, callee: f };
    // 函数表达式自己的名字
    if (t.isFunctionExpression(n) && n.id) { const outer = new Env(c.env, c.strict); outer.declare(n.id.name, f, true, true); (env as { parent: Env | null }).parent = outer; }
    n.params.forEach((p, i) => { if (t.isRestElement(p)) this.bind(p.argument, this.array(args.slice(i)), env, 'param'); else this.bind(p as t.Node, args[i], env, 'param'); });
    let out: Value;
    if (t.isBlockStatement(n.body)) {
      this.hoist(n.body, env);
      const d = this.block(n.body.body, env);
      out = d?.t === 'return' ? d.v : undefined;
    } else out = this.ev(n.body, env);
    this.depth--;
    return out;
  }
  /** Function("a", "b", "return a + b") 造出的函数：在全局作用域里 */
  private compile(params: string, code: string): Closure {
    // JSFuck 每拼一个字符就造一次 Function("return escape")：短的记下来
    const key = code.length < 200 ? params + '\n' + code : null, had = key !== null ? this.compiled.get(key) : undefined;
    if (had) return had;
    const src = '(function anonymous(' + params + '\n) {\n' + code + '\n})';
    const e = this.parse(src).program.body[0];
    const fn = t.isExpressionStatement(e) ? (t.isParenthesizedExpression(e.expression) ? e.expression.expression : e.expression) : null;
    if (!t.isFunctionExpression(fn)) return bail('other', 'Function(…) 的内容解析不了');
    this.remember(fn, src);
    const made = { node: fn, env: new Env(this.root, false), strict: fn.body.directives.some((d) => d.value.value === 'use strict'), src: src.slice(1, -1) };
    if (key !== null) this.compiled.set(key, made);
    return made;
  }
  private parse(code: string): t.File {
    try { return parseCode(code, { sourceType: 'script' }) as t.File; } catch (e: any) {
      return /call stack/i.test(String(e?.message)) ? bail('limit', '嵌套太深') : this.fail('SyntaxError', String(e?.message));
    }
  }
  /** 记下每个函数的文字（toString 用） */
  private remember(root: t.Node, src: string): void { t.traverseFast(root, (x) => { if (t.isFunction(x) && x.start != null && x.end != null) this.texts.set(x, src.slice(x.start, x.end)); }); }

  // ---- 语句 ----
  /**
   * 从头逐句执行一份程序。走到要执行一段文字的地方抛 HandOver，算不下去抛 Bail；onStatement 在每一句之前调用。
   * text：这份代码的文字，改写过（long-sums.ts）的给 null
   */
  run(program: t.Program, text: string | null, onStatement?: (i: number) => void): void {
    this.text = text;
    this.root.strict = program.directives.some((d) => d.value.value === 'use strict');
    this.hoist(program, this.root, true);
    program.body.forEach((s, i) => { onStatement?.(i); const d = this.exec(s, this.root); if (d) bail('other', '脚本最外层有 ' + d.t); });
  }
  /** 算一个表达式（env 由 unpack.ts 按脚本里的绑定准备）；text 是它所在代码的文字 */
  evaluate(n: t.Node, env: Env, text: string | null): Value { this.text = text; return this.ev(n, env); }

  private infoOf(body: t.Node): { vars: string[]; fns: t.FunctionDeclaration[] } {
    let info = this.infos.get(body);
    if (info) return info;
    const vars = new Set<string>(), fns: t.FunctionDeclaration[] = [];
    const walk = (n: t.Node | null | undefined): void => {
      if (!n) return;
      if (t.isFunctionDeclaration(n)) { fns.push(n); return; }
      if (t.isExpression(n)) return;
      if (t.isVariableDeclaration(n)) { if (n.kind === 'var') for (const k of Object.keys(t.getBindingIdentifiers(n))) vars.add(k); return; }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const c = (n as any)[k]; if (Array.isArray(c)) c.forEach(walk); else walk(c); }
    };
    for (const s of (body as t.BlockStatement).body) walk(s);
    info = { vars: [...vars], fns };
    this.infos.set(body, info);
    return info;
  }
  /** var 和函数声明提到最前面；block 里的 let / const 由 block() 处理 */
  private hoist(body: t.BlockStatement | t.Program, env: Env, top = false): void {
    const { vars, fns } = this.infoOf(body);
    const put = (name: string, v: Value, keep: boolean): void => {
      if (top) { if (!keep || !this.global.props.has(name)) { if (this.global.hidden?.has(name)) this.builtinsTouched = true; this.set(this.global, name, v); } } else if (!keep || !env.vars.has(name)) env.declare(name, v);
    };
    for (const v of vars) put(v, undefined, true);
    const direct = new Set<t.Node>(body.body);
    // 写在块里的函数声明，执行到那个块才有值
    for (const f of fns) if (f.id) put(f.id.name, direct.has(f) ? this.closure(f, env) : undefined, !direct.has(f));
  }

  private block(list: t.Statement[], env: Env, nested = false): Done {
    let own = env;
    if (list.some((s) => t.isClassDeclaration(s) || (t.isVariableDeclaration(s) && s.kind !== 'var') || (nested && t.isFunctionDeclaration(s)))) {
      if (nested) own = new Env(env);
      for (const s of list) {
        if (t.isVariableDeclaration(s) && s.kind !== 'var') for (const k of Object.keys(t.getBindingIdentifiers(s))) own.declare(k, undefined, false);
        else if (nested && t.isFunctionDeclaration(s) && s.id) { const f = this.closure(s, own); own.declare(s.id.name, f); this.write(s.id.name, f, env); }
      }
    }
    for (const s of list) { const d = this.exec(s, own); if (d) return d; }
    return null;
  }

  private exec(n: t.Statement, env: Env): Done {
    this.spend();
    switch (n.type) {
      case 'ExpressionStatement': this.statementExpression(n.expression, env); return null;
      case 'VariableDeclaration':
        if (n.kind !== 'var' && n.kind !== 'let' && n.kind !== 'const') bail('other', '没有实现的声明：' + n.kind);
        for (const d of n.declarations) {
          if (d.init) this.bind(d.id as t.Node, this.ev(d.init, env), env, n.kind as 'var');
          else if (n.kind === 'let') this.bind(d.id as t.Node, undefined, env, 'let');
        }
        return null;
      case 'FunctionDeclaration':
      case 'EmptyStatement': return null;
      case 'BlockStatement': return this.block(n.body, env, true);
      case 'ReturnStatement': return { t: 'return', v: n.argument ? this.ev(n.argument, env) : undefined };
      case 'IfStatement': return this.truthy(this.ev(n.test, env)) ? this.exec(n.consequent, env) : n.alternate ? this.exec(n.alternate, env) : null;
      case 'ForStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
      case 'ForInStatement':
      case 'ForOfStatement': return this.loop(n, env, []);
      case 'LabeledStatement': {
        const labels = [n.label.name];
        let s: t.Statement = n.body;
        while (t.isLabeledStatement(s)) { labels.push(s.label.name); s = s.body; }
        const d = t.isLoop(s) ? this.loop(s as t.ForStatement, env, labels) : this.exec(s, env);
        return d?.t === 'break' && d.label !== null && labels.includes(d.label) ? null : d;
      }
      case 'BreakStatement': return { t: 'break', label: n.label?.name ?? null };
      case 'ContinueStatement': return { t: 'continue', label: n.label?.name ?? null };
      case 'ThrowStatement': throw new Thrown(this.ev(n.argument, env));
      case 'TryStatement': return this.tryIt(n, env);
      case 'SwitchStatement': {
        const v = this.ev(n.discriminant, env), all = n.cases;
        let i = all.findIndex((c) => c.test && this.ev(c.test, env) === v);
        if (i < 0) i = all.findIndex((c) => !c.test);
        const own = new Env(env);
        for (const c of all) for (const s of c.consequent) if (t.isVariableDeclaration(s) && s.kind !== 'var') for (const k of Object.keys(t.getBindingIdentifiers(s))) own.declare(k, undefined, false);
        for (; i >= 0 && i < all.length; i++) for (const s of all[i].consequent) { const d = this.exec(s, own); if (d) return d.t === 'break' && d.label === null ? null : d; }
        return null;
      }
      default: return bail('other', '没有实现的语句：' + n.type);
    }
  }

  /** 单独成句的表达式：最外面就是 eval(…) 或 Function(…)(…) 的，把文字交出来 */
  private statementExpression(n: t.Expression, env: Env): void {
    const e = t.isParenthesizedExpression(n) ? n.expression : n;
    if (t.isCallExpression(e) && !isSum(e)) this.callExpression(e, env, true); else this.ev(e, env);
  }

  private tryIt(n: t.TryStatement, env: Env): Done {
    let d: Done = null;
    try {
      const depth = this.depth;
      try { d = this.block(n.block.body, env, true); } catch (e) {
        if (!(e instanceof Thrown) || !n.handler) throw e;
        this.depth = depth;
        const own = new Env(env);
        if (n.handler.param) this.bind(n.handler.param, e.value, own, 'let');
        d = this.block(n.handler.body.body, own, true);
      }
    } catch (e) {
      if (e instanceof Thrown && n.finalizer) { const f = this.block(n.finalizer.body, env, true); if (f) return f; }
      throw e;
    }
    if (n.finalizer) { const f = this.block(n.finalizer.body, env, true); if (f) return f; }
    return d;
  }

  private loop(n: t.ForStatement | t.WhileStatement | t.DoWhileStatement | t.ForInStatement | t.ForOfStatement, env: Env, labels: string[]): Done {
    /** null：接着转；其他：循环结束，返回里面的 d */
    const after = (d: Done): { d: Done } | null => {
      if (!d) return null;
      if (d.t === 'break' && (d.label === null || labels.includes(d.label))) return { d: null };
      if (d.t === 'continue' && (d.label === null || labels.includes(d.label))) return null;
      return { d };
    };
    if (n.type === 'ForInStatement' || n.type === 'ForOfStatement') {
      if (n.type === 'ForOfStatement' && n.await) bail('other', '用到了 for await');
      const from = this.ev(n.right, env);
      let list: Value[];
      if (n.type === 'ForOfStatement') list = this.iterate(from);
      else {
        const seen = new Set<string>();
        for (let o: Obj | null = from instanceof Obj ? from : typeof from === 'string' ? this.box(from) : null; o; o = o.proto) for (const k of this.keys(o)) seen.add(k);
        list = [...seen];
      }
      for (const v of list) {
        // 转到一半删掉的属性不再出现
        if (n.type === 'ForInStatement' && from instanceof Obj && !this.has(from, v as string)) continue;
        this.spend();
        const own = new Env(env);
        if (t.isVariableDeclaration(n.left)) this.bind(n.left.declarations[0].id as t.Node, v, n.left.kind === 'var' ? env : own, n.left.kind as 'var');
        else this.assign(n.left, v, env);
        const r = after(this.exec(n.body, own));
        if (r) return r.d;
      }
      return null;
    }
    let own = env;
    const fresh = n.type === 'ForStatement' && t.isVariableDeclaration(n.init) && n.init.kind !== 'var' ? Object.keys(t.getBindingIdentifiers(n.init)) : [];
    if (n.type === 'ForStatement' && n.init) {
      if (fresh.length) own = new Env(env);
      if (t.isVariableDeclaration(n.init)) this.exec(n.init, own); else this.ev(n.init, own);
    }
    for (let first = n.type === 'DoWhileStatement'; ; first = false) {
      this.spend();
      if (!first && n.test && !this.truthy(this.ev(n.test, own))) return null;
      const r = after(this.exec(n.body, own));
      if (r) return r.d;
      // 循环里建的函数各自记住那一轮的变量
      if (fresh.length) { const next = new Env(env); for (const k of fresh) { const s = own.vars.get(k)!; next.declare(k, s.v, s.ready, s.fixed); } own = next; }
      if (n.type === 'ForStatement' && n.update) this.ev(n.update, own);
    }
  }

  // ---- 赋值 ----
  private bind(n: t.Node, v: Value, env: Env, kind: 'var' | 'let' | 'const' | 'param'): void {
    switch (n.type) {
      case 'Identifier':
        if (kind === 'var') this.write(n.name, v, env); else env.declare(n.name, v, true, kind === 'const');
        return;
      case 'AssignmentPattern': this.bind(n.left, v === undefined ? this.ev(n.right, env) : v, env, kind); return;
      case 'ArrayPattern': {
        const list = this.iterate(v);
        n.elements.forEach((x, i) => { if (x) this.bind(t.isRestElement(x) ? x.argument : x, t.isRestElement(x) ? this.array(list.slice(i)) : list[i], env, kind); });
        return;
      }
      case 'ObjectPattern':
        if (v === null || v === undefined) this.fail('TypeError', 'Cannot destructure');
        for (const p of n.properties) {
          if (!t.isObjectProperty(p)) bail('other', '没有实现的解构写法');
          else this.bind(p.value as t.Node, this.get(v, this.keyOf(p.key, p.computed, env)), env, kind);
        }
        return;
      default: bail('other', '没有实现的解构写法');
    }
  }
  private assign(target: t.Node, v: Value, env: Env): Value {
    if (t.isIdentifier(target)) this.write(target.name, v, env);
    else if (t.isMemberExpression(target)) this.set(this.ev(target.object, env), this.keyOf(target.property, target.computed, env), v);
    else if (t.isParenthesizedExpression(target)) this.assign(target.expression, v, env);
    else bail('other', '没有实现的赋值写法');
    return v;
  }
  private keyOf(n: t.Node, computed: boolean | undefined, env: Env): string {
    if (computed) return this.str(this.ev(n, env));
    return t.isIdentifier(n) ? n.name : t.isStringLiteral(n) ? n.value : t.isNumericLiteral(n) ? String(n.value) : bail('other', '没有实现的属性写法');
  }
  private box(v: string | number | boolean): Obj {
    const o = new Obj(typeof v === 'string' ? this.b.StringProto : typeof v === 'number' ? this.b.NumberProto : this.b.BooleanProto, typeof v === 'string' ? 'String' : typeof v === 'number' ? 'Number' : 'Boolean');
    o.boxed = { v };
    return o;
  }
  boxedOf(v: Value): Obj { return v instanceof Obj ? v : v === null || v === undefined ? this.object() : this.box(v); }

  // ---- 表达式 ----
  private ev(n: t.Node, env: Env): Value {
    this.spend();
    switch (n.type) {
      case 'StringLiteral':
      case 'NumericLiteral':
      case 'BooleanLiteral': return n.value;
      case 'NullLiteral': return null;
      case 'Identifier': return this.read(n.name, env);
      case 'ParenthesizedExpression': return this.ev(n.expression, env);
      case 'ThisExpression': { for (let e: Env | null = env; e; e = e.parent) { if (e.fn) return e.fn.self; if (e.resolve) bail('other', '用到了外面函数的 this'); } return this.global; }
      case 'RegExpLiteral': return this.b.makeRegExp(n.pattern, n.flags);
      case 'TemplateLiteral': return this.text_(n.quasis.map((q, i) => (q.value.cooked ?? bail('other', '模板里有不合法的转义')) + (n.expressions[i] ? this.str(this.ev(n.expressions[i], env)) : '')).join(''));
      case 'ArrayExpression': {
        const out: Value[] = [];
        for (const x of n.elements) { if (!x) out.length++; else if (t.isSpreadElement(x)) out.push(...this.iterate(this.ev(x.argument, env))); else out.push(this.ev(x, env)); }
        return this.array(out);
      }
      case 'ObjectExpression': return this.objectLiteral(n, env);
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': return this.closure(n, env);
      case 'SequenceExpression': { let v: Value; for (const x of n.expressions) v = this.ev(x, env); return v; }
      case 'ConditionalExpression': return this.truthy(this.ev(n.test, env)) ? this.ev(n.consequent, env) : this.ev(n.alternate, env);
      case 'LogicalExpression': {
        const a = this.ev(n.left, env);
        return (n.operator === '&&' ? this.truthy(a) : n.operator === '||' ? !this.truthy(a) : a === null || a === undefined) ? this.ev(n.right, env) : a;
      }
      case 'BinaryExpression': {
        // a + b + c … 写成很长一串时，语法树的左边一层套一层：从最里面往外算，不递归
        const spine: t.BinaryExpression[] = [];
        let x: t.Node = n;
        while (t.isBinaryExpression(x)) { spine.push(x); x = x.left; }
        let v = this.ev(x, env);
        for (let i = spine.length - 1; i >= 0; i--) v = this.binary(spine[i].operator, v, this.ev(spine[i].right, env));
        return v;
      }
      case 'UnaryExpression': return this.unary(n, env);
      case 'UpdateExpression': {
        const old = this.num(this.ev(n.argument, env)), next = n.operator === '++' ? old + 1 : old - 1;
        this.assign(n.argument, next, env);
        return n.prefix ? next : old;
      }
      case 'AssignmentExpression': return this.assignment(n, env);
      case 'MemberExpression': return this.get(this.ev(n.object, env), this.keyOf(n.property, n.computed, env));
      case 'CallExpression': return this.callExpression(n, env, false);
      case 'NewExpression': return this.construct(this.ev(n.callee, env), this.args(n.arguments, env));
      default: return bail('other', '没有实现的写法：' + n.type);
    }
  }

  private assignment(n: t.AssignmentExpression, env: Env): Value {
    const { left, operator: op } = n;
    // 左边的对象和属性名只算一次，而且在右边之前算
    if (t.isMemberExpression(left)) {
      const o = this.ev(left.object, env), k = this.keyOf(left.property, left.computed, env);
      if (op === '=') { const v = this.ev(n.right, env); this.set(o, k, v); return v; }
      const old = this.get(o, k);
      if (this.keeps(op, old)) return old;
      const v = this.combine(op, old, this.ev(n.right, env));
      this.set(o, k, v);
      return v;
    }
    if (op === '=') {
      const v = this.ev(n.right, env);
      if (t.isIdentifier(left)) return this.assign(left, v, env);
      return bail('other', '没有实现的解构写法');
    }
    const old = this.ev(left, env);
    return this.keeps(op, old) ? old : this.assign(left, this.combine(op, old, this.ev(n.right, env)), env);
  }
  /** ||=、&&=、??= 不用赋值的情形 */
  private keeps(op: string, old: Value): boolean { return op === '||=' ? this.truthy(old) : op === '&&=' ? !this.truthy(old) : op === '??=' && old !== null && old !== undefined; }
  private combine(op: string, a: Value, b: Value): Value { return op === '||=' || op === '&&=' || op === '??=' ? b : this.binary(op.slice(0, -1), a, b); }

  private objectLiteral(n: t.ObjectExpression, env: Env): Obj {
    const o = this.object();
    for (const p of n.properties) {
      if (t.isSpreadElement(p)) { const from = this.ev(p.argument, env); if (from instanceof Obj) for (const k of this.keys(from)) o.props.set(k, this.get(from, k)); else if (typeof from === 'string') bail('other', '没有实现的展开'); continue; }
      const k = this.keyOf(p.key, p.computed, env);
      if (k === '__proto__') bail('other', '改了原型');
      if (t.isObjectMethod(p)) { if (p.kind !== 'method') bail('other', '用到了 getter / setter'); o.props.set(k, this.closure(p, env)); } else o.props.set(k, this.ev(p.value, env));
    }
    return o;
  }

  private unary(n: t.UnaryExpression, env: Env): Value {
    if (n.operator === 'typeof') {
      const v = this.ev(n.argument, env);
      if (v instanceof TimeText) return 'string';
      return v instanceof Obj ? (v.callable ? 'function' : 'object') : v === null ? 'object' : typeof v;
    }
    if (n.operator === 'delete') {
      const a = t.isParenthesizedExpression(n.argument) ? n.argument.expression : n.argument;
      if (!t.isMemberExpression(a)) return bail('other', 'delete 了变量');
      const o = this.ev(a.object, env), k = this.keyOf(a.property, a.computed, env);
      if (!(o instanceof Obj)) return true;
      if (o.real || o.frozen || o === this.global || o.callable || o.re) return bail('other', 'delete 了内置对象的属性');
      if (o.list && isIndex(k)) { if (o.cls !== 'Array') bail('other', '改了 arguments'); delete o.list[Number(k)]; } else o.props.delete(k);
      return true;
    }
    const v = this.ev(n.argument, env);
    switch (n.operator) {
      case '!': return !this.truthy(v);
      case '-': return -this.num(v);
      case '+': return this.num(v);
      case '~': return ~this.num(v);
      case 'void': return undefined;
      default: return bail('other', '没有实现的运算符：' + n.operator);
    }
  }

  private args(list: t.CallExpression['arguments'], env: Env): Value[] {
    const out: Value[] = [];
    for (const a of list) { if (t.isSpreadElement(a)) out.push(...this.iterate(this.ev(a.argument, env))); else out.push(this.ev(a, env)); }
    return out;
  }

  /** alone：这个调用自己就是一句，结果没人用 */
  private callExpression(n: t.CallExpression, env: Env, alone: boolean): Value {
    if (isSum(n)) {
      let v = this.ev(n.arguments[0], env);
      for (let i = 1; i < n.arguments.length; i++) v = this.binary('+', v, this.ev(n.arguments[i], env));
      return v;
    }
    let c: t.Node = n.callee, self: Value;
    while (t.isParenthesizedExpression(c)) c = c.expression;
    let f: Value;
    if (t.isMemberExpression(c)) {
      self = this.ev(c.object, env);
      const k = this.keyOf(c.property, c.computed, env);
      f = this.get(self, k);
      if (!(f instanceof Obj && f.callable)) return this.fail('TypeError', k + ' is not a function');
    } else {
      f = this.ev(c, env);
      if (!(f instanceof Obj && f.callable)) return this.fail('TypeError', (t.isIdentifier(c) ? c.name : '(intermediate value)') + ' is not a function');
    }
    return this.dispatch(f, self, this.args(n.arguments, env), n, env, alone);
  }

  /** f 是 eval 或 Function(…) 造的：看要不要把文字交出来 */
  dispatch(f: Obj, self: Value, args: Value[], n: t.Node, env: Env, alone: boolean): Value {
    if (f === this.b.evalFn && typeof args[0] === 'string') {
      const direct = t.isCallExpression(n) && t.isIdentifier(n.callee, { name: 'eval' }), code = args[0];
      if (alone) throw new HandOver('eval', code, n, direct, '');
      // 结果要接着用的（eval("(" + 文字 + ")")）：先当普通代码算；算不下去再把文字交出来
      try { return this.evalCode(code, direct ? env : null); } catch (e) {
        if (e instanceof Bail && e.kind !== 'limit') throw new HandOver('eval', code, n, direct, '');
        throw e;
      }
    }
    if (f.made && alone) throw new HandOver('Function', f.made.code, n, false, f.made.params);
    return this.call(f, self, args);
  }

  /** 结果要用的 eval：只算「一个表达式」的，别的写法交出去 */
  private evalCode(code: string, env: Env | null): Value {
    const file = this.parse(code), s = file.program.body;
    if (s.length !== 1 || !t.isExpressionStatement(s[0]) || file.program.directives.length) {
      // 整段是一个字符串字面量：解析成了指令
      if (!s.length && file.program.directives.length === 1) return (this.parse('(' + code.replace(/;\s*$/, '') + '\n)').program.body[0] as any).expression.value;
      return bail('other', 'eval 的是几句代码');
    }
    this.remember(s[0], code);
    return this.ev(s[0].expression, env ?? new Env(this.root, false));
  }
}

export const isSum = (n: t.CallExpression): boolean => t.isCallExpression(n) && t.isIdentifier(n.callee, { name: SUM });
