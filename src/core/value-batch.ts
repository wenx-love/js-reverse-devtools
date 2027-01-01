/**
 * 沙箱一次补出的一批解码值，按列存。
 *
 * 2026-12-30 nhsa 的 app.js 一次补出 6.3 万个值：一个值一份记录（DecoderCapture，十来个小对象），做出来、发给 Worker、垃圾回收
 * 各占面板主线程 0.1 秒多，断点每停一次又全部发一遍。现在各处都一样的几项只存一份，位置、实参、值接成几块；
 * 要一份一份地看时（验证，在 Worker 里）再展开，和原来一个一个做的完全相同
 */
import type { CdpPosition } from './capture-plan.js';
import type { DecoderCapture, RuntimeValue } from './capture-types.js';

export type LiteralValue = RuntimeValue['value'];

/** 手动取得的记录的键：同一处、同样的实参、同样的值是同一条 */
export function manualKey(scriptId: string, fn: CdpPosition, call: CdpPosition, args: RuntimeValue[], returnValue: RuntimeValue): string {
  return ['manual', scriptId, fn.lineNumber, fn.columnNumber, call.lineNumber, call.columnNumber, JSON.stringify(args), JSON.stringify(returnValue)].join('|');
}

/** 一列字面量：各是什么类型；写法写到 text 的哪里 */
export interface PackedLiterals { kind: Uint8Array; end: Int32Array; text: string }
const KINDS = ['undefined', 'null', 'false', 'true', 'number', 'string'];

class LiteralColumn {
  private readonly kind: number[] = [];
  private readonly end: number[] = [];
  private readonly parts: string[] = [];
  private at = 0;
  push(v: LiteralValue): void {
    const type = typeof v, text = type === 'string' ? v as string : type === 'number' ? (Object.is(v, -0) ? '-0' : String(v)) : '';
    this.kind.push(KINDS.indexOf(type === 'string' || type === 'number' ? type : String(v)));
    if (text) this.parts.push(text);
    this.end.push(this.at += text.length);
  }
  done(): PackedLiterals { return { kind: Uint8Array.from(this.kind), end: Int32Array.from(this.end), text: this.parts.join('') }; }
}
export function literalAt({ kind, end, text }: PackedLiterals, i: number): LiteralValue {
  const k = KINDS[kind[i]], s = k === 'string' || k === 'number' ? text.slice(i ? end[i - 1] : 0, end[i]) : '';
  return k === 'string' ? s : k === 'number' ? Number(s) : k === 'null' ? null : k === 'undefined' ? undefined : k === 'true';
}
export const runtimeValue = (v: LiteralValue): RuntimeValue =>
  (v === undefined ? { type: 'undefined' } : v === null ? { type: 'null', value: null } : { type: typeof v, value: v }) as RuntimeValue;

export interface ValueBatch {
  /** 每个值都一样的几项 */
  head: Omit<DecoderCapture, 'key' | 'callLocation' | 'callLocations' | 'arguments' | 'returnValue' | 'firstSeq' | 'lastSeq'>;
  /** 第一个值的捕获序号，后面的依次加一 */
  seq: number;
  /** 各在哪一处调用：行、列，两个一组，按位置从前到后 */
  at: Int32Array;
  /** 各处的实参写到 args 的第几个 */
  argEnd: Int32Array;
  args: PackedLiterals;
  values: PackedLiterals;
}
export const batchSize = (b: ValueBatch): number => b.at.length / 2;

/** 按位置从前到后一个一个加 */
export class BatchWriter {
  private readonly at: number[] = [];
  private readonly argEnd: number[] = [];
  private readonly args = new LiteralColumn();
  private readonly values = new LiteralColumn();
  private argc = 0;
  private readonly head: ValueBatch['head'];
  /** sample：其中一个值完整的记录，各处都一样的几项从它来 */
  constructor(sample: DecoderCapture) {
    const { key: _k, callLocation: _c, callLocations: _l, arguments: _a, returnValue: _r, firstSeq: _f, lastSeq: _s, ...head } = sample;
    this.head = head;
  }
  get size(): number { return this.argEnd.length; }
  add(line: number, col: number, args: LiteralValue[], value: LiteralValue): void {
    const n = this.at.length;
    if (n && (line < this.at[n - 2] || (line === this.at[n - 2] && col < this.at[n - 1]))) throw new Error('要按位置从前到后加');
    this.at.push(line, col);
    for (const a of args) this.args.push(a);
    this.argEnd.push(this.argc += args.length);
    this.values.push(value);
  }
  done(seq: number): ValueBatch { return { head: this.head, seq, at: Int32Array.from(this.at), argEnd: Int32Array.from(this.argEnd), args: this.args.done(), values: this.values.done() }; }
}

/** 第 i 个值完整的记录 */
export function captureAt(b: ValueBatch, i: number): DecoderCapture {
  const callLocation = { lineNumber: b.at[2 * i], columnNumber: b.at[2 * i + 1] }, args: RuntimeValue[] = [];
  for (let k = i ? b.argEnd[i - 1] : 0; k < b.argEnd[i]; k++) args.push(runtimeValue(literalAt(b.args, k)));
  const returnValue = runtimeValue(literalAt(b.values, i)), seq = b.seq + i;
  return { ...b.head, key: manualKey(b.head.scriptId, b.head.functionLocation, callLocation, args, returnValue), callLocation, callLocations: [{ ...callLocation }], arguments: args, returnValue, firstSeq: seq, lastSeq: seq };
}
/** 这一处在这一批里的第几个，没有 -1 */
export function indexInBatch(b: ValueBatch, line: number, col: number): number {
  let lo = 0, hi = batchSize(b) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, d = b.at[2 * mid] - line || b.at[2 * mid + 1] - col;
    if (d === 0) return mid;
    if (d < 0) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

/** 一个脚本取得的值：页面自己算出的一个一份，沙箱补出的一批一份 */
export interface ScriptValues { captures: DecoderCapture[]; batches: ValueBatch[] }
/** 全部展开。同一处、同样的实参、同样的值，页面自己算出过的，沙箱补出的那一份不算 */
export function everyCapture({ captures, batches }: ScriptValues): DecoderCapture[] {
  const out = new Map(captures.map((c) => [c.key, c]));
  for (const b of batches) {
    for (let i = 0, n = batchSize(b); i < n; i++) { const c = captureAt(b, i); if (!out.has(c.key)) out.set(c.key, c); }
  }
  return [...out.values()];
}
