/**
 * 2027-01-02 用户：「顺把WASM也升级一下」。WASM 里的签名函数原来只看得到名字和参数，里面怎么算的看不了。
 * 这里把一个导出函数连同它调用到的函数、模块里的数据，翻成能直接运行的 JS：
 *   - 栈上的运算合成一行行算式；block / loop / if 还原成带标签的块、循环、判断；局部变量、内存读写写成看得懂的名字；
 *   - 按 WASM 的规则算：i32 用 | 0、Math.imul，i64 用 BigInt，内存是一段 Uint8Array。翻出来的和原来的模块算出一样的结果，
 *     test/wasm-js.test.ts 拿真实网站的模块两边各跑一遍，返回值、整段内存逐字节比；
 *   - 常量正好是数据段里一段文字的地址，旁边写上那段文字。
 * 用到 SIMD、多个返回值、异常处理的翻不了，照实说。只读字节，不实例化、不执行
 */
import { BytesReader, readModule, skipBlockType, type WasmModule } from './wasm-code.js';
import { wasmAlgos } from './wasm-algos.js';
import type { WasmOut } from './wasm-values.js';

/** externref 是页面的 JS 对象，新版 wasm-bindgen 直接传；翻出来就是普通的 JS 值 */
type Ty = 'i32' | 'i64' | 'f32' | 'f64' | 'externref' | 'funcref';
const TYPES = new Set<string>(['i32', 'i64', 'f32', 'f64', 'externref', 'funcref']), ZERO: Record<string, string> = { i64: '0n', externref: 'null', funcref: 'null' };
/** 一个算式。wrap：i32 的加减还没有回绕（用到的地方再 | 0）；bool：比较的结果；locals / mem / glob：读了什么（被改之前要先存下来） */
interface E { s: string; p: number; ty: Ty; /** 常量正好是一段文字的地址：旁边的注释 */ note?: string; wrap?: boolean; bool?: boolean; lit?: bigint; locals?: Set<number>; mem?: boolean; glob?: boolean }
interface Frame { kind: 'func' | 'block' | 'loop' | 'if'; label: string; results: Ty[]; vars: string[]; height: number; used: boolean; at: number; dead: boolean; /** 进来以前就走不到的 */ skipped?: boolean; /** if 的前一半（else 以前）是不是走不到头 */ firstDead?: boolean }

/** 算式的优先级：数大的先算 */
const P = { top: 20, unary: 15, mul: 13, add: 12, shift: 11, rel: 10, eq: 9, and: 8, xor: 7, or: 6, cond: 3 };
class No extends Error {}

const HELPERS: Record<string, string> = {
  get8: 'const get8 = (p) => view.getUint8(p >>> 0);', get8s: 'const get8s = (p) => view.getInt8(p >>> 0);',
  get16: 'const get16 = (p) => view.getUint16(p >>> 0, true);', get16s: 'const get16s = (p) => view.getInt16(p >>> 0, true);',
  get32: 'const get32 = (p) => view.getInt32(p >>> 0, true);', get64: 'const get64 = (p) => view.getBigInt64(p >>> 0, true);',
  getF32: 'const getF32 = (p) => view.getFloat32(p >>> 0, true);', getF64: 'const getF64 = (p) => view.getFloat64(p >>> 0, true);',
  set8: 'const set8 = (p, v) => view.setUint8(p >>> 0, v & 255);', set16: 'const set16 = (p, v) => view.setUint16(p >>> 0, v & 65535, true);',
  set32: 'const set32 = (p, v) => view.setInt32(p >>> 0, v, true);', set64: 'const set64 = (p, v) => view.setBigInt64(p >>> 0, v, true);',
  setF32: 'const setF32 = (p, v) => view.setFloat32(p >>> 0, v, true);', setF64: 'const setF64 = (p, v) => view.setFloat64(p >>> 0, v, true);',
  rotl: 'const rotl = (x, n) => (x << n) | (x >>> (32 - (n & 31)) % 32 * 1) & (n & 31 ? -1 : 0);',
  ctz: 'const ctz = (x) => (x ? 31 - Math.clz32(x & -x) : 32);',
  popcnt: 'const popcnt = (x) => { let n = 0; for (x >>>= 0; x; x >>>= 1) n += x & 1; return n; };',
  i64: 'const i64 = (x) => BigInt.asIntN(64, x);', u64: 'const u64 = (x) => BigInt.asUintN(64, x);',
  low32: 'const low32 = (x) => Number(BigInt.asIntN(32, x));',
  rotl64: 'const rotl64 = (x, n) => i64((u64(x) << (n & 63n)) | (u64(x) >> ((64n - (n & 63n)) & 63n)));',
  clz64: 'const clz64 = (x) => { const s = u64(x).toString(2); return x === 0n ? 64n : BigInt(64 - s.length); };',
  ctz64: 'const ctz64 = (x) => { if (x === 0n) return 64n; let n = 0n; for (let v = u64(x); !(v & 1n); v >>= 1n) n++; return n; };',
  popcnt64: "const popcnt64 = (x) => BigInt(u64(x).toString(2).replace(/0/g, '').length);",
  trap: "const trap = (why) => { throw new Error(why); };",
  divS: 'const divS = (a, b) => (b === 0 ? trap(\'除以 0\') : a === -2147483648 && b === -1 ? trap(\'超出范围\') : (a / b) | 0);', div64: 'const div64 = (a, b) => (a === -(1n << 63n) && b === -1n ? trap(\'超出范围\') : a / b);', divU: 'const divU = (a, b) => (b === 0 ? trap(\'除以 0\') : ((a >>> 0) / (b >>> 0)) | 0);',
  remS: 'const remS = (a, b) => (b === 0 ? trap(\'除以 0\') : (a % b) | 0);', remU: 'const remU = (a, b) => (b === 0 ? trap(\'除以 0\') : ((a >>> 0) % (b >>> 0)) | 0);',
  toI32: "const toI32 = (x, lo, hi, sat) => { if (x !== x) return sat ? 0 : trap('不是数'); const n = Math.trunc(x); if (n < lo) return sat ? lo | 0 : trap('超出范围'); if (n > hi) return sat ? hi | 0 : trap('超出范围'); return n | 0; };",
  toI64: "const toI64 = (x, lo, hi, sat) => { if (x !== x) return sat ? 0n : trap('不是数'); if (Math.abs(x) === Infinity) return sat ? i64(x < 0 ? lo : hi) : trap('超出范围'); const n = BigInt(Math.trunc(x)); if (n < lo) return sat ? i64(lo) : trap('超出范围'); if (n > hi) return sat ? i64(hi) : trap('超出范围'); return i64(n); };",
  nearest: 'const nearest = (x) => { const f = Math.floor(x), d = x - f; return d < 0.5 ? f : d > 0.5 ? f + 1 : f % 2 ? f + 1 : f; };',
  bits: 'const bits = new DataView(new ArrayBuffer(8));',
  i32bits: 'const i32bits = (x) => (bits.setFloat32(0, x), bits.getInt32(0));', f32bits: 'const f32bits = (x) => (bits.setInt32(0, x), bits.getFloat32(0));',
  i64bits: 'const i64bits = (x) => (bits.setFloat64(0, x), bits.getBigInt64(0));', f64bits: 'const f64bits = (x) => (bits.setBigInt64(0, x), bits.getFloat64(0));',
  grow: 'const grow = (n) => { const had = mem.length >>> 16; if (had + (n >>> 0) > MAX_PAGES) return -1; const m = new Uint8Array(mem.length + (n >>> 0) * 65536); m.set(mem); mem = m; view = new DataView(m.buffer); return had; };',
  fill: 'const fill = (p, v, n) => { p >>>= 0; n >>>= 0; if (p + n > mem.length) trap(\'内存越界\'); mem.fill(v & 255, p, p + n); };',
  copy: 'const copy = (to, from, n) => { to >>>= 0; from >>>= 0; n >>>= 0; if (to + n > mem.length || from + n > mem.length) trap(\'内存越界\'); mem.copyWithin(to, from, from + n); };',
};
HELPERS.growTable = 'const growTable = (list, value, n) => { const had = list.length; for (let i = 0; i < n; i++) list.push(value); return had; };';
const NEEDS: Record<string, string[]> = { rotl64: ['i64', 'u64'], clz64: ['u64'], ctz64: ['u64'], popcnt64: ['u64'], divS: ['trap'], div64: ['trap'], divU: ['trap'], remS: ['trap'], remU: ['trap'], toI32: ['trap'], toI64: ['trap', 'i64'], i32bits: ['bits'], f32bits: ['bits'], i64bits: ['bits'], f64bits: ['bits'], fill: ['trap'], copy: ['trap'] };
HELPERS.rotl = 'const rotl = (x, n) => (x << (n & 31)) | (n & 31 ? x >>> (32 - (n & 31)) : 0);';

const isName = (s: string): boolean => /^[A-Za-z_$][\w$]*$/.test(s) && !/^(?:break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|function|if|implements|import|in|instanceof|interface|let|new|null|package|private|protected|public|return|static|super|switch|this|throw|true|try|typeof|var|void|while|with|yield|await|eval|arguments|undefined|NaN|Infinity|mem|view|table\d*|imports|MAX_PAGES|put|spare|newRoom|newText|readText|readBack|rows|got|ret|size|console|Buffer|Math|BigInt|Number|String|Object|Array|Date|Error|JSON|Uint8Array|ArrayBuffer|DataView|TextEncoder|TextDecoder|atob)$/.test(s) && !(s in HELPERS);

export interface WasmJs {
  code: string;
  /** 翻了几个函数 */
  functions: number;
  /** 用到了页面给的哪些函数（导入）：翻出来的代码里先返回 0 */
  imports: string[];
  /** 导出函数在代码里叫什么 */
  name: string;
  /** 参数、返回值的类型 */
  params: string[];
  results: string[];
  /** 模块自己的申请内存的函数（malloc、__wbindgen_malloc）：放参数的字符串要经过它，不然它会把那块地方再分给别人 */
  alloc?: { name: string; args: number };
  /** 代码最后先执行的导出函数（页面加载模块时也先执行它们）：和真的模块对着跑时，那边也要先执行 */
  first: string[];
}
/** 记录到的一次调用：参数、返回值，参数和返回值当地址时那里的内容；out：结果在内存里的，怎么给的（wasm-panel.ts 的 WasmCall） */
export interface WasmSeen { args: unknown[]; result: unknown; memory: { where: string; address: number; text: string; printable: boolean }[]; out?: WasmOut }
/** 太大的不翻：翻出来也没法看 */
const MAX_FUNCTIONS = 400, MAX_INSTRUCTIONS = 120_000;

class Translator {
  readonly helpers = new Set<string>();
  readonly used = new Set<number>();
  readonly imports = new Map<number, string>();
  readonly usedGlobals = new Set<number>();
  indirect = false;
  grows = false;
  private left = MAX_INSTRUCTIONS;
  private readonly names = new Map<number, string>();
  constructor(readonly m: WasmModule, private readonly bytes: Uint8Array) {
    const taken = new Set<string>();
    for (const e of m.exports) if (!this.names.has(e.index)) { let n = isName(e.name) && !/^[fgptvrL]\d+$/.test(e.name) ? e.name : 'x_' + e.name.replace(/[^\w$]+/g, '_'); while (taken.has(n)) n += '_'; taken.add(n); this.names.set(e.index, n); }
  }
  nameOf(f: number): string { return this.names.get(f) ?? 'f' + f; }
  typeOf(f: number): { params: string[]; results: string[] } { return this.m.types[this.m.funcType[f]] ?? { params: [], results: [] }; }
  help(name: string): string { if (!this.helpers.has(name)) { for (const n of NEEDS[name] ?? []) this.help(n); this.helpers.add(name); } return name; }
  /** 内存地址上是一段看得懂的文字：写在常量旁边 */
  private textAt(at: number): string {
    if (at < 64) return '';
    for (const d of this.m.data) {
      if (d.address === null || at < d.address || at >= d.address + (d.end - d.start)) continue;
      let i = d.start + (at - d.address), s = '';
      if (i > d.start && this.bytes[i - 1] >= 0x20 && this.bytes[i - 1] < 0x7f) return '';
      while (i < d.end && this.bytes[i] >= 0x20 && this.bytes[i] < 0x7f && s.length < 72) s += String.fromCharCode(this.bytes[i++]);
      return s.length >= 4 ? ' /* ' + JSON.stringify(s.length > 64 ? s.slice(0, 64) + '…' : s).replace(/\*\//g, '* /') + ' */' : '';
    }
    return '';
  }
  /** 一个函数翻成 JS。entry：就是要的那个导出函数，参数从外面来，先照 WASM 的规则转一下（4294967295 → -1） */
  fn(index: number, entry = false): string {
    const m = this.m, body = m.bodies[index - m.imported], type = this.typeOf(index), b = this.bytes;
    if (!body) throw new No('没有函数体');
    const tys = [...type.params, ...body.locals] as Ty[], name = (i: number): string => (i < type.params.length ? 'p' + i : 'v' + i);
    for (const t of tys) if (!TYPES.has(t)) throw new No('用到了 ' + t + ' 类型的变量');
    const r = new BytesReader(b, body.entry, body.end), out: { ind: number; s: string }[] = [], frames: Frame[] = [], st: E[] = [];
    let ind = 1, temps = 0, labels = 0;
    const emit = (s: string): void => { out.push({ ind, s }); };
    const top = (): Frame => frames[frames.length - 1];
    const par = (e: E, min: number): string => (e.p < min ? '(' + e.s + ')' : e.s);
    /** 当成数用：比较的结果变成 0 / 1，i32 回绕到 32 位 */
    const num = (e: E): E => (e.bool ? { ...e, s: '+(' + e.s + ')', p: P.unary, bool: false } : e.wrap ? { ...e, s: par(e, P.or + 1) + ' | 0', p: P.or, wrap: false } : e);
    /** 当成条件用 */
    const cond = (e: E): string => (e.bool ? e.s : e.ty === 'i64' ? par(e, P.eq + 1) + ' !== 0n' : num(e).s);
    const not = (e: E): string => { const c = /^(\S.*) (===|!==) (\S+)$/.exec(e.bool ? e.s : ''); return c && e.p === P.eq ? c[1] + (c[2] === '===' ? ' !== ' : ' === ') + c[3] : '!(' + cond(e) + ')'; };
    const reads = (...l: E[]): Pick<E, 'locals' | 'mem' | 'glob'> => { const locals = new Set(l.flatMap((e) => [...(e.locals ?? [])])); return { ...(locals.size ? { locals } : {}), ...(l.some((e) => e.mem) ? { mem: true } : {}), ...(l.some((e) => e.glob) ? { glob: true } : {}) }; };
    const pop = (): E => { const e = st.length > top().height ? st.pop() : undefined; if (!e) throw new No('栈对不上'); return e; };
    const save = (i: number): void => { const e = num(st[i]), t = 't' + ++temps; emit('const ' + t + ' = ' + e.s + ';'); st[i] = { s: t, p: P.top, ty: e.ty }; };
    /** 栈上读了这些东西的先存下来：马上要改它们了 */
    const flush = (when: (e: E) => boolean): void => { for (let i = 0; i < st.length; i++) if (st[i].lit === undefined && when(st[i])) save(i); };
    const all = (): void => flush((e) => !/^t\d+$/.test(e.s));
    const arg = (e: E): string => num(e).s + (e.note ?? '');
    const i32 = (s: string, p: number, from: E[], more: Partial<E> = {}): void => { st.push({ s, p, ty: 'i32', ...reads(...from), ...more }); };
    const bin = (sym: string, p: number, a: E, c: E, ty: Ty, more: Partial<E> = {}): void => { st.push({ s: par(a.bool ? num(a) : a, p) + ' ' + sym + ' ' + par(c.bool ? num(c) : c, p + 1), p, ty, ...reads(a, c), ...more }); };
    const u32 = (e: E): string => par(e.bool ? num(e) : e, P.shift) + ' >>> 0';
    const call = (s: string, results: string[]): void => {
      if (!results.length) { emit(s + ';'); return; }
      if (results.length > 1) { const l = results.map(() => 't' + ++temps); emit('const [' + l.join(', ') + '] = ' + s + ';'); l.forEach((t, i) => st.push({ s: t, p: P.top, ty: results[i] as Ty })); return; }
      const ty = results[0] as Ty, next = b[r.p];
      // 后面紧跟着存进变量、丢掉的：不用再过一道
      if (next === 0x1a) { r.p++; emit(s + ';'); return; }
      if (next === 0x21 || next === 0x22) { r.p++; const i = r.u32(); flush((e) => !!e.locals?.has(i)); emit(name(i) + ' = ' + s + ';'); if (next === 0x22) st.push({ s: name(i), p: P.top, ty, locals: new Set([i]) }); return; }
      const t = 't' + ++temps;
      emit('const ' + t + ' = ' + s + ';');
      st.push({ s: t, p: P.top, ty });
    };
    const address = (e: E, offset: number): string => { const s = e.lit !== undefined ? String(Number(BigInt.asUintN(32, e.lit)) + offset) : par(e.bool ? num(e) : e, P.add) + (offset ? ' + ' + offset : ''); return s; };
    const blockType = (): Ty[] => {
      const x = b[r.p];
      if (x === 0x40) { r.p++; return []; }
      if ((x >= 0x7c && x <= 0x7f) || x === 0x6f || x === 0x70) { r.p++; return [({ 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x6f: 'externref', 0x70: 'funcref' } as Record<number, Ty>)[x]]; }
      if (x < 0x40) { const t = m.types[Number(r.sleb(33))]; if (t && !t.params.length) return t.results as Ty[]; }
      throw new No('有带参数的块');
    };
    const enter = (kind: Frame['kind'], results: Ty[], head: (label: string) => string): void => {
      all();
      const vars = results.map(() => 'r' + ++temps);
      for (const v of vars) emit('let ' + v + ';');
      const label = 'L' + ++labels, at = out.length;
      emit(head(label));
      ind++;
      frames.push({ kind, label, results, vars, height: st.length, used: false, at, dead: false });
    };
    /** 走到块的结尾：结果存进变量 */
    const settle = (f: Frame): void => { f.vars.forEach((v, i) => { const e = st[st.length - f.vars.length + i]; if (!e || st.length - f.vars.length < f.height) throw new No('栈对不上'); emit(v + ' = ' + arg(e) + ';'); }); };
    /** 返回：几个返回值的写成数组 */
    const back = (): string => {
      const n = type.results.length, l = st.slice(st.length - n);
      if (n && l.length < n) throw new No('栈对不上');
      return 'return' + (!n ? '' : n === 1 ? ' ' + arg(l[0]) : ' [' + l.map(arg).join(', ') + ']') + ';';
    };
    const jump = (depth: number): string => {
      const f = frames[frames.length - 1 - depth];
      if (!f) throw new No('跳转对不上');
      if (f.kind === 'func') return back();
      if (f.kind === 'loop') { f.used = true; return 'continue ' + f.label + ';'; }
      f.used = true;
      // 带着结果跳出去：先把结果存进那个块的变量，和跳转写在一起
      return carry(f) + 'break ' + f.label + ';';
    };
    const carry = (f: Frame): string => f.vars.map((v, i) => { const e = st[st.length - f.vars.length + i]; if (!e) throw new No('栈对不上'); return v + ' = ' + arg(e) + '; '; }).join('');
    const die = (): void => { st.length = top().height; top().dead = true; };
    frames.push({ kind: 'func', label: '', results: type.results as Ty[], vars: [], height: 0, used: false, at: 0, dead: false });
    while (r.p < body.end) {
      if (--this.left < 0) throw new No('太大了，没有翻');
      const op = r.byte(), f = top();
      // 走不到的代码：只数块的进出
      if (f.dead && op !== 0x0b && op !== 0x05) {
        if (op === 0x02 || op === 0x03 || op === 0x04) { skipBlockType(r); frames.push({ kind: 'block', label: '', results: [], vars: [], height: st.length, used: false, at: -1, dead: true, skipped: true }); continue; }
        r.skip(op);
        continue;
      }
      if (op === 0x0b) {
        frames.pop();
        if (f.skipped) continue;
        if (f.kind === 'func') { if (!f.dead && type.results.length) emit(back()); break; }
        if (!f.dead) settle(f);
        st.length = f.height;
        if (f.kind === 'loop' && !f.dead) emit('break;');
        ind--;
        emit('}');
        this.tidy(out, f);
        for (let i = 0; i < f.vars.length; i++) st.push({ s: f.vars[i], p: P.top, ty: f.results[i] });
        // 里面每条路都走掉了、也没有跳到这里来的：后面的走不到。循环的标签是往回跳用的，跳到它不会走到后面
        if (f.kind === 'loop' ? f.dead : !f.used && f.dead && (f.kind === 'block' || f.firstDead === true)) die();
        continue;
      }
      if (op === 0x05) {
        if (f.skipped) continue;
        if (!f.dead) settle(f);
        f.firstDead = f.dead;
        st.length = f.height; f.dead = false;
        ind--; emit('} else {'); ind++;
        continue;
      }
      switch (op) {
        case 0x00: emit(this.help('trap') + "('unreachable');"); die(); continue;
        case 0x01: continue;
        case 0x02: { const t = blockType(); enter('block', t, (l) => l + ': {'); continue; }
        case 0x03: { const t = blockType(); enter('loop', t, (l) => l + ': while (true) {'); continue; }
        case 0x04: { const c = pop(), t = blockType(), s = cond(c); enter('if', t, (l) => l + ': if (' + s + ') {'); continue; }
        case 0x0c: emit(jump(r.u32())); die(); continue;
        case 0x0d: { const c = pop(), d = r.u32(), t = frames[frames.length - 1 - d], need = t && (t.vars.length > 0 || (t.kind === 'func' && type.results.length > 0)); if (need) flush((e) => e.lit === undefined && !/^[tr]\d+$/.test(e.s)); const s = cond(c), j = jump(d); emit('if (' + s + ') ' + (t?.vars.length ? '{ ' + j + ' }' : j)); continue; }
        case 0x0e: {
          const c = pop(), n = r.vec(), to = Array.from({ length: n + 1 }, () => r.u32()), by = new Map<number, number[]>();
          all();
          to.slice(0, n).forEach((d, i) => { if (d !== to[n]) { const l = by.get(d); if (l) l.push(i); else by.set(d, [i]); } });
          emit('switch (' + num(c).s + ') {'); ind++;
          for (const [d, l] of by) emit(l.map((i) => 'case ' + i + ':').join(' ') + ' ' + jump(d));
          emit('default: ' + jump(to[n])); ind--; emit('}');
          die(); continue;
        }
        case 0x0f: emit(back()); die(); continue;
        case 0x10: case 0x12: {
          const g = r.u32(), t = this.typeOf(g), args = t.params.map(() => pop()).reverse().map(arg);
          flush((e) => !!e.mem || !!e.glob);
          this.used.add(g);
          const s = (g < m.imported ? this.importOf(g) : this.nameOf(g)) + '(' + args.join(', ') + ')';
          if (op === 0x12) { emit('return ' + s + ';'); die(); } else call(s, t.results);
          continue;
        }
        case 0x11: {
          const t = m.types[r.u32()], where = this.table(r.u32());
          const c = pop(), args = (t?.params ?? []).map(() => pop()).reverse().map(arg), k = num(c).s;
          flush((e) => !!e.mem || !!e.glob);
          this.indirect = true;
          if (!t) throw new No('间接调用的类型对不上');
          for (const g of this.m.elemAt) if (JSON.stringify(this.typeOf(g.f)) === JSON.stringify(t)) this.used.add(g.f);
          call(where + '[' + k + '](' + args.join(', ') + ')', t.results);
          continue;
        }
        case 0x1a: { const e = pop(); void e; continue; }
        case 0x1b: case 0x1c: { if (op === 0x1c) { const n = r.vec(); for (let i = 0; i < n; i++) r.byte(); } const c = pop(), y = num(pop()), x = num(pop()); st.push({ s: (c.bool ? par(c, P.cond + 1) : par(num(c), P.cond + 1)) + ' ? ' + par(x, P.cond) + ' : ' + par(y, P.cond), p: P.cond, ty: x.ty, ...reads(c, x, y) }); continue; }
        case 0x20: { const i = r.u32(); st.push({ s: name(i), p: P.top, ty: tys[i], locals: new Set([i]) }); continue; }
        case 0x21: case 0x22: { const i = r.u32(), e = pop(); flush((x) => !!x.locals?.has(i)); const s = arg(e); if (s !== name(i)) emit(name(i) + ' = ' + s + ';'); if (op === 0x22) st.push({ s: name(i), p: P.top, ty: tys[i], locals: new Set([i]) }); continue; }
        case 0x23: { const i = r.u32(), g = m.globals[i]; if (!g || !TYPES.has(g.type)) throw new No('用到了特别的全局变量'); this.usedGlobals.add(i); st.push({ s: 'g' + i, p: P.top, ty: g.type as Ty, glob: true }); continue; }
        case 0x24: { const i = r.u32(), e = pop(); this.usedGlobals.add(i); flush((x) => !!x.glob); emit('g' + i + ' = ' + arg(e) + ';'); continue; }
        case 0x25: { const k = this.table(r.u32()), i = pop(); st.push({ s: k + '[' + arg(i) + ']', p: P.top, ty: 'externref', ...reads(i), mem: true }); continue; }
        case 0x26: { const k = this.table(r.u32()), v = pop(), i = pop(); flush((e) => !!e.mem); emit(k + '[' + arg(i) + '] = ' + arg(v) + ';'); continue; }
        case 0xd0: r.byte(); st.push({ s: 'null', p: P.top, ty: 'externref', lit: 0n }); continue;
        case 0xd1: { const e = pop(); i32(par(e, P.eq + 1) + ' === null', P.eq, [e], { bool: true }); continue; }
        case 0x3f: r.u32(); i32('mem.length >>> 16', P.shift, [], { mem: true }); continue;
        case 0x40: { r.u32(); const n = pop(), s = arg(n); flush((e) => !!e.mem); this.grows = true; call(this.help('grow') + '(' + s + ')', ['i32']); continue; }
        case 0x41: { const v = r.sleb(32); const note = this.textAt(Number(BigInt.asUintN(32, v))); st.push({ s: String(v), p: v < 0n ? P.unary : P.top, ty: 'i32', lit: v, ...(note ? { note } : {}) }); continue; }
        case 0x42: { const v = r.sleb(64); st.push({ s: v + 'n', p: v < 0n ? P.unary : P.top, ty: 'i64', lit: v }); continue; }
        case 0x43: case 0x44: { const d = new DataView(b.buffer, b.byteOffset + r.p, op === 0x43 ? 4 : 8), v = op === 0x43 ? d.getFloat32(0, true) : d.getFloat64(0, true); r.p += op === 0x43 ? 4 : 8; st.push({ s: Object.is(v, -0) ? '-0' : String(v), p: v < 0 || Object.is(v, -0) ? P.unary : P.top, ty: op === 0x43 ? 'f32' : 'f64', lit: 0n }); continue; }
      }
      if (op >= 0x28 && op <= 0x35) {
        const offset = r.memArg(), a = pop(), at = address(a, offset), L = (h: string, ty: Ty, wide = false): void => { const s = this.help(h) + '(' + at + ')'; st.push({ s: wide ? 'BigInt(' + s + ')' : s, p: P.top, ty, ...reads(a), mem: true }); };
        ([() => L('get32', 'i32'), () => L('get64', 'i64'), () => L('getF32', 'f32'), () => L('getF64', 'f64'), () => L('get8s', 'i32'), () => L('get8', 'i32'), () => L('get16s', 'i32'), () => L('get16', 'i32'),
          () => L('get8s', 'i64', true), () => L('get8', 'i64', true), () => L('get16s', 'i64', true), () => L('get16', 'i64', true), () => L('get32', 'i64', true),
          () => { L('get32', 'i64'); const e = st.pop()!; st.push({ ...e, s: 'BigInt(' + e.s + ' >>> 0)' }); }] as (() => void)[])[op - 0x28]();
        continue;
      }
      if (op >= 0x36 && op <= 0x3e) {
        const offset = r.memArg(), v = pop(), a = pop(), at = address(a, offset), h = ['set32', 'set64', 'setF32', 'setF64', 'set8', 'set16', 'set8', 'set16', 'set32'][op - 0x36];
        flush((e) => !!e.mem);
        // 存低 8、16 位的不用先回绕
        const s = op >= 0x3c ? this.help('low32') + '(' + v.s + ')' : op === 0x3a || op === 0x3b ? (v.bool ? num(v).s : v.s) : arg(v);
        emit(this.help(h) + '(' + at + ', ' + s + ');');
        continue;
      }
      if (this.math(op, r, { st, pop, num, par, bin, i32, u32, reads, not, arg })) continue;
      if (op === 0xfc) {
        const sub = r.u32();
        if (sub <= 7) { const a = pop(), wide = sub >= 4, un = (sub & 1) === 1; st.push({ s: this.toInt(a.s, wide, un, true), p: P.top, ty: wide ? 'i64' : 'i32', ...reads(a) }); continue; }
        if (sub === 15) { const k = this.table(r.u32()), n = pop(), v = pop(), s = this.help('growTable') + '(' + k + ', ' + arg(v) + ', ' + arg(n) + ')'; flush((e) => !!e.mem); call(s, ['i32']); continue; }
        if (sub === 16) { i32(this.table(r.u32()) + '.length', P.top, [], { mem: true }); continue; }
        if (sub === 17) { const k = this.table(r.u32()), n = pop(), v = pop(), i = pop(); flush((e) => !!e.mem); emit(k + '.fill(' + arg(v) + ', ' + arg(i) + ', ' + arg(i) + ' + ' + par(num(n), P.add + 1) + ');'); continue; }
        if (sub === 10 || sub === 11) { r.u32(); if (sub === 10) r.u32(); const n = pop(), x = pop(), d = pop(); flush((e) => !!e.mem); emit(this.help(sub === 10 ? 'copy' : 'fill') + '(' + arg(d) + ', ' + arg(x) + ', ' + arg(n) + ');'); continue; }
      }
      throw new No(op === 0xfd ? '用到了 SIMD 指令' : '有不认识的指令 0x' + op.toString(16));
    }
    // 只写过一次、马上就用的临时变量不多，留着；变量声明放在最前面
    const vars = tys.slice(type.params.length).map((t, i) => name(i + type.params.length) + ' = ' + (ZERO[t] ?? '0')), text = out.filter((l) => l.s).map((l) => '    '.repeat(l.ind) + l.s).join('\n'), seen = new Set(text.match(/\bv\d+\b/g) ?? []), need = vars.filter((v) => seen.has(v.split(' ')[0]));
    const lines: string[] = [], turn = entry ? type.params.flatMap((t, i) => (t === 'i32' ? ['p' + i + ' |= 0;'] : t === 'i64' ? ['p' + i + ' = BigInt.asIntN(64, p' + i + ');'] : t === 'f32' ? ['p' + i + ' = Math.fround(p' + i + ');'] : [])) : [];
    if (turn.length) lines.push('    ' + turn.join(' '));
    for (let i = 0; i < need.length; i += 12) lines.push('    let ' + need.slice(i, i + 12).join(', ') + ';');
    return 'function ' + this.nameOf(index) + '(' + type.params.map((_, i) => 'p' + i).join(', ') + ') {\n' + [...lines, text].filter(Boolean).join('\n') + '\n}';
  }
  /** 没人跳到的标签去掉；整个没人跳到的块拆开；只在最后回头的循环写成 do … while */
  private tidy(out: { ind: number; s: string }[], f: Frame): void {
    const head = out[f.at], body = out.slice(f.at + 1, -1), goes = (s: string): boolean => s.includes(' ' + f.label + ';');
    if (f.kind === 'block' && !f.used) { out.length = f.at; for (const l of body) out.push({ ...l, ind: l.ind - 1 }); return; }
    if (f.kind === 'if' && !f.used) head.s = head.s.slice(f.label.length + 2);
    if (f.kind !== 'loop') return;
    if (!f.used) { head.s = head.s.slice(f.label.length + 2); return; }
    const last = body[body.length - 1], before = body[body.length - 2], m = last?.s === 'break;' && before?.ind === last.ind ? /^if \((.*)\) continue (L\d+);$/.exec(before.s) : null;
    // 条件里用到循环体里面声明的临时变量的不行：while (…) 在大括号外面，看不到它
    const inner = m ? (m[1].match(/\b[tr]\d+\b/g) ?? []).some((v) => body.some((l) => l.s.startsWith('const ' + v + ' ') || l.s === 'let ' + v + ';' || (l.s.startsWith('const [') && l.s.slice(7, l.s.indexOf(']')).split(', ').includes(v)))) : false;
    if (m && !inner && m[2] === f.label && body.filter((l) => goes(l.s)).length === 1) {
      head.s = 'do {';
      out.length = f.at + 1;
      for (const l of body.slice(0, -2)) out.push(l);
      out.push({ ind: head.ind, s: '} while (' + m[1] + ');' });
    }
  }
  readonly tables = new Set<number>();
  /** 第几张表在代码里叫什么 */
  table(k: number): string { const t = this.m.tables[k]; if (!t) throw new No('用到了认不出的表'); this.tables.add(k); return 'table' + (k || ''); }
  importOf(f: number): string {
    const had = this.imports.get(f);
    if (had) return had;
    const i = this.m.importList[f], had2 = new Set(this.imports.values());
    let n = 'imports' + (/^[A-Za-z_$][\w$]*$/.test(i.name) ? '.' + i.name : '[' + JSON.stringify(i.name) + ']');
    // 两个模块里有同名的：后一个带上模块名
    if (had2.has(n)) n = 'imports[' + JSON.stringify(i.module + '.' + i.name) + ']';
    if (had2.has(n)) n = 'imports[' + JSON.stringify(i.module + '.' + i.name + '#' + f) + ']';
    this.imports.set(f, n);
    return n;
  }
  private toInt(s: string, wide: boolean, unsigned: boolean, sat: boolean): string {
    return wide ? this.help('toI64') + '(' + s + ', ' + (unsigned ? '0n, 18446744073709551615n' : '-9223372036854775808n, 9223372036854775807n') + ', ' + sat + ')' : this.help('toI32') + '(' + s + ', ' + (unsigned ? '0, 4294967295' : '-2147483648, 2147483647') + ', ' + sat + ')';
  }
  /** 算术、比较、转换 */
  private math(op: number, _r: BytesReader, x: { st: E[]; pop: () => E; num: (e: E) => E; par: (e: E, min: number) => string; bin: (sym: string, p: number, a: E, c: E, ty: Ty, more?: Partial<E>) => void; i32: (s: string, p: number, from: E[], more?: Partial<E>) => void; u32: (e: E) => string; reads: (...l: E[]) => Pick<E, 'locals' | 'mem' | 'glob'>; not: (e: E) => string; arg: (e: E) => string }): boolean {
    const { st, pop, num, par, bin, i32, u32, reads, not, arg } = x;
    const fn = (h: string, ty: Ty, ...l: E[]): void => { st.push({ s: (h.includes('.') || h === 'BigInt' || h === 'Number' ? h : this.help(h)) + '(' + l.map(arg).join(', ') + ')', p: P.top, ty, ...reads(...l) }); };
    const CMP = ['===', '!==', '<', '<', '>', '>', '<=', '<=', '>=', '>='];
    if (op === 0x45) { const a = pop(); if (a.bool) i32(not(a), /^!\(/.test(not(a)) ? P.unary : P.eq, [a], { bool: true }); else i32(par(num(a), P.eq + 1) + ' === 0', P.eq, [a], { bool: true }); return true; }
    if (op >= 0x46 && op <= 0x4f) {
      const c = pop(), a = pop(), k = op - 0x46, sym = CMP[k];
      if (k < 2) { bin(sym, P.eq, num(a), num(c), 'i32', { bool: true }); return true; }
      if (k % 2 === 0) { bin(sym, P.rel, num(a), num(c), 'i32', { bool: true }); return true; }
      const side = (e: E): string => (e.lit !== undefined ? String(BigInt.asUintN(32, e.lit)) : '(' + u32(e) + ')');
      i32(side(a) + ' ' + sym + ' ' + side(c), P.rel, [a, c], { bool: true }); return true;
    }
    if (op === 0x50) { const a = pop(); i32(par(a, P.eq + 1) + ' === 0n', P.eq, [a], { bool: true }); return true; }
    if (op >= 0x51 && op <= 0x5a) {
      const c = pop(), a = pop(), k = op - 0x51, sym = CMP[k];
      if (k < 2 || k % 2 === 0) { bin(sym, k < 2 ? P.eq : P.rel, a, c, 'i32', { bool: true }); return true; }
      const side = (e: E): string => (e.lit !== undefined ? BigInt.asUintN(64, e.lit) + 'n' : this.help('u64') + '(' + e.s + ')');
      i32(side(a) + ' ' + sym + ' ' + side(c), P.rel, [a, c], { bool: true }); return true;
    }
    if (op >= 0x5b && op <= 0x66) { const c = pop(), a = pop(), k = (op - 0x5b) % 6; bin(['===', '!==', '<', '>', '<=', '>='][k], k < 2 ? P.eq : P.rel, a, c, 'i32', { bool: true }); return true; }
    if (op === 0x67) { fn('Math.clz32', 'i32', pop()); return true; }
    if (op === 0x68 || op === 0x69) { fn(op === 0x68 ? 'ctz' : 'popcnt', 'i32', pop()); return true; }
    if (op >= 0x6a && op <= 0x78) {
      const c = pop(), a = pop();
      switch (op) {
        case 0x6a: {
          // a + -16 写成 a - 16
          if (c.lit !== undefined && c.lit < 0n) bin('-', P.add, a, { ...c, s: String(-c.lit), p: P.top, lit: -c.lit }, 'i32', { wrap: true }); else bin('+', P.add, a, c, 'i32', { wrap: true });
          return true;
        }
        case 0x6b: bin('-', P.add, a, c, 'i32', { wrap: true }); return true;
        case 0x6c: fn('Math.imul', 'i32', a, c); return true;
        case 0x6d: fn('divS', 'i32', a, c); return true;
        case 0x6e: fn('divU', 'i32', a, c); return true;
        case 0x6f: fn('remS', 'i32', a, c); return true;
        case 0x70: fn('remU', 'i32', a, c); return true;
        case 0x71: bin('&', P.and, a, c, 'i32'); return true;
        case 0x72: bin('|', P.or, a, c, 'i32'); return true;
        case 0x73: if (c.lit === -1n) i32('~' + par(num(a), P.unary), P.unary, [a]); else bin('^', P.xor, a, c, 'i32'); return true;
        case 0x74: bin('<<', P.shift, a, c, 'i32'); return true;
        case 0x75: bin('>>', P.shift, a, c, 'i32'); return true;
        case 0x76: bin('>>>', P.shift, a, c, 'i32', c.lit !== undefined && (c.lit & 31n) !== 0n ? {} : { wrap: true }); return true;
        case 0x77: fn('rotl', 'i32', a, c); return true;
        case 0x78: fn('rotl', 'i32', a, c.lit !== undefined ? { ...c, s: String((32n - (c.lit & 31n)) & 31n), p: P.top, lit: (32n - (c.lit & 31n)) & 31n } : { ...c, s: '32 - ' + par(num(c), P.add + 1), p: P.add, wrap: true }); return true;
      }
    }
    if (op >= 0x79 && op <= 0x7b) { fn(['clz64', 'ctz64', 'popcnt64'][op - 0x79], 'i64', pop()); return true; }
    if (op >= 0x7c && op <= 0x8a) {
      const c = pop(), a = pop(), I = (s: string): void => { st.push({ s: this.help('i64') + '(' + s + ')', p: P.top, ty: 'i64', ...reads(a, c) }); }, two = (sym: string, p: number): string => par(a, p) + ' ' + sym + ' ' + par(c, p + 1);
      const shift = c.lit !== undefined ? (c.lit & 63n) + 'n' : '(' + par(c, P.and + 1) + ' & 63n)', U = (e: E): string => this.help('u64') + '(' + e.s + ')';
      switch (op) {
        case 0x7c: I(two('+', P.add)); return true;
        case 0x7d: I(two('-', P.add)); return true;
        case 0x7e: I(two('*', P.mul)); return true;
        case 0x7f: fn('div64', 'i64', a, c); return true;
        case 0x80: I(U(a) + ' / ' + U(c)); return true;
        case 0x81: I(two('%', P.mul)); return true;
        case 0x82: I(U(a) + ' % ' + U(c)); return true;
        case 0x83: bin('&', P.and, a, c, 'i64'); return true;
        case 0x84: bin('|', P.or, a, c, 'i64'); return true;
        case 0x85: bin('^', P.xor, a, c, 'i64'); return true;
        case 0x86: I(par(a, P.shift) + ' << ' + shift); return true;
        case 0x87: st.push({ s: par(a, P.shift) + ' >> ' + shift, p: P.shift, ty: 'i64', ...reads(a, c) }); return true;
        case 0x88: I(U(a) + ' >> ' + shift); return true;
        case 0x89: fn('rotl64', 'i64', a, c); return true;
        case 0x8a: fn('rotl64', 'i64', a, { ...c, s: c.lit !== undefined ? ((64n - (c.lit & 63n)) & 63n) + 'n' : '64n - ' + par(c, P.add + 1), p: c.lit !== undefined ? P.top : P.add }); return true;
      }
    }
    if (op >= 0x8b && op <= 0xa6) {
      const single = op <= 0x98, k = single ? op - 0x8b : op - 0x99, ty: Ty = single ? 'f32' : 'f64', F = (s: string, ...l: E[]): void => { st.push({ s: single ? 'Math.fround(' + s + ')' : s, p: P.top, ty, ...reads(...l) }); };
      if (k <= 6) { const a = pop(); if (k === 1) st.push({ s: '-' + par(a, P.unary + 1), p: P.unary, ty, ...reads(a) }); else F((k === 5 ? this.help('nearest') : ['Math.abs', '', 'Math.ceil', 'Math.floor', 'Math.trunc', '', 'Math.sqrt'][k]) + '(' + a.s + ')', a); return true; }
      const c = pop(), a = pop();
      if (k <= 10) { const sym = ['+', '-', '*', '/'][k - 7], p = k <= 8 ? P.add : P.mul, s = par(a, p) + ' ' + sym + ' ' + par(c, p + 1); if (single) F(s, a, c); else st.push({ s, p, ty, ...reads(a, c) }); return true; }
      if (k <= 12) { F('Math.' + (k === 11 ? 'min' : 'max') + '(' + a.s + ', ' + c.s + ')', a, c); return true; }
      F('Math.abs(' + a.s + ') * (Object.is(' + c.s + ', -0) || ' + par(c, P.rel + 1) + ' < 0 ? -1 : 1)', a, c); st[st.length - 1].p = single ? P.top : P.mul; return true;
    }
    if (op >= 0xa7 && op <= 0xc4) {
      const a = pop(), push = (s: string, ty: Ty, p = P.top): void => { st.push({ s, p, ty, ...reads(a) }); }, ua = (): string => '(' + u32(a) + ')';
      switch (op) {
        case 0xa7: push(this.help('low32') + '(' + a.s + ')', 'i32'); return true;
        case 0xa8: case 0xaa: push(this.toInt(a.s, false, false, false), 'i32'); return true;
        case 0xa9: case 0xab: push(this.toInt(a.s, false, true, false), 'i32'); return true;
        case 0xac: push('BigInt(' + arg(a) + ')', 'i64'); return true;
        case 0xad: push(a.lit !== undefined ? BigInt.asUintN(32, a.lit) + 'n' : a.bool ? 'BigInt(' + a.s + ')' : 'BigInt(' + u32(a) + ')', 'i64'); return true;
        case 0xae: case 0xb0: push(this.toInt(a.s, true, false, false), 'i64'); return true;
        case 0xaf: case 0xb1: push(this.toInt(a.s, true, true, false), 'i64'); return true;
        case 0xb2: push('Math.fround(' + arg(a) + ')', 'f32'); return true;
        case 0xb3: push('Math.fround(' + u32(a) + ')', 'f32'); return true;
        case 0xb4: push('Math.fround(Number(' + a.s + '))', 'f32'); return true;
        case 0xb5: push('Math.fround(Number(' + this.help('u64') + '(' + a.s + ')))', 'f32'); return true;
        case 0xb6: push('Math.fround(' + a.s + ')', 'f32'); return true;
        case 0xb7: { const e = num(a); st.push({ ...e, ty: 'f64', lit: undefined }); return true; }
        case 0xb8: push(ua(), 'f64'); return true;
        case 0xb9: push('Number(' + a.s + ')', 'f64'); return true;
        case 0xba: push('Number(' + this.help('u64') + '(' + a.s + '))', 'f64'); return true;
        case 0xbb: st.push({ ...a, ty: 'f64' }); return true;
        case 0xbc: fn('i32bits', 'i32', a); return true;
        case 0xbd: fn('i64bits', 'i64', a); return true;
        case 0xbe: fn('f32bits', 'f32', a); return true;
        case 0xbf: fn('f64bits', 'f64', a); return true;
        case 0xc0: push(par(num(a), P.shift) + ' << 24 >> 24', 'i32', P.shift); return true;
        case 0xc1: push(par(num(a), P.shift) + ' << 16 >> 16', 'i32', P.shift); return true;
        default: push('BigInt.asIntN(' + [8, 16, 32][op - 0xc2] + ', ' + a.s + ')', 'i64'); return true;
      }
    }
    return false;
  }
}

const b64 = (b: Uint8Array): string => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const KINDS: Record<string, string> = { i32: 'i32', i64: 'i64（BigInt）', f32: 'f32', f64: 'f64' };

/**
 * 页面加载模块时先执行的导出函数（全局的数据在里面准备）：_initialize、__wasm_call_ctors。
 * emscripten 把名字压成一个字母的，认样子：没有参数、没有返回值的导出函数只有它一个
 */
function startersOf(m: WasmModule): { name: string; index: number }[] {
  const own = m.exports.filter((e) => e.index >= m.imported), named = own.filter((e) => /^(_initialize|__wasm_call_ctors)$/.test(e.name));
  if (named.length) return named;
  const plain = own.filter((e) => { const t = m.types[m.funcType[e.index]]; return !!t && !t.params.length && !t.results.length; });
  return plain.length === 1 && own.length > 1 && own.every((e) => e.name.length <= 2) ? plain : [];
}

/** 一个导出函数翻成能运行的 JS；翻不了的说明原因 */
export function wasmToJs(bytes: Uint8Array, exportName: string): WasmJs | { no: string } {
  let m: WasmModule;
  try { m = readModule(bytes); } catch (e: any) { return { no: '模块读不出来：' + String(e?.message ?? e) }; }
  const exp = m.exports.find((e) => e.name === exportName);
  if (!exp) return { no: '没有这个导出函数' };
  if (exp.index < m.imported) return { no: '它就是页面给模块的一个函数，不在模块里' };
  const t = new Translator(m, bytes), done = new Map<number, string>(), type = t.typeOf(exp.index);
  const maker = type.params.includes('i32') ? m.exports.find((e) => /^(_?malloc|__wbindgen_malloc)$/.test(e.name) && e.index >= m.imported && e.index !== exp.index && t.typeOf(e.index).params.every((p) => p === 'i32') && t.typeOf(e.index).params.length <= 2 && t.typeOf(e.index).results.join() === 'i32') : undefined;
  // 模块加载时先执行的：不执行它，全局的数据可能还没准备好
  const starters = startersOf(m).filter((e) => e.index !== exp.index), first = [...(m.start !== null ? [m.start] : []), ...starters.map((e) => e.index)];
  try {
    const todo = [exp.index, ...first, ...(maker ? [maker.index] : [])];
    while (todo.length) {
      const f = todo.shift()!;
      if (done.has(f) || f < m.imported) continue;
      if (done.size >= MAX_FUNCTIONS) return { no: '它用到的函数超过 ' + MAX_FUNCTIONS + ' 个，翻出来也没法看' };
      done.set(f, '');
      try { done.set(f, t.fn(f, f === exp.index)); } catch (e) {
        if (!(e instanceof No)) throw e;
        // 只有用得到的那个导出函数翻不了才算失败；别的写成会报错的，走到那里才知道
        if (f === exp.index || /太大了/.test(e.message)) return { no: (f === exp.index ? '' : '它调用的 ' + t.nameOf(f) + ' ') + e.message };
        done.set(f, 'function ' + t.nameOf(f) + '() {\n    ' + t.help('trap') + '(' + JSON.stringify(t.nameOf(f) + ' 没有翻出来：' + e.message) + ');\n}');
      }
      for (const g of t.used) if (!done.has(g)) todo.push(g);
    }
  } catch (e: any) { return { no: '翻的时候出错：' + String(e?.message ?? e) }; }
  const L: string[] = [], algos = wasmAlgos(bytes), uses = [...(algos.byExport.get(exportName) ?? []), ...(algos.maybe.get(exportName) ?? [])];
  L.push('// WASM 的导出函数 ' + exportName + '(' + type.params.map((p) => KINDS[p] ?? p).join(', ') + ')' + (type.results.length ? ' → ' + type.results.map((p) => KINDS[p] ?? p).join(', ') : '') + '，翻成了 JS' + (done.size > 1 ? '，连同它用到的 ' + (done.size - 1) + ' 个函数' : ''));
  if (uses.length) L.push('// 里面用到：' + uses.join('、'));
  L.push('// p0、p1… 是参数，v… 是局部变量，g… 是全局变量，get32(地址) / set32(地址, 值) 读写内存；字符串要先放进内存、传地址');
  // 要看的函数放最前面，它调用的接在后面；内存、小函数、数据是运行要用的，放在最后（函数声明会提升，先后没有关系）
  for (const [, s] of done) L.push('', s);
  L.push('', '// ── 下面是运行要用的：内存、小函数、模块里的数据 ──');
  const pages = m.memory?.min ?? 0;
  if (t.grows) L.push('const MAX_PAGES = ' + Math.min(m.memory?.max ?? 65536, 65536) + ';');
  L.push((t.grows ? 'let' : 'const') + ' mem = new Uint8Array(' + pages + ' * 65536);' + (pages >= 16 ? ' // ' + Math.round(pages / 16) + ' MB' : ''), (t.grows ? 'let' : 'const') + ' view = new DataView(mem.buffer);');
  for (const h of t.helpers) L.push(HELPERS[h]);
  for (const i of [...t.usedGlobals].sort((a, b) => a - b)) L.push('let g' + i + ' = ' + (m.globals[i].value ?? (ZERO[m.globals[i].type] ?? '0')) + ';' + (m.globals[i].value === null ? ' // 初始值由页面给' : ''));
  if (t.imports.size) {
    L.push('', '// 模块要页面提供的函数：这里先返回 0，用得到的照页面的补上', 'const imports = {');
    for (const [f, s] of t.imports) { const ty = t.typeOf(f).results[0], k = s.startsWith('imports[') ? s.slice(8, -1) : s.slice(8); L.push('    ' + k + ': (' + t.typeOf(f).params.map((_, i) => 'a' + i).join(', ') + ') => ' + (!ty ? '{}' : /now/i.test(k) && ty === 'f64' ? 'Date.now()' : ZERO[ty] ?? '0') + ','); }
    L.push('};');
  }
  for (const k of [...t.tables].sort((a, b) => a - b)) if (m.tables[k].type === 'externref' || !t.indirect) L.push('', '// 放 JS 对象的表', 'const table' + (k || '') + ' = new Array(' + m.tables[k].min + ').fill(null);');
  if (t.indirect) { const list = m.elemAt.filter((e) => done.has(e.f) || e.f < m.imported && t.imports.has(e.f)); L.push('', '// 函数表：间接调用按下标从这里取', 'const table = [];', ...list.map((e) => 'table[' + e.at + '] = ' + (e.f < m.imported ? t.importOf(e.f) : t.nameOf(e.f)) + ';')); }
  const data = m.data.filter((d) => d.address !== null && d.end > d.start);
  if (data.length) {
    L.push('', '// 模块里的数据（字符串、查找表）：放到内存的这些地址', "const put = (at, text) => mem.set(typeof Buffer === 'undefined' ? Uint8Array.from(atob(text), (c) => c.charCodeAt(0)) : Buffer.from(text, 'base64'), at);");
    for (const d of data) L.push('put(' + d.address + ', ' + JSON.stringify(b64(bytes.subarray(d.start, d.end))) + ');');
  }
  if (first.length) L.push('', '// 模块加载时先执行的', ...first.filter((f) => f >= m.imported).map((f) => t.nameOf(f) + '();'));
  return { code: L.join('\n') + '\n', functions: done.size, imports: [...t.imports.keys()].map((f) => m.importList[f].module + '.' + m.importList[f].name), name: t.nameOf(exp.index), params: type.params, results: type.results, first: starters.map((e) => e.name), ...(maker ? { alloc: { name: t.nameOf(maker.index), args: t.typeOf(maker.index).params.length } } : {}) };
}

/** 返回的文字这么长、又没有给出长度的，可能只记了开头：只比开头 */
const TEXT_KEPT = 200;
const value = (v: unknown, type: string): string | null => (type === 'i64' ? (typeof v === 'bigint' ? v + 'n' : typeof v === 'number' || (typeof v === 'string' && /^-?\d+$/.test(v)) ? v + 'n' : null) : typeof v === 'number' ? (Object.is(v, -0) ? '-0' : String(v)) : null);
const sizeOf = (s: string): number => new TextEncoder().encode(s).length;
/** 结果写进传入的地方的：第几个参数是那个地方 */
const roomAt = (c: WasmSeen): number => (c.out?.how === 'pair' ? 0 : c.out?.how === 'arg' ? c.out.arg ?? -1 : -1);
/**
 * 一次调用的各个参数怎么写：指向文字的写成 newText("…")，后面跟着它的长度的（Rust 的字符串末尾没有 0）只取这么长；放结果的地方写成 ret；别的照数写。
 * 有一个像地址、那里又不是文字的（二进制），或者文字没读完整的：不能照着再跑一遍，null
 */
function argsOf(js: WasmJs, c: WasmSeen): string[] | null {
  if (c.args.length !== js.params.length) return null;
  const out: string[] = [], room = roomAt(c);
  for (const [i, x] of c.args.entries()) {
    const v = value(x, js.params[i]), at = c.memory.find((m) => m.where === '参数 ' + (i + 1));
    if (v === null) return null;
    if (i === room) { out.push('ret'); continue; }
    // 1024 以下的是长度、个数这些，不是地址
    if (js.params[i] !== 'i32' || typeof x !== 'number' || x < 1024 || !at) { out.push(v); continue; }
    const next = c.args[i + 1], whole = at.printable ? sizeOf(at.text) : 0;
    if (!at.printable) return null;
    if (typeof next === 'number' && next > 0 && next <= whole) { const cut = new TextDecoder().decode(new TextEncoder().encode(at.text).slice(0, next)); if (sizeOf(cut) !== next) return null; out.push('newText(' + JSON.stringify(cut) + ')'); continue; }
    // 记录时一处最多只留 256 个字节（认出是完整文字的除外）：正好这么长的当成没读完
    if (whole === 256) return null;
    out.push('newText(' + JSON.stringify(at.text) + ')');
  }
  return out;
}
export const usableCalls = (js: WasmJs, calls: readonly WasmSeen[]): WasmSeen[] => calls.filter((c) => argsOf(js, c) !== null && (!c.out || c.out.n <= 65536)).slice(0, 4);
/** 怎么把结果读成文字（got 是返回的）；返回的就是要的数：null */
function readOut(c: WasmSeen): string | null {
  const o = c.out;
  if (!o) return c.memory.some((m) => m.where === '返回值' && m.printable) ? 'readText(got)' : null;
  const read = o.s !== undefined ? 'readText(' : 'readHex(';
  return o.how === 'ptr' ? 'readText(got)' : o.how === 'pair' ? read + '...readBack(ret))' : o.how === 'multi' ? read + 'got[0], got[1])' : o.how === 'packed' ? read + 'Number(BigInt.asUintN(64, got) >> 32n), Number(got & 0xffffffffn))' : read + 'ret, ' + (typeof c.result === 'number' && c.result === o.n ? 'got' : o.n) + ')';
}
/** 页面里的结果；短的才完整 */
const seenOut = (c: WasmSeen): { text: string; whole: boolean } | null => { const m = c.out ? null : c.memory.find((x) => x.where === '返回值' && x.printable); return c.out ? { text: c.out.s ?? c.out.h ?? '', whole: true } : m ? { text: m.text, whole: m.text.length < TEXT_KEPT } : null; };
/**
 * 翻出来的代码加上放字符串、读字符串的小函数；记录到调用的，把那几次的参数写成例子，运行就看得到结果。
 * asCheck：不打印，把每次的返回值和读出来的结果收成数组（沙箱里核对用）
 */
export function wasmJsProgram(js: WasmJs, calls: readonly WasmSeen[], asCheck = false): string {
  const list = usableCalls(js, calls), args = list.map((c) => argsOf(js, c)!), reads = list.map(readOut), rust = js.alloc?.name === '__wbindgen_malloc', back = rust && !js.results.length && js.params[0] === 'i32', uses = (s: string): boolean => reads.some((x) => x?.includes(s));
  const L = [js.code.trimEnd(), '', '// 在内存里要一块地方，返回它的地址' + (js.alloc ? '（模块自己的 ' + js.alloc.name + '）' : ''),
    ...(js.alloc ? ['const newRoom = (size) => ' + js.alloc.name + '(size' + (js.alloc.args > 1 ? ', 8' : '') + ');'] : ['let spare = Math.max(0, mem.length - 16384);', 'function newRoom(size) { const at = spare; spare += (size + 7) & -8; return at; }']),
    '// 把一段文字放进内存（末尾补 0），返回它的地址', 'function newText(text) {', '    const b = new TextEncoder().encode(text), at = newRoom(b.length + 1);', '    mem.set(b, at); mem[at + b.length] = 0;', '    return at;', '}',
    '// 从内存里读一段文字；不给长度就读到 0 为止', 'function readText(at, size) {', '    at >>>= 0;', '    const end = size === undefined ? mem.indexOf(0, at) : at + size;', '    return new TextDecoder().decode(mem.slice(at, end < 0 ? mem.length : end));', '}',
    ...(uses('readHex') ? ['// 读一段字节，写成十六进制', 'const readHex = (at, size) => Array.from(mem.slice(at >>> 0, (at >>> 0) + size), (b) => b.toString(16).padStart(2, \'0\')).join(\'\');'] : []),
    ...(uses('readBack') || back ? ['// Rust 的函数把结果的地址、长度写在第一个参数指的地方', 'const readBack = (ret) => [view.getInt32(ret, true), view.getInt32(ret + 4, true)];'] : [])];
  if (asCheck) L.push('const rows = [];');
  list.forEach((c, i) => {
    const how = reads[i], seen = seenOut(c), want = js.results.length === 1 ? value(c.result, js.results[0]) : null, room = roomAt(c);
    L.push('', '// 记录到的第 ' + (i + 1) + ' 次调用', '{', ...(room >= 0 ? ['    const ret = newRoom(' + (c.out!.how === 'pair' ? 16 : Math.max(64, c.out!.n + 1)) + ');'] : []), '    const got = ' + js.name + '(' + args[i].join(', ') + ');');
    if (asCheck) L.push('    rows.push([String(got), ' + (how ?? 'null') + ']);');
    // 结果在内存里的：地址和页面里的不一样没关系，看内容
    else if (how && seen) L.push('    console.log(' + how + '); // 页面里是 ' + JSON.stringify(seen.text.length <= 400 ? seen.text : seen.text.slice(0, 400) + '…').replace(/\u2028|\u2029/g, ' '));
    else L.push('    console.log(got);' + (want !== null ? ' // 页面里是 ' + want : ''));
    L.push('}');
  });
  if (!list.length && !asCheck) {
    // Rust 的字符串传地址和长度；两个两个配，单出来的是对象的地址
    const rest = js.params.slice(back ? 1 : 0), one = (p: string): string => (p === 'i64' ? '0n' : p === 'i32' ? 'newText("文字")' : '0'), pairs = rust ? [...(rest.length % 2 ? ['0'] : []), ...Array.from({ length: rest.length >> 1 }, () => 'newText("abc"), 3')] : rest.map(one);
    L.push('', back ? '// 例子：const ret = newRoom(16); ' + js.name + '(' + ['ret', ...pairs].join(', ') + '); console.log(readText(...readBack(ret)));' : '// 例子：' + js.name + '(' + pairs.join(', ') + ')，返回的是地址就用 readText(…) 读');
  }
  if (asCheck) L.push('return rows;');
  return L.join('\n') + '\n';
}
/**
 * 这几次和记录到的一样不一样：结果在内存里的比那里的内容（内存怎么分的和页面里不同，地址可以不一样），别的比返回值。
 * 返回值像个地址、那里又不是文字的比不了，不算在里面
 */
export function sameAsSeen(js: WasmJs, calls: readonly WasmSeen[], rows: unknown): { same: number; of: number; bad: string } {
  const list = usableCalls(js, calls), got = Array.isArray(rows) ? rows as [string, string | null][] : [];
  let same = 0, of = 0, bad = '';
  list.forEach((c, i) => {
    const seen = seenOut(c), r = got[i];
    if (!r || (!seen && (!js.results.length || (typeof c.result === 'number' && c.result >= 1024 && c.memory.some((m) => m.where === '返回值'))))) return;
    of++;
    const ok = seen ? (seen.whole ? r[1] === seen.text : (r[1] ?? '').startsWith(seen.text)) : r[0] === String(c.result);
    if (ok) same++; else bad ||= '第 ' + (i + 1) + ' 次：翻出来的 ' + (seen ? JSON.stringify((r[1] ?? '').slice(0, 80)) : r[0]) + '，记录到的 ' + (seen ? JSON.stringify(seen.text.slice(0, 80)) : String(c.result));
  });
  return { same, of, bad };
}

/**
 * 在沙箱里跑的核对程序：真的模块和翻出来的 JS，喂一样的参数、一样的内存，比返回值和整段内存。页面给的函数两边都用返回 0 的替身。
 * 先跑 JS 那边，循环有上限：随便给的参数可能让它转几百万圈，转太多的那一组不算；JS 跑得完的，真的 WASM 一定跑得完。
 * 模块有自己的 malloc 的，前一半照习惯给：文字放进它申请的地方（Rust 的跟着长度，第一个参数是放结果的地方），后一半随便给
 */
export function wasmJsCheck(bytes: Uint8Array, exportName: string, js: WasmJs, groups = 8): string {
  const m = readModule(bytes), result = (i: number): string => m.types[m.funcType[i]]?.results[0] ?? '';
  const limited = js.code.replace(/=> Date\.now\(\)/g, '=> 0').replace(/(while \(true\) \{|do \{)$/gm, "$1 if (++__n > 400000) throw new Error('__long');") + '\nreturn { f: ' + js.name + ', mem: () => mem, alloc: ' + (js.alloc?.name ?? 'null') + ' };';
  const data = m.data.reduce((a, d) => Math.max(a, (d.address ?? 0) + d.end - d.start), 1);
  return `(function () {
  var bytes = Uint8Array.from(atob(${JSON.stringify(b64(bytes))}), function (c) { return c.charCodeAt(0); }), mod = new WebAssembly.Module(bytes), make = new Function('var __n = 0;\\n' + ${JSON.stringify(limited)});
  var kinds = ${JSON.stringify(m.importList.map((x, i) => [x.module, x.name, result(i)]))}, params = ${JSON.stringify(js.params)}, alloc = ${JSON.stringify(js.alloc ?? null)}, rust = ${js.alloc?.name === '__wbindgen_malloc'}, back = ${!js.results.length && js.params[0] === 'i32'}, seed = 7, same = 0, tried = 0, failed = 0, bad = '';
  function rnd(n) { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; }
  function stubs() {
    var o = {};
    WebAssembly.Module.imports(mod).forEach(function (x) {
      var k = kinds.find(function (y) { return y[0] === x.module && y[1] === x.name; }), t = k ? k[2] : '';
      (o[x.module] = o[x.module] || {})[x.name] = x.kind === 'function' ? function () { return t === 'i64' ? 0n : t === 'externref' ? null : 0; }
        : x.kind === 'memory' ? new WebAssembly.Memory(${JSON.stringify({ initial: m.memory?.min ?? 1, ...(m.memory?.max != null ? { maximum: m.memory.max } : {}) })}) : x.kind === 'table' ? new WebAssembly.Table({ initial: ${Math.max(1, ...m.tables.map((t) => t.min))}, element: 'anyfunc' }) : new WebAssembly.Global({ value: 'i32', mutable: false }, 0);
    });
    return o;
  }
  function run(f, args) { try { return [0, String(f.apply(null, args))]; } catch (e) { return [e instanceof ReferenceError || (e instanceof TypeError && !/not a function/.test(e.message)) ? 2 : 1, String(e && e.message)]; } }
  function plain(t, base) { return t === 'i64' ? BigInt(rnd(1 << 20)) : t === 'i32' ? [base + rnd(8) * 64, rnd(60), base + 512 + rnd(8) * 16][rnd(3)] : t === 'externref' ? 'text' + rnd(9) : rnd(1000) / 8; }
  function usual(i, mine, ex, mems) {
    var room = function (b) { var n = b.length || 1, a = alloc.args > 1 ? mine.alloc(n, rust ? 1 : 8) : mine.alloc(n), x = alloc.args > 1 ? ex[alloc.name](n, rust ? 1 : 8) : ex[alloc.name](n); if (a !== x) throw new Error('申请内存给的地址不一样'); mine.mem().set(b, a >>> 0); new Uint8Array(mems[0].buffer).set(b, a >>> 0); return a; };
    var letters = ['abcdefghijklmnopqrstuvwxyz0123456789', '0123456789abcdef', 'page=1&kw=abc'][i % 3], text = function () { var n = [11, 16, 32, 45, 16, 1, 24][rnd(7)], b = []; while (b.length < n) b.push(letters.charCodeAt(rnd(letters.length))); return b; };
    var out = [], k = 0;
    if (rust && back) { out.push(room(new Array(16).fill(0))); k = 1; }
    while (k < params.length) {
      if (params[k] !== 'i32') { out.push(plain(params[k++], 0)); continue; }
      var b = text();
      if (rust && params[k + 1] === 'i32') { out.push(room(b), b.length); k += 2; } else if (rust) { out.push(rnd(60)); k++; } else { out.push(room(b.concat(0))); k++; }
    }
    return out;
  }
  for (var i = 0; i < ${groups * 2} && same < ${groups} && !bad; i++) {
    var o = stubs(), ex = new WebAssembly.Instance(mod, o).exports, mine = make(), mems = Object.values(ex).concat(Object.values(o).flatMap(function (x) { return Object.values(x); })).filter(function (x) { return x instanceof WebAssembly.Memory; });
    ${JSON.stringify(js.first)}.forEach(function (k) { ex[k](); });
    var size = mine.mem().length, base = Math.max(0, Math.min(size - 4096, Math.ceil(${data} / 65536) * 65536));
    for (var k = 0; k < 1024 && size >= 4096; k++) { var b = rnd(8) ? 97 + rnd(26) : rnd(256); mine.mem()[base + k] = b; new Uint8Array(mems[0].buffer)[base + k] = b; }
    var args; try { args = alloc && i < ${Math.ceil(groups / 2)} ? usual(i, mine, ex, mems) : params.map(function (t) { return plain(t, base); }); } catch (e) { bad = '准备输入时：' + String(e && e.message); break; }
    var b1 = run(mine.f, args);
    if (b1[1] === '__long' || /call stack/i.test(b1[1])) continue;
    tried++;
    var a1 = run(ex[${JSON.stringify(exportName)}], args);
    if (b1[0] === 2) bad = '翻出来的代码有错：' + b1[1];
    else if (a1[0] !== b1[0] || (a1[0] === 0 && a1[1] !== b1[1])) bad = '参数 ' + args.map(String).join(', ') + '：真的 ' + (a1[0] ? '出错（' + a1[1] + '）' : a1[1]) + '，翻出来的 ' + (b1[0] ? '出错（' + b1[1] + '）' : b1[1]);
    else if (a1[0] === 0 && mems.length) { var x = new Uint8Array(mems[0].buffer), y = mine.mem(), at = x.length === y.length ? x.findIndex(function (v, n) { return v !== y[n]; }) : 0; if (at >= 0) bad = '参数 ' + args.map(String).join(', ') + '：内存 0x' + at.toString(16) + ' 不一样'; }
    if (!bad) { same++; if (a1[0]) failed++; }
  }
  return JSON.stringify({ same: same, tried: tried, failed: failed, bad: bad });
})()`;
}
