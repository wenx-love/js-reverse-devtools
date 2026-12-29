/**
 * mini-interpreter.ts 用的值：基本类型直接用，对象、函数、数组都是这里的 Obj，和真正的 JS 对象不相干。
 */
import type * as t from '@babel/types';

export type Value = string | number | boolean | null | undefined | Obj;

/** 算不下去。env：用到了页面环境；limit：到了上限；other：没有实现的写法 */
export class Bail extends Error {
  constructor(readonly kind: 'env' | 'limit' | 'other', message: string) { super(message); }
}
export const bail = (kind: Bail['kind'], message: string): never => { throw new Bail(kind, message); };

/** 被解释的代码自己抛出的异常 */
export class Thrown { constructor(readonly value: Value) {} }

export interface Closure { node: t.Function; env: Env; strict: boolean; src: string | null }
export interface Native { name: string; length: number; call(self: Value, args: Value[], isNew: boolean): Value }

export class Obj {
  readonly props = new Map<string, Value>();
  /** 不可枚举的属性名 */
  hidden: Set<string> | null = null;
  /** 数组、arguments、Uint8Array 的内容 */
  list: Value[] | null = null;
  closure: Closure | null = null;
  native: Native | null = null;
  /** Function(…) 造出来、还没有解析的函数 */
  made: { params: string; code: string } | null = null;
  re: RegExp | null = null;
  /** new String("x") 这种包装对象里的值 */
  boxed: { v: string | number | boolean } | null = null;
  /** 对应的真正的内置对象：这里没有实现的属性靠它认出来（放弃，不当成 undefined） */
  real: object | null = null;
  /** bind 出来的函数 */
  bound = false;
  /** 脚本改写过的内置属性：用到就放弃 */
  blocked: Set<string> | null = null;
  frozen = false;
  constructor(public proto: Obj | null, public cls = 'Object') {}
  hide(key: string, v: Value): void { this.props.set(key, v); (this.hidden ??= new Set()).add(key); }
  get callable(): boolean { return !!(this.closure || this.native || this.made); }
}

/**
 * Date() 的文字：时间部分每次不同，后面的 GMT 位置固定（JSFuck 从这里取 G、M、T 三个字母）。
 * 只许拼接、按下标取；取到会变的部分就放弃
 */
export class TimeText extends Obj {
  constructor(readonly before: string, readonly after: string) { super(null, 'TimeText'); }
  at(i: number): string {
    const j = i - this.before.length;
    if (j < 0) return this.before[i];
    // Thu Dec 26 2026 18:08:00 GMT+0800（…）：前 25 个字符会变，后面三个是 GMT
    if (j >= 25 && j <= 27) return 'GMT'[j - 25];
    return bail('env', '用到了当前时间');
  }
}

export interface Slot { v: Value; ready: boolean; fixed: boolean }
export class Env {
  readonly vars = new Map<string, Slot>();
  /** 函数的那一层：this 和 arguments */
  fn: { self: Value; args: Value[]; callee: Obj } | null = null;
  /** 最外面一层：名字在这里没有时去哪找（unpack.ts 按脚本里的绑定找）；undefined：没有这个绑定，看内置的 */
  resolve: ((name: string) => { v: Value } | undefined) | null = null;
  strict: boolean;
  constructor(readonly parent: Env | null, strict = parent?.strict ?? false) { this.strict = strict; }
  declare(name: string, v: Value, ready = true, fixed = false): void { this.vars.set(name, { v, ready, fixed }); }
}

/** 内置函数（mini-builtins.ts）要解释器做的事 */
export interface Machine {
  readonly global: Obj;
  spend(n?: number): void;
  text_(s: string): string;
  object(): Obj;
  array(list: Value[]): Obj;
  regexp(re: RegExp): Obj;
  error(name: string, message: string): Obj;
  fail(name: string, message: string): never;
  get(o: Value, key: string): Value;
  set(o: Value, key: string, v: Value): void;
  keys(o: Obj): string[];
  hasOwn(o: Obj, key: string): boolean;
  str(v: Value): string;
  num(v: Value): number;
  truthy(v: Value): boolean;
  listOf(v: Value): Value[];
  iterate(v: Value): Value[];
  boxedOf(v: Value): Obj;
  call(f: Value, self: Value, args: Value[]): Value;
}
