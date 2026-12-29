/** global-flow.ts、flow-objects.ts 共用的：名字表、作用域、变量「可能是什么」的集合、看表达式的小函数 */
import * as t from '@babel/types';

export const BUILTIN_ROOTS = new Set(['Object', 'Function', 'Array', 'String', 'Number', 'Boolean', 'RegExp', 'Math', 'JSON', 'Date', 'Uint8Array', 'TextDecoder', 'Error', 'Reflect', 'Symbol']);
export const BUILTIN_NAMES = new Set([...BUILTIN_ROOTS, 'eval', 'atob', 'btoa', 'escape', 'unescape', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'parseInt', 'parseFloat', 'isNaN', 'isFinite']);
export const GLOBAL_NAMES = new Set(['window', 'self', 'globalThis', 'top', 'parent', 'frames']);
export const ROOTS_AND_GLOBALS = new Set([...BUILTIN_ROOTS, ...GLOBAL_NAMES]);
/** 内置对象自己的、原型上的名字：window[看不出来].foo = … 里 foo 不在这里面的，换不掉内置功能 */
export const STATICS = new Set<string>(), METHODS = new Set<string>();
for (const k of BUILTIN_ROOTS) {
  const o = (globalThis as any)[k];
  if (!o) continue;
  for (const s of Object.getOwnPropertyNames(o)) STATICS.add(s);
  if (o.prototype) for (const s of Object.getOwnPropertyNames(o.prototype)) METHODS.add(s);
}
/** 第一个参数是要改的对象、第二个是属性名 */
export const BY_KEY = new Set(['Object.defineProperty', 'Reflect.defineProperty', 'Reflect.set', 'Reflect.deleteProperty']);
/** 第一个参数是要改的对象，后面的对象里有哪些属性就改哪些 */
export const BY_OBJECT = new Set(['Object.defineProperties', 'Object.assign']);
/** 不知道是谁的方法，名字像是在改别的对象：_.extend(window, {…}) */
export const NAMED_KEY = new Set(['defineProperty', 'deleteProperty', 'set']), NAMED_OBJECT = new Set(['defineProperties', 'assign', 'extend', 'merge', 'mixin']);
/** 返回的就是第一个参数 */
export const SAME = new Set(['Object', 'Object.assign', 'Object.freeze', 'Object.seal', 'Object.preventExtensions', 'Object.defineProperty', 'Object.defineProperties', 'Object.setPrototypeOf']);
export const PICKS = new Set(['get', 'reduce', 'reduceRight', 'pop', 'shift', 'at', 'find', 'findLast', 'slice', 'concat', 'splice', 'filter', 'reverse', 'values', 'next']);
/** 看得出全局对象上有没有某个名字的函数；带名字参数的，名字对不上就没有关系 */
export const LISTS = new Set(['keys', 'getOwnPropertyNames', 'getOwnPropertyDescriptors', 'entries', 'values', 'ownKeys', 'assign', 'extend', 'stringify']);
export const ASKS = new Set(['hasOwnProperty', 'hasOwn', 'has', 'propertyIsEnumerable', 'getOwnPropertyDescriptor', '__lookupGetter__', '__lookupSetter__', 'get']);
export const RETURNS_GLOBAL = /^\s*(?:return\s+)?\(?(?:this|window|self|globalThis)\)?;?\s*$/;

/** 一个表达式，和它所在的作用域 */
export interface Src { n: any; sc: Scope }
/** 一个变量（参数、返回值、属性）可能是什么。'' 是全局对象，'~' 是经同名的属性看可能是全局对象，"String.prototype" 是内置的路径 */
export class Loc {
  readonly vals = new Set<string>();
  /** 赋过的值 */
  readonly defs: Src[] = [];
  /** 还有写不成一个表达式的改法：for (x in …)、不知道谁传进来的参数 */
  other = false;
  /** x++、x -= 1：不再是写死的那个值，但一定是数字；x += y 的那些 y */
  counted = false;
  readonly adds: Src[] = [];
  /** 参数：是哪个函数的；每次调用传进来什么由 flow-objects.ts 的 given 去找 */
  of: Fn | null = null;
  /** 还有看不到的来源（catch 的参数、外面一层的参数）。other 只说「不止 defs[0] 一个」 */
  open = false;
  /** 内置对象走到这里被挡下了：读它的地方要看清是哪个对象的这个属性 */
  lost = false;
  /** 找「是哪个对象」的时候看过它：它变了要重新找 */
  asked = false;
  /** 算的时候用到了它的语句：它多了一种可能，这些要重新算 */
  readers: Set<Item> | null = null;
  /** narrow：属性，内置对象和 '~' 不从这里走；self：函数的 this、返回值，只挡 '~' */
  constructor(readonly narrow: boolean | 'self' = false) {}
}
export const isGlobal = (p: string): boolean => p === '' || p === '~';
export const isRoot = (p: string): boolean => p.endsWith('.prototype') || BUILTIN_ROOTS.has(p);
export class Fn {
  readonly params: Loc[] = [];
  rest = -1;
  readonly ret = new Loc('self');
  readonly args = new Loc();
  readonly self = new Loc('self');
  /** return 的就是第几个参数：返回什么看这一次传了什么 */
  readonly same = new Set<number>();
  /** 有地方 new 它，或者里面写着 this instanceof：是构造函数，忘了写 new 的那次 this 不当成全局对象 */
  built = false;
  /** 写着的那个函数；里面的 this 是哪个对象（对象字面量、类的方法） */
  node: any = null;
  home: Src | null = null;
  /** 写在哪里：看得清有没有别的地方拿走它 */
  place: Place | null = null;
  /** 哪些调用执行的是它；太多了就不记（crowded） */
  callers: Map<Call, Caller> | null = null;
  crowded = false;
  /** 找「是哪个对象」的时候看过 callers */
  asked = false;
  constructor(readonly arrow: boolean, /** 类、对象里的方法：this 不当成全局对象 */ readonly member: boolean, readonly up: Fn | null) {}
}
export class Scope {
  readonly vars = new Map<string, Loc>();
  readonly home: Scope;
  readonly root: Scope;
  /** 外面有哪几层 with (…) */
  withs: Src[];
  /**
   * from：这段代码是哪一处 eval 解出来的（那个调用；脚本自己的为空）；pos：写在 eval 里的代码，对外说位置时指着哪个调用
   */
  constructor(readonly up: Scope | null, readonly fn: Fn | null, hoist: boolean, readonly from: t.Node | null, readonly pos: t.Node | null) {
    this.home = hoist || !up ? this : up.home;
    this.root = up ? up.root : this;
    this.withs = up ? up.withs : [];
  }
}
/** 要反复算的一句：queued 是已经排上队了 */
export interface Item { queued: boolean }
export interface Flow extends Item { loc: Loc; src: Src; maybe?: boolean }
export interface Store extends Item { o: any; key: any; computed: boolean; sc: Scope; at: any; value: Src | null; keeps: boolean; global: boolean }
/** synth：内置功能返回的东西写成的对象，bag：装着传进去的参数的（flow-objects.ts）；noted：放进属性、合并过去的已经记过了 */
export interface Call extends Item { n: any; sc: Scope; version: number; as: Invoke | null; synth: any; bag: any; noted: boolean }
/** skip：前面几个参数 bind 的时候已经给了；lists：从第几个开始的参数写成的数组 */
export interface Caller { call: Call; skip: number; bind: boolean; lists?: Map<number, { args: any[]; n: any }> }
/** 函数写在哪里：变量 name、属性 key、马上就调用、当成参数传给 call */
export type Place = { name: string; sc: Scope } | { key: string } | { run: true } | { call: any };
/** 一次调用去掉 call / apply / bind 以后：f 真正执行的函数，self 是 this，args 实参（看不出来：null，more 是装实参的那个东西） */
export interface Invoke { f: any; self: any; given: boolean; args: any[] | null; more: any }
export interface Target { fn: Fn; skip: number }

export const bare = (n: any): any => { let x = n; while (x && (x.type === 'ParenthesizedExpression' || x.type === 'TSAsExpression' || x.type === 'TSNonNullExpression' || x.type === 'ChainExpression')) x = x.expression; return x; };
export const isMember = (n: any): boolean => n?.type === 'MemberExpression' || n?.type === 'OptionalMemberExpression';
export const isCall = (n: any): boolean => n?.type === 'CallExpression' || n?.type === 'OptionalCallExpression' || n?.type === 'NewExpression';
export const member = (object: any, property: any, computed: boolean): any => ({ type: 'MemberExpression', object, property, computed });
export const NOTHING = { type: 'ObjectExpression', properties: [] };
export const isIndex = (k: string): boolean => /^\d+$/.test(k);
export const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 写死的值是哪个内置类型的："".constructor、[].__proto__ 用 */
export const INSTANCE: Record<string, string> = {
  StringLiteral: 'String', TemplateLiteral: 'String', ArrayExpression: 'Array', RegExpLiteral: 'RegExp', NumericLiteral: 'Number', BooleanLiteral: 'Boolean', ObjectExpression: 'Object',
  FunctionExpression: 'Function', ArrowFunctionExpression: 'Function', FunctionDeclaration: 'Function', ClassExpression: 'Function', ClassDeclaration: 'Function', ObjectMethod: 'Function', ClassMethod: 'Function',
};
/** 内置对象的成员里要跟着走的：会改别的对象、会返回别的对象的，别的（Math.floor）不管流到哪里都不要紧 */
export const followed = (p: string, k: string): boolean => (p.endsWith('.prototype') ? /^__(?:define|lookup)[GS]etter__$/.test(k) : k === 'prototype' ? BUILTIN_ROOTS.has(p) : (p === 'Object' || p === 'Reflect') && STATICS.has(k));
/** 值里可能带着全局对象、内置功能的表达式；别的（加减、比较、写死的）不用反复算 */
export const FLOWS = new Set(['FlowAt', 'Identifier', 'ThisExpression', 'MemberExpression', 'OptionalMemberExpression', 'CallExpression', 'OptionalCallExpression', 'NewExpression', 'AssignmentExpression', 'LogicalExpression', 'ConditionalExpression', 'SequenceExpression', 'AwaitExpression', 'YieldExpression', 'FlowLoc']);

/** 写死的文字：字面量、相加、没有变量的模板、String.raw */
export function constantText(n: any): string | null {
  const x = bare(n);
  if (!x) return null;
  if (x.type === 'StringLiteral') return x.value;
  if (x.type === 'NumericLiteral') return String(x.value);
  if (x.type === 'TaggedTemplateExpression' && isMember(x.tag) && x.tag.object.name === 'String' && x.tag.property.name === 'raw' && !x.quasi.expressions.length) return x.quasi.quasis[0].value.raw;
  if (x.type === 'TemplateLiteral') {
    let s = '';
    for (let i = 0; i < x.quasis.length; i++) { s += x.quasis[i].value.cooked ?? ''; if (i < x.expressions.length) { const e = constantText(x.expressions[i]); if (e === null) return null; s += e; } }
    return s;
  }
  if (x.type === 'BinaryExpression' && x.operator === '+') { const a = constantText(x.left), b = a === null ? null : constantText(x.right); return b === null ? null : a + b; }
  return null;
}
