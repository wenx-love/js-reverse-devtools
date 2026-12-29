/**
 * mini-interpreter.ts 的内置函数：只有结果确定的（同样的输入在哪个浏览器、什么时候算都一样）。
 * 没有列出的一律放弃，不当成 undefined（Obj.real 用来认出「真的有、这里没实现」）。时间、随机数一用到就放弃。
 */
import { bail, Obj, TimeText, type Machine, type Native, type Value } from './mini-values.js';

export interface Builtins {
  ObjectProto: Obj; FunctionProto: Obj; ArrayProto: Obj; StringProto: Obj; NumberProto: Obj; BooleanProto: Obj; RegExpProto: Obj;
  evalFn: Obj;
  errorProto(name: string): Obj;
  makeRegExp(pattern: string, flags: string): Obj;
}

/** 语言自带、这里没有实现的全局名字：和页面环境分开说 */
export const LANGUAGE_GLOBALS = new Set(['Symbol', 'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'Promise', 'Proxy', 'Reflect', 'BigInt', 'Intl', 'ArrayBuffer', 'DataView', 'Atomics', 'WebAssembly', 'Iterator',
  'Int8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'TextEncoder']);

/**
 * 正则在引擎里跑，回溯起来停不下来，先看写法估一下：k 是后面还有内容的不限次数的重复（\w+ 后面紧跟 \b 不会回溯，不算），
 * nested 是重复里套着重复或者套着「或」。返回能放心匹配的最大长度
 */
export function safeLength(source: string): number {
  let k = 0, nested = false, inClass = false;
  const groups: { loops: boolean }[] = [{ loops: false }];
  let closed: { loops: boolean } | null = null, atom = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') { atom = source.slice(i, i + 2); if (/[1-9k]/.test(source[i + 1] ?? '') && !inClass) nested = true; i++; if (!inClass) closed = null; continue; }
    if (inClass) { if (c === ']') { inClass = false; atom = '[]'; } continue; }
    if (c === '[') { inClass = true; closed = null; continue; }
    if (c === '(') { groups.push({ loops: false }); closed = null; continue; }
    if (c === ')') { closed = groups.pop() ?? null; if (closed?.loops && groups.length) groups[groups.length - 1].loops = true; atom = '()'; continue; }
    if (c === '|') { groups[groups.length - 1].loops = true; closed = null; continue; }
    let loops = c === '*' || c === '+';
    if (c === '{') { const m = /^\{(\d+)(,?)(\d*)\}/.exec(source.slice(i)); if (m) { loops = m[2] === ',' ? !m[3] || Number(m[3]) > 50 : Number(m[1]) > 1000; i += m[0].length - 1; } }
    if (loops) {
      if (closed?.loops) nested = true;
      groups[groups.length - 1].loops = true;
      const rest = source.slice(i + 1).replace(/^\?/, '');
      if (rest.replace(/^\)+/, '') !== '' && !(atom === '\\w' && rest.startsWith('\\b'))) k++;
    }
    if (c !== '?' && !loops) { atom = c; closed = null; }
  }
  return nested ? 25 : k === 0 ? Infinity : k === 1 ? 30_000 : k === 2 ? 1500 : 300;
}

export function installBuiltins(m: Machine): Builtins {
  const ObjectProto = new Obj(null);
  ObjectProto.real = Object.prototype;
  const protoOf = (cls: string, real: object, parent = ObjectProto): Obj => { const o = new Obj(parent, cls); o.real = real; return o; };
  const FunctionProto = protoOf('Function', Function.prototype), ArrayProto = protoOf('Array', Array.prototype), StringProto = protoOf('String', String.prototype);
  const NumberProto = protoOf('Number', Number.prototype), BooleanProto = protoOf('Boolean', Boolean.prototype), RegExpProto = protoOf('RegExp', RegExp.prototype);
  const errors = new Map<string, Obj>();

  type Call = Native['call'];
  const native = (name: string, length: number, call: Call, real: object | null = null): Obj => { const o = new Obj(FunctionProto, 'Function'); o.native = { name, length, call }; o.real = real; return o; };
  /** 挂一批方法；有真正的同名函数的，参数个数照它的 */
  const put = (o: Obj, list: Record<string, Call>): void => {
    for (const [name, call] of Object.entries(list)) { const r = (o.real as any)?.[name]; o.hide(name, native(name, typeof r === 'function' ? r.length : call.length, call, typeof r === 'function' ? r : null)); }
  };
  const ctor = (name: string, proto: Obj | null, real: any, call: Call, statics: Record<string, Call> = {}): Obj => {
    const o = native(name, real.length, call, real);
    if (proto) { o.hide('prototype', proto); proto.hide('constructor', o); }
    put(o, statics);
    m.global.hide(name, o);
    return o;
  };
  const prims = (args: Value[]): any[] => args.map((v) => (v instanceof Obj ? m.str(v) : v));
  const fnOf = (v: Value): Obj => (v instanceof Obj && v.callable ? v : m.fail('TypeError', 'not a function'));
  const callback = (f: Value, self: Value) => { const g = fnOf(f); return (...a: Value[]): Value => m.call(g, self, a); };
  const integer = (v: Value, or: number): number => (v === undefined ? or : Math.trunc(m.num(v)) || 0);

  // ---- 正则 ----
  const limits = new Map<string, number>();
  const guard = (re: RegExp, s: string): RegExp => {
    let n = limits.get(re.source);
    if (n === undefined) { n = safeLength(re.source); limits.set(re.source, n); }
    if (s.length > n) bail('limit', '正则可能要匹配很久：/' + re.source.slice(0, 60) + '/');
    m.spend(1 + (s.length >> 6));
    return re;
  };
  const makeRegExp = (pattern: string, flags: string): Obj => {
    let re: RegExp;
    try { re = new RegExp(pattern, flags); } catch (e: any) { return m.fail('SyntaxError', String(e?.message)); }
    return m.regexp(re);
  };
  const reOf = (v: Value): RegExp => (v instanceof Obj && v.re ? v.re : m.fail('TypeError', 'not a RegExp'));
  const matched = (r: RegExpMatchArray | null): Value => {
    if (!r) return null;
    const o = m.array([...r]);
    if (r.index !== undefined) { o.props.set('index', r.index); o.props.set('input', r.input); o.props.set('groups', undefined); if (r.groups) bail('other', '正则用到了命名分组'); }
    return o;
  };

  // ---- Object ----
  put(ObjectProto, {
    hasOwnProperty: (self: Value, [k]: Value[]) => (self instanceof Obj ? m.hasOwn(self, m.str(k)) : m.hasOwn(m.boxedOf(self), m.str(k))),
    propertyIsEnumerable: (self: Value, [k]: Value[]) => self instanceof Obj && m.keys(self).includes(m.str(k)),
    toString: (self: Value) => {
      if (self === undefined) return '[object Undefined]';
      if (self === null) return '[object Null]';
      if (self instanceof TimeText) return bail('env', '用到了当前时间');
      return '[object ' + (self instanceof Obj ? self.cls : m.boxedOf(self).cls) + ']';
    },
    valueOf: (self: Value) => m.boxedOf(self),
    isPrototypeOf: (self: Value, [v]: Value[]) => { for (let p = v instanceof Obj ? v.proto : null; p; p = p.proto) if (p === self) return true; return false; },
  });
  const need = (v: Value): Obj => (v instanceof Obj ? v : bail('other', 'Object 的方法用在了不是对象的东西上'));
  ctor('Object', ObjectProto, Object, (_s, [v]) => m.boxedOf(v), {
    keys: (_s, [o]) => m.array(m.keys(m.boxedOf(o))),
    values: (_s, [o]) => { const x = m.boxedOf(o); return m.array(m.keys(x).map((k) => m.get(x, k))); },
    entries: (_s, [o]) => { const x = m.boxedOf(o); return m.array(m.keys(x).map((k) => m.array([k, m.get(x, k)]))); },
    fromEntries: (_s, [l]) => { const o = m.object(); for (const e of m.iterate(l)) m.set(o, m.str(m.get(e, '0')), m.get(e, '1')); return o; },
    assign: (_s, [to, ...from]) => { for (const f of from) if (f instanceof Obj) for (const k of m.keys(f)) m.set(to, k, m.get(f, k)); return to; },
    create: (_s, [p, more]) => (more !== undefined ? bail('other', 'Object.create 带了属性描述') : new Obj(p === null ? null : need(p))),
    freeze: (_s, [o]) => { if (o instanceof Obj) { if (o.real) bail('other', '冻结了内置对象'); o.frozen = true; } return o; },
    getPrototypeOf: (_s, [o]) => m.boxedOf(o).proto,
    is: (_s, [a, b]) => Object.is(a, b),
    hasOwn: (_s, [o, k]) => m.hasOwn(m.boxedOf(o), m.str(k)),
  });

  // ---- Function ----
  put(FunctionProto, {
    call: (self, [that, ...args]) => m.call(self, that, args),
    apply: (self, [that, args]) => m.call(self, that, args === null || args === undefined ? [] : Array.from(m.listOf(args))),
    bind: (self, [that, ...first]) => {
      const f = fnOf(self), o = native('', 0, (_s, args, isNew) => (isNew ? bail('other', '用 new 调用了 bind 出来的函数') : m.call(f, that, [...first, ...args])));
      // 读到的时候才算：匿名函数的名字、Function(…) 造的函数的这两样算不出来，会放弃
      Object.defineProperties(o.native!, { name: { get: () => 'bound ' + m.str(m.get(f, 'name')) }, length: { get: () => Math.max(0, m.num(m.get(f, 'length')) - first.length) } });
      o.bound = true;
      return o;
    },
    toString: (self: Value) => {
      const f = fnOf(self);
      if (f.bound) return 'function () { [native code] }';
      if (f.native) return 'function ' + f.native.name + '() { [native code] }';
      if (f.made) return 'function anonymous(' + f.made.params + '\n) {\n' + f.made.code + '\n}';
      return f.closure!.src ?? bail('other', '读了函数自己的文字');
    },
  });
  ctor('Function', FunctionProto, Function, (_s, args) => {
    const o = new Obj(FunctionProto, 'Function'), list = args.map((a) => m.str(a));
    o.made = { code: list.pop() ?? '', params: list.join(',') };
    return o;
  });

  // ---- Array ----
  const own = (v: Value): Value[] => { if (!(v instanceof Obj) || v.cls !== 'Array' || !v.list) return bail('other', '改了不是数组的东西'); if (v.frozen) return m.fail('TypeError', 'Cannot modify a frozen array'); m.spend(1 + (v.list.length >> 6)); return v.list; };
  const read = (v: Value): Value[] => { const l = m.listOf(v); m.spend(1 + (l.length >> 6)); return l; };
  const joining = new Set<Obj>();
  const join = (v: Value, sep: string): string => {
    const l = read(v), o = v as Obj;
    if (joining.has(o)) return '';
    joining.add(o);
    try {
      if (l.length * sep.length > 20_000_000) bail('limit', '字符串太长');
      let out = '';
      for (let i = 0; i < l.length; i++) { const x = l[i]; if (i) out += sep; if (x !== null && x !== undefined) out += m.str(x); if (!(i & 255)) m.text_(out); }
      m.spend(l.length);
      return m.text_(out);
    } finally { joining.delete(o); }
  };
  /** 回调都是 (值, 下标, 数组) 的那些：用引擎自己的，空位的处理就一样 */
  const each = (k: 'map' | 'filter' | 'forEach' | 'some' | 'every' | 'find' | 'findIndex' | 'findLast' | 'findLastIndex'): Call => (self, [f, that]) => {
    const g = callback(f, that), l = read(self), test = k !== 'map' && k !== 'forEach';
    const r = (l as any)[k]((x: Value, i: number) => { const v = g(x, i, self); return test ? m.truthy(v) : v; });
    return Array.isArray(r) ? m.array(r) : r;
  };
  const fold = (k: 'reduce' | 'reduceRight'): Call => (self, args) => {
    const g = callback(args[0], undefined), l = read(self), step = (a: Value, x: Value, i: number): Value => g(a, x, i, self);
    return args.length > 1 ? (l as any)[k](step, args[1]) : (l as any)[k](step);
  };
  const iterator = (): Value => new Obj(protoOf('Array Iterator', Object.getPrototypeOf([][Symbol.iterator]())), 'Array Iterator');
  const flat = (l: Value[], depth: number): Value[] => l.flatMap((x) => (x instanceof Obj && x.cls === 'Array' && depth > 0 ? flat(x.list!, depth - 1) : [x]));
  put(ArrayProto, {
    push: (self, args) => { const l = own(self); for (const a of args) l.push(a); return l.length; },
    pop: (self) => own(self).pop(),
    shift: (self) => own(self).shift(),
    unshift: (self, args) => own(self).unshift(...args),
    reverse: (self) => { own(self).reverse(); return self; },
    splice: (self, args) => { const l = own(self), n = args.slice(0, 2).map((x) => m.num(x)); return m.array(args.length === 1 ? l.splice(n[0]) : args.length ? l.splice(n[0], n[1], ...args.slice(2)) : []); },
    fill: (self, [v, a, b]) => { own(self).fill(v, integer(a, 0), b === undefined ? undefined : integer(b, 0)); return self; },
    sort: (self, [f]) => {
      const l = own(self);
      m.spend(l.length * 4);
      if (f !== undefined) { const g = callback(f, undefined); l.sort((a, b) => m.num(g(a, b)) || 0); return self; }
      if (l.length !== Object.keys(l).length || l.includes(undefined)) return bail('other', '排序的数组里有空位');
      const text = l.map((x) => ({ x, s: m.str(x) })).sort((a, b) => (a.s < b.s ? -1 : a.s > b.s ? 1 : 0));
      text.forEach((p, i) => { l[i] = p.x; });
      return self;
    },
    slice: (self, [a, b]) => m.array(read(self).slice(integer(a, 0), b === undefined ? undefined : integer(b, 0))),
    concat: (self, args) => { const out = read(self).slice(); for (const a of args) { if (a instanceof Obj && a.cls === 'Array') { const at = out.length; out.length = at + a.list!.length; a.list!.forEach((v, i) => { out[at + i] = v; }); } else out.push(a); } return m.array(out); },
    join: (self, [s]) => join(self, s === undefined ? ',' : m.str(s)),
    toString: (self: Value) => (self instanceof Obj && self.list ? join(self, ',') : bail('other', '数组的方法用在了不是数组的东西上')),
    indexOf: (self, [v, from]) => { const l = read(self); m.spend(l.length >> 3); return l.indexOf(v, integer(from, 0)); },
    lastIndexOf: (self, args) => (args.length > 1 ? read(self).lastIndexOf(args[0], integer(args[1], 0)) : read(self).lastIndexOf(args[0])),
    includes: (self, [v, from]) => { const l = read(self); m.spend(l.length >> 3); return l.includes(v, integer(from, 0)); },
    at: (self, [i]) => read(self).at(integer(i, 0)),
    flat: (self, [d]) => m.array(flat(read(self), integer(d, 1))),
    entries: iterator, keys: iterator, values: iterator,
    map: each('map'), filter: each('filter'), forEach: each('forEach'), some: each('some'), every: each('every'), find: each('find'), findIndex: each('findIndex'), findLast: each('findLast'), findLastIndex: each('findLastIndex'),
    reduce: fold('reduce'), reduceRight: fold('reduceRight'),
  });
  const newArray: Call = (_s, args) => {
    if (args.length !== 1 || typeof args[0] !== 'number') return m.array(args);
    const n = args[0];
    if (!Number.isInteger(n) || n < 0 || n > 4294967295) return m.fail('RangeError', 'Invalid array length');
    return n > 5_000_000 ? bail('limit', '数组太长') : m.array(new Array(n));
  };
  const from: Call = (_s, [v, f]) => {
    const l = v instanceof Obj && !v.list ? Array.from({ length: integer(m.get(v, 'length'), 0) }, (_x, i) => m.get(v, String(i))) : m.iterate(v);
    return m.array(f === undefined ? l : l.map((x, i) => callback(f, undefined)(x, i)));
  };
  ctor('Array', ArrayProto, Array, newArray, { isArray: (_s, [v]) => v instanceof Obj && v.cls === 'Array', from, of: (_s, args) => m.array(args) });

  // 只够把 atob 的结果当字节解成文字：new TextDecoder().decode(Uint8Array.from(atob(s), c => c.charCodeAt(0)))
  const TypedProto = protoOf('Uint8Array', Object.getPrototypeOf(Uint8Array.prototype)), BytesProto = protoOf('Uint8Array', Uint8Array.prototype, TypedProto);
  const bytes = (l: Value[]): Obj => { const o = new Obj(BytesProto, 'Uint8Array'); o.list = l.map((x) => m.num(x) & 255); m.spend(l.length); return o; };
  ctor('Uint8Array', BytesProto, Uint8Array, (_s, [v], isNew) => (!isNew ? m.fail('TypeError', "Constructor Uint8Array requires 'new'") : bytes(typeof v === 'number' ? (m.array(new Array(v)).list!.fill(0)) : v === undefined ? [] : m.iterate(v))), {
    from: (s, args) => bytes((from(s, args, false) as Obj).list!),
  });
  const DecoderProto = protoOf('TextDecoder', TextDecoder.prototype);
  ctor('TextDecoder', DecoderProto, TextDecoder, (_s, [label]) => (label === undefined || /^utf-?8$/i.test(m.str(label)) ? new Obj(DecoderProto, 'TextDecoder') : bail('other', '没有实现的编码：' + m.str(label))));
  put(DecoderProto, { decode: (_s, [v]) => m.text_(new TextDecoder().decode(Uint8Array.from(v instanceof Obj && v.cls === 'Uint8Array' ? (v.list as number[]) : bail('other', 'TextDecoder 解的不是字节')))) });

  // ---- String ----
  const textOf = (v: Value): string => (v === null || v === undefined ? m.fail('TypeError', 'String.prototype method called on null or undefined') : m.str(v));
  const strings: Record<string, Call> = {};
  for (const k of ['charAt', 'charCodeAt', 'codePointAt', 'at', 'indexOf', 'lastIndexOf', 'includes', 'startsWith', 'endsWith', 'slice', 'substring', 'substr', 'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd', 'normalize',
    'anchor', 'big', 'blink', 'bold', 'fixed', 'fontcolor', 'fontsize', 'italics', 'link', 'small', 'strike', 'sub', 'sup']) {
    strings[k] = (self, args) => {
      if (args[0] instanceof Obj && args[0].re && k !== 'charAt') return m.fail('TypeError', 'First argument must not be a regular expression');
      const s = textOf(self);
      if (/ndexOf|includes|trim|normal|Case/.test(k)) m.spend(s.length >> 6);
      return m.text_((s as any)[k](...prims(args)));
    };
  }
  const grown = (s: string, n: number): void => { if (s.length * n > 20_000_000) bail('limit', '字符串太长'); };
  const swap = (all: boolean): Call => (self, [a, b]) => {
    const s = textOf(self), re = a instanceof Obj && a.re ? guard(a.re, s) : null, what = re ?? m.str(a);
    let size = 0;
    const count = (x: string): string => { size += x.length; if (size > 20_000_000) bail('limit', '字符串太长'); return x; };
    m.spend(s.length >> 6);
    if (b instanceof Obj && b.callable) return m.text_((s as any)[all ? 'replaceAll' : 'replace'](what, (...x: any[]) => { if (typeof x[x.length - 1] === 'object') bail('other', '正则用到了命名分组'); return count(m.str(m.call(b, undefined, x))); }));
    const to = m.str(b);
    // 换进去的文字很长、又换很多处：先数一遍有多少处
    if (to.length > 1000 && (all || re?.global)) grown(to, (re ? s.match(re) ?? [] : s.split(what as string)).length + 1);
    return m.text_((s as any)[all ? 'replaceAll' : 'replace'](what, to));
  };
  put(StringProto, {
    ...strings,
    toString: (self: Value) => (typeof self === 'string' ? self : self instanceof Obj && typeof self.boxed?.v === 'string' ? self.boxed.v : m.fail('TypeError', 'not a string')),
    valueOf: (self: Value) => (typeof self === 'string' ? self : self instanceof Obj && typeof self.boxed?.v === 'string' ? self.boxed.v : m.fail('TypeError', 'not a string')),
    concat: (self, args) => m.text_(textOf(self).concat(...args.map((a) => m.str(a)))),
    repeat: (self, [n]) => { const s = textOf(self), k = integer(n, 0); grown(s || ' ', k); return m.text_(s.repeat(k)); },
    padStart: (self, [n, p]) => { grown(' ', integer(n, 0)); return textOf(self).padStart(integer(n, 0), p === undefined ? ' ' : m.str(p)); },
    padEnd: (self, [n, p]) => { grown(' ', integer(n, 0)); return textOf(self).padEnd(integer(n, 0), p === undefined ? ' ' : m.str(p)); },
    split: (self, [sep, max]) => {
      const s = textOf(self), n = max === undefined ? undefined : integer(max, 0);
      m.spend(s.length >> 4);
      return m.array(sep === undefined ? [s] : s.split(sep instanceof Obj && sep.re ? guard(sep.re, s) : (m.str(sep) as any), n));
    },
    replace: swap(false), replaceAll: swap(true),
    match: (self, [r]) => { const s = textOf(self); return matched(s.match(guard(r instanceof Obj && r.re ? r.re : new RegExp(r === undefined ? '' : m.str(r)), s))); },
    search: (self, [r]) => { const s = textOf(self); return s.search(guard(r instanceof Obj && r.re ? r.re : new RegExp(r === undefined ? '' : m.str(r)), s)); },
  });
  const wrap = (v: string | number | boolean, isNew: boolean): Value => (isNew ? m.boxedOf(v) : v);
  ctor('String', StringProto, String, (_s, args, isNew) => wrap(args.length ? m.str(args[0]) : '', isNew), {
    fromCharCode: (_s, args) => { let out = ''; for (const a of args) out += String.fromCharCode(m.num(a)); m.spend(args.length); return m.text_(out); },
    fromCodePoint: (_s, args) => { let out = ''; for (const a of args) out += String.fromCodePoint(m.num(a)); m.spend(args.length); return m.text_(out); },
  });

  // ---- Number、Boolean、Math ----
  const numberOf = (v: Value): number => (typeof v === 'number' ? v : v instanceof Obj && typeof v.boxed?.v === 'number' ? v.boxed.v : m.fail('TypeError', 'not a number'));
  put(NumberProto, {
    toString: (self: Value, [r]: Value[]) => numberOf(self).toString(r === undefined ? 10 : m.num(r)),
    toFixed: (self, [d]) => numberOf(self).toFixed(integer(d, 0)),
    toPrecision: (self, [d]) => (d === undefined ? String(numberOf(self)) : numberOf(self).toPrecision(m.num(d))),
    valueOf: (self: Value) => numberOf(self),
  });
  const parses: Record<string, Call> = {
    parseInt: (_s, [v, r]) => parseInt(m.str(v), r === undefined ? undefined : m.num(r)),
    parseFloat: (_s, [v]) => parseFloat(m.str(v)),
  };
  const Num = ctor('Number', NumberProto, Number, (_s, args, isNew) => wrap(args.length ? m.num(args[0]) : 0, isNew), {
    ...parses,
    isInteger: (_s, [v]) => Number.isInteger(v), isSafeInteger: (_s, [v]) => Number.isSafeInteger(v), isNaN: (_s, [v]) => Number.isNaN(v), isFinite: (_s, [v]) => Number.isFinite(v),
  });
  for (const k of ['MAX_SAFE_INTEGER', 'MIN_SAFE_INTEGER', 'MAX_VALUE', 'MIN_VALUE', 'EPSILON', 'POSITIVE_INFINITY', 'NEGATIVE_INFINITY', 'NaN'] as const) Num.hide(k, Number[k]);
  const booleanOf = (v: Value): boolean => (typeof v === 'boolean' ? v : v instanceof Obj && typeof v.boxed?.v === 'boolean' ? v.boxed.v : m.fail('TypeError', 'not a boolean'));
  put(BooleanProto, { toString: (self: Value) => String(booleanOf(self)), valueOf: (self: Value) => booleanOf(self) });
  ctor('Boolean', BooleanProto, Boolean, (_s, [v], isNew) => wrap(m.truthy(v), isNew));
  const MathObj = protoOf('Math', Math);
  const maths: Record<string, Call> = { random: () => bail('env', '用到了随机数') };
  for (const k of ['abs', 'ceil', 'floor', 'round', 'trunc', 'sign', 'min', 'max', 'pow', 'sqrt', 'cbrt', 'imul', 'clz32', 'fround', 'log', 'log2', 'log10', 'exp', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'hypot'] as const) {
    maths[k] = (_s, args) => (Math[k] as (...x: number[]) => number)(...args.map((a) => m.num(a)));
  }
  put(MathObj, maths);
  for (const k of ['PI', 'E', 'LN2', 'LN10', 'LOG2E', 'LOG10E', 'SQRT2', 'SQRT1_2'] as const) MathObj.hide(k, Math[k]);
  m.global.hide('Math', MathObj);

  // ---- RegExp、Error、JSON、Date ----
  put(RegExpProto, {
    test: (self, [s]) => { const x = m.str(s); return guard(reOf(self), x).test(x); },
    exec: (self, [s]) => { const x = m.str(s); return matched(guard(reOf(self), x).exec(x)); },
    toString: (self: Value) => String(reOf(self)),
  });
  ctor('RegExp', RegExpProto, RegExp, (_s, [p, f]) => (p instanceof Obj && p.re ? makeRegExp(p.re.source, f === undefined ? p.re.flags : m.str(f)) : makeRegExp(p === undefined ? '' : m.str(p), f === undefined ? '' : m.str(f))));
  for (const C of [Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError]) {
    const p = protoOf('Error', C.prototype, C === Error ? ObjectProto : errors.get('Error'));
    errors.set(C.name, p);
    p.hide('name', C.name);
    p.hide('message', '');
    ctor(C.name, p, C, (_s, [v]) => (v === undefined ? new Obj(p, 'Error') : m.error(C.name, m.str(v))));
  }
  put(errors.get('Error')!, { toString: (self: Value) => { const n = m.str(m.get(self, 'name')), t = m.str(m.get(self, 'message')); return !t ? n : !n ? t : n + ': ' + t; } });
  const inward = (v: any): Value => { m.spend(); if (Array.isArray(v)) return m.array(v.map(inward)); if (v && typeof v === 'object') { const o = m.object(); for (const k of Object.keys(v)) o.props.set(k, inward(v[k])); return o; } return v; };
  const outward = (v: Value, depth = 0): any => {
    m.spend();
    if (depth > 200) bail('other', 'JSON 嵌套太深');
    if (!(v instanceof Obj)) return v;
    if (v.callable) return undefined;
    if (v.boxed) return v.boxed.v;
    if (v.cls === 'Array') return Array.from(v.list!, (x) => outward(x, depth + 1));
    if (v.cls !== 'Object' || v.props.has('toJSON')) return bail('other', 'JSON.stringify 用在了不认识的对象上');
    // __proto__ 这个名字在普通对象上是改原型
    return Object.fromEntries(m.keys(v).map((k) => [k, outward(m.get(v, k), depth + 1)]));
  };
  const JsonObj = protoOf('JSON', JSON);
  put(JsonObj, {
    parse: (_s, [s, f]) => (f !== undefined ? bail('other', 'JSON.parse 带了回调') : inward(JSON.parse(m.str(s)))),
    stringify: (_s, [v, f, n]) => (f !== undefined && f !== null ? bail('other', 'JSON.stringify 带了回调') : m.text_(JSON.stringify(outward(v), null, n instanceof Obj ? m.str(n) : (n as string)) as string ?? '') || undefined),
  });
  m.global.hide('JSON', JsonObj);
  const DateProto = protoOf('Date', Date.prototype);
  ctor('Date', DateProto, Date, (_s, _a, isNew) => (isNew ? bail('env', '用到了时间') : new TimeText('', '')), { now: () => bail('env', '用到了当前时间') });

  // ---- 全局函数 ----
  const evalFn = native('eval', 1, () => bail('other', '间接调用了 eval'));
  const globals: Record<string, Call> = {
    ...parses,
    isNaN: (_s, [v]) => isNaN(m.num(v)), isFinite: (_s, [v]) => isFinite(m.num(v)),
    escape: (_s, [v]) => m.text_(escape(m.str(v))), unescape: (_s, [v]) => m.text_(unescape(m.str(v))),
    encodeURIComponent: (_s, [v]) => m.text_(encodeURIComponent(m.str(v))), decodeURIComponent: (_s, [v]) => m.text_(decodeURIComponent(m.str(v))),
    encodeURI: (_s, [v]) => m.text_(encodeURI(m.str(v))), decodeURI: (_s, [v]) => m.text_(decodeURI(m.str(v))),
    atob: (_s, [v]) => m.text_(atob(m.str(v))), btoa: (_s, [v]) => m.text_(btoa(m.str(v))),
  };
  for (const [name, call] of Object.entries(globals)) m.global.hide(name, native(name, name === 'parseInt' ? 2 : 1, call));
  m.global.hide('eval', evalFn);
  m.global.hide('NaN', NaN);
  m.global.hide('Infinity', Infinity);
  for (const k of ['window', 'self', 'globalThis']) m.global.hide(k, m.global);
  m.global.proto = ObjectProto;
  return { ObjectProto, FunctionProto, ArrayProto, StringProto, NumberProto, BooleanProto, RegExpProto, evalFn, makeRegExp, errorProto: (n) => errors.get(n) ?? errors.get('Error')! };
}
