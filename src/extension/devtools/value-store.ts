/**
 * 断点、沙箱取得的解码值（只在内存里，页面刷新时清空）。页面自己算出的一个一份记录，沙箱补出的按批存（core/value-batch.ts）
 */
import type { DecoderCapture } from '../../core/capture-types.js';
import { batchSize, BatchWriter, captureAt, indexInBatch, literalAt, manualKey, runtimeValue, type LiteralValue, type ScriptValues, type ValueBatch } from '../../core/value-batch.js';

export interface ValuedScript {
  scriptId: string;
  url: string;
  /** 取得了几个值（没取成、被 V8 拒绝的也算），其中取成了几个 */
  count: number;
  ok: number;
  /** 值变一次换一个，越晚越大 */
  version: number;
}
/** 面板别处只读地用 */
export type ValueReader = Pick<ValueStore, 'scripts' | 'of' | 'sandboxIn'>;

export class ValueStore {
  private readonly pages = new Map<string, DecoderCapture>();
  private batches: ValueBatch[] = [];
  /** 沙箱补出过、后来页面自己也算出同一个的：不再当成沙箱的 */
  private readonly outdone = new Map<ValueBatch, Set<number>>();
  /** 最后取到新值的排在最后 */
  private readonly by = new Map<string, ValuedScript>();
  private seq = 0;
  private version = 0;
  /** 清空过几次 */
  cleared = 0;

  /** base：手动取得的记录从这个序号往后排 */
  constructor(private readonly base = 0) {}

  nextSeq(count = 1): number { const at = this.base + this.seq + 1; this.seq += count; return at; }

  private changed(c: Pick<DecoderCapture, 'scriptId' | 'scriptUrl'>, count: number, ok: number): void {
    const s = this.by.get(c.scriptId) ?? { scriptId: c.scriptId, url: c.scriptUrl, count: 0, ok: 0, version: 0 };
    this.by.delete(c.scriptId);
    this.by.set(c.scriptId, { ...s, count: s.count + count, ok: s.ok + ok, version: ++this.version });
  }

  /**
   * 记下页面自己算出的一个值。同一处、同样的实参、同样的值已经有了，就留着原来的：再停一次读到一样的，什么也没变，
   * 不用重新验证、重新生成右栏。原来是沙箱补出的，换成这一个
   */
  keep(c: DecoderCapture): void {
    if (this.pages.has(c.key)) return;
    this.pages.set(c.key, c);
    let known = false;
    for (const b of this.batches) {
      const i = b.head.scriptId === c.scriptId ? indexInBatch(b, c.callLocation.lineNumber, c.callLocation.columnNumber) : -1;
      if (i < 0 || captureAt(b, i).key !== c.key) continue;
      known = true;
      this.outdone.get(b)?.add(i) ?? this.outdone.set(b, new Set([i]));
    }
    this.changed(c, known ? 0 : 1, !known && c.captureStatus === 'success' ? 1 : 0);
  }

  /** 开始记沙箱补出的一批，各处按位置从前到后加，加完 done。sample：其中一个值完整的记录。页面自己算出过同样一个的不记 */
  batch(sample: DecoderCapture): { add(line: number, col: number, args: LiteralValue[], value: LiteralValue): void; done(): void } {
    const w = new BatchWriter(sample), { scriptId, functionLocation } = sample, pages = new Set<string>();
    for (const c of this.pages.values()) if (c.scriptId === scriptId) pages.add(c.callLocation.lineNumber + ':' + c.callLocation.columnNumber);
    return {
      add: (line, col, args, value) => {
        if (pages.size && pages.has(line + ':' + col) && this.pages.has(manualKey(scriptId, functionLocation, { lineNumber: line, columnNumber: col }, args.map(runtimeValue), runtimeValue(value)))) return;
        w.add(line, col, args, value);
      },
      done: () => {
        if (!w.size) return;
        this.batches.push(w.done(this.nextSeq(w.size)));
        this.changed(sample, w.size, w.size);
      },
    };
  }

  /** 哪些脚本取得过值，最后取到的在最后 */
  scripts(): ValuedScript[] { return [...this.by.values()]; }
  of(scriptId: string): ScriptValues {
    return { captures: [...this.pages.values()].filter((c) => c.scriptId === scriptId), batches: this.batches.filter((b) => b.head.scriptId === scriptId) };
  }
  /** 这个地址的脚本里沙箱补出的值，各在哪一处调用 */
  sandboxIn(url: string, each: (line: number, col: number, value: LiteralValue) => void): void {
    for (const b of this.batches) {
      if (b.head.scriptUrl !== url) continue;
      const not = this.outdone.get(b);
      for (let i = 0, n = batchSize(b); i < n; i++) if (!not?.has(i)) each(b.at[2 * i], b.at[2 * i + 1], literalAt(b.values, i));
    }
  }
  /** 这个脚本里已经有值的几处调用 */
  placesIn(scriptId: string, each: (line: number, col: number) => void): void {
    for (const c of this.pages.values()) if (c.scriptId === scriptId && c.captureStatus === 'success') each(c.callLocation.lineNumber, c.callLocation.columnNumber);
    for (const b of this.batches) if (b.head.scriptId === scriptId) for (let k = 0; k < b.at.length; k += 2) each(b.at[k], b.at[k + 1]);
  }
  /** 页面自己算出的，一个一个 */
  pageValues(): Iterable<DecoderCapture> { return this.pages.values(); }

  /** 编号以 tag 开头的脚本所在的 Worker、iframe 没了：编号后面加上 mark，值留着（改过名的不再改） */
  rename(tag: string, mark: string): void {
    const gone = (id: string): boolean => id.startsWith(tag) && !/~\d+$/.test(id);
    for (const [key, c] of [...this.pages]) {
      this.pages.delete(key);
      if (gone(c.scriptId)) { c.scriptId += mark; c.key = key + mark; }
      this.pages.set(c.key, c);
    }
    for (const b of this.batches) if (gone(b.head.scriptId)) b.head.scriptId += mark;
    for (const [id, s] of [...this.by]) {
      this.by.delete(id);
      this.by.set(gone(id) ? id + mark : id, gone(id) ? { ...s, scriptId: id + mark, version: ++this.version } : s);
    }
  }
  clear(): void {
    this.pages.clear();
    this.batches = [];
    this.outdone.clear();
    this.by.clear();
    this.cleared++;
  }
}
