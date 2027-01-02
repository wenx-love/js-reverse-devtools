/**
 * 2027-01-02 WASM 升级：WASM 函数收的、给的字符串都在它的内存里，参数和返回值只是地址。记录调用的时候把那里的内容一起读出来
 * （读内存在 extension/debugger/wasm-frames.ts），这里只管看读到的字节是什么。原来只记地址，字段的值和这次调用对不上；
 * Rust 编的函数返回字符串时签名上没有返回值，根本没有记。
 *
 * 结果有几种给法（都是真实网站上的）：
 *   ptr     返回一个地址，文字到 0 为止（C / emscripten）
 *   pair    没有返回值，第一个参数指的地方写着「地址、长度」（Rust / wasm-bindgen）
 *   multi   一次返回地址、长度（新的 wasm-bindgen）
 *   packed  一个 i64：高 32 位是地址，低 32 位是长度（TinyGo）
 *   arg     写进第 arg 个参数指的缓冲区（C 的 encrypt(in, len, out)）
 */
export interface WasmOut { how: 'ptr' | 'pair' | 'multi' | 'packed' | 'arg'; arg?: number; at: number; /** 占多少个字节 */ n: number; s?: string; /** 不是文字的：十六进制 */ h?: string }
/** 一个参数指的内容：文字，或者一段字节（十六进制） */
export interface WasmIn { s?: string; h?: string }
/** 读到的一处。n：给了的长度（没给是 0）；b：从 at 起的字节；zero：第一个 0 在第几个字节（没有是 -1）；start：像一段的开头（前一个字节是 0，或者地址是 4 的倍数） */
export interface WasmChunk { at: number; n: number; b: number[]; zero: number; start: boolean }

/** 比这小的是长度、个数，不是地址 */
export const WASM_LOW = 1024;
/** 比这大的不当长度 */
const SIZE_MAX = 1 << 20;
/** 第 i 个参数后面那个像不像它的长度：给出长度，不像给 0 */
export const sizeAfter = (nums: readonly (number | null)[], i: number): number => { const n = nums[i + 1]; return typeof n === 'number' && n > 0 && n < SIZE_MAX ? n : 0; };

const hex = (b: readonly number[]): string => b.map((x) => x.toString(16).padStart(2, '0')).join('');
function utf8(b: readonly number[]): string | null {
  try { const s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(b)); return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s) ? null : s; } catch { return null; }
}
/**
 * 这一处写的是不是文字。Rust 的字符串总是跟着长度、末尾没有 0，后面常常接着以前留下的别的内容；C 的读到 0 为止，
 * 后面那个参数可能是长度，也可能是别的（模式、版本号）：和读到 0 的一样长、或者不短的才照它取
 */
export function chunkText(x: WasmChunk | null | undefined, rust = false): string | null {
  if (!x) return null;
  const sized = x.n >= (rust ? 1 : 2) && x.n <= x.b.length ? utf8(x.b.slice(0, x.n)) : null;
  if (rust) return sized;
  const toZero = x.start && x.zero >= 2 ? utf8(x.b.slice(0, x.zero)) : null;
  return sized !== null && (toZero === null || x.n === x.zero || (x.n >= 8 && x.n < x.zero)) ? sized : toZero;
}
/** 给了长度的一段字节（不是文字的） */
const chunkHex = (x: WasmChunk): string | null => (x.n >= 8 && x.n <= x.b.length ? hex(x.b.slice(0, x.n)) : null);
/** 一个参数指的内容。C 的参数后面那个数大于 1024 时分不清是长度还是另一个地址，不当字节 */
export function chunkIn(x: WasmChunk | null | undefined, rust = false): WasmIn | null {
  const s = chunkText(x, rust);
  if (s !== null) return { s };
  const h = x && (rust || x.n < WASM_LOW) ? chunkHex(x) : null;
  return h !== null ? { h } : null;
}
/** 一处自己那一段的开头（后面紧挨着的别的内容不算），用来看返回时变没变 */
export const chunkMark = (x: WasmChunk): number[] => x.b.slice(0, Math.min(64, x.n || (x.zero > 0 ? x.zero : 64)));
const changed = (x: WasmChunk, was: readonly number[] | undefined): boolean => !was || was.some((v, i) => x.b[i] !== v);

/** 返回的时候要看哪几处 */
export interface WasmTry { how: WasmOut['how']; arg?: number; at: number; n?: number; /** at 处写着「地址、长度」，看它们指的那一段 */ pair?: boolean }
/**
 * vals：返回的几个值；nums：进去时的参数（i32 的，按无符号数）；marks：进去时看过的几处（第几个参数 → 那时的开头，chunkMark）；results：这个函数有几个返回值
 */
export function outTries(vals: readonly ({ type: string; text: string } | null | undefined)[], results: number, e: { nums: readonly (number | null)[]; marks: ReadonlyMap<number, readonly number[]>; rust: boolean }): WasmTry[] {
  const num = (v: { type: string; text: string } | null | undefined): number | null => (v?.type === 'i32' && /^-?\d+$/.test(v.text) ? Number(v.text) >>> 0 : null), v0 = num(vals[0]), v1 = num(vals[1]);
  if (results > 1) return v0 !== null && v0 >= WASM_LOW && v1 ? [{ how: 'multi', at: v0, n: v1 }] : [];
  if (vals[0]?.type === 'i64' && /^-?\d+$/.test(vals[0].text)) { const x = BigInt.asUintN(64, BigInt(vals[0].text)), at = Number(x >> 32n), n = Number(x & 0xffffffffn); return at >= WASM_LOW && n > 0 && n < SIZE_MAX ? [{ how: 'packed', at, n }] : []; }
  const out: WasmTry[] = [], first = e.nums[0];
  if (v0 !== null && v0 >= WASM_LOW) out.push({ how: 'ptr', at: v0 });
  if (e.rust) { if (!results && typeof first === 'number' && first >= WASM_LOW) out.push({ how: 'pair', arg: 0, at: first, pair: true }); return out; }
  // 写进缓冲区的：多长看返回的数；没有返回、返回 0 的，照进去时后面那个参数（就地加密）、或者读到 0
  for (const i of e.marks.keys()) out.push({ how: 'arg', arg: i, at: e.nums[i]!, n: v0 && v0 < SIZE_MAX ? v0 : sizeAfter(e.nums, i) });
  return out;
}
/** 看过以后定下是哪一处：都不像给 null */
export function outOf(tries: readonly WasmTry[], got: readonly (WasmChunk | null | undefined)[], marks: ReadonlyMap<number, readonly number[]>): WasmOut | null {
  for (const [k, t] of tries.entries()) {
    const x = got[k];
    if (!x) continue;
    const base = { how: t.how, ...(t.arg !== undefined ? { arg: t.arg } : {}), at: x.at };
    if (t.how === 'ptr') { const s = chunkText(x); if (s !== null) return { ...base, n: x.zero, s }; continue; }
    if (t.how === 'arg') {
      // 没有变的不是它写的；太短的说明不了什么（写进去的长度、状态）
      if (!changed(x, marks.get(t.arg!))) continue;
      const s = chunkText(x), h = s === null && x.n ? chunkHex(x) : null;
      if (s !== null && s.length >= 8) return { ...base, n: x.n && new TextEncoder().encode(s).length === x.n ? x.n : x.zero, s };
      if (h !== null) return { ...base, n: x.n, h };
      continue;
    }
    const s = chunkText(x, true), h = s === null ? chunkHex(x) : null;
    if (s !== null) return { ...base, n: x.n, s };
    if (h !== null) return { ...base, n: x.n, h };
  }
  return null;
}
