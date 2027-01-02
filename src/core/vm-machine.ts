/**
 * 2027-01-01 JSVMP 升级：抽象执行机。执行 vm-code.ts 编好的小指令，不碰真正的页面和对象。
 *
 * 值有三种：
 *   - 常量：JS 的基本类型，直接就是它自己；
 *   - Ref：这台机器里的对象（数组、对象、函数、变量表），内容知道；
 *   - Res：算不出来的，留成一个「残余运算」，按发生的先后排在 State.out 里。
 * 能算的当场算掉，算不了的留下：字节码、指令指针这些是知道的，留下来的就是字节码原来的程序；
 * 字节码当成不知道的，留下来的就是这条指令做什么。两种用法是同一台机器（sym：后一种）。
 *
 * 条件算不出来时停下，返回 Fork，由外面复制状态、两边都走。状态里没有 JS 的调用栈，随时能复制。
 * 不确定的语义不猜：抛 Fail，带上原因。
 */
import * as t from '@babel/types';
import { parseCode } from './parser.js';
import { Unit, Unsupported, type Code, type Ins, type Layout } from './vm-code.js';

export type Prim = string | number | boolean | null | undefined | bigint;
export class Ref { constructor(readonly id: number) {} }
/** 残余运算。a 是它用到的值，x 是别的（运算符、名字……） */
export class Res {
  /** 一定是数字（cell 做过加减、按下标用过） */
  num = false;
  /** 产生它的字节码位置（翻字节码时） */
  pc = -1;
  /** 读的是几条路汇合处的变量：直到下一次汇合，变量里一直是这个值 */
  phi: Var | null = null;
  /** 从全局对象上读的名字（window.x）：没有时是 undefined，不能直接写成 x */
  global = false;
  /** 上面那种：在哪个汇合处读的（查流进来过哪些值） */
  from = '';
  /** 数组、对象字面量：在哪个位置写成残余的（翻字节码时） */
  site = '';
  constructor(readonly id: number, readonly op: string, readonly a: V[], readonly x: any, readonly n: t.Node | null) {}
}
export type V = Prim | Ref | Res;

/**
 * 程序自己的一个变量（翻字节码时）：虚拟机作用域里的一格、寄存器，或者脚本里原来就有的变量（own 为假）。
 * 读写都留成残余运算，闭包、循环里别的地方改了它也照样对
 */
export class Var {
  /** 里面的函数也用到 */
  shared = false;
  /** 里面放的是虚拟机的小盒子（给闭包共用的变量）；试过不是的为 false */
  box: boolean | null = null;
  /** 作用域造出来时就放着对象（this 存进作用域的那一格）、后来放进去的也都是对象：当条件用一定为真。放过别的、造的时候还没有值的为 false */
  solid: boolean | null = null;
  /** 造闭包时带进去的值：外面那个函数里的哪个运算 */
  of: Res | null = null;
  /** 在哪个函数（第几个 Lifter）的作用域里 */
  by = 0;
  table: VarTable | null = null;
  constructor(readonly id: number, public name: string, readonly own: boolean) {}
}
/** 前面的假设不对（某个变量其实是盒子……），记下以后从头再来 */
export class Again extends Error { /** 这个变量是哪个函数的：从那个函数重来 */ by = 0; constructor(why: string) { const E = Error as any, n = E.stackTraceLimit; E.stackTraceLimit = 0; super(why); E.stackTraceLimit = n; } }
/** 变量表里的这一格是脚本里的一个变量，值不知道：读写都按名字写 */
export class Slot { constructor(readonly v: Var) {} }

/** 机器算不下去了 */
export class Fail extends Error {
  readonly what: string;
  readonly node: t.Node | null;
  /** 走不通是常事（一条条路试），不记调用栈：记一次要几十微秒 */
  constructor(what: string, node: t.Node | null = null) { const E = Error as any, n = E.stackTraceLimit; E.stackTraceLimit = 0; super(what); E.stackTraceLimit = n; this.what = what; this.node = node; }
}

/** 新造出来的、内置的：一定是对象 */
const MADE = new Set(['array', 'object', 'closure', 'new', 'builtin', 'globalThis']);
export const isPrim = (v: V): v is Prim => v === null || typeof v !== 'object';

/** 一个作用域的变量表。misses：找过、当时还没有的名字；by：哪个函数的 */
export class VarTable extends Map<string, Var> { misses: Set<string> | null = null; /** 开始时是常数、后来又改过的：是程序的变量，不是解释器自己的 */ varying: Set<string> | null = null; by = 0; /** 有一个变量放的是盒子：别的也先当成是 */ boxy = false; }

/** 机器里的对象。写之前先复制到自己这份状态里（owner 记着归谁） */
export class H {
  owner = 0;
  props: Map<string, V> | null = null;
  acc: Map<string, { get?: V; set?: V }> | null = null;
  /** 数组的各项、变量表的各格 */
  list: V[] | null = null;
  /** 只读的大块常量（字节码、常量表）：直接用 JS 的数组，里面可以再套数组；写的时候才抄成 list */
  data: readonly any[] | null = null;
  proto: V | 'default' = 'default';
  code: Code | null = null;
  env = 0;
  self: V = undefined;
  nat = '';
  /** 从基本类型上取下来的内置方法：流到程序里时还写成 "abc".charCodeAt */
  from: [V, string] | null = null;
  bound: { fn: V; self: V; args: V[] } | null = null;
  /** 已经写进残余代码的：之后对它的操作都留成残余运算 */
  res: Res | null = null;
  map: [V, V][] | null = null;
  re: RegExp | null = null;
  layout: Layout | null = null;
  up = 0;
  /** 类型数组的名字；错误对象的类名 */
  kind = '';
  /** arguments 对象 */
  isArgs = false;
  /** sym：长度不知道的数组，长度写成一个值（X.length + k） */
  len: V = undefined;
  /** 虚拟机的作用域、寄存器：里面的各格是程序的变量（同一个作用域的几份状态共用这张表） */
  vars: VarTable | null = null;
  /** 进函数时就有、一直没改过的：在位置的键里只写这个编号（改了就清掉）。outs：里面指着的、会变的那几个对象；caps：它或者它指着的里面，有这个函数自己的 this、参数、带进来的值 */
  still: { token: string; outs: number[]; caps: boolean } | null = null;
  /** 底层对象在这份状态里的副本；touched：执行中真的改过它（不是为了换掉里面的值才抄的） */
  based = false;
  touched = false;
  /** 操作数栈：下面这么多项上次整理过、之后没动过 */
  settled = 0;
  /** 操作数栈：第一次到分发的地方时栈指针在哪（空栈） */
  floor: number | null = null;
  /** 解释器自己的（进函数时就有的参数表、一组盒子）：不写进残余代码 */
  infra = false;
  /** 造函数时带进来的、外面那个函数的对象：写它别的函数看得见 */
  captured = false;
  /** 解释器照着 arguments 造的对象：程序看到的就是 arguments。alias：改它等于改参数（不是严格模式的函数） */
  argsLike: 'alias' | 'plain' | null = null;
  /** 解释器自己的记录（finally 完了去哪）：一直留在机器里 */
  kept = false;
  /** 放在哪个变量里的小盒子 */
  boxOf: Var | null = null;
  /** 外层写死的函数、表：流到程序里时写它的名字 */
  name: Var | null = null;
  /** 里面的函数会改的成员（* 是哪个都可能）：按名字读，不按初值算 */
  late: Set<string> | null = null;
  hidden: Set<string> | null = null;
  constructor(public cls: 'env' | 'obj' | 'arr' | 'fn' | 'nat' | 'bound' | 'map' | 'glob' | 'iter' | 'ext') {}
  copy(owner: number): H {
    const h = new H(this.cls);
    Object.assign(h, this);
    h.owner = owner;
    if (this.props) h.props = new Map(this.props);
    if (this.acc) h.acc = new Map(this.acc);
    if (this.list) h.list = this.list.slice();
    if (this.map) h.map = this.map.slice();
    if (this.hidden) h.hidden = new Set(this.hidden);
    return h;
  }
}

export interface Frame {
  code: Code;
  ip: number;
  env: number;
  st: V[];
  self: V;
  args: V;
  callee: V;
  tries: { ip: number; sp: number; env: number }[];
  /** new 出来的对象：函数没有返回对象时用它 */
  made: V;
  /** 返回以后给调用方的值改成这个（访问器的 set） */
  give: { v: V } | null;
  /** sym：紧接着就返回、已经去掉的那几层（return f(…)）是哪些函数：看是不是又调用了自己时要算上 */
  gone?: Code[];
}

interface Out { prev: Out | null; r: Res; n: number }
/** 一次判断的结果：条件 c 是真是假 */
interface Dom { lo: number; hi: number; not: Set<number> | null; is: { v: Prim } | null; /** 挑的样本数，不是条件定下来的：给的是谁 */ pin?: Res }

let stateIds = 0;
export class State {
  id = ++stateIds;
  frames: Frame[] = [];
  heap = new Map<number, H>();
  out: Out | null = null;
  /** 判断过的条件（按残余运算的编号） */
  facts = new Map<number, boolean>();
  doms = new Map<number, Dom>();
  /** 和常数比较过的结果，按写法记：不是整数的不能用区间推（NaN、字符串） */
  cmps = new Map<string, boolean>();
  /** 解释器刚检查过存在的全局变量（没有就抛 ReferenceError）：可以直接写名字 */
  sure: string[] = [];
  /** 已经到过分发的地方（之前的是进函数时的准备） */
  entered = false;
  /** 这几张表是不是和别的状态共用着：写之前先抄（own） */
  private lent = false;
  clone(): State {
    const s = new State();
    s.frames = this.frames.map((f) => ({ ...f, st: f.st.slice(), tries: f.tries.length ? f.tries.slice() : f.tries }));
    // 两边共用的对象，谁写谁先抄一份；表也一样
    this.id = ++stateIds;
    s.heap = this.heap; s.facts = this.facts; s.doms = this.doms; s.cmps = this.cmps;
    s.out = this.out; s.sure = this.sure; s.entered = this.entered;
    this.lent = s.lent = true;
    return s;
  }
  /** 要改 heap、facts、doms、cmps 之前 */
  own(): this { if (this.lent) { this.heap = new Map(this.heap); this.facts = new Map(this.facts); this.doms = new Map(this.doms); this.cmps = new Map(this.cmps); this.lent = false; } return this; }
  /** 只留下还用得到的对象、和现在这些值有关的判断：不清理的话越走越大，每次复制都要整个抄 */
  trim(ids: Map<number, unknown>, near: Set<number> | null): void {
    const heap = new Map<number, H>();
    for (const id of ids.keys()) { const h = this.heap.get(id); if (h) heap.set(id, h); }
    const pick = <T>(m: Map<number, T>): Map<number, T> => { const r = new Map<number, T>(); if (near) for (const [k, v] of m) if (near.has(k)) r.set(k, v); return r; };
    const cmps = new Map<string, boolean>();
    if (near) for (const [k, v] of this.cmps) if (near.has(parseInt(k, 10))) cmps.set(k, v);
    this.heap = heap; this.facts = pick(this.facts); this.doms = pick(this.doms); this.cmps = cmps;
    this.lent = false;
  }
  /** 顺着走了很久：老的判断用不上了，只留最近的 */
  fade(): void {
    if (this.facts.size + this.cmps.size + this.doms.size < 300) return;
    const last = <K, T>(m: Map<K, T>): Map<K, T> => new Map([...m].slice(-40));
    const o = this.own();
    o.facts = last(o.facts); o.cmps = last(o.cmps); o.doms = last(o.doms);
  }
  get top(): Frame { return this.frames[this.frames.length - 1]; }
  ops(): Res[] { const r: Res[] = []; for (let o = this.out; o; o = o.prev) r.push(o.r); return r.reverse(); }
}

export type Stop =
  | { k: 'loop'; code: Code; ip: number }
  | { k: 'fork'; cond: Res; yes: number; no: number; n: t.Node | null }
  | { k: 'cases'; on: Res; to: { v: Prim; ip: number }[]; other: number; n: t.Node | null }
  /** 函数表按算不出来的下标取：on 是下标，keys 是表里有的 */
  | { k: 'index'; on: Res; n: t.Node | null; keys: (string | number)[]; go: (st: State, key: string | number) => void }
  | { k: 'ret'; v: V }
  | { k: 'throw'; v: V };

/** 结果过一会儿才有（进了一个函数，它返回时压回来） */
const PUSHED = Symbol('pushed');
/** 算不出来：留成一次调用 */
const NO = Symbol('no');
type Got = V | typeof PUSHED;

export interface MachineOptions {
  /** 字节码当成不知道的：单条指令推含义用 */
  sym?: boolean;
  /** 一共最多执行多少条小指令 */
  fuel?: number;
  /** 取外层变量的值（没有覆盖时按源码推） */
  outer?: (layout: Layout, slot: number) => { v: V } | null;
  /** 页面的全局变量：给得出值的（从页面里读到的） */
  global?: (name: string) => { v: V } | null;
}

/** 确定性的内置函数：参数全是基本类型时直接算 */
const PURE: Record<string, (self: any, a: any[]) => any> = {};
{
  const put = (path: string, f: (...x: any[]) => any): void => { PURE[path] = (_s, a) => f(...a); };
  put('parseInt', parseInt); put('parseFloat', parseFloat); put('isNaN', isNaN); put('isFinite', isFinite);
  put('encodeURIComponent', encodeURIComponent); put('decodeURIComponent', decodeURIComponent); put('encodeURI', encodeURI); put('decodeURI', decodeURI);
  put('escape', escape); put('unescape', unescape); put('atob', (s) => atob(s)); put('btoa', (s) => btoa(s));
  for (const k of Object.getOwnPropertyNames(Math)) if (typeof (Math as any)[k] === 'function' && k !== 'random') put('Math.' + k, (Math as any)[k]);
  for (const k of ['isInteger', 'isNaN', 'isFinite', 'isSafeInteger', 'parseInt', 'parseFloat']) put('Number.' + k, (Number as any)[k]);
  put('String.fromCharCode', String.fromCharCode); put('String.fromCodePoint', String.fromCodePoint);
  for (const k of ['charAt', 'charCodeAt', 'codePointAt', 'substring', 'substr', 'slice', 'indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd',
    'concat', 'repeat', 'padStart', 'padEnd', 'at', 'toString', 'valueOf', 'localeCompare', 'normalize']) { const f = (String.prototype as any)[k]; PURE['String.prototype.' + k] = (s, a) => f.apply(s, a); }
  for (const k of ['toString', 'toFixed', 'toPrecision', 'toExponential', 'valueOf']) { const f = (Number.prototype as any)[k]; PURE['Number.prototype.' + k] = (s, a) => f.apply(s, a); }
  for (const k of ['toString', 'valueOf']) { const f = (Boolean.prototype as any)[k]; PURE['Boolean.prototype.' + k] = (s, a) => f.apply(s, a); }
}
const ARRAY_NATIVES = ['push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'concat', 'reverse', 'join', 'indexOf', 'lastIndexOf', 'includes', 'fill', 'at', 'toString', 'flat', 'subarray', 'set'];
/** 带回调的数组方法用 JS 写，由机器自己执行（回调里碰到算不出的照样停得下来） */
const PRELUDE = `({
"Array.prototype.forEach": function (f, t) { for (var i = 0; i < this.length; i++) f.call(t, this[i], i, this); },
"Array.prototype.map": function (f, t) { var r = []; for (var i = 0; i < this.length; i++) r.push(f.call(t, this[i], i, this)); return r; },
"Array.prototype.filter": function (f, t) { var r = []; for (var i = 0; i < this.length; i++) { var x = this[i]; if (f.call(t, x, i, this)) r.push(x); } return r; },
"Array.prototype.some": function (f, t) { for (var i = 0; i < this.length; i++) if (f.call(t, this[i], i, this)) return true; return false; },
"Array.prototype.every": function (f, t) { for (var i = 0; i < this.length; i++) if (!f.call(t, this[i], i, this)) return false; return true; },
"Array.prototype.find": function (f, t) { for (var i = 0; i < this.length; i++) { var x = this[i]; if (f.call(t, x, i, this)) return x; } },
"Array.prototype.findIndex": function (f, t) { for (var i = 0; i < this.length; i++) if (f.call(t, this[i], i, this)) return i; return -1; },
"Array.prototype.reduce": function (f, z) { var i = 0, r = z; if (arguments.length < 2) { r = this[0]; i = 1; } for (; i < this.length; i++) r = f(r, this[i], i, this); return r; },
"Array.prototype.reduceRight": function (f, z) { var i = this.length - 1, r = z; if (arguments.length < 2) { r = this[i]; i--; } for (; i >= 0; i--) r = f(r, this[i], i, this); return r; },
"Array.prototype.sort": function (f) { for (var i = 1; i < this.length; i++) { var x = this[i], j = i - 1; while (j >= 0 && (f ? f(this[j], x) > 0 : String(this[j]) > String(x))) { this[j + 1] = this[j]; j--; } this[j + 1] = x; } return this; },
"__typedFrom": function (f, t, T) { var r = new T(this.length); for (var i = 0; i < this.length; i++) r[i] = f.call(t, this[i], i); return r; },
"Map.prototype.forEach": function (f, t) { var e = __entries(this); for (var i = 0; i < e.length; i++) f.call(t, e[i][1], e[i][0], this); }
})`;
const ERRORS = ['Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'EvalError', 'URIError'];
const TYPED: Record<string, (v: number) => number> = {
  Uint8Array: (v) => v & 255, Int8Array: (v) => v << 24 >> 24, Uint16Array: (v) => v & 65535, Int16Array: (v) => v << 16 >> 16, Uint32Array: (v) => v >>> 0, Int32Array: (v) => v | 0,
  Uint8ClampedArray: (v) => Math.max(0, Math.min(255, Math.round(v) || 0)), Float64Array: (v) => +v, Float32Array: (v) => Math.fround(v),
};
/** 名字 → 是内置对象（不是函数）、内置函数 */
const NAMESPACES = new Set(['Math', 'JSON', 'Reflect', 'console']);
const GLOBAL_FUNCS = new Set(['parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'escape', 'unescape', 'atob', 'btoa',
  'String', 'Number', 'Boolean', 'Object', 'Array', 'Function', 'Symbol', 'BigInt', 'RegExp', 'Date', 'Map', 'WeakMap', 'Set', 'WeakSet', 'Promise', 'Proxy', 'ArrayBuffer', 'DataView', 'TextDecoder', 'TextEncoder', ...ERRORS, ...Object.keys(TYPED)]);
const GLOBALS = new Set(['globalThis', 'window', 'self', 'global', 'top', 'parent', 'frames']);
/** 内置对象自己的成员：认得出、但不在这里算的也列上，写进残余代码时有名字 */
const STATICS: Record<string, string[]> = {
  Object: ['create', 'defineProperty', 'defineProperties', 'getPrototypeOf', 'setPrototypeOf', 'keys', 'values', 'entries', 'assign', 'freeze', 'seal', 'preventExtensions', 'isFrozen', 'getOwnPropertyDescriptor', 'getOwnPropertyNames', 'getOwnPropertySymbols', 'hasOwn', 'fromEntries', 'is'],
  Array: ['isArray', 'from', 'of'], String: ['fromCharCode', 'fromCodePoint', 'raw'], Number: ['isInteger', 'isNaN', 'isFinite', 'isSafeInteger', 'parseInt', 'parseFloat'],
  Reflect: ['apply', 'construct', 'get', 'set', 'has', 'defineProperty', 'deleteProperty', 'getPrototypeOf', 'setPrototypeOf', 'ownKeys', 'getOwnPropertyDescriptor'], JSON: ['parse', 'stringify'],
  Math: Object.getOwnPropertyNames(Math).filter((k) => typeof (Math as any)[k] === 'function'), Date: ['now', 'parse', 'UTC'], Promise: ['resolve', 'reject', 'all', 'race'], Symbol: ['for'], console: ['log', 'warn', 'error', 'info', 'debug'],
};
for (const k of ['Uint8Array', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array', 'Uint8ClampedArray', 'Float64Array', 'Float32Array']) STATICS[k] = ['from', 'of'];
const CONSTS: Record<string, number> = { 'Math.PI': Math.PI, 'Math.E': Math.E, 'Math.LN2': Math.LN2, 'Math.LN10': Math.LN10, 'Math.LOG2E': Math.LOG2E, 'Math.LOG10E': Math.LOG10E, 'Math.SQRT2': Math.SQRT2, 'Math.SQRT1_2': Math.SQRT1_2,
  'Number.MAX_SAFE_INTEGER': Number.MAX_SAFE_INTEGER, 'Number.MIN_SAFE_INTEGER': Number.MIN_SAFE_INTEGER, 'Number.MAX_VALUE': Number.MAX_VALUE, 'Number.MIN_VALUE': Number.MIN_VALUE, 'Number.EPSILON': Number.EPSILON, 'Number.POSITIVE_INFINITY': Infinity, 'Number.NEGATIVE_INFINITY': -Infinity, 'Number.NaN': NaN };
const PROTO_METHODS: Record<string, string[]> = {
  'Array.prototype': [...ARRAY_NATIVES, 'forEach', 'map', 'filter', 'some', 'every', 'find', 'findIndex', 'reduce', 'reduceRight', 'sort', 'hasOwnProperty'],
  'Object.prototype': ['hasOwnProperty', 'toString', 'valueOf', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString'],
  'Function.prototype': ['call', 'apply', 'bind', 'toString'],
  'String.prototype': ['charAt', 'charCodeAt', 'codePointAt', 'substring', 'substr', 'slice', 'indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd', 'concat', 'repeat',
    'padStart', 'padEnd', 'at', 'toString', 'valueOf', 'localeCompare', 'normalize', 'split', 'replace', 'replaceAll', 'match', 'search', 'matchAll', 'hasOwnProperty'],
  'Number.prototype': ['toString', 'toFixed', 'toPrecision', 'toExponential', 'valueOf'], 'Boolean.prototype': ['toString', 'valueOf'],
  'Map.prototype': ['get', 'set', 'has', 'delete', 'clear', 'forEach'], 'WeakMap.prototype': ['get', 'set', 'has', 'delete'], 'Set.prototype': ['add', 'has', 'delete', 'clear'], 'WeakSet.prototype': ['add', 'has', 'delete'],
  'RegExp.prototype': ['test', 'exec', 'toString'], 'TextDecoder.prototype': ['decode'], 'TextEncoder.prototype': ['encode'],
};
/** 同样的参数总给同样的结果、没有副作用的内置函数：残余里可以当运算看 */
export const PURE_CALLS = new Set([...Object.keys(PURE), 'String', 'Number', 'Boolean']);

/** 沿原型找成员的小函数：stop 是遇到就不找的名字（没有的是 null）；own：怎么问有没有，o.hasOwnProperty(k) 还是 Object.prototype.hasOwnProperty.call(o, k)；self：找不到就给 o 自己（f(o, k) || o） */
export interface Finder { stop: string | null; own: 'method' | 'proto'; self?: boolean }
/** 试出来的一条路：依次问过的、结果、做过的运算 */
interface Path { conds: [Res, boolean][]; v: V; ops: Res[] }
/** 函数里提到自己的名字 */
function callsItself(c: Code): boolean { const go = (n: any): boolean => !!n && typeof n.type === 'string' && ((n.type === 'Identifier' && n.name === c.name) || (t.VISITOR_KEYS[n.type] ?? []).some((k) => (Array.isArray(n[k]) ? n[k].some(go) : go(n[k])))); return !!c.name && t.isFunction(c.node) && go(c.node.body); }
/** 各条路合起来是不是「沿原型找」（见 Machine.finder） */
function finderOf(paths: Path[], o: Res, k: Res, fn: Ref): Finder | null {
  const call = (v: V, name: RegExp): Res[] | null => (v instanceof Res && v.op === 'call' && v.a[0] instanceof Res && v.a[0].op === 'builtin' && name.test(v.a[0].x) ? v.a.slice(1) as Res[] : null);
  let stop: string | null = null, own: Finder['own'] | null = null;
  const seen = new Set<string>();
  for (const { conds, v, ops } of paths) {
    let empty = false, stopped = false, has: boolean | null = null;
    for (const [c, yes] of conds) {
      const f = c.op === 'call' ? c.a[0] : null, asked = call(c, /^Object\.prototype\.hasOwnProperty$/);
      if (c === o) empty ||= !yes;
      else if (c.op === 'bin' && ['==', '===', '!=', '!=='].includes(c.x) && c.a.includes(k) && typeof c.a.find((x) => x !== k) === 'string') { const s = c.a.find((x) => x !== k) as string; if (stop !== null && stop !== s) return null; stop = s; stopped ||= yes === (c.x[0] === '='); } else if (asked ? asked[0] === o && asked[1] === k : f instanceof Res && f.op === 'get' && f.a[0] === o && f.a[1] === 'hasOwnProperty' && c.a[1] === o && c.a[2] === k) { const how = asked ? 'proto' : 'method'; if (own !== null && own !== how) return null; own = how; has = yes; } else return null;
    }
    const again = v instanceof Res && v.op === 'again' && v.a[0] instanceof Ref && v.a[0].id === fn.id && v.a[2] === k ? call(v.a[1], /^(?:Object|Reflect)\.getPrototypeOf$/) : null;
    const kind = empty || stopped ? (v === null ? 'none' : '') : has === true ? (v === o ? 'own' : '') : has === false && again && again[again.length - 1] === o ? 'up' : '';
    // 做过的每一样都要是上面问的那几样：多一次调用、多写一个变量就不是了
    if (!kind || !ops.every((r) => r.op === 'bin' || r.op === 'un' || r.op === 'builtin' || (r.op === 'get' && r.a[0] === o && r.a[1] === 'hasOwnProperty') || (r.op === 'call' && (conds.some(([c]) => c === r) || (kind === 'up' && (v as Res).a[1] === r))))) return null;
    seen.add(kind);
  }
  return own && seen.size === 3 ? { stop, own } : null;
}
const idx = (k: V): number => (typeof k === 'number' ? (k >= 0 && Number.isInteger(k) ? k : -1) : typeof k === 'string' && /^(?:0|[1-9]\d{0,8})$/.test(k) ? Number(k) : -1);

/** 记下的一个结果。vars：读过的变量（变量表、第几格、当时的值）；objs：读过的底层对象 */
interface Memo { v: V; vars: [number, number, V][]; objs: [number, H][] }

export class Machine {
  readonly base = new Map<number, H>();
  private ids = 0;
  private resIds = 0;
  fuel: number;
  /** 到这个时间还没走完就停 */
  deadline = Infinity;
  readonly sym: boolean;
  private readonly cse = new Map<string, Res>();
  private readonly natives = new Map<string, Ref>();
  private readonly frozen = new WeakMap<object, Ref>();
  private readonly outerEnvs = new Map<Layout, number>();
  private readonly busy = new Set<string>();
  private prelude: Map<string, Ref> | null = null;
  readonly globalRef: Ref;
  /** 会抛异常的残余运算发生时告诉外面（翻字节码时要知道异常去哪） */
  onEffect: ((st: State, r: Res) => void) | null = null;
  /** 解释器里的 throw 先停下来（翻字节码时要写成程序的 throw），由外面再决定去哪 */
  stopThrows = false;
  /** 这些条件合上的地方要停一下（翻字节码时） */
  joins: Set<t.Node> | null = null;
  /** 核对用：不留残余运算，由它给出值（页面的全局变量、对不知道的东西的读写和调用） */
  oracle: ((st: State, op: string, a: V[], x: any, n: t.Node | null) => V) | null = null;
  /** 核对用：进了一个函数 */
  onEnter: ((code: Code) => void) | null = null;
  /** 翻字节码时：进到这些函数就是到了分发的地方（递归分发的写法） */
  entries: Set<t.Node> | null = null;
  /** 递归分发：又调用了这个函数，就是走完了一条指令 */
  again: t.Node | null = null;
  /** 这些函数不往里走（别的解释器、解释器自己） */
  opaque: Set<t.Node> | null = null;

  constructor(readonly unit: Unit, private readonly opts: MachineOptions = {}) {
    this.fuel = opts.fuel ?? 20_000_000;
    this.sym = !!opts.sym;
    this.globalRef = this.newBase(new H('glob'));
  }

  // ---- 对象的存取 ----
  newBase(h: H): Ref { const id = ++this.ids; this.base.set(id, h); return new Ref(id); }
  blank(cls: H['cls']): H { return new H(cls); }
  alloc(st: State, h: H): Ref { const id = ++this.ids; h.owner = st.id; st.own().heap.set(id, h); return new Ref(id); }
  h(st: State, r: Ref | number): H {
    const id = typeof r === 'number' ? r : r.id;
    const own = st.heap.get(id);
    if (own) { if (id <= this.memoFloor && own.cls !== 'env') this.sawObject(id, own); return own; }
    const h = this.base.get(id);
    if (!h) throw new Fail('找不到对象 #' + id);
    if (this.memoFloor && h.cls !== 'env') this.sawObject(id, h);
    return h;
  }
  /** 要写的时候取：不是这份状态自己的，先抄一份 */
  w(st: State, r: Ref | number): H {
    const id = typeof r === 'number' ? r : r.id;
    const h = this.h(st, id);
    // 改了早就有的东西：算着的那次取字符串不能记
    if (id <= this.memoFloor) this.memoDirty = true;
    if (h.owner === st.id && st.heap.has(id)) { if (h.based) h.touched = true; return h; }
    const c = h.copy(st.id);
    if (!st.heap.has(id) && this.base.has(id)) c.based = true;
    if (c.based) c.touched = true;
    c.still = null;
    st.own().heap.set(id, c);
    return c;
  }
  array(st: State, list: V[]): Ref { const h = new H('arr'); h.list = list; return this.alloc(st, h); }
  object(st: State, props: [string, V][] = []): Ref { const h = new H('obj'); h.props = new Map(props); return this.alloc(st, h); }
  native(name: string): Ref {
    let r = this.natives.get(name);
    if (!r) { const h = new H('nat'); h.nat = name; r = this.newBase(h); this.natives.set(name, r); }
    return r;
  }
  /** 现成的 JS 数据（字节码、常量表）放进机器，只读 */
  freeze(v: any): V {
    if (v === null || typeof v !== 'object') return v as V;
    const old = this.frozen.get(v);
    if (old) return old;
    let h: H;
    if (Array.isArray(v) || ArrayBuffer.isView(v)) { h = new H('arr'); h.data = v as any; if (!Array.isArray(v)) h.kind = v.constructor.name; } else { h = new H('obj'); h.props = new Map(Object.entries(v).map(([k, x]) => [k, this.freeze(x)])); }
    const r = this.newBase(h);
    this.frozen.set(v, r);
    return r;
  }
  private melt(h: H): V[] { if (!h.list) { h.list = Array.from(h.data ?? [], (x) => this.freeze(x)); h.data = null; } return h.list; }
  lengthOf(h: H): number { return h.list ? h.list.length : h.data ? h.data.length : 0; }
  at(h: H, i: number): V { return h.list ? h.list[i] : h.data ? this.freeze(h.data[i]) : undefined; }

  // ---- 残余运算 ----
  res(op: string, a: V[], x: any = undefined, n: t.Node | null = null): Res { return new Res(++this.resIds, op, a, x, n); }
  /** 记一个残余运算；sym 时同样的运算只留一个（两次算出来的认作同一个值） */
  emit(st: State, op: string, a: V[], x: any = undefined, n: t.Node | null = null, pure = false): Res {
    // 核对时：不知道的由外面给一个具体的值，两份代码各跑一遍，看问的是不是一样
    if (this.oracle) return this.oracle(st, op, a, x, n) as Res;
    let key = '';
    if (this.sym && pure) {
      key = op + '|' + (x === undefined ? '' : typeof x + ':' + String(x)) + '|' + a.map((v) => (v instanceof Res ? '#' + v.id : v instanceof Ref ? '@' + v.id : typeof v + ':' + String(v))).join(',');
      const old = this.cse.get(key);
      if (old) return old;
    }
    const r = this.res(op, a, x, n);
    r.pc = this.place;
    if (key) this.cse.set(key, r);
    st.out = { prev: st.out, r, n: (st.out?.n ?? 0) + 1 };
    if (!pure && this.onEffect) this.onEffect(st, r);
    return r;
  }
  /** 机器内部用的对象，不是程序的值：作用域、刚造的小盒子（boxes 开着时） */
  private internal(st: State, v: Ref, to: Var): boolean { const h = this.h(st, v); return !h.res && (h.vars !== null || (to.box === true && this.isBox(h))); }
  /** 存进变量的新对象，是不是「把一个变量装进盒子」（给闭包共用）：里面正好一格 */
  private isBox(h: H): boolean { return !h.isArgs && !h.name && !h.re && !h.kind && !h.acc && (h.cls === 'arr' ? this.lengthOf(h) === 1 && !(h.list?.[0] instanceof Res && h.list[0].op === 'spread') : h.cls === 'obj' && h.props?.size === 1); }
  /** 翻字节码时：程序的值写进了一个解释器自己的对象，下标不是源码里写死的（没认出来的作用域、改过的仿参数表） */
  onStray: ((st: State, o: Ref, h: H) => void) | null = null;
  /** 在进函数时搬参数的那个对象上，读过哪些没有的下标：参数可能没有搬全 */
  readonly missed = new Set<number>();
  /** 解释器往自己造的函数上挂的成员（f.mark = 解释器）：凭它认是不是自己的函数 */
  readonly marks = new Set<string>();
  /** 刚造了新的盒子：回到分发的地方时要把里面那一格当成变量 */
  boxes = false;
  /** 当成盒子的其实是程序的数组：记下，重来 */
  private notBox(h: H, n: t.Node | null = null): void { if (h.boxOf) { h.boxOf.box = false; throw Object.assign(new Again('不是盒子 @' + (n?.start ?? '')), { by: h.boxOf.by }); } }
  /** 解释器自己按写死的下标（x[0]、x.v）读写一个变量里的东西：那个变量放的是盒子 */
  private boxed(o: Res, k: V): void {
    if (this.sym || o.op !== 'getv' || o.phi || (k !== 0 && (typeof k !== 'string' || ['length', 'call', 'apply', 'bind', 'prototype'].includes(k) || PROTO_METHODS['Array.prototype'].includes(k)))) return;
    // 造函数时带进来的：看外面的那个变量
    let v: Var = o.x;
    while (v.of) { if (v.of.op !== 'getv' || v.of.phi) return; v = v.of.x; }
    if (!v.own || v.box !== null) return;
    v.box = true;
    if (v.table) { v.table.boxy = true; for (const x of v.table.values()) x.box ??= true; }
    throw Object.assign(new Again('是盒子'), { by: v.by });
  }
  /** 数组的一项、一个参数：展开的（...x）在这里才展开，记进先后 */
  private item(st: State, v: V): Prim | Res { return v instanceof Res && v.op === 'spread' ? this.emit(st, 'spread', v.a) : this.toRes(st, v); }
  /** 机器里的对象要写进残余代码：给出对应的残余运算 */
  toRes(st: State, v: V): Prim | Res {
    if (!(v instanceof Ref)) return v;
    const h = this.h(st, v);
    if (h.res) return h.res;
    if (h.name) return this.emit(st, 'getv', [], h.name, null);
    if (h.argsLike) return this.emit(st, 'arguments', [], undefined, null, true);
    if (h.vars) { this.notBox(h); throw new Fail('虚拟机的作用域对象流到了程序里'); }
    let r: Res;
    switch (h.cls) {
      case 'nat':
        if (h.from) { const [o, k] = h.from; r = this.emit(st, 'get', [o, k], undefined, null, true); } else r = this.emit(st, 'builtin', [], h.nat, null, true);
        return r;
      case 'glob': return this.emit(st, 'globalThis', [], undefined, null, true);
      case 'arr': {
        if (h.isArgs) { r = this.emit(st, 'arguments', [], undefined, null, true); break; }
        if (h.len !== undefined && h.list === null && h.data === null) throw new Fail('长度不知道的数组流到了程序里');
        const n = this.lengthOf(h);
        if (n > 300_000) throw new Fail('太大的数组流到了程序里');
        const items: V[] = [];
        for (let i = 0; i < n; i++) items.push(this.item(st, this.at(h, i)));
        r = this.emit(st, h.kind ? 'typed' : 'array', items, h.kind || undefined);
        break;
      }
      case 'obj': {
        if (h.re) { r = this.emit(st, 'regex', [], h.re); break; }
        if (h.kind) { const m = h.props?.get('message'); r = this.emit(st, 'new', [this.emit(st, 'builtin', [], h.kind, null, true), ...(m === undefined ? [] : [this.toRes(st, m)])]); break; }
        const keys: string[] = [], vals: V[] = [];
        for (const [k, x] of h.props ?? []) { keys.push(k); vals.push(this.toRes(st, x)); }
        for (const [k, a] of h.acc ?? []) { if (a.get !== undefined) { keys.push('get ' + k); vals.push(this.toRes(st, a.get)); } if (a.set !== undefined) { keys.push('set ' + k); vals.push(this.toRes(st, a.set)); } }
        r = this.emit(st, 'object', vals, { keys, proto: h.proto === null ? null : h.proto instanceof Ref || h.proto instanceof Res ? this.toRes(st, h.proto) : undefined, acc: h.acc ? h.acc.size : 0 });
        break;
      }
      case 'fn': r = this.emit(st, 'closure', [], { ref: v, code: h.code, st: this.sym ? null : st.clone() }, h.code?.node as any ?? null); break;
      case 'bound': { const b = h.bound!; r = this.emit(st, 'call', [this.emit(st, 'get', [this.toRes(st, b.fn), 'bind'], undefined, null, true), this.toRes(st, b.fn), this.toRes(st, b.self), ...b.args.map((x) => this.toRes(st, x))]); break; }
      default: throw new Fail('机器内部的对象（' + h.cls + '）流到了程序里');
    }
    this.w(st, v).res = r;
    return r;
  }

  // ---- 外层变量 ----
  /** 还没有执行到的外层函数的变量表：各格用到时才按源码推 */
  outerEnv(layout: Layout): number {
    let id = this.outerEnvs.get(layout);
    if (id === undefined) {
      const h = new H('env');
      h.layout = layout; h.list = []; h.kind = 'outer';
      h.up = layout.up ? this.outerEnv(layout.up) : 0;
      id = this.newBase(h).id;
      this.outerEnvs.set(layout, id);
    }
    return id;
  }
  private outerVar(st: State, id: number, slot: number): V {
    const h = this.h(st, id);
    if (slot in h.list!) return h.list![slot];
    // 别的状态里已经推过的
    const b = this.base.get(id)!;
    if (slot in b.list!) { const v = b.list![slot]; this.w(st, id).list![slot] = v; return v; }
    const key = h.layout!.id + ':' + slot;
    if (this.busy.has(key)) throw new Fail('外层变量 ' + h.layout!.names[slot] + ' 的初值用到了它自己');
    this.busy.add(key);
    try {
      const got = this.opts.outer?.(h.layout!, slot);
      const v = got ? got.v : undefined;
      // 推出来的值放进底层，别的状态也能用
      this.base.get(id)!.list![slot] = v;
      if (st.heap.has(id)) this.w(st, id).list![slot] = v;
      return v;
    } finally { this.busy.delete(key); }
  }
  /** 外层变量现在的初值 */
  outerValue(layout: Layout, slot: number): V { const st = new State(); const v = this.outerVar(st, this.outerEnv(layout), slot); return v; }
  /** 正在算外层变量的初值：执行的就是赋值那段源码，中途给别的变量赋值照常算，算完不留下 */
  private filling = false;
  /** 在 env 里执行一小段，结果放进底层（外层变量的初值、构造函数里给的表）。slot：env 里只有这一格的新值留下 */
  evalBase(code: Code, env: number, self: V = undefined, slot = -1): V {
    const was = this.filling;
    this.filling = true;
    try { return this.evalIn(code, env, self, slot); } finally { this.filling = was; }
  }
  private evalIn(code: Code, env: number, self: V, slot: number): V {
    const st = new State();
    st.frames.push({ code, ip: 0, env, st: [], self, args: undefined, callee: undefined, tries: [], made: undefined, give: null });
    for (;;) {
      const s = this.run(st);
      if (s.k === 'loop') continue;
      // 算不出来的：执行中改过的东西也不算数（var x = 字节码[指针++] 不能把指针改了）
      if (s.k === 'ret') { if (!(s.v instanceof Res)) this.settle(st, env, slot); return s.v; }
      throw new Fail(s.k === 'throw' ? '执行时抛出了异常' : '碰到了算不出来的条件');
    }
  }
  /**
   * 外层的表刚初始化过（第一次调用时才解压字节码）：内容全是写死的数据，并进底层，以后都算初始化过了。
   * 里面有程序的值、函数的不动
   */
  commit(st: State): void {
    const plain = new Map<number, boolean>();
    const check = (v: V): boolean => {
      if (isPrim(v)) return true;
      if (!(v instanceof Ref)) return false;
      const was = plain.get(v.id);
      if (was !== undefined) return was;
      if (!st.heap.has(v.id)) return true;
      plain.set(v.id, true);
      const h = this.h(st, v);
      const r = !h.res && !h.vars && !h.acc && !h.re && h.len === undefined && (h.cls === 'arr' || h.cls === 'obj' || h.cls === 'map') && (h.proto === 'default' || h.proto === null) && (h.list ?? []).every(check) && [...(h.props?.values() ?? [])].every(check) && (h.map ?? []).every(([x, y]) => check(x) && check(y));
      plain.set(v.id, r);
      return r;
    };
    const move = (v: V): void => { if (!(v instanceof Ref)) return; const h = st.heap.get(v.id); if (!h) return; st.own().heap.delete(v.id); const c = h.owner === 0 ? h : h.copy(0); this.base.set(v.id, c); (c.list ?? []).forEach(move); c.props?.forEach(move); (c.map ?? []).forEach(([x, y]) => { move(x); move(y); }); };
    for (const [id, b] of this.outerEnvs.entries()) { void id; const h = this.h(st, b); (h.list ?? []).forEach((v) => { if (v instanceof Ref && this.base.has(v.id) && st.heap.has(v.id) && check(v)) move(v); }); }
  }
  /** 一份状态里的对象并进底层 */
  settle(st: State, env = 0, slot = -1): void {
    for (const [id, h] of st.heap) {
      const b = h.cls === 'env' && h.kind === 'outer' ? this.base.get(id) : undefined;
      // 外层变量表：只留要算的那一个，顺手改了的循环变量不算
      if (b) { if (id === env && slot >= 0 && slot in h.list!) b.list![slot] = h.list![slot]; continue; }
      h.owner = 0; this.base.set(id, h);
    }
    st.own().heap.clear();
  }

  // ---- 执行 ----
  frame(code: Code, env: number, self: V, args: V, callee: V = undefined): Frame { return { code, ip: 0, env, st: [], self, args, callee, tries: [], made: undefined, give: null }; }

  call(st: State, fn: V, self: V, args: V[], n: t.Node | null): Got {
    if (fn instanceof Res) return this.resCall(st, fn, self, args, n);
    // 程序自己调用了不是函数的东西：照原样留着，执行到那里自然会抛
    if (!(fn instanceof Ref) && this.stopThrows) return this.emit(st, 'call', [fn, this.toRes(st, self), ...args.map((x) => this.item(st, x))], undefined, n);
    if (!(fn instanceof Ref)) return this.fail(st, 'TypeError', (fn === null || fn === undefined ? String(fn) : typeof fn) + ' is not a function');
    const h = this.h(st, fn);
    // 正在试它是不是「沿原型找成员」：又调用自己的那次留着看
    if (this.trying && h.cls === 'fn' && args[0] instanceof Res && this.trying === h.code!.id + ':' + h.env) return this.res('again', [fn, ...args]);
    // 又进了一个解释器：当成一次整体的调用，不往里走
    if (h.cls === 'fn' && this.again && h.code!.node === this.again) { this.index = { k: 'loop', code: h.code!, ip: -1 }; return undefined; }
    if (h.cls === 'fn' && this.opaque?.has(h.code!.node)) return this.emit(st, 'vmcall', [self, ...args], h.code!.name, n);
    // 辅助函数带着算不出来的参数调用自己（沿作用域链一层层找）：不展开
    if (this.sym && h.cls === 'fn' && args.some((x) => x instanceof Res) && st.frames.some((x) => x !== st.frames[0] && (x.code === h.code || !!x.gone?.includes(h.code!)))) return this.emit(st, 'vmcall', [self, ...args], h.code!.name, n);
    // 找成员在原型的哪一层，问的是程序的对象：不展开，写成 ownerOf(o, k)
    if (h.cls === 'fn' && !this.sym && !this.oracle && args.length === 2 && args[0] instanceof Res && !(args[1] instanceof Ref)) { const w = this.finder(st, fn, h); if (w) return args[1] === w.stop && w.stop !== null ? null : this.emit(st, 'ownerof', args, w, n); }
    if (h.cls === 'fn' && !this.sym && !this.onEnter) { const p = this.proxyOf(h.code!); if (p) { const v = p.op === 'call' ? this.call(st, args[p.i], undefined, p.rest!.map((j) => args[j]), p.n) : this.bin(st, p.op, args[p.i], args[p.j], p.n); return v; } }
    if (h.cls === 'fn') {
      const f = st.top;
      // 混淆器的取字符串函数：参数一样、读的表没变，结果就一样
      const code = h.code!, key = !this.sym && !this.onEnter && (self === undefined || self === null) && args.length && args.length <= 3 && args.every((x) => typeof x === 'number' || typeof x === 'string') && this.base.has(h.env) && (this.memoBad.get(code) ?? 0) < 3 ? args.map((x) => (typeof x === 'number' ? 'n' + x : (x as string).length <= 64 ? 's' + x : 'l' + this.longId(x as string))).join('|') : null;
      if (key !== null) { const was = this.memo.get(code)?.get(key); if (was && this.fresh(st, was)) return was.v; }
      const a = this.array(st, args);
      this.w(st, a).isArgs = true;
      this.enter(st, fn, h, self, a);
      if (key !== null && !this.memoing && st.frames.length > 1) { this.memoing = { code, key, out: st.out, frame: st.top, st }; this.memoFloor = this.ids - 2; this.memoDirty = false; this.memoVars = []; this.memoObjs = new Map(); }
      // 紧接着就返回的调用：原来那一层用不着了（递归分发的写法不会越叠越高）
      const k = st.frames.length - 2;
      if (k > 0 && f.tries.length === 0 && f.code.ins[f.ip]?.o === 'ret' && f.made === undefined && !f.give) { st.frames.splice(k, 1); if (this.sym) st.top.gone = [...(f.gone ?? []), f.code]; }
      return PUSHED;
    }
    if (h.cls === 'nat') return this.callNative(st, h, self, args, n, false);
    if (h.cls === 'bound') { const b = h.bound!; return this.call(st, b.fn, b.self, [...b.args, ...args], n); }
    return this.fail(st, 'TypeError', 'not a function');
  }
  /** 取字符串函数的结果：代码 → 参数 → 值，和算它时读过的变量、对象（都没变才能直接用） */
  private readonly memo = new Map<Code, Map<string, Memo>>();
  private readonly memoBad = new Map<Code, number>();
  private readonly memoLast = new Map<Code, Memo>();
  /** 长字符串（整份字节码）的编号 */
  private readonly longs = new Map<string, number>();
  private longId(s: string): number { let n = this.longs.get(s); if (n === undefined) this.longs.set(s, n = this.longs.size + 1); return n; }
  private memoing: { code: Code; key: string; out: Out | null; frame: Frame; st: State } | null = null;
  private memoFloor = 0;
  private memoDirty = false;
  private memoVars: Memo['vars'] = [];
  private memoObjs = new Map<number, H>();
  private sawObject(id: number, h: H): void { const b = this.base.get(id); if (b && (h === b || !h.touched)) this.memoObjs.set(id, b); else this.memoDirty = true; }
  private fresh(st: State, m: Memo): boolean {
    for (const [e, slot, v] of m.vars) { const x = (st.heap.get(e) ?? this.base.get(e))?.list?.[slot]; if (x !== v && !(x instanceof Ref && v instanceof Ref && x.id === v.id)) return false; }
    for (const [id, h] of m.objs) if (this.base.get(id) !== h || st.heap.get(id)?.touched) return false;
    return true;
  }
  private remember(st: State, v: V): void {
    const q = this.memoing!;
    this.forget();
    // 这一次读了正在改的东西（字符串数组还在打乱）：只是这次不记
    if (this.memoDirty) return;
    if (st.out !== q.out || !isPrim(v)) { this.memoBad.set(q.code, (this.memoBad.get(q.code) ?? 0) + 1); return; }
    let m = this.memo.get(q.code);
    if (!m) this.memo.set(q.code, m = new Map());
    if (m.size >= 200_000) return;
    // 读过的多半和上一次一样：用同一份，几万条也不占多少内存
    const last = this.memoLast.get(q.code), n: Memo = { v, vars: this.memoVars, objs: [...this.memoObjs] };
    if (last && last.vars.length === n.vars.length && last.vars.every((x, i) => x.every((y, j) => y === n.vars[i][j]))) n.vars = last.vars;
    if (last && last.objs.length === n.objs.length && last.objs.every((x, i) => x[0] === n.objs[i][0] && x[1] === n.objs[i][1])) n.objs = last.objs;
    this.memoLast.set(q.code, n);
    m.set(q.key, n);
  }
  private forget(): void { this.memoing = null; this.memoFloor = 0; }
  private readonly proxies = new Map<Code, { op: string; i: number; j: number; rest: number[] | null; n: t.Node } | null>();
  /** 混淆器的代理函数：function (a, b) { return a === b; }、function (f, x) { return f(x); }。不用进去，一步算完 */
  private proxyOf(c: Code): { op: string; i: number; j: number; rest: number[] | null; n: t.Node } | null {
    const was = this.proxies.get(c);
    if (was !== undefined) return was;
    let r: { op: string; i: number; j: number; rest: number[] | null; n: t.Node } | null = null;
    const f = c.node as t.Function, s = t.isFunction(f) && t.isBlockStatement(f.body) && f.body.body.length === 1 && !f.body.directives.length ? f.body.body[0] : null, e = s && t.isReturnStatement(s) ? s.argument : t.isArrowFunctionExpression(f) && t.isExpression(f.body) ? f.body : null;
    if (e && f.params.every((p) => t.isIdentifier(p))) {
      const at = (n: t.Node): number => (t.isIdentifier(n) ? f.params.findIndex((p) => (p as t.Identifier).name === n.name) : -1);
      if (t.isBinaryExpression(e) && at(e.left) >= 0 && at(e.right) >= 0) r = { op: e.operator, i: at(e.left), j: at(e.right), rest: null, n: e };
      else if (t.isCallExpression(e) && at(e.callee) >= 0 && e.arguments.every((x) => at(x) >= 0)) r = { op: 'call', i: at(e.callee), j: -1, rest: e.arguments.map(at), n: e };
    }
    this.proxies.set(c, r);
    return r;
  }
  /** 函数（带着哪一层变量）→ 是不是「沿原型找有这个成员的那一层」；trying：正在试哪一个 */
  private readonly finders = new Map<string, Finder | null>();
  private trying = '';
  /**
   * function f(o, k) { if (!o || k == "__proto__") return null; if (o.hasOwnProperty(k)) return o; return f(Object.getPrototypeOf(o), k); }
   * 不看写法，拿两个不知道的参数执行一遍：空的、名字是 stop 的给 null，自己有的给自己，别的一定是拿原型再问一次。
   * 多一条路、结果对不上、顺手做了别的事（记个数、写个变量）都不算
   */
  private finder(st: State, fn: Ref, h: H): Finder | null {
    const code = h.code!, key = code.id + ':' + h.env, known = this.finders.get(key);
    if (known !== undefined) return known;
    if (code.params !== 2 || code.ins.length > 120 || this.trying || this.memoing || !callsItself(code)) return null;
    const o = this.res('probe', [], 'o'), k = this.res('probe', [], 'k'), was = { onEffect: this.onEffect, trail: this.trail, place: this.place }, out: Path[] = [];
    this.onEffect = null; this.trail = null; this.trying = key;
    const walk = (s: State, conds: [Res, boolean][]): boolean => {
      const x = this.run(s);
      if (x.k === 'ret') return out.push({ conds, v: x.v, ops: s.ops() }) <= 4 && ![...s.heap].some(([id, q]) => (st.heap.has(id) ? st.heap.get(id) !== q : this.base.has(id) && q.touched));
      if (x.k !== 'fork' || conds.length > 3) return false;
      let c = x.cond, flip = false;
      while (c.op === 'un' && c.x === '!' && c.a[0] instanceof Res) { c = c.a[0]; flip = !flip; }
      return [true, false].every((yes) => { const b = s.clone(); this.assume(b, x.cond, yes); b.top.ip = yes ? x.yes : x.no; return walk(b, [...conds, [c, yes !== flip]]); });
    };
    let got: Finder | null = null;
    try {
      const s = st.clone(), a = this.array(s, [o, k]);
      s.frames = []; s.out = null;
      this.w(s, a).isArgs = true;
      this.enter(s, fn, h, undefined, a);
      if (walk(s, [])) got = finderOf(out, o, k, fn);
    } catch (e) { if (!(e instanceof Fail)) throw e; } finally { Object.assign(this, was); this.trying = ''; this.index = null; this.thrown = null; }
    this.finders.set(key, got);
    return got;
  }
  private enter(st: State, fn: V, h: H, self: V, args: V): void {
    const code = h.code!;
    if (st.frames.length > 400) throw new Fail('函数套得太深', code.node as any);
    const e = new H('env');
    e.list = []; e.layout = code.layout; e.up = h.env;
    let me = code.arrow ? h.self : self;
    if (!code.arrow && !code.strict && (me === undefined || me === null)) me = this.globalRef;
    st.frames.push(this.frame(code, this.alloc(st, e).id, me, args, fn));
    this.onEnter?.(code);
    if (this.entries?.has(code.node)) this.index = { k: 'loop', code, ip: -1 };
  }
  private resCall(st: State, fn: Res, self: V, args: V[], n: t.Node | null): V {
    return this.emit(st, 'call', [fn, this.receiver(st, self), ...args.map((x) => this.item(st, x))], undefined, n);
  }
  /** 有的虚拟机把作用域对象当 this 传给普通函数：源码里就是 f(x)，没有 this */
  private receiver(st: State, self: V): Prim | Res { if (self instanceof Ref && this.h(st, self).vars && !this.h(st, self).boxOf) { this.scopeAsThis = true; return undefined; } return this.toRes(st, self); }
  scopeAsThis = false;
  construct(st: State, fn: V, args: V[], n: t.Node | null): Got {
    if (fn instanceof Res) return this.emit(st, 'new', [fn, ...args.map((x) => this.item(st, x))], undefined, n);
    if (!(fn instanceof Ref) && this.stopThrows) return this.emit(st, 'new', [fn, ...args.map((x) => this.item(st, x))], undefined, n);
    if (!(fn instanceof Ref)) return this.fail(st, 'TypeError', 'not a constructor');
    const h = this.h(st, fn);
    if (h.cls === 'bound') return this.construct(st, h.bound!.fn, [...h.bound!.args, ...args], n);
    if (h.cls === 'nat') return this.callNative(st, h, undefined, args, n, true);
    if (h.cls !== 'fn' || h.code!.arrow) return this.fail(st, 'TypeError', 'not a constructor');
    const o = new H('obj');
    o.props = new Map();
    const p = this.protoOf(st, fn);
    if (p instanceof Ref) o.proto = p;
    const me = this.alloc(st, o), a = this.array(st, args);
    this.w(st, a).isArgs = true;
    this.enter(st, fn, h, me, a);
    st.top.made = me;
    return PUSHED;
  }
  /** 函数的 prototype：用到时才造 */
  protoOf(st: State, fn: Ref): V {
    const h = this.h(st, fn);
    const old = h.props?.get('prototype');
    if (old !== undefined) return old;
    const p = new H('obj');
    p.props = new Map([['constructor', fn as V]]); p.hidden = new Set(['constructor']);
    const r = this.alloc(st, p);
    (this.w(st, fn).props ??= new Map()).set('prototype', r);
    return r;
  }
  /** 解释器自己抛出的错误 */
  fail(st: State, name: string, message: string): typeof PUSHED {
    const h = new H('obj');
    h.kind = name; h.props = new Map([['message', message as V], ['name', name as V]]); h.hidden = new Set(['name']);
    this.raise(st, this.alloc(st, h));
    return PUSHED;
  }
  /** 抛出 v：退到最近的 try；没有的话 thrown 里留着，run 会停下 */
  raise(st: State, v: V): void {
    // 抛出去的没有结果可记
    this.forget();
    while (st.frames.length) {
      const f = st.top, h = f.tries.pop();
      if (h) { f.st.length = h.sp; f.st.push(v); f.env = h.env; f.ip = h.ip; return; }
      st.frames.pop();
    }
    this.thrown = { v };
  }
  private thrown: { v: V } | null = null;

  /** 一定是对象：新造出来的、不是严格模式的函数里的 this、一直只放着对象的变量 */
  solid(v: V): boolean { return v instanceof Ref || (v instanceof Res && (MADE.has(v.op) || (v.op === 'this' && v.x === 'object') || (v.op === 'getv' && (v.x.solid === true || (!!v.x.of && this.solid(v.x.of)))))); }
  /** 这个值还留在哪几处：各层的栈上、变量里、对象里、后面的运算里 */
  holders(st: State, v: Res): number {
    let n = 0;
    const see = (x: unknown): void => { if (x === v) n++; };
    for (const f of st.frames) f.st.forEach(see);
    for (const h of st.heap.values()) { h.list?.forEach(see); h.props?.forEach(see); h.map?.forEach((p) => p.forEach(see)); }
    for (let o = st.out; o && o.r !== v; o = o.prev) o.r.a.forEach(see);
    return n;
  }
  /** 条件是真是假；不知道的返回 null */
  known(st: State, c: V): boolean | null {
    if (!(c instanceof Res)) return c instanceof Ref ? true : !!c;
    const f = st.facts.get(c.id);
    if (f !== undefined) return f;
    if (c.op === 'un' && c.x === '!') { const k = this.known(st, c.a[0]); return k === null ? null : !k; }
    if (this.sym) { const q = this.value(st, c); if (q) return !!q.v; }
    // 不是严格模式的函数里，this 一定是对象
    if (this.solid(c)) return true;
    const d = st.doms.get(c.id);
    if (d) { if (d.is) return !!d.is.v; if (d.lo > 0 || d.hi < 0) return true; }
    if (c.op === 'bin') {
      const [x, y] = c.a;
      const [e, k, op] = x instanceof Res && isPrim(y) ? [x, y, c.x] : y instanceof Res && isPrim(x) ? [y, x, FLIP[c.x] ?? ''] : [null, null, ''];
      if (e && op) {
        const old = st.cmps.get(e.id + op + typeof k + String(k));
        if (old !== undefined) return old;
        const de = st.doms.get(e.id);
        if (de) {
          if (de.is) return cmp(op, de.is.v, k as Prim);
          if (typeof k === 'number') {
            if (op === '<') { if (de.hi < k) return true; if (de.lo >= k) return false; }
            if (op === '<=') { if (de.hi <= k) return true; if (de.lo > k) return false; }
            if (op === '>') { if (de.lo > k) return true; if (de.hi <= k) return false; }
            if (op === '>=') { if (de.lo >= k) return true; if (de.hi < k) return false; }
            if (op === '===' || op === '==') { if (k < de.lo || k > de.hi || de.not?.has(k)) return false; if (de.lo === de.hi && de.lo === k) return true; }
            if (op === '!==' || op === '!=') { if (k < de.lo || k > de.hi || de.not?.has(k)) return true; if (de.lo === de.hi && de.lo === k) return false; }
          }
        }
      }
    }
    return null;
  }
  /** 取值已经定下来的（选中的操作码、挑好的操作数）代进去，算得出就给结果。表达式会互相共用，每个只算一次 */
  value(st: State, v: V): { v: Prim } | null {
    if (isPrim(v)) return { v };
    if (!(v instanceof Res)) return null;
    const memo = new Map<number, { v: Prim } | null>();
    let left = 3000;
    const go = (x: V, depth: number): { v: Prim } | null => {
      if (isPrim(x)) return { v: x };
      if (!(x instanceof Res) || depth > 200 || --left < 0) return null;
      const d = st.doms.get(x.id);
      if (d?.is) return d.is;
      const old = memo.get(x.id);
      if (old !== undefined) return old;
      let r: { v: Prim } | null = null;
      if (x.op === 'bin' && x.x !== 'instanceof') { const a = go(x.a[0], depth + 1), b = a && go(x.a[1], depth + 1); if (b) r = { v: calc(x.x, a!.v, b.v) }; } else if (x.op === 'lin' || x.op === 'num' || x.op === 'un') { const a = go(x.a[0], depth + 1); if (a) r = { v: x.op === 'lin' ? (a.v as any) + x.x : x.op === 'num' ? Number(a.v) : (this.un(st, x.x, a.v, null) as Prim) }; } else if (x.op === 'call' && x.a[0] instanceof Res && x.a[0].op === 'builtin' && PURE_CALLS.has(x.a[0].x)) { const f = PURE[x.a[0].x] as ((s: any, a: any[]) => any) | undefined, a = f ? x.a.slice(2).map((y) => go(y, depth + 1)) : []; if (f && a.every((y) => y)) { try { r = { v: f(undefined, a.map((y) => y!.v)) }; } catch { r = null; } } }
      memo.set(x.id, r);
      return r;
    };
    return go(v, 0);
  }
  /** 字节码里的一个数（vm-find.ts 认出字节码以后给） */
  isWord: ((r: Res) => boolean) | null = null;
  /** 指令指针：和字节码里的数混着算的（按位置异或、相对跳转）不算夹着别的东西 */
  pcCell: Res | null = null;
  /** 只由字节码里的数算出来的：用到了哪几个；夹着别的东西给 null */
  words(v: V): Set<Res> | null {
    const out = new Set<Res>(), seen = new Set<number>();
    const go = (x: V): boolean => {
      if (isPrim(x)) return true;
      if (!(x instanceof Res)) return false;
      if (seen.has(x.id)) return true;
      seen.add(x.id);
      if (this.isWord?.(x)) { out.add(x); return true; }
      if (x === this.pcCell || (x.op === 'lin' && x.a[0] === this.pcCell)) return true;
      if (x.op === 'bin' || x.op === 'un' || x.op === 'num' || x.op === 'lin') return x.a.every(go);
      if (x.op === 'call' && x.a[0] instanceof Res && x.a[0].op === 'builtin' && PURE_CALLS.has(x.a[0].x)) return x.a.slice(2).every(go);
      return false;
    };
    return go(v) ? out : null;
  }
  /** 操作数和位置异或过的那几段（n ^ (pc + 1) % 251）：一边是字节码里的数，另一边只由指针算出来。真正的数是异或以后的 */
  masked(v: V): Res[] {
    const out: Res[] = [], seen = new Set<number>();
    const place = (x: V, depth = 0): boolean => x instanceof Res && depth < 20 && (x === this.pcCell || (!this.isWord?.(x) && x.a.some((y) => place(y, depth + 1))));
    const go = (x: V): void => {
      if (!(x instanceof Res) || seen.has(x.id)) return;
      seen.add(x.id);
      if (x.op === 'bin' && x.x === '^' && !this.isWord?.(x) && x.a.some((y, i) => place(y) && !this.words(y)?.size && !place(x.a[1 - i]) && this.words(x.a[1 - i])?.size)) out.push(x); else x.a.forEach(go);
    };
    if (this.pcCell) go(v);
    return out;
  }
  /** 一格里装着好几样东西的（操作码和操作数打包在一起）：取出操作数的那几段，(w >>> 6) & 63。只看一位的（c & 128）不是 */
  private fields(v: V): Res[] {
    const out: Res[] = [], seen = new Set<number>();
    const mask = (x: V): V => (x instanceof Res && x.op === 'bin' && x.x === '&' && typeof x.a[1] === 'number' ? x.a[0] : x);
    const field = (x: V): boolean => { const y = mask(x), w = y instanceof Res && y.op === 'bin' && ['>>>', '>>'].includes(y.x) && typeof y.a[1] === 'number' && y.a[1] > 0 ? mask(y.a[0]) : null; return w instanceof Res && !!this.isWord?.(w); };
    const go = (x: V): void => { if (!(x instanceof Res) || seen.has(x.id) || this.isWord?.(x)) return; seen.add(x.id); if (field(x)) out.push(x); else x.a.forEach(go); };
    go(v);
    return out;
  }
  /** 操作数定了才走得下去（循环几次、切几个）：挑一个样本数代进去，记着是挑的（Dom.pin） */
  pin(st: State, v: V, n = 2): { v: Prim } | null {
    const was = this.value(st, v);
    if (was) return was;
    const ws = this.words(v);
    if (!ws || !ws.size) return null;
    // 指针是多少不知道，和它异或过的也就算不出来；打包在一格里的，整格是 2 的话操作数不是 2：样本数给解出来的那一段
    const part = [...this.masked(v), ...this.fields(v)];
    if (part.length) {
      st.own();
      for (const r of part) if (!st.doms.get(r.id)?.is) st.doms.set(r.id, { lo: n, hi: n, not: null, is: { v: n }, pin: r });
      const got = this.value(st, v);
      if (got) return got;
    }
    if (ws.size > 1) {
      // 几格拼成一个数（16 位、几个十六进制字符）：一格取样本、别的取 0，拼出来正好是样本的那种。外面可能还套着减一、比大小，从外往里找
      const free = [...ws].filter((w) => !st.doms.get(w.id)?.is), one = (whole: Res, k: number): Dom => ({ lo: k, hi: k, not: null, is: { v: k }, pin: whole });
      for (let x: Res | undefined = v as Res; x; x = x.a.find((y): y is Res => y instanceof Res && this.words(y)?.size === ws.size)) for (const low of free) {
        const b = new Map(st.doms);
        for (const w of free) b.set(w.id, one(x, w === low ? n : 0));
        const was2 = st.own().doms; st.doms = b;
        if (this.value(st, x)?.v === n) return this.value(st, v);
        st.doms = was2;
      }
    }
    st.own();
    for (const w of ws) { const d = st.doms.get(w.id); if (d?.is) continue; const k = d ? Math.max(Math.min(n, d.hi), d.lo) : n; if (!Number.isFinite(k)) return null; st.doms.set(w.id, { lo: k, hi: k, not: null, is: { v: k }, pin: w }); }
    return this.value(st, v);
  }
  /** 记下：条件 c 是 yes */
  assume(st: State, c: Res, yes: boolean): void {
    st.own().facts.set(c.id, yes);
    if (c.op === 'un' && c.x === '!' && c.a[0] instanceof Res) { this.assume(st, c.a[0], !yes); return; }
    if (c.op !== 'bin') return;
    const [x, y] = c.a;
    const [e, k, op] = x instanceof Res && isPrim(y) ? [x, y as Prim, c.x as string] : y instanceof Res && isPrim(x) ? [y, x as Prim, FLIP[c.x] ?? ''] : [null, null, ''];
    if (!e || !op) return;
    st.cmps.set(e.id + op + typeof k + String(k), yes);
    if (NEG_EQ[op]) st.cmps.set(e.id + NEG_EQ[op] + typeof k + String(k), !yes);
    if (!this.ints(e)) { if (yes && op === '===') st.doms.set(e.id, { lo: -Infinity, hi: Infinity, not: null, is: { v: k } }); return; }
    const old = st.doms.get(e.id);
    const d: Dom = old ? { ...old, not: old.not ? new Set(old.not) : null } : { lo: -Infinity, hi: Infinity, not: null, is: null };
    const o = yes ? op : NEG[op];
    if (!o) return;
    if (o === '===' || (o === '==' && typeof k === 'number')) { d.is = { v: k }; if (typeof k === 'number') { d.lo = d.hi = k; } } else if (typeof k === 'number') {
      if (o === '<') d.hi = Math.min(d.hi, Math.ceil(k) - 1); else if (o === '<=') d.hi = Math.min(d.hi, k); else if (o === '>') d.lo = Math.max(d.lo, Math.floor(k) + 1); else if (o === '>=') d.lo = Math.max(d.lo, k);
      else if (o === '!==' || o === '!=') {
        (d.not ??= new Set()).add(k);
        while (d.not.has(d.lo)) d.lo++;
        while (d.not.has(d.hi)) d.hi--;
      }
      if (d.lo === d.hi) d.is = { v: d.lo };
    }
    st.doms.set(e.id, d);
  }
  /** 取值只会是整数的（字节码里的数）：区间端点可以收紧一格 */
  private ints(e: Res): boolean {
    if (!this.sym) return false;
    // 知道了哪些是字节码：程序自己的值（栈上的）什么都可能是，!(x < 1) 不等于 x >= 1
    if (this.isWord && (e.op === 'elem' || e.op === 'part')) return this.isWord(e);
    const old = this.intIds.get(e.id);
    if (old !== undefined) return old;
    const r = e.op === 'elem' || e.op === 'part' || e.op === 'call' || (e.op === 'bin' && (['&', '|', '^', '>>', '>>>', '<<'].includes(e.x) || e.a.every((x) => typeof x === 'number' || (x instanceof Res && this.ints(x)))));
    this.intIds.set(e.id, r);
    return r;
  }
  private readonly intIds = new Map<number, boolean>();

  /** 刚进一个函数：把参数放好（后面是函数体） */
  bind(st: State): void {
    const f = st.top;
    while (f.ip < f.code.body) { const s = this.step(st, f, f.code.ins[f.ip++]); if (s || st.top !== f) throw new Fail('参数的默认值算不出来', f.code.node as any); }
    this.dropArgs(st);
  }
  /** 参数都放进变量以后，不用 arguments 的函数就不再需要参数表 */
  dropArgs(st: State): void { for (const f of st.frames) if (f.args !== undefined && f.ip >= f.code.body && !this.usesArgs(f.code)) f.args = undefined; }
  private readonly argUsers = new Map<Code, boolean>();
  private usesArgs(c: Code): boolean { let r = this.argUsers.get(c); if (r === undefined) this.argUsers.set(c, r = c.ins.some((x, i) => x.o === 'args' || ((x.o === 'rest' || x.o === 'arg') && i >= c.body))); return r; }
  /** 翻字节码时：走到了能停的一处（vm-lift.ts 记下每条指令经过哪几处） */
  trail: ((n: t.Node, st: State) => void) | null = null;
  /** 一直执行到要停的地方 */
  run(st: State): Stop {
    for (;;) {
      if (this.thrown) { const v = this.thrown.v; this.thrown = null; return { k: 'throw', v }; }
      const f = st.frames[st.frames.length - 1];
      const i = f.code.ins[f.ip++];
      if (this.trail !== null && i.s !== null) this.trail(i.s, st);
      if (--this.fuel < 0) throw new Fail('执行的步数太多');
      if ((this.fuel & 1023) === 0) {
        if (Date.now() > this.deadline) throw new Fail('执行的时间太长');
        if (st.heap.size > this.gcAt) this.collect(st);
      }
      const s = this.step(st, f, i);
      // 停在算不出来的条件上：后面的结果是假设出来的
      if (s) { if (s.k !== 'loop') this.forget(); return s; }
    }
  }

  /** 在这一层里走到第 ip 步为止；中途又要停（岔路、返回、抛错）的给 false */
  upTo(st: State, ip: number): boolean {
    const depth = st.frames.length;
    for (;;) {
      if (this.thrown) { this.thrown = null; return false; }
      const f = st.top;
      if (st.frames.length === depth && f.ip === ip) return true;
      if (st.frames.length < depth || --this.fuel < 0) return false;
      if (this.step(st, f, f.code.ins[f.ip++])) { this.forget(); return false; }
    }
  }

  /** 对象多到这个数就回收一次 */
  protected gcAt = 30_000;
  /** 一段长的计算（解压字节码、逐字还原常量表）里造的临时对象：用不到的扔掉 */
  collect(st: State): void {
    const live = new Set<number>(), todo: number[] = [];
    const see = (v: unknown): void => { if (v instanceof Ref) id(v.id); };
    const id = (n: number): void => { if (!n || live.has(n)) return; if (st.heap.has(n)) { live.add(n); todo.push(n); } else { const q = this.base.get(n)?.still; if (q && !past.has(n)) { past.add(n); q.outs.forEach(id); } } };
    const past = new Set<number>();
    for (const f of st.frames) { id(f.env); f.st.forEach(see); see(f.self); see(f.args); see(f.callee); see(f.made); if (f.give) see(f.give.v); for (const x of f.tries) id(x.env); }
    // 改过的底层对象：一直留着
    for (const n of st.heap.keys()) if (this.base.has(n) || n < 0) id(n);
    while (todo.length) {
      const h = st.heap.get(todo.pop()!)!;
      if (h.list) for (const v of h.list) see(v);
      if (h.props) for (const v of h.props.values()) see(v);
      if (h.acc) for (const a of h.acc.values()) { see(a.get); see(a.set); }
      if (h.map) for (const [x, y] of h.map) { see(x); see(y); }
      if (h.bound) { see(h.bound.fn); see(h.bound.self); h.bound.args.forEach(see); }
      if (h.from) see(h.from[0]);
      see(h.proto); see(h.self); see(h.len); id(h.env); id(h.up);
    }
    const heap = new Map<number, H>();
    for (const n of live) heap.set(n, st.heap.get(n)!);
    st.own().heap = heap;
    this.gcAt = Math.max(30_000, live.size * 2);
  }
  private step(st: State, f: Frame, i: Ins): Stop | null {
    const s = f.st;
    switch (i.o) {
      case 'const': s.push(i.a); return null;
      case 'var': {
        let e = f.env;
        for (let d = i.a as number; d > 0; d--) e = this.h(st, e).up;
        const h = this.h(st, e);
        let v: any = h.list![i.b];
        if (v === undefined && h.kind === 'outer' && !(i.b in h.list!)) v = this.outerVar(st, e, i.b);
        if (this.memoFloor && e <= this.memoFloor) this.memoVars.push([e, i.b, v]);
        s.push(v instanceof Slot ? this.emit(st, 'getv', [], v.v, i.n) : v);
        return null;
      }
      case 'setvar': {
        let e = f.env;
        for (let d = i.a as number; d > 0; d--) e = this.h(st, e).up;
        const h = this.h(st, e);
        let was: any = h.list![i.b];
        // 正在算的就是它的初值（class X 的定义）：直接放进去
        if (was === undefined && h.kind === 'outer' && !this.sym && !(i.b in h.list!) && !this.busy.has(h.layout!.id + ':' + i.b)) was = this.outerVar(st, e, i.b);
        if (was instanceof Slot && !this.filling) { this.emit(st, 'setv', [this.toRes(st, s.pop())], was.v, i.n); return null; }
        this.w(st, e).list![i.b] = s.pop();
        return null;
      }
      case 'glob': s.push(this.globalVar(st, i.a, i.n)); return null;
      case 'setglob': { const v = s.pop(); this.emit(st, 'setglob', [this.toRes(st, v)], i.a, i.n); return null; }
      case 'typeofglob': { const v = this.globalVar(st, i.a, i.n, true); s.push(v instanceof Res && v.op === 'glob' ? this.emit(st, 'typeofglob', [], i.a, i.n, true) : this.un(st, 'typeof', v, i.n)); return null; }
      case 'this': s.push(f.self); return null;
      case 'args': s.push(f.args); return null;
      case 'arg': s.push(f.args instanceof Ref ? this.argAt(st, f.args, i.a) : undefined); return null;
      case 'rest': {
        const h = f.args instanceof Ref ? this.h(st, f.args) : null;
        if (h && h.len !== undefined) { s.push(this.emit(st, 'restargs', [], i.a)); return null; }
        s.push(this.array(st, h ? this.itemsOf(h).slice(i.a) : []));
        return null;
      }
      case 'callee': s.push(f.callee); return null;
      case 'newtarget': s.push(f.made !== undefined ? f.callee : undefined); return null;
      case 'fn': {
        const h = new H('fn');
        h.code = this.unit.codeOf(i.a); h.env = f.env; if (h.code.arrow) h.self = f.self;
        s.push(this.alloc(st, h));
        return null;
      }
      case 'arr0': s.push(this.array(st, [])); return null;
      case 'push1': { const v = s.pop(); this.melt(this.w(st, s[s.length - 1] as Ref)).push(v); return null; }
      case 'spread': {
        const v = s.pop();
        const h = v instanceof Ref ? this.h(st, v) : null;
        const to = this.melt(this.w(st, s[s.length - 1] as Ref));
        if (typeof v === 'string') to.push(...v);
        else if (h && h.cls === 'arr' && h.len === undefined && !h.res) to.push(...this.itemsOf(h));
        else to.push(this.res('spread', [this.toRes(st, v)]));
        return null;
      }
      case 'obj0': s.push(this.object(st)); return null;
      case 'put': { const v = s.pop(); (this.w(st, s[s.length - 1] as Ref).props ??= new Map()).set(i.a, v); return null; }
      case 'putc': {
        const v = s.pop(), k = s.pop();
        // { [a]: b }，a 是程序的值：和 c = {}; c[a] = b 一样
        if (!isPrim(k) && this.sym) { this.set(st, s[s.length - 1], k, v, i.n); return null; }
        if (!isPrim(k)) throw new Fail('对象字面量里算不出来的键', i.n);
        (this.w(st, s[s.length - 1] as Ref).props ??= new Map()).set(String(k), v);
        return null;
      }
      case 'putacc': { const v = s.pop(); const m = (this.w(st, s[s.length - 1] as Ref).acc ??= new Map()); m.set(i.a, { ...m.get(i.a), [i.b]: v }); return null; }
      case 'objspread': {
        const v = s.pop(), o = this.w(st, s[s.length - 1] as Ref);
        if (isPrim(v)) return null;
        const h = v instanceof Ref ? this.h(st, v) : null;
        if (!h || h.res || h.cls !== 'obj') throw new Fail('对象展开的内容不知道', i.n);
        for (const [k, x] of h.props ?? []) if (!h.hidden?.has(k)) (o.props ??= new Map()).set(k, x);
        return null;
      }
      case 'regex': { const h = new H('obj'); h.re = new RegExp(i.a, i.b); s.push(this.alloc(st, h)); return null; }
      case 'get': { const k = s.pop(), o = s.pop(); return this.give(st, this.get(st, o, k, own(i.a, k), i.n)); }
      case 'getm': { const k = s.pop(); const o = s[s.length - 1]; return this.give(st, this.get(st, o, k, own(i.a, k), i.n)); }
      case 'set': { const v = s.pop(), k = s.pop(), o = s.pop(); if (this.set(st, o, k, v, i.n) !== PUSHED) s.push(v); return this.index; }
      case 'delete': {
        const k = s.pop(), o = s.pop();
        if (o instanceof Ref && isPrim(k)) {
          const h = this.h(st, o);
          if (!h.res && (h.cls === 'obj' || h.cls === 'fn' || h.cls === 'arr')) { const w = this.w(st, o), j = idx(k); if (w.cls === 'arr' && j >= 0) { if (j < this.lengthOf(w)) this.melt(w)[j] = undefined; } else { w.props?.delete(String(k)); w.acc?.delete(String(k)); } s.push(true); return null; }
        }
        s.push(this.emit(st, 'delete', [this.toRes(st, o), this.toRes(st, k)], undefined, i.n));
        return null;
      }
      case 'bin': { const y = s.pop(), x = s.pop(); s.push(this.bin(st, i.a, x, y, i.n)); return null; }
      case 'un': s.push(this.un(st, i.a, s.pop(), i.n)); return null;
      case 'num': {
        const v = s.pop();
        if (v instanceof Res) s.push(v.num || (this.sym && (v.op === 'cell' || this.numeric(v))) ? v : this.emit(st, 'num', [v], undefined, i.n, true));
        else if (v instanceof Ref) { const p = this.primOf(st, v); if (!p && !this.sym) s.push(this.emit(st, 'num', [this.toRes(st, v)], undefined, i.n, true)); else s.push(p ? Number(p.v) : NaN); } else s.push(typeof v === 'bigint' ? v : Number(v));
        return null;
      }
      case 'call': { const a = i.a ? s.splice(s.length - i.a, i.a) : []; const fn = s.pop(), self = s.pop(); return this.give(st, this.call(st, fn, self, a, i.n)); }
      case 'callv': { const a = s.pop() as Ref, fn = s.pop(), self = s.pop(); return this.give(st, this.call(st, fn, self, this.itemsOf(this.h(st, a)), i.n)); }
      case 'new': { const a = i.a ? s.splice(s.length - i.a, i.a) : []; return this.give(st, this.construct(st, s.pop(), a, i.n)); }
      case 'newv': { const a = s.pop() as Ref; return this.give(st, this.construct(st, s.pop(), this.itemsOf(this.h(st, a)), i.n)); }
      case 'jmp': f.ip = i.a; return null;
      case 'jf': case 'jt': {
        const c = s.pop(), k = this.known(st, c);
        if (k === null) { const r = c as Res; return i.o === 'jf' ? { k: 'fork', cond: r, yes: f.ip, no: i.a, n: i.n } : { k: 'fork', cond: r, yes: i.a, no: f.ip, n: i.n }; }
        if (k === (i.o === 'jt')) f.ip = i.a;
        return null;
      }
      case 'jn': {
        const v = s[s.length - 1];
        if (!(v instanceof Res)) { if (v === null || v === undefined) f.ip = i.a; return null; }
        const c = this.emit(st, 'bin', [v, null], '==', i.n, true), k = this.known(st, c);
        if (k === null) return { k: 'fork', cond: c, yes: i.a, no: f.ip, n: i.n };
        if (k) f.ip = i.a;
        return null;
      }
      case 'sw': {
        const v = s.pop();
        const m = i.a as Map<Prim, number>;
        if (!(v instanceof Res)) { f.ip = v instanceof Ref ? i.b : m.get(v) ?? i.b; return null; }
        const d = st.doms.get(v.id);
        if (d?.is) { f.ip = m.get(d.is.v) ?? i.b; return null; }
        return { k: 'cases', on: v, to: [...m].map(([k, ip]) => ({ v: k, ip })), other: i.b, n: i.n };
      }
      case 'dup': s.push(s[s.length - 1]); return null;
      case 'pop': s.pop(); return null;
      case 'swap': { const b = s.pop(), a = s.pop(); s.push(b, a); return null; }
      case 'dup2': s.push(s[s.length - 2], s[s.length - 1]); return null;
      case 'rot3': { const c = s.pop(), b = s.pop(), a = s.pop(); s.push(c, a, b); return null; }
      case 'rot4': { const d = s.pop(), c = s.pop(), b = s.pop(), a = s.pop(); s.push(d, a, b, c); return null; }
      case 'ret': {
        let v = s.pop();
        if (this.memoing?.frame === f) this.remember(st, v);
        st.frames.pop();
        if (f.made !== undefined && !(v instanceof Ref) && !(v instanceof Res)) v = f.made;
        if (f.give) v = f.give.v;
        if (!st.frames.length) return { k: 'ret', v };
        st.top.st.push(v);
        return null;
      }
      case 'throw': { const v = s.pop(); if (this.stopThrows && st.frames.some((x) => x.tries.length)) return { k: 'throw', v }; this.raise(st, v); return null; }
      // 复制出来的状态可能共用着这个数组：不在原来的数组上加
      case 'try': f.tries = [...f.tries, { ip: i.a, sp: s.length, env: f.env }]; return null;
      case 'endtry': f.tries.pop(); return null;
      case 'penv': { const e = new H('env'); e.list = []; e.layout = i.a; e.up = f.env; f.env = this.alloc(st, e).id; return null; }
      case 'xenv': f.env = this.h(st, f.env).up; return null;
      case 'cpenv': { const o = this.h(st, f.env); f.env = this.alloc(st, o.copy(st.id)).id; return null; }
      case 'forin': {
        const v = s.pop();
        const it = new H('iter');
        if (v instanceof Res) { it.list = null; it.self = v; } else if (v instanceof Ref) {
          const h = this.h(st, v);
          if (h.vars) throw new Fail('遍历了虚拟机的作用域', i.n);
          if (h.res) { it.self = h.res; } else {
            const ks: V[] = [];
            if (h.cls === 'arr') for (let j = 0; j < this.lengthOf(h); j++) ks.push(String(j));
            const seen = new Set<string>();
            for (let o: H | null = h; o; o = o.proto instanceof Ref ? this.h(st, o.proto) : null) for (const k of o.props?.keys() ?? []) if (!seen.has(k)) { seen.add(k); if (!o.hidden?.has(k)) ks.push(k); }
            it.list = ks;
          }
        } else it.list = typeof v === 'string' ? Array.from({ length: v.length }, (_x, j) => String(j)) : [];
        s.push(this.alloc(st, it));
        return null;
      }
      case 'nextin': case 'nextof': {
        const r = s[s.length - 1] as Ref, h = this.h(st, r);
        if (!h.list && i.o === 'nextin' && h.self instanceof Res) return this.keysLoop(st, f, r, i);
        if (!h.list) throw new Fail(i.o === 'nextin' ? 'for-in 遍历的对象不知道' : 'for-of 遍历的对象不知道', i.n);
        if (h.up >= h.list.length) { s.pop(); f.ip = i.a; return null; }
        const w = this.w(st, r);
        s.push(w.list![w.up++]);
        return null;
      }
      case 'forof': {
        const v = s.pop(), it = new H('iter');
        if (typeof v === 'string') it.list = [...v];
        else if (v instanceof Ref) { const h = this.h(st, v); if (h.cls === 'arr' && !h.res && h.len === undefined) it.list = this.itemsOf(h).slice(); else if (h.map) it.list = h.map.map(([a, b]) => (h.kind === 'Set' ? a : this.array(st, [a, b]))); }
        s.push(this.alloc(st, it));
        return null;
      }
      case 'loop': return { k: 'loop', code: f.code, ip: f.ip - 1 };
      case 'join': return this.joins?.has(i.a) ? { k: 'loop', code: f.code, ip: f.ip - 1 } : null;
      default: throw new Fail('没有实现的小指令 ' + (i as any).o, i.n);
    }
  }
  /**
   * for (k in 不知道的对象) 数组.push(k)：键有几个不知道，把循环体走一遍，只是把键存进一个数组的，
   * 整个循环就是「取出所有的键」。循环体里做了别的，不认
   */
  private keysLoop(st: State, f: Frame, r: Ref, i: Ins): Stop | null {
    const w = this.w(st, r), obj = w.self as Res;
    if (!w.up) {
      w.up = 1; w.map = [[st.out as any, undefined]];
      const key = this.res('inkey', [obj], r.id, i.n);
      w.props = new Map([['key', key as V]]);
      f.st.push(key);
      return null;
    }
    const key = w.props!.get('key');
    if (w.map![0][0] !== (st.out as any)) throw new Fail('for-in 的循环体里做了别的事', i.n);
    let n = 0;
    for (const [id, h] of st.heap) if (h.cls === 'arr' && h.list && h.list[h.list.length - 1] === key) { const a = this.w(st, id); a.list!.pop(); a.list!.push(this.res('spread', [this.emit(st, 'keysin', [obj], undefined, i.n)])); n++; }
    if (n !== 1) throw new Fail('for-in 的循环体里做了别的事', i.n);
    // 循环变量留着最后一个键：循环以后没人用它
    for (const [id, h] of st.heap) if (h.cls === 'env' && h.list!.includes(key as V)) { const l = this.w(st, id).list!; for (let j = 0; j < l.length; j++) if (l[j] === key) l[j] = undefined; }
    f.st.pop();
    f.ip = i.a;
    return null;
  }
  /** 指针、操作数加减出来的，一定是数字 */
  private numeric(v: V): boolean { return typeof v === 'number' || (v instanceof Res && (v.num || v.op === 'cell' || v.op === 'lin' || !!this.isWord?.(v) || (v.op === 'bin' && (v.x === '-' || v.x === '*' || (v.x === '+' && v.a.every((x) => this.numeric(x))))))); }
  /** 把结果压回去；要按下标分叉的交给外面 */
  private index: Stop | null = null;
  private give(st: State, v: Got): Stop | null {
    if (this.index) { const s = this.index; this.index = null; return s; }
    if (v !== PUSHED) st.top.st.push(v);
    return null;
  }
  itemsOf(h: H): V[] {
    if (h.len !== undefined) throw new Fail('数组的长度不知道');
    const n = this.lengthOf(h), out: V[] = new Array(n);
    for (let i = 0; i < n; i++) out[i] = this.at(h, i);
    return out;
  }
  argAt(st: State, args: Ref, i: number): V {
    const h = this.h(st, args);
    if (h.len === undefined) return this.at(h, i);
    // 程序函数的参数：不知道有几个，第 i 个写成 arg i
    const old = h.list![i];
    if (old !== undefined) return old;
    const r = this.res('arg', [], i);
    this.w(st, args).list![i] = r;
    return r;
  }

  // ---- 运算 ----
  bin(st: State, op: string, x: V, y: V, n: t.Node | null): V {
    if (isPrim(x) && isPrim(y)) {
      if ((op === 'in' || op === 'instanceof') && !this.sym) return op === 'in' ? this.emit(st, 'in', [x, y], undefined, n) : this.emit(st, 'bin', [x, y], op, n);
      if (op === 'in' || op === 'instanceof') { this.fail(st, 'TypeError', 'right-hand side is not an object'); return undefined; }
      return calc(op, x, y);
    }
    if (op === 'in') {
      if (y instanceof Ref && isPrim(x)) {
        const h = this.h(st, y);
        if (h.cls === 'glob') { const k = String(x); return GLOBAL_FUNCS.has(k) || NAMESPACES.has(k) || GLOBALS.has(k) ? true : this.emit(st, 'in', [k, this.toRes(st, y)], undefined, n, true); }
        if (!h.res) {
          const k = String(x), j = idx(x);
          for (let o: H | null = h; o; o = o.proto instanceof Ref ? this.h(st, o.proto) : null) { if (o.cls === 'glob') return this.bin(st, 'in', k, this.globalRef, n); if (o.vars && this.varAt(o, k)) return true; if (o.cls === 'arr' && (k === 'length' || (j >= 0 && j < this.lengthOf(o)))) return true; if (o.props?.has(k) || o.acc?.has(k)) return true; if (o.proto instanceof Res) return this.emit(st, 'in', [k, o.proto], undefined, n); }
          return h.proto === null ? false : PROTO_METHODS['Object.prototype'].includes(k);
        }
      }
      return this.emit(st, 'in', [this.toRes(st, x), this.toRes(st, y)], undefined, n);
    }
    if (op === 'instanceof') {
      if (x instanceof Ref && y instanceof Ref) {
        const hy = this.h(st, y), hx = this.h(st, x);
        if (hy.cls === 'nat' && !hx.res) { if (hy.nat === 'Array') return hx.cls === 'arr' && !hx.kind; if (hy.nat === 'Function') return hx.cls === 'fn' || hx.cls === 'nat'; if (hy.nat === 'Object') return true; if (ERRORS.includes(hy.nat)) return hx.kind === hy.nat || (hy.nat === 'Error' && ERRORS.includes(hx.kind)); if (TYPED[hy.nat]) return hx.kind === hy.nat; if (hx.map) return hx.kind === hy.nat; }
        if (hy.cls === 'fn') { const p = this.protoOf(st, y) as Ref; for (let o: V | 'default' = hx.proto; o instanceof Ref; o = this.h(st, o).proto) if (o.id === p.id) return true; return false; }
      }
      if (isPrim(x)) return false;
      return this.emit(st, 'bin', [this.toRes(st, x), this.toRes(st, y)], op, n);
    }
    if (op === '===' || op === '!==' || op === '==' || op === '!=') {
      const eq = op === '===' || op === '==';
      if (x instanceof Ref && y instanceof Ref) { const hx = this.h(st, x), hy = this.h(st, y); if (!hx.res && !hy.res) return (x.id === y.id || (hx.cls === 'nat' && hy.cls === 'nat' && hx.nat === hy.nat && !hx.from && !hy.from)) === eq; }
      // 程序的值和自己比：可能是 NaN（x !== x 就是判断 NaN 的写法），不能当成一定相等。解释器自己的指针、操作数才是
      if (x === y && (!(x instanceof Res) || (this.sym && (x === this.pcCell || x.op === 'lin' || !!this.words(x)?.size)))) return eq;
      const [r, p] = x instanceof Ref ? [x, y] : [y, x];
      // 对象和基本类型：严格比较一定不等；和 null / undefined 也一定不等
      if (r instanceof Ref && isPrim(p) && (op.length === 3 || p === null || p === undefined || typeof p === 'boolean')) return !eq;
      if (!this.sym && r instanceof Ref && p instanceof Res) { const q = this.h(st, r); if (!q.res && !q.name && q.cls !== 'glob' && q.cls !== 'nat') return !eq; }
      // 新造出来的东西不会是空值
      const made = (v: V): boolean => v instanceof Res && this.solid(v);
      if ((x === null || x === undefined) && made(y)) return !eq;
      if ((y === null || y === undefined) && made(x)) return !eq;
    }
    if (this.sym && (op === '+' || op === '-') && typeof y === 'number' && x instanceof Res) { const l = this.linear(x); if (l) return this.shift(st, l.base, op === '+' ? l.off + y : l.off - y); }
    if (this.sym && op === '+' && typeof x === 'number' && y instanceof Res) { const l = this.linear(y); if (l) return this.shift(st, l.base, l.off + x); }
    if (this.sym && op === '-' && x instanceof Res && y instanceof Res) { const a = this.linear(x), b = this.linear(y); if (a && b && a.base === b.base) return a.off - b.off; }
    const r = this.emit(st, 'bin', [this.toRes(st, x), this.toRes(st, y)], op, n, true);
    if (op !== '+' || [x, y].every((v) => typeof v === 'number' || (v instanceof Res && v.num))) r.num = !['==', '===', '!=', '!==', '<', '>', '<=', '>='].includes(op) && (op !== '+' || true);
    return r;
  }
  /** sym：cell + 常数 */
  linear(v: V): { base: Res; off: number } | null {
    if (!(v instanceof Res)) return null;
    if (v.op === 'lin') return { base: v.a[0] as Res, off: v.x };
    if (v.op === 'cell') return { base: v, off: 0 };
    if (!this.sym || (v.op !== 'bin' && v.op !== 'un')) return null;
    let r = this.lins.get(v.id);
    if (r === undefined) { r = this.hiddenLinear(v); this.lins.set(v.id, r); }
    return r;
  }
  private readonly lins = new Map<number, { base: Res; off: number } | null>();
  /** -((-85 * x - -85) / 85) 就是 x - 1：只有一个变量的，代几个数进去看是不是差一个固定的数 */
  private hiddenLinear(v: Res): { base: Res; off: number } | null {
    let base: Res | null = null, bad = false, size = 0;
    const scan = (x: V): void => { if (bad) return; if (isPrim(x)) { if (typeof x !== 'number') bad = true; return; } if (!(x instanceof Res)) { bad = true; return; } const l = x.op === 'lin' ? (x.a[0] as Res) : x.op === 'cell' ? x : null; if (l) { if (base && base !== l) bad = true; base = l; return; } if ((x.op !== 'bin' || !['+', '-', '*', '/'].includes(x.x)) && (x.op !== 'un' || (x.x !== '-' && x.x !== '+'))) { bad = true; return; } if (++size > 12) bad = true; x.a.forEach(scan); };
    scan(v);
    if (bad || !base) return null;
    const at = (x: V, k: number): number => (typeof x === 'number' ? x : x === base ? k : (x as Res).op === 'lin' ? k + (x as Res).x : (x as Res).op === 'un' ? ((x as Res).x === '-' ? -at((x as Res).a[0], k) : at((x as Res).a[0], k)) : (calc((x as Res).x, at((x as Res).a[0], k), at((x as Res).a[1], k)) as number));
    const off = at(v, 0);
    return Number.isInteger(off) && [1, 2, 3, 7, 10, 64, 1000].every((k) => at(v, k) === k + off) ? { base, off } : null;
  }
  shift(st: State, base: Res, off: number): V { if (off === 0) return base; const r = this.emit(st, 'lin', [base], off, null, true); r.num = true; return r; }

  un(st: State, op: string, v: V, n: t.Node | null): V {
    if (isPrim(v)) { switch (op) { case '!': return !v; case '-': return typeof v === 'bigint' ? -v : -(v as any); case '+': return +(v as any); case '~': return ~(v as any); case 'typeof': return typeof v; case 'void': return undefined; default: throw new Fail('一元运算 ' + op, n); } }
    if (op === 'void') return undefined;
    if (v instanceof Ref) {
      const h = this.h(st, v);
      if (op === '!') return false;
      if (op === 'typeof' && !h.res) return h.cls === 'fn' || h.cls === 'bound' || (h.cls === 'nat' && !NAMESPACES.has(h.nat)) ? 'function' : 'object';
    }
    if (op === 'typeof' && v instanceof Res) { if (v.op === 'closure') return 'function'; if (v.op === 'array' || v.op === 'object' || v.op === 'globalThis') return 'object'; if (v.op === 'builtin') return NAMESPACES.has(v.x) ? 'object' : 'function'; }
    if (op === '!' && v instanceof Res) { const k = this.known(st, v); if (k !== null) return !k; }
    const r = this.emit(st, 'un', [this.toRes(st, v)], op, n, true);
    if (op === '-' || op === '+' || op === '~') r.num = true;
    return r;
  }

  // ---- 全局变量 ----
  globalVar(st: State, name: string, n: t.Node | null, quiet = false): V {
    const given = this.opts.global?.(name);
    if (given) return given.v;
    if (GLOBALS.has(name)) return this.globalRef;
    if (name === 'NaN') return NaN;
    if (name === 'Infinity') return Infinity;
    if (name === 'undefined') return undefined;
    if (GLOBAL_FUNCS.has(name) || NAMESPACES.has(name)) return this.native(name);
    if (name === '__entries') return this.native(name);
    return this.emit(st, 'glob', [], name, n, quiet || this.sym);
  }

  // ---- 属性 ----
  get(st: State, o: V, k: V, lit: boolean, n: t.Node | null): Got {
    if (o instanceof Ref) {
      const h = this.h(st, o);
      if (h.res && h.cls !== 'fn') return this.getRes(st, h.res, k, lit, n);
      if (h.boxOf && !lit) this.notBox(h, n);
      if (!isPrim(k)) return this.getUnknown(st, o, h, k, n);
      return this.getOwn(st, o, h, k, n, lit);
    }
    if (o instanceof Res) return this.getRes(st, o, k, lit, n);
    if ((o === null || o === undefined) && this.stopThrows) return this.emit(st, 'get', [o, this.toRes(st, k)], undefined, n);
    if (o === null || o === undefined) return this.fail(st, 'TypeError', `Cannot read properties of ${o} (reading '${isPrim(k) ? String(k) : '?'}')`);
    if (!isPrim(k)) {
      // 写死的字符串按算不出来的下标取
      if (this.sym) return this.emit(st, 'elem', [typeof o === 'string' ? this.textTable(o) : o, this.toRes(st, k)], undefined, n, true);
      return this.emit(st, 'get', [o, this.toRes(st, k)], undefined, n);
    }
    if (typeof o === 'string') { if (k === 'length') return o.length; const j = idx(k); if (j >= 0) return o[j]; }
    const cls = typeof o === 'string' ? 'String.prototype' : typeof o === 'number' ? 'Number.prototype' : typeof o === 'boolean' ? 'Boolean.prototype' : '';
    const name = String(k);
    if (cls && PROTO_METHODS[cls].includes(name)) { const h = new H('nat'); h.nat = cls + '.' + name; h.from = [o, name]; return this.alloc(st, h); }
    if (name === 'constructor') return this.native(cls.split('.')[0]);
    return this.emit(st, 'get', [o, name], undefined, n);
  }
  /** 作用域里叫 key 的变量；数组的作用域按下标用，没见过的下标就是还没赋值的变量 */
  varAt(h: H, key: string, make = false): Var | null {
    const v = h.vars!.get(key);
    if (v) return v;
    if (!make) { (h.vars!.misses ??= new Set()).add(key); return null; }
    // 刚才找过、说没有的，现在有了：前面走的路要重来
    if (h.vars!.misses?.has(key)) { this.grew = true; }
    const n = new Var(++this.varIds, '', true);
    n.by = h.vars!.by; n.table = h.vars; if (h.vars!.boxy) n.box = true;
    h.vars!.set(key, n);
    return n;
  }
  grew = false;
  varIds = 0;
  /** 变量里放进了 v。first：作用域刚造出来时就放着的。以为一直是对象的，后来放了别的：重来 */
  fill(to: Var, v: V, first: boolean): void {
    if (to.solid === false) return;
    const was = to.solid;
    to.solid = (first || was === true) && this.solid(v);
    if (was && !to.solid) throw Object.assign(new Again('不一直是对象'), { by: to.by });
  }
  private getOwn(st: State, o: Ref, h: H, k: Prim, n: t.Node | null, lit = false): Got {
    const name = String(k);
    if (h.vars) {
      const fixed = h.cls === 'arr' ? (idx(k) >= 0 ? h.list?.[idx(k)] : undefined) : h.props?.get(name);
      if (fixed === undefined) { const v = this.varAt(h, name, h.cls === 'arr' && idx(k) >= 0); if (v) return this.emit(st, 'getv', [], v, n); }
    }
    // 脚本里的普通对象：没看到的成员、会改的成员，按名字读
    if (!this.sym && h.name && h.cls === 'obj' && !h.kind && (h.late?.has(name) || h.late?.has('*') || !(h.props?.has(name) || h.acc?.has(name))) && (this.base.get(o.id) === h)) return this.emit(st, 'get', [this.toRes(st, o), name], lit ? 'lit' : undefined, n);
    if (h.argsLike && idx(k) >= 0 && !h.acc?.has(name) && !h.props?.has(name)) return this.res('arg', [], idx(k));
    switch (h.cls) {
      case 'arr': {
        const j = idx(k);
        if (j >= 0) {
          if (h.isArgs && h.len !== undefined) return this.argAt(st, o, j);
          if (h.len !== undefined) break;
          if (h.infra && j >= this.lengthOf(h) && holdsArgs(h)) this.missed.add(j);
          return this.at(h, j);
        }
        if (name === 'length') return h.len !== undefined ? h.len : this.lengthOf(h);
        if (name === 'byteLength' && h.kind) return this.lengthOf(h);
        break;
      }
      case 'nat': {
        const q = h.nat + '.' + name;
        if (q in CONSTS) return CONSTS[q];
        if (STATICS[h.nat]?.includes(name)) return this.native(q);
        if (name === 'prototype' && PROTO_METHODS[h.nat + '.prototype']) return this.native(q);
        if (PROTO_METHODS[h.nat]?.includes(name)) return this.native(q);
        if (name === 'prototype' && GLOBAL_FUNCS.has(h.nat)) return this.emit(st, 'get', [this.toRes(st, o), name], undefined, n, true);
        break;
      }
      case 'glob': {
        // 作用域的原型一路连到 window 的：scope.hasOwnProperty 就是从这里取到的
        if (name === 'hasOwnProperty' && !this.opts.global?.(name)) return this.native('Object.prototype.hasOwnProperty');
        if (this.sym || this.opts.global?.(name) || GLOBALS.has(name) || GLOBAL_FUNCS.has(name) || NAMESPACES.has(name) || ['NaN', 'Infinity', 'undefined'].includes(name) || st.sure.includes(name)) return this.globalVar(st, name, n);
        const r = this.emit(st, 'get', [this.toRes(st, o), name], undefined, n);
        if (r instanceof Res) r.global = true;
        return r;
      }
      case 'map': if (name === 'size') return h.map!.length; break;
      case 'env': case 'iter': case 'ext': throw new Fail('读机器内部的对象', n);
      default:
    }
    let p0: V | 'default' = o;
    for (let x: H | null = h; x;) {
      // 作用域用原型连着外层：外层的变量、最外面的全局变量
      if (x !== h && x.vars) { const v = this.varAt(x, name); if (v) return this.emit(st, 'getv', [], v, n); }
      if (x !== h && x.cls === 'glob') return this.getOwn(st, p0 as Ref, x, name, n);
      const a = x.acc?.get(name);
      if (a) { if (a.get === undefined) return undefined; return this.call(st, a.get, o, [], n); }
      const v = x.props?.get(name);
      if (v !== undefined || x.props?.has(name)) return v;
      if (name === '__proto__') return x.proto === 'default' ? this.defaultProto(x) : x.proto;
      const p: V | 'default' = x.proto;
      if (p instanceof Ref) { x = this.h(st, p); p0 = p; continue; }
      if (p instanceof Res) return this.emit(st, 'get', [p, name], undefined, n);
      if (p === null) return undefined;
      break;
    }
    if (h.cls === 'fn' || h.cls === 'nat' || h.cls === 'bound') {
      if (PROTO_METHODS['Function.prototype'].includes(name)) return this.native('Function.prototype.' + name);
      if (name === 'prototype' && h.cls === 'fn' && !h.code!.arrow) return this.protoOf(st, o);
      if (name === 'name') return h.cls === 'fn' ? h.code!.name : h.nat.split('.').pop();
      if (name === 'length') return h.cls === 'fn' ? h.code!.params : this.emit(st, 'get', [this.toRes(st, o), name], undefined, n);
      if (h.cls === 'nat' && !h.nat.endsWith('.prototype')) return this.emit(st, 'get', [this.toRes(st, o), name], lit ? 'lit' : undefined, n);
    }
    if (h.cls === 'arr' && PROTO_METHODS['Array.prototype'].includes(name)) return this.native('Array.prototype.' + name);
    if (h.cls === 'map') { const q = h.kind + '.prototype'; if (PROTO_METHODS[q]?.includes(name)) return this.native(q + '.' + name); }
    if (h.cls === 'obj' && PROTO_METHODS[h.kind + '.prototype']?.includes(name)) return this.native(h.kind + '.prototype.' + name);
    if (h.re && PROTO_METHODS['RegExp.prototype'].includes(name)) return this.native('RegExp.prototype.' + name);
    if (PROTO_METHODS['Object.prototype'].includes(name)) return this.native('Object.prototype.' + name);
    if (name === 'constructor') return this.native(h.cls === 'arr' ? h.kind || 'Array' : h.cls === 'fn' ? 'Function' : h.cls === 'map' ? h.kind : h.kind && ERRORS.includes(h.kind) ? h.kind : 'Object');
    if (h.cls === 'arr' && name === 'buffer') throw new Fail('读了类型数组的 buffer', n);
    if (h.infra && idx(k) >= 0 && holdsArgs(h)) this.missed.add(idx(k));
    return undefined;
  }
  private defaultProto(h: H): V { if (h.nat === 'Object.prototype') return null; if (h.cls === 'nat' && h.nat.endsWith('.prototype')) return this.native('Object.prototype'); return this.native(h.cls === 'arr' ? 'Array.prototype' : h.cls === 'fn' || h.cls === 'nat' || h.cls === 'bound' ? 'Function.prototype' : 'Object.prototype'); }

  /** 知道内容的对象，下标算不出来 */
  private getUnknown(st: State, o: Ref, h: H, k: V, n: t.Node | null): Got {
    if (k instanceof Ref) { const p = this.primOf(st, k); if (p !== undefined) return this.getOwn(st, o, h, p.v, n); throw new Fail('拿对象当下标', n); }
    const r = k as Res;
    const d = this.sym ? this.value(st, r) : st.doms.get(r.id)?.is;
    if (d) return this.getOwn(st, o, h, d.v, n);
    if (this.sym && h.cls === 'glob') return this.emit(st, 'get', [this.toRes(st, o), r], undefined, n);
    if (this.sym) {
      const keys: (string | number)[] = [];
      let fns = 0;
      if (h.cls === 'arr') { const m = this.lengthOf(h); if (m <= 4096) for (let i = 0; i < m; i++) { const v = this.at(h, i); if (v !== undefined) keys.push(i); if (v instanceof Ref && this.h(st, v).cls === 'fn') fns++; } } else for (const [q, v] of h.props ?? []) { keys.push(idx(q) >= 0 ? Number(q) : q); if (v instanceof Ref && this.h(st, v).cls === 'fn') fns++; }
      if (fns >= 4 && fns * 2 >= keys.length) {
        // 处理函数表：每一格各走一遍
        this.index = { k: 'index', on: r, n, keys, go: (s2, key) => { s2.own().doms.set(r.id, { lo: typeof key === 'number' ? key : -Infinity, hi: typeof key === 'number' ? key : Infinity, not: null, is: { v: key } }); const v = this.getOwn(s2, o, this.h(s2, o), key, n); if (v !== PUSHED) s2.top.st.push(v); } };
        return undefined;
      }
      return this.emit(st, 'elem', [this.sized(st, o, h), r], undefined, n, true);
    }
    // 指令处理函数的表按不知道的下标取：操作码不知道，这里不是执行字节码的入口
    if (this.handlers(o, h)) throw new Fail('按算不出来的值分发', n);
    return this.emit(st, 'get', [this.toRes(st, o), r], undefined, n);
  }
  private readonly fnTables = new Map<number, boolean>();
  private handlers(o: Ref, h: H): boolean {
    if (this.base.get(o.id) !== h || (h.cls !== 'arr' && h.cls !== 'obj')) return false;
    let r = this.fnTables.get(o.id);
    if (r === undefined) { const all = h.cls === 'arr' ? (h.list ?? []).filter((v) => v !== undefined) : [...(h.props?.values() ?? [])], fns = all.filter((v) => v instanceof Ref && this.base.get(v.id)?.cls === 'fn').length; this.fnTables.set(o.id, r = fns >= 4 && fns * 2 >= all.length); }
    return r;
  }
  /** sym：大的常量表不整个写出来，只留名字 */
  private sized(st: State, o: Ref, h: H): Res { return h.cls === 'glob' ? (this.toRes(st, o) as Res) : this.emit(st, 'table', [o], this.lengthOf(h), null, true); }
  /** 写死的长字符串当字节码用：和数组一样当成一张表 */
  textTable(s: string): Res { let r = this.texts.get(s); if (!r) { r = this.res('table', [], s.length); this.texts.set(s, r); } return r; }
  private readonly texts = new Map<string, Res>();
  /** 表的内容 */
  tableText(r: Res): string | null { for (const [s, x] of this.texts) if (x === r) return s; return null; }
  private primOf(st: State, r: Ref): { v: Prim } | undefined {
    const h = this.h(st, r);
    if (h.cls === 'arr' && !h.res && h.len === undefined) { const it = this.itemsOf(h); if (it.every(isPrim)) return { v: it.map((x) => (x === null || x === undefined ? '' : String(x))).join(',') }; }
    return undefined;
  }

  /** 正在翻的字节码位置：记在留下的运算上 */
  place = -1;
  private getRes(st: State, o: Res, k: V, lit: boolean, n: t.Node | null): Got {
    // 源码里写死的 f.call / f.apply / f.bind：当成函数自带的那个（不写进残余）
    if (lit && (k === 'call' || k === 'apply' || k === 'bind')) return this.native('Function.prototype.' + k);
    if (this.sym && o.op === 'cell') return this.extGet(st, o, k, n);
    // 一条指令是一个小数组（对象）：取它的一项，也是字节码里的数
    if (this.sym && isPrim(k) && o.op === 'elem' && this.isWord?.(o)) return this.emit(st, 'part', [o, k], undefined, n, true);
    // 程序函数的 arguments：个数、第几个参数
    if (!this.sym && o.op === 'arguments' && isPrim(k)) { if (k === 'length') return this.res('arglen', []); if (idx(k) >= 0) return this.res('arg', [], idx(k)); }
    if (lit) this.boxed(o, k);
    if (k === 'length' && o.op === 'array' && !o.a.some((x) => x instanceof Res && x.op === 'spread') && this.sym) return o.a.length;
    return this.emit(st, 'get', [o, this.toRes(st, k)], lit ? 'lit' : undefined, n);
  }

  // ---- sym：内容不知道的变量 ----
  /** 变量（路径 path）里的对象：读过、写过的成员都记着 */
  ext(st: State, c: Res, write = false): H {
    const key = EXT - c.id;
    const h = st.heap.get(key);
    if (h) { if (!write || h.owner === st.id) return h; const w = h.copy(st.id); st.own().heap.set(key, w); return w; }
    const e = new H('ext');
    e.owner = st.id; e.self = c; e.props = new Map();
    st.own().heap.set(key, e);
    return e;
  }
  cell(path: string, n: t.Node | null = null, root: any = null): Res {
    const key = 'cell|' + path;
    let r = this.cse.get(key);
    if (!r) { r = this.res('cell', [], path, n); this.cse.set(key, r); (r as any).root = root; }
    return r;
  }
  /** 读过、写过成员的那些变量 */
  exts(st: State): { cell: Res; h: H }[] { const out: { cell: Res; h: H }[] = []; for (const [id, h] of st.heap) if (id <= EXT && h.cls === 'ext') out.push({ cell: h.self as Res, h }); return out; }
  cells(): Res[] { return [...this.cse.values()].filter((r) => r.op === 'cell'); }
  /** 下标写成统一的样子：c.x+3 */
  private slotKey(k: V): string | null {
    if (isPrim(k)) return String(k);
    const l = this.linear(k);
    if (l) return '@' + l.base.id + (l.off < 0 ? '' : '+') + l.off;
    return k instanceof Res ? '#' + k.id : null;
  }
  /** 某个 cell 找不到某个方法时怎么办（this.read()：到类里找） */
  method: ((st: State, c: Res, name: string) => V | null) | null = null;

  private extGet(st: State, o: Res, k: V, n: t.Node | null): Got {
    const h = this.ext(st, o);
    const key = this.slotKey(k);
    if (key === null) throw new Fail('拿对象当下标', n);
    if (h.props!.has(key)) return h.props!.get(key)!;
    if (k === 'length') return h.len === undefined ? this.lenOf(st, o) : h.len;
    if (typeof k === 'string' && idx(k) < 0) {
      const m = this.method?.(st, o, k) ?? null;
      if (m !== null) return m;
      if (PROTO_METHODS['Array.prototype'].includes(k) && k !== 'hasOwnProperty' && k !== 'toString' && k !== 'set') { const f = new H('nat'); f.nat = 'Array.prototype.' + k; f.from = [o, k]; return this.alloc(st, f); }
      if (k === 'charCodeAt' || k === 'codePointAt' || k === 'charAt' || k === 'at' || /^get(?:Ui|I)nt(?:8|16|32)$/.test(k)) { const f = new H('nat'); f.nat = 'code.' + k; f.from = [o, k]; return this.alloc(st, f); }
      const c = this.cell(o.x + '.' + k, n, (o as any).root ?? o);
      return c;
    }
    if (isPrim(k)) return this.cell(o.x + '[' + k + ']', n, (o as any).root ?? o);
    const e = this.emit(st, 'elem', [o, k], undefined, n, true);
    return e;
  }
  private lenOf(st: State, o: Res): V { void st; const c = this.cell(o.x + '.length', null, (o as any).root ?? o); c.num = true; return c; }
  private extSet(st: State, o: Res, k: V, v: V, n: t.Node | null): void {
    const h = this.ext(st, o, true);
    const key = this.slotKey(k);
    if (key === null) throw new Fail('拿对象当下标', n);
    if (k === 'length') { h.len = v; h.nat = 'w'; return; }
    h.props!.set(key, v);
    (h.map ??= []).push([k, v]);
  }
  /** to - from：两个都是「同一个变量 ± 几」，几里有操作数的先挑个样本 */
  private span(st: State, from: V, to: V, n: t.Node | null): number | null {
    const flat = (v: V, sign: number, out: Map<number, { r: Res; k: number }>): number => {
      if (typeof v === 'number') return sign * v;
      if (v instanceof Res && v.op === 'lin') { const e = out.get((v.a[0] as Res).id); if (e) e.k += sign; else out.set((v.a[0] as Res).id, { r: v.a[0] as Res, k: sign }); return sign * v.x; }
      if (v instanceof Res && v.op === 'bin' && (v.x === '+' || v.x === '-')) return flat(v.a[0], sign, out) + flat(v.a[1], v.x === '+' ? sign : -sign, out);
      if (v instanceof Res) { const e = out.get(v.id); if (e) e.k += sign; else out.set(v.id, { r: v, k: sign }); return 0; }
      return NaN;
    };
    const m = new Map<number, { r: Res; k: number }>();
    let c = flat(to, 1, m) + flat(from, -1, m);
    // 高低字节用加号拼的 (hi << 8) + lo：合起来挑一个样本，一格一格地挑就成了 514
    const parts = [...m.values()].filter((x) => x.k === 1 && this.words(x.r)?.size);
    if (parts.length > 1) this.pin(st, parts.slice(1).reduce((a: V, x) => this.bin(st, '+', a, x.r, n), parts[0].r));
    for (const { r, k } of m.values()) { if (!k) continue; const q = this.pin(st, r); if (!q || typeof q.v !== 'number') return null; c += k * q.v; }
    return Number.isInteger(c) ? c : null;
  }
  /** 数组方法用在内容不知道的数组上：长度按「原来的长度 + 几」算 */
  private extCall(st: State, name: string, o: Res, a: V[], n: t.Node | null): V | typeof NO {
    const len = (): V => { const h = this.ext(st, o); return h.len === undefined ? this.lenOf(st, o) : h.len; };
    const grow = (by: number): V => this.bin(st, '+', len(), by, n);
    const put = (i: V, v: V): void => this.extSet(st, o, i, v, n);
    switch (name) {
      case 'push': { for (const v of a) { put(len(), v); this.ext(st, o, true).len = grow(1); } return len(); }
      case 'pop': { const i = grow(-1), v = this.extGet(st, o, i, n) as V; this.ext(st, o, true).len = i; return v; }
      case 'slice': case 'splice': {
        const L = len();
        const abs = (v: V, d: V): V => (v === undefined ? d : typeof v === 'number' && v < 0 ? this.bin(st, '+', L, v, n) : v);
        const from = abs(a[0], 0);
        const to = name === 'slice' ? abs(a[1], L) : a.length < 2 ? L : this.bin(st, '+', from, a[1], n);
        const count = this.span(st, from, to, n);
        if (count === null || count > 64 || count < 0) return NO;
        const items: V[] = [];
        for (let i = 0; i < count; i++) items.push(this.extGet(st, o, this.bin(st, '+', from, i, n), n) as V);
        if (name === 'splice') {
          // 从尾巴上切掉的才算得清；塞进新的也一样
          if (this.span(st, from, L, n) !== count) return NO;
          this.ext(st, o, true).len = from;
          for (const v of a.slice(2)) { put(len(), v); this.ext(st, o, true).len = grow(1); }
        }
        return this.array(st, items);
      }
      default: return NO;
    }
  }

  set(st: State, o: V, k: V, v: V, n: t.Node | null): Got {
    if (o instanceof Res) {
      if (this.sym && o.op === 'cell') { this.extSet(st, o, k, v, n); return undefined; }
      if (writesLit(n)) this.boxed(o, k);
      this.emit(st, 'set', [o, this.toRes(st, k), this.toRes(st, v)], undefined, n);
      return undefined;
    }
    if (!(o instanceof Ref)) { if (this.stopThrows) { this.emit(st, 'set', [o, this.toRes(st, k), this.toRes(st, v)], undefined, n); return undefined; } if (o === null || o === undefined) return this.fail(st, 'TypeError', `Cannot set properties of ${o}`); return undefined; }
    const h = this.h(st, o);
    if (h.res && h.cls !== 'fn') { this.emit(st, 'set', [h.res, this.toRes(st, k), this.toRes(st, v)], undefined, n); return undefined; }
    if (h.boxOf && !writesLit(n)) this.notBox(h, n);
    const kv = this.sym && k instanceof Res ? this.value(st, k) : null;
    if (kv) return this.set(st, o, kv.v, v, n);
    if (!isPrim(k)) {
      if (this.sym) { this.emit(st, 'set', [this.sized(st, o, h), this.toRes(st, k), this.toRes(st, v)], undefined, n); return undefined; }
      this.emit(st, 'set', [this.toRes(st, o), this.toRes(st, k), this.toRes(st, v)], undefined, n);
      return undefined;
    }
    const name = String(k);
    if (h.cls === 'glob') { if (this.sym || st.sure.includes(name)) this.emit(st, 'setglob', [this.toRes(st, v)], name, n); else this.emit(st, 'set', [this.toRes(st, o), name, this.toRes(st, v)], undefined, n); return undefined; }
    if (h.cls === 'nat') { this.emit(st, 'set', [this.toRes(st, o), name, this.toRes(st, v)], undefined, n); return undefined; }
    for (let x: H | null = h; x; x = x.proto instanceof Ref ? this.h(st, x.proto) : null) {
      const a = x.acc?.get(name);
      if (a) { if (a.set === undefined) return undefined; const g = this.call(st, a.set, o, [v], n); if (g === PUSHED && st.frames.length) { st.top.give = { v }; return PUSHED; } return undefined; }
      if (x.props?.has(name)) break;
    }
    if (h.cls === 'fn' && !h.res && !this.sym && !['prototype', 'name', 'length', 'toString', 'constructor'].includes(name)) this.marks.add(name);
    if (this.onStray && st.entered && !h.vars && !h.boxOf && (h.argsLike === 'plain' || ((h.cls === 'obj' || h.cls === 'arr') && !writesLit(n) && (h.captured || (h.infra && v instanceof Res))))) this.onStray(st, o, h);
    const w = this.w(st, o);
    // 程序的变量：机器内部的对象（外层作用域的链接、小盒子）照旧放进去，程序的值写成赋值
    if (w.vars && (w.cls !== 'arr' || idx(k) >= 0)) {
      // 解释器自己放在作用域里的常数（第几层）：再写一遍同样的不算改
      const old = w.cls === 'arr' ? undefined : w.props?.get(name);
      if (old !== undefined && isPrim(old)) { if (Object.is(old, v)) return undefined; (w.vars.varying ??= new Set()).add(name); throw Object.assign(new Again('作用域里的常数后来又改了'), { by: w.vars.by }); }
      const to = this.varAt(w, name, true)!;
      if (v instanceof Ref && this.internal(st, v, to)) { if (!this.h(st, v).vars) { this.w(st, v).boxOf = to; this.boxes = true; } if (w.cls === 'arr') { const l = this.melt(w), j = idx(k); while (l.length < j) l.push(undefined); l[j] = v; } else (w.props ??= new Map()).set(name, v); return undefined; }
      if (w.cls === 'arr') { if (w.list && w.list[idx(k)] !== undefined) w.list[idx(k)] = undefined; } else w.props?.delete(name);
      this.fill(to, v, false);
      this.emit(st, 'setv', [this.toRes(st, v)], to, n);
      return undefined;
    }
    // 程序改自己的对象的原型
    if (!this.sym && name === '__proto__' && (w.cls === 'obj' || w.cls === 'arr')) { if (v === null || v instanceof Ref || v instanceof Res) { if (w.cls === 'arr') throw new Fail('改了数组的原型', n); w.proto = v; } return undefined; }
    if (w.cls === 'arr') {
      const j = idx(k);
      if (j >= 0) {
        const l = this.melt(w);
        if (w.kind) { if (j < l.length) { if (!isPrim(v)) throw new Fail('类型数组里存了算不出来的数', n); l[j] = TYPED[w.kind](Number(v)); } return undefined; }
        if (j > l.length + 1_000_000) throw new Fail('数组的下标太大', n);
        while (l.length < j) l.push(undefined);
        l[j] = v;
        if (j < w.settled) w.settled = j;
        return undefined;
      }
      if (name === 'length') { if (typeof v !== 'number') throw new Fail('数组的长度改成了算不出来的数', n); const l = this.melt(w); w.settled = Math.min(w.settled, v); if (v <= l.length) l.length = v; else while (l.length < v) l.push(undefined); return undefined; }
    }
    (w.props ??= new Map()).set(name, v);
    return undefined;
  }

  // ---- 内置函数 ----
  private callNative(st: State, h: H, self: V, a: V[], n: t.Node | null, isNew: boolean): Got {
    const name = h.nat;
    const r = this.nativeResult(st, h, name, self, a, n, isNew);
    if (r !== NO) return r;
    // 算不出来：留成一次调用
    const fn = this.toRes(st, h.from ? this.alloc(st, h.copy(st.id)) : this.native(name)) as Res;
    const args = a.map((x) => this.item(st, x));
    if (isNew) return this.emit(st, 'new', [fn, ...args], undefined, n);
    // 程序自己的数组：写成 [1, 2].map(f)
    if (!this.sym && self instanceof Ref && name.startsWith('Array.prototype.') && this.h(st, self).cls === 'arr' && !this.h(st, self).isArgs) { const o = this.toRes(st, self); return this.emit(st, 'call', [this.emit(st, 'get', [o, name.slice(16)], 'lit', n), o, ...args], undefined, n); }
    const pure = PURE_CALLS.has(name) && !name.includes('.prototype.');
    return this.emit(st, 'call', [fn, h.from ? (this.sym ? h.from[0] : this.receiver(st, self)) : name.includes('.') && !name.includes('.prototype.') ? this.toRes(st, this.native(name.slice(0, name.lastIndexOf('.')))) : this.receiver(st, self), ...args], undefined, n, pure && this.sym);
  }
  private nativeResult(st: State, h: H, name: string, self: V, a: V[], n: t.Node | null, isNew: boolean): Got | typeof NO {
    const pure = PURE[name];
    if (pure && !isNew) {
      // ''.slice.call('abc', 1)：方法从空字符串上取，用在别的上面
      const s = self !== undefined && self !== null ? self : h.from ? h.from[0] : self;
      if (a.every(isPrim) && (isPrim(s) || !name.includes('.prototype.'))) { try { return pure(s, a as any[]); } catch (e: any) { return this.fail(st, e?.name ?? 'Error', String(e?.message ?? e)); } }
      if (this.sym && typeof s === 'string' && a.length === 1 && a[0] instanceof Res && /\.(?:charCodeAt|codePointAt|charAt|at)$/.test(name)) return this.emit(st, 'elem', [this.textTable(s), a[0]], name.slice(name.lastIndexOf('.') + 1), n, true);
      if (name === 'Math.min' && a.length === 2) { const k = a.findIndex((x) => typeof x === 'number'), q = a[1 - k]; if (k >= 0 && q instanceof Res && q.op === 'arglen') return (a[k] as number) <= 0 ? 0 : a[k]; }
      return NO;
    }
    if (h.from && h.from[0] instanceof Res) {
      const o = h.from[0], m = name.slice(name.lastIndexOf('.') + 1);
      if (name.startsWith('code.')) return this.emit(st, 'elem', [o, this.toRes(st, a[0] === undefined ? 0 : a[0])], m, n, true);
      return this.extCall(st, m, o, a, n);
    }
    const arr = self instanceof Ref ? this.h(st, self) : null;
    const isArr = !!arr && arr.cls === 'arr' && !arr.res;
    switch (name) {
      case 'Function.prototype.call': return this.call(st, self, a[0], a.slice(1), n);
      case 'Function.prototype.apply': {
        const l = a[1];
        if (l === undefined || l === null) return this.call(st, self, a[0], [], n);
        if (l instanceof Ref) { const q = this.h(st, l); if (q.cls === 'arr' && !q.res && q.len === undefined) return this.call(st, self, a[0], this.itemsOf(q), n); if (q.cls === 'obj' && !q.res && typeof q.props?.get('length') === 'number') { const c = q.props.get('length') as number; return this.call(st, self, a[0], Array.from({ length: c }, (_x, i) => q.props!.get(String(i))), n); } }
        return this.call(st, self, a[0], [this.res('spread', [this.toRes(st, l)])], n);
      }
      case 'Function.prototype.bind': { const b = new H('bound'); b.bound = { fn: self, self: a[0], args: a.slice(1) }; return this.alloc(st, b); }
      case 'Reflect.apply': { const l = a[2] instanceof Ref ? this.h(st, a[2]) : null; return this.call(st, a[0], a[1], l && l.cls === 'arr' && !l.res && l.len === undefined ? this.itemsOf(l) : [this.res('spread', [this.toRes(st, a[2])])], n); }
      case 'Reflect.construct': { const l = a[1] instanceof Ref ? this.h(st, a[1]) : null; return this.construct(st, a[0], l && l.cls === 'arr' && !l.res && l.len === undefined ? this.itemsOf(l) : [this.res('spread', [this.toRes(st, a[1])])], n); }
      case 'Reflect.get': return this.get(st, a[0], a[1], false, n);
      case 'Reflect.set': { const g = this.set(st, a[0], a[1], a[2], n); if (g === PUSHED) { if (st.frames.length) st.top.give = { v: true }; return PUSHED; } return true; }
      case 'Reflect.has': return this.bin(st, 'in', a[1], a[0], n);
      // 取全局对象的老写法：Function('return this')()
      case 'Function': return a.length === 1 && typeof a[0] === 'string' && /^\s*return\s+(?:this|globalThis|window|self)\s*;?\s*$/.test(a[0]) ? this.native('__global') : NO;
      case '__global': return this.globalRef;
      case 'String': if (isNew) return NO; if (!a.length) return ''; if (isPrim(a[0])) return String(a[0]); if (a[0] instanceof Ref) { const p = this.primOf(st, a[0]); if (p) return String(p.v); } return NO;
      case 'Number': if (isNew) return NO; if (!a.length) return 0; return isPrim(a[0]) ? Number(a[0]) : NO;
      case 'Boolean': { if (isNew) return NO; const k = this.known(st, a[0]); return k === null ? NO : k; }
      case 'BigInt': return isPrim(a[0]) ? BigInt(a[0] as any) : NO;
      case 'Object': if (a[0] === undefined || a[0] === null) return this.object(st); return a[0] instanceof Ref ? a[0] : NO;
      case 'Array': {
        if (a.length === 1 && typeof a[0] === 'number') return a[0] >= 0 && a[0] <= 1_000_000 && Number.isInteger(a[0]) ? this.array(st, new Array(a[0]).fill(undefined)) : NO;
        if (a.length === 1 && a[0] instanceof Res) return NO;
        return this.array(st, a.slice());
      }
      case 'Array.isArray': { if (isPrim(a[0])) return false; if (a[0] instanceof Ref) { const q = this.h(st, a[0]); if (!q.res) return q.cls === 'arr' && !q.kind && !q.isArgs; } return a[0] instanceof Res && a[0].op === 'array' ? true : NO; }
      case 'Array.from': {
        const q = a[0] instanceof Ref ? this.h(st, a[0]) : null;
        let it: V[] | null = null;
        if (typeof a[0] === 'string') it = [...a[0]];
        else if (q && !q.res) { if (q.cls === 'arr' && q.len === undefined) it = this.itemsOf(q); else if (q.map) it = q.map.map(([x, y]) => (q.kind === 'Set' ? x : this.array(st, [x, y]))); else if (q.cls === 'obj' && typeof q.props?.get('length') === 'number') it = Array.from({ length: q.props.get('length') as number }, (_x, i) => q.props!.get(String(i))); }
        if (!it) return NO;
        const r = this.array(st, it);
        return a[1] === undefined ? r : this.call(st, this.preludeFn('Array.prototype.map'), r, [a[1], a[2]], n);
      }
      case 'Array.of': return this.array(st, a.slice());
      case 'TextDecoder': case 'TextEncoder': { if (!isNew || (a[0] !== undefined && !/^utf-?8$/i.test(String(a[0])))) return NO; const o = new H('obj'); o.kind = name; o.props = new Map(); return this.alloc(st, o); }
      case 'TextDecoder.prototype.decode': {
        const q = a[0] instanceof Ref ? this.h(st, a[0]) : null;
        if (a[0] === undefined) return '';
        if (!q || q.cls !== 'arr' || q.res || q.len !== undefined) return NO;
        const it = this.itemsOf(q);
        return it.every((x) => typeof x === 'number') ? new TextDecoder().decode(Uint8Array.from(it as number[])) : NO;
      }
      case 'TextEncoder.prototype.encode': { if (!isPrim(a[0])) return NO; const r = this.array(st, Array.from(new TextEncoder().encode(a[0] === undefined ? '' : String(a[0])))); this.w(st, r).kind = 'Uint8Array'; return r; }
      case 'Object.create': {
        if (a[0] !== null && !(a[0] instanceof Ref)) return NO;
        if (a[0] instanceof Ref && this.h(st, a[0]).res) return NO;
        const o = new H('obj'); o.props = new Map(); o.proto = a[0] instanceof Ref && this.h(st, a[0]).nat === 'Object.prototype' ? 'default' : a[0];
        return this.alloc(st, o);
      }
      case 'Object.defineProperty': case 'Reflect.defineProperty': {
        if (!(a[0] instanceof Ref) || !(a[2] instanceof Ref) || !isPrim(a[1])) return NO;
        const t0 = this.h(st, a[0]), d = this.h(st, a[2]);
        if ((t0.res && t0.cls !== 'fn') || d.res || t0.cls === 'nat' || t0.cls === 'glob') return NO;
        const w = this.w(st, a[0]), k = String(a[1]);
        const j = w.cls === 'arr' ? idx(a[1]) : -1, has = (q: string): boolean => !!d.props?.has(q);
        // 本来就有的：没写到的照旧（core-js 只写 { writable: false }）
        const had = j >= 0 ? j < this.lengthOf(w) : !!(w.props?.has(k) || w.acc?.has(k)) || (w.cls === 'fn' && k === 'prototype' && !w.code!.arrow);
        if (has('get') || has('set')) { const old = w.acc?.get(k), g = has('get') ? d.props!.get('get') : old?.get, s = has('set') ? d.props!.get('set') : old?.set; w.props?.delete(k); (w.acc ??= new Map()).set(k, { ...(g !== undefined ? { get: g } : {}), ...(s !== undefined ? { set: s } : {}) }); } else if (has('value') || !had) {
          const v = d.props?.get('value');
          if (j >= 0) { const l = this.melt(w); while (l.length < j) l.push(undefined); l[j] = v; } else { w.acc?.delete(k); (w.props ??= new Map()).set(k, v); }
        }
        if (j < 0 && (has('enumerable') || !had)) { if (this.known(st, d.props?.get('enumerable'))) w.hidden?.delete(k); else (w.hidden ??= new Set()).add(k); }
        return a[0];
      }
      case 'Object.getPrototypeOf': case 'Reflect.getPrototypeOf': { if (!(a[0] instanceof Ref)) return NO; const q = this.h(st, a[0]); return q.res || (q.cls === 'glob' && !this.oracle) ? NO : q.proto === 'default' ? this.defaultProto(q) : q.proto; }
      case 'Object.setPrototypeOf': if (a[0] instanceof Ref && !this.h(st, a[0]).res && !(a[1] instanceof Res)) { this.w(st, a[0]).proto = a[1] as V; return a[0]; } return NO;
      case 'Object.freeze': case 'Object.seal': case 'Object.preventExtensions': return a[0] instanceof Ref ? a[0] : NO;
      case 'Object.keys': case 'Object.values': case 'Object.entries': case 'Object.getOwnPropertyNames': case 'Reflect.ownKeys': {
        const q = a[0] instanceof Ref ? this.h(st, a[0]) : null;
        if (!q || q.res || q.vars || (q.cls !== 'obj' && q.cls !== 'arr') || q.len !== undefined || q.acc) return NO;
        const ks: [string, V][] = [];
        if (q.cls === 'arr') this.itemsOf(q).forEach((v, i) => { if (v !== undefined) ks.push([String(i), v]); });
        for (const [k, v] of q.props ?? []) if (!q.hidden?.has(k)) ks.push([k, v]);
        // 像下标的键排在前面
        ks.sort((x, y) => { const i = idx(x[0]), j = idx(y[0]); return i >= 0 && j >= 0 ? i - j : i >= 0 ? -1 : j >= 0 ? 1 : 0; });
        return this.array(st, ks.map(([k, v]) => (name === 'Object.values' ? v : name === 'Object.entries' ? this.array(st, [k, v]) : k)));
      }
      case 'Object.assign': {
        if (!(a[0] instanceof Ref) || this.h(st, a[0]).res || !a.slice(1).every((x) => isPrim(x) || (x instanceof Ref && !this.h(st, x).res && (this.h(st, x).cls === 'obj' || this.h(st, x).cls === 'arr')))) return NO;
        for (const x of a.slice(1)) if (x instanceof Ref) { const q = this.h(st, x); if (q.cls === 'arr') this.itemsOf(q).forEach((v, i) => this.set(st, a[0], i, v, n)); for (const [k, v] of q.props ?? []) if (!q.hidden?.has(k)) this.set(st, a[0], k, v, n); }
        return a[0];
      }
      case 'Object.hasOwn': case 'Object.prototype.hasOwnProperty': case 'Array.prototype.hasOwnProperty': {
        const o = name === 'Object.hasOwn' ? a[0] : self, k = name === 'Object.hasOwn' ? a[1] : a[0];
        if (!(o instanceof Ref) || !isPrim(k)) return NO;
        const q = this.h(st, o);
        if (q.res || q.len !== undefined || (q.cls !== 'obj' && q.cls !== 'arr' && q.cls !== 'fn')) return NO;
        const j = idx(k);
        if (q.vars && this.varAt(q, String(k))) return true;
        return !!(q.props?.has(String(k)) || q.acc?.has(String(k)) || (q.cls === 'arr' && (k === 'length' || (j >= 0 && j < this.lengthOf(q) && this.at(q, j) !== undefined))));
      }
      case 'Object.prototype.toString': {
        if (isPrim(self)) return Object.prototype.toString.call(self);
        if (self instanceof Ref) { const q = this.h(st, self); if (!q.res) return q.isArgs ? '[object Arguments]' : q.cls === 'arr' ? '[object ' + (q.kind || 'Array') + ']' : q.cls === 'fn' || q.cls === 'nat' || q.cls === 'bound' ? '[object Function]' : q.re ? '[object RegExp]' : q.kind && ERRORS.includes(q.kind) ? '[object Error]' : '[object Object]'; }
        return NO;
      }
      case 'Object.prototype.valueOf': return self;
      case 'Function.prototype.toString': return NO;
      case 'Map': case 'WeakMap': case 'Set': case 'WeakSet': {
        const m = new H('map'); m.kind = name; m.map = [];
        if (a[0] !== undefined && a[0] !== null) {
          const q = a[0] instanceof Ref ? this.h(st, a[0]) : null;
          if (!q || q.cls !== 'arr' || q.res || q.len !== undefined) return NO;
          for (const x of this.itemsOf(q)) { if (name.endsWith('Set')) { if (!m.map.some(([y]) => Object.is(y, x) || (y instanceof Ref && x instanceof Ref && y.id === x.id))) m.map.push([x, x]); } else { const p = x instanceof Ref ? this.h(st, x) : null; if (!p || p.cls !== 'arr' || p.res) return NO; m.map.push([this.at(p, 0), this.at(p, 1)]); } }
        }
        return this.alloc(st, m);
      }
      case 'JSON.parse': {
        if (typeof a[0] !== 'string') return NO;
        try { const v = JSON.parse(a[0]); return this.freeze(v); } catch (e: any) { return this.fail(st, 'SyntaxError', String(e?.message ?? e)); }
      }
      case 'JSON.stringify': { if (a.length === 1 && isPrim(a[0])) return JSON.stringify(a[0]); return NO; }
      case 'String.prototype.split': {
        const s = self !== undefined && self !== null ? self : h.from ? h.from[0] : self;
        if (typeof s !== 'string' || !(isPrim(a[0]) || (a[0] instanceof Ref && this.h(st, a[0]).re)) || !isPrim(a[1])) return NO;
        const sep: any = a[0] instanceof Ref ? this.h(st, a[0]).re : a[0];
        return this.array(st, (a[1] === undefined ? s.split(sep) : s.split(sep, a[1] as any)) as V[]);
      }
      case 'String.prototype.replace': case 'String.prototype.replaceAll': {
        const s = self !== undefined && self !== null ? self : h.from ? h.from[0] : self;
        if (typeof s !== 'string' || typeof a[1] !== 'string') return NO;
        const p: any = a[0] instanceof Ref ? this.h(st, a[0]).re : a[0];
        if (!(typeof p === 'string' || p instanceof RegExp)) return NO;
        return name.endsWith('All') ? (s as any).replaceAll(p, a[1]) : s.replace(p, a[1]);
      }
      case 'String.prototype.match': case 'String.prototype.search': {
        const s = self !== undefined && self !== null ? self : h.from ? h.from[0] : self, p = a[0] instanceof Ref ? this.h(st, a[0]).re : null;
        if (typeof s !== 'string' || !p) return NO;
        if (name.endsWith('search')) return s.search(p);
        const m = s.match(p);
        return m ? this.array(st, [...m]) : null as V;
      }
      case 'RegExp.prototype.test': case 'RegExp.prototype.exec': {
        const p = arr?.re;
        if (!p || !isPrim(a[0]) || p.global || p.sticky) return NO;
        if (name.endsWith('test')) return p.test(String(a[0]));
        const m = p.exec(String(a[0]));
        return m ? this.array(st, [...m]) : null as V;
      }
      case '__entries': { const q = this.h(st, a[0] as Ref); return this.array(st, (q.map ?? []).map(([x, y]) => this.array(st, [x, y]))); }
      default:
    }
    if (name.endsWith('.from') || name.endsWith('.of')) {
      const kind = name.slice(0, name.lastIndexOf('.'));
      if (kind in TYPED) {
        // 先变成普通数组（映射函数由机器自己执行），再按类型取整
        const q = name.endsWith('.of') ? null : a[0] instanceof Ref ? this.h(st, a[0]) : null;
        let it: V[] | null = null;
        if (name.endsWith('.of')) it = a.slice(); else if (typeof a[0] === 'string') it = [...a[0]]; else if (q && !q.res && q.cls === 'arr' && q.len === undefined) it = this.itemsOf(q);
        if (!it) return NO;
        const r = this.array(st, it);
        if (name.endsWith('.from') && a[1] !== undefined) return this.call(st, this.preludeFn('__typedFrom')!, r, [a[1], a[2], this.native(kind)], n);
        if (!it.every(isPrim)) return NO;
        const o = this.array(st, it.map((x) => TYPED[kind](Number(x)))); this.w(st, o).kind = kind;
        return o;
      }
    }
    if (name in TYPED) {
      const q = a[0] instanceof Ref ? this.h(st, a[0]) : null;
      let it: number[] | null = null;
      if (typeof a[0] === 'number' && a[0] >= 0 && a[0] <= 4_000_000) it = new Array(a[0]).fill(0);
      else if (!a.length) it = [];
      else if (q && q.cls === 'arr' && !q.res && q.len === undefined && this.itemsOf(q).every(isPrim)) it = this.itemsOf(q).map((x) => TYPED[name](Number(x)));
      if (!it) return NO;
      const o = this.array(st, it); this.w(st, o).kind = name;
      return o;
    }
    if (ERRORS.includes(name)) {
      const e = new H('obj');
      e.kind = name; e.props = new Map([['name', name as V]]); e.hidden = new Set(['name']);
      if (a[0] !== undefined) e.props.set('message', isPrim(a[0]) ? String(a[0]) : a[0]);
      return this.alloc(st, e);
    }
    if (name.startsWith('Array.prototype.')) {
      if (!isArr) return NO;
      const m = name.slice(16);
      const pre = this.preludeFn(name);
      // 回调是程序的函数：照原样留成一次调用，不拆开
      if (pre && !this.sym && a[0] instanceof Res) return NO;
      if (pre) return arr!.len !== undefined ? NO : this.call(st, pre, self, a, n);
      return this.arrayMethod(st, self as Ref, m, a, n);
    }
    if (h.kind in PROTO_METHODS) return NO;
    if (arr && arr.cls === 'map') return this.mapMethod(st, self as Ref, name.slice(name.lastIndexOf('.') + 1), a, n);
    return NO;
  }
  private preludeFn(name: string): Ref | null {
    if (!this.prelude) {
      this.prelude = new Map();
      const ast = parseCode(PRELUDE) as t.File;
      const obj = (ast.program.body[0] as t.ExpressionStatement).expression as t.ObjectExpression;
      for (const p of obj.properties as t.ObjectProperty[]) {
        const fn = p.value as t.FunctionExpression;
        this.unit.adopt(fn, this.unit.ast.program);
        const h = new H('fn');
        h.code = this.unit.codeOf(fn); h.env = 0;
        this.prelude.set((p.key as t.StringLiteral).value, this.newBase(h));
      }
    }
    return this.prelude.get(name) ?? null;
  }
  private arrayMethod(st: State, self: Ref, m: string, a: V[], n: t.Node | null): V | typeof NO {
    const h = this.h(st, self);
    if (h.len !== undefined) return NO;
    if (h.vars) {
      // 寄存器里连着的几个（调用的参数）
      if (m !== 'slice' || typeof a[0] !== 'number' || typeof a[1] !== 'number' || a[0] < 0 || a[1] < 0 || a[1] - a[0] > 4096) throw new Fail('在寄存器上用了 ' + m, n);
      const out: V[] = [];
      for (let i = a[0]; i < a[1]; i++) out.push(this.getOwn(st, self, this.h(st, self), i, n) as V);
      return this.array(st, out);
    }
    // 里面有一段展开的，长度不知道
    if (m !== 'push' && h.list?.some((x) => x instanceof Res && x.op === 'spread')) return NO;
    if (m !== 'push' && h.settled) this.w(st, self).settled = m === 'pop' ? Math.min(h.settled, Math.max(0, this.lengthOf(h) - 1)) : m === 'slice' || m === 'concat' || m === 'join' || m === 'indexOf' || m === 'includes' || m === 'at' ? h.settled : 0;
    const int = (v: V, d: number): number => (v === undefined ? d : typeof v === 'number' ? Math.trunc(v) || 0 : typeof v === 'string' ? Number(v) || 0 : v === null ? 0 : NaN);
    switch (m) {
      case 'push': { const l = this.melt(this.w(st, self)); l.push(...a); return l.length; }
      case 'pop': return this.lengthOf(h) ? this.melt(this.w(st, self)).pop() : undefined;
      case 'shift': return this.lengthOf(h) ? this.melt(this.w(st, self)).shift() : undefined;
      case 'unshift': { const l = this.melt(this.w(st, self)); l.unshift(...a); return l.length; }
      case 'slice': case 'subarray': { const f = int(a[0], 0), e = int(a[1], Infinity); if (Number.isNaN(f) || Number.isNaN(e)) return NO; const r = this.array(st, this.itemsOf(h).slice(f, e)); if (h.kind) this.w(st, r).kind = h.kind; return r; }
      case 'splice': { const f = int(a[0], 0), c = int(a[1], Infinity); if (Number.isNaN(f) || Number.isNaN(c)) return NO; const l = this.melt(this.w(st, self)); return this.array(st, a.length === 0 ? [] : a.length === 1 ? l.splice(f) : l.splice(f, c, ...a.slice(2))); }
      case 'concat': {
        const out = this.itemsOf(h);
        for (const x of a) { const q = x instanceof Ref ? this.h(st, x) : null; if (q && q.cls === 'arr' && !q.res) { if (q.len !== undefined) return NO; out.push(...this.itemsOf(q)); } else if (x instanceof Res) return NO; else out.push(x); }
        return this.array(st, out);
      }
      case 'reverse': this.melt(this.w(st, self)).reverse(); return self;
      case 'join': case 'toString': { const it = this.itemsOf(h); const sep = m === 'join' && a[0] !== undefined ? a[0] : ','; return it.every(isPrim) && isPrim(sep) ? it.map((x) => (x === null || x === undefined ? '' : String(x))).join(String(sep)) : NO; }
      case 'indexOf': case 'lastIndexOf': case 'includes': {
        const it = this.itemsOf(h), x = a[0];
        if (x instanceof Res || it.some((y) => y instanceof Res)) return NO;
        const same = (y: V): boolean => (y instanceof Ref && x instanceof Ref ? y.id === x.id : y === x);
        const i = m === 'lastIndexOf' ? it.map(same).lastIndexOf(true) : it.findIndex((y, j) => j >= int(a[1], 0) && same(y));
        return m === 'includes' ? i >= 0 : i;
      }
      case 'fill': { const l = this.melt(this.w(st, self)); const f = int(a[1], 0), e = int(a[2], l.length); l.fill(h.kind && isPrim(a[0]) ? TYPED[h.kind](Number(a[0])) : a[0], f, e); return self; }
      case 'at': { const i = int(a[0], 0), L = this.lengthOf(h); return this.at(h, i < 0 ? L + i : i); }
      case 'set': { const q = a[0] instanceof Ref ? this.h(st, a[0]) : null; if (!h.kind || !q || q.cls !== 'arr') return NO; const o = int(a[1], 0); this.itemsOf(q).forEach((v, i) => this.set(st, self, o + i, v, n)); return undefined; }
      case 'flat': { const out: V[] = []; for (const x of this.itemsOf(h)) { const q = x instanceof Ref ? this.h(st, x) : null; if (x instanceof Res) return NO; if (q && q.cls === 'arr') out.push(...this.itemsOf(q)); else out.push(x); } return this.array(st, out); }
      default: return NO;
    }
  }
  private mapMethod(st: State, self: Ref, m: string, a: V[], n: t.Node | null): Got | typeof NO {
    const h = this.h(st, self);
    const same = (x: V, y: V): boolean => (x instanceof Ref && y instanceof Ref ? x.id === y.id : Object.is(x, y));
    const k = a[0];
    // 程序给的函数是不是虚拟机里的函数（V.get(f)）：不知道
    if (k instanceof Res) return m === 'get' || m === 'has' ? this.emit(st, 'lookup', [k], m, n, true) : NO;
    const i = h.map!.findIndex(([x]) => same(x, k));
    switch (m) {
      case 'get': return i < 0 ? undefined : h.map![i][1];
      case 'has': return i >= 0;
      case 'set': {
        // 解释器登记自己造的函数（V.set(f, [字节码, 作用域])）：只用来认是不是自己的函数，不记
        if (!this.sym && this.base.has(self.id) && [k, a[1]].some((x) => x instanceof Ref && this.h(st, x).cls === 'fn')) return self;
        const w = this.w(st, self); if (i < 0) w.map!.push([k, a[1]]); else w.map![i] = [k, a[1]]; return self; }
      case 'add': { if (i < 0) this.w(st, self).map!.push([k, k]); return self; }
      case 'delete': { if (i >= 0) this.w(st, self).map!.splice(i, 1); return i >= 0; }
      case 'clear': this.w(st, self).map!.length = 0; return undefined;
      case 'forEach': return this.call(st, this.preludeFn('Map.prototype.forEach'), self, a, n);
      default: return NO;
    }
  }
}

/** 搬进过参数的 */
const holdsArgs = (h: H): boolean => [...(h.list ?? []), ...(h.props?.values() ?? [])].some((x) => x instanceof Res && x.op === 'arg');
/** 键是解释器源码里写死的。f[取字符串(0x87)]：取出来是 apply、call、bind 的才算（解释器自己在调用函数），别的可能是程序的 */
const own = (lit: boolean | 'text', k: V): boolean => lit === true || (lit === 'text' && (k === 'apply' || k === 'call' || k === 'bind'));
/** x[0] = …、x.v = …、x.v++：下标是源码里写死的 */
function writesLit(n: t.Node | null): boolean {
  const m = t.isAssignmentExpression(n) ? n.left : t.isUpdateExpression(n) ? n.argument : null;
  return t.isMemberExpression(m) && (!m.computed || t.isLiteral(m.property));
}

/** ext 的编号避开普通对象 */
const EXT = -1_000_000;
const FLIP: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '===': '===', '==': '==', '!==': '!==', '!=': '!=' };
const NEG: Record<string, string> = { '<': '>=', '<=': '>', '>': '<=', '>=': '<', '===': '!==', '==': '!=', '!==': '===', '!=': '==' };
/** 取反之后一定相反的只有相等类的（a<3 为假，不能说 a>=3：a 可能是 NaN） */
const NEG_EQ: Record<string, string | undefined> = { '===': '!==', '==': '!=', '!==': '===', '!=': '==' };
const cmp = (op: string, a: Prim, b: Prim): boolean | null => (op in NEG ? !!calc(op, a, b) : null);

/** 两个基本类型之间的运算，照 JS 的规则 */
export function calc(op: string, x: any, y: any): Prim {
  switch (op) {
    case '+': return x + y; case '-': return x - y; case '*': return x * y; case '/': return x / y; case '%': return x % y; case '**': return x ** y;
    case '&': return x & y; case '|': return x | y; case '^': return x ^ y; case '<<': return x << y; case '>>': return x >> y; case '>>>': return x >>> y;
    case '<': return x < y; case '>': return x > y; case '<=': return x <= y; case '>=': return x >= y;
    // eslint-disable-next-line eqeqeq
    case '==': return x == y; case '!=': return x != y; case '===': return x === y; case '!==': return x !== y;
    default: throw new Fail('二元运算 ' + op);
  }
}
export { PUSHED, Unsupported };
