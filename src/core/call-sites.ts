/**
 * 解码函数的调用点和替换计划在线程之间怎么传，断点停下时怎么按远近排。
 *
 * 2026-12-29 实测（nhsa 的 app.js，12.7 万个调用点）：一个计划一个对象地从 Worker 传回来有 123 MB，接收的那一头整段 0.8 秒不响应；
 * 断点每停一次，面板主线程上还要给每个候选解码函数数一遍行、排一遍序。
 * 现在调用点按列存（几块内存，传一次不到一毫秒），计划里各个调用都一样的部分只传一份；排序只比数字
 */
import type { CdpPosition } from './capture-plan.js';
import type { RuntimeValue } from './capture-types.js';
import { runtimeValue, type LiteralValue } from './value-batch.js';
import type { DecoderCallSite, ManualPlan, ManualReject, PausePlace } from './manual-capture-convert.js';

/** 一个解码函数的全部调用点（按原文里的先后） */
export interface SiteTable {
  /** 解码函数的入口；算不出来时 null，一个调用点也没有 */
  entry: CdpPosition | null;
  /** 调用表达式在原文里的起止 */
  start: Int32Array;
  end: Int32Array;
  /** 起点的行、列（从 0 开始） */
  line: Int32Array;
  col: Int32Array;
  /** 经别名、包装函数调用的 1，直接调用的 0 */
  alias: Uint8Array;
  /** 断点处还要核对解码函数此刻的绑定：原因是 reasons 的第几个（从 1 数），不用核对的 0 */
  check: Int32Array;
  reasons: string[];
}

export function siteTable(entry: CdpPosition | null, sites: DecoderCallSite[]): SiteTable {
  const n = sites.length;
  const t: SiteTable = { entry, start: new Int32Array(n), end: new Int32Array(n), line: new Int32Array(n), col: new Int32Array(n), alias: new Uint8Array(n), check: new Int32Array(n), reasons: [] };
  const reasonAt = new Map<string, number>();
  sites.forEach((s, i) => {
    t.start[i] = s.start;
    t.end[i] = s.end;
    t.line[i] = s.call.lineNumber;
    t.col[i] = s.call.columnNumber;
    t.alias[i] = s.via === 'direct' ? 0 : 1;
    const why = s.runtimeIdentity;
    if (!why) return;
    let k = reasonAt.get(why);
    if (k === undefined) { k = t.reasons.push(why); reasonAt.set(why, k); }
    t.check[i] = k;
  });
  return t;
}

/** ranges（按位置排好、互不重叠）里包着 [start, end] 的那一段的下标，没有 -1 */
export function rangeHolding(ranges: [number, number][], start: number, end = start): number {
  let lo = 0, hi = ranges.length - 1, at = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (ranges[mid][0] <= start) { at = mid; lo = mid + 1; } else hi = mid - 1; }
  return at >= 0 && end <= ranges[at][1] ? at : -1;
}

/** 0：与暂停位置在同一个函数里；1：在暂停所在函数里嵌套的函数中；2：其他位置 */
export type SiteRank = 0 | 1 | 2;
/** 第几个表的第几个调用点 */
export interface RankedSite { table: number; row: number; rank: SiteRank }

// 排序的键是一个数：rank（2 位）、距离（26 位）、先后（21 位）依次拼起来，在 53 位以内
const SEQ = 2 ** 21, DISTANCE = 2 ** 26;

/**
 * 几个解码函数的调用点排在一起：暂停所在函数自己的在前，再是它嵌套的函数里的，其余的按离暂停位置的字符距离由近到远。
 * 同一个调用点在几个表里都有时（外层包装和内层函数都是候选），只留排在前面的表里的那一个
 */
export function rankSites(tables: SiteTable[], at: PausePlace): RankedSite[] {
  let n = 0;
  for (const t of tables) n += t.start.length;
  if (n >= SEQ) throw new Error('调用点太多（' + n + ' 个）');
  const keys = new Float64Array(n), table = new Int32Array(n), row = new Int32Array(n);
  const seen = new Set<number>();
  let m = 0;
  tables.forEach((t, ti) => {
    const last = ti === tables.length - 1;
    for (let r = 0; r < t.start.length; r++) {
      const s = t.start[r], e = t.end[r];
      if (seen.has(s)) continue;
      if (!last) seen.add(s);
      const rank = !at.inner || s < at.inner[0] || e > at.inner[1] ? 2 : rangeHolding(at.nested, s, e) >= 0 ? 1 : 0;
      keys[m] = (rank * DISTANCE + Math.min(DISTANCE - 1, Math.abs(s - at.offset))) * SEQ + m;
      table[m] = ti;
      row[m] = r;
      m++;
    }
  });
  const out: RankedSite[] = new Array(m);
  const sorted = keys.subarray(0, m).sort();
  for (let i = 0; i < m; i++) {
    const k = sorted[i], seq = k % SEQ;
    out[i] = { table: table[seq], row: row[seq], rank: Math.floor(k / SEQ / DISTANCE) as SiteRank };
  }
  return out;
}

type PlanHead = Omit<ManualPlan, 'scriptId' | 'callLocation' | 'expression' | 'args' | 'callText'>;
/** [用哪个 head, 要求值的表达式（就是调用原文的空着）, ...实参]，或者拒绝的原因 */
type PlanRow = [number, string, ...LiteralValue[]] | ManualReject;
/** 同一个解码函数的一批计划，和要的调用一一对应 */
export interface PlanPack {
  /** 几个计划都一样的部分 */
  heads: PlanHead[];
  rows: PlanRow[];
}

export function packPlans(plans: (ManualPlan | ManualReject)[]): PlanPack {
  const heads: PlanHead[] = [], at = new Map<string, number>();
  const rows = plans.map((p): PlanRow => {
    if (!p.ok) return p;
    const { scriptId: _s, callLocation: _c, expression, args, callText, ...head } = p;
    const key = JSON.stringify(head);
    let h = at.get(key);
    if (h === undefined) { h = heads.push(head) - 1; at.set(key, h); }
    return [h, expression === callText ? '' : expression, ...args.map((a) => a.value)];
  });
  return { heads, rows };
}

/** 一个解码函数各个调用点的计划：要用哪些取哪些，留着的是上面那种紧凑的样子，完整的一份用到时才写出来 */
export class PlanStore {
  private readonly heads: PlanHead[] = [];
  private readonly headAt = new Map<string, number>();
  private readonly rows: (PlanRow | undefined)[];
  constructor(private readonly table: SiteTable, private readonly source: string) { this.rows = new Array(table.start.length).fill(undefined); }

  /** 这几个调用点里还没有计划的 */
  missing(rows: number[]): number[] { return rows.filter((r) => this.rows[r] === undefined); }
  /** rows：要的时候按什么顺序给的 */
  add(rows: number[], pack: PlanPack): void {
    // 几批里一样的 head 也只留一份
    const to = pack.heads.map((head) => {
      const key = JSON.stringify(head);
      let h = this.headAt.get(key);
      if (h === undefined) { h = this.heads.push(head) - 1; this.headAt.set(key, h); }
      return h;
    });
    pack.rows.forEach((p, i) => { if (Array.isArray(p)) p[0] = to[p[0]]; this.rows[rows[i]] = p; });
  }
  callText(row: number): string { return this.source.slice(this.table.start[row], this.table.end[row]); }
  /** 要求值的表达式；没有取过、被拒绝的 null */
  expression(row: number): string | null {
    const p = this.rows[row];
    return Array.isArray(p) ? p[1] || this.callText(row) : null;
  }
  /** 计划里除了位置、实参以外的部分是第几种；没有计划的 -1 */
  head(row: number): number { const p = this.rows[row]; return Array.isArray(p) ? p[0] : -1; }
  literals(row: number): LiteralValue[] { const p = this.rows[row]; return Array.isArray(p) ? p.slice(2) as LiteralValue[] : []; }
  args(row: number): RuntimeValue[] { return this.literals(row).map(runtimeValue); }
  /** 断点处还要核对绑定的（见 ManualPlan.runtimeIdentity） */
  identity(row: number): ManualPlan['runtimeIdentity'] {
    const p = this.rows[row];
    return Array.isArray(p) ? this.heads[p[0]].runtimeIdentity : undefined;
  }
  /** 完整的计划，或者拒绝的原因；要先 add 过。scriptId：现在是哪个脚本（同一份源码刷新页面后编号会变） */
  plan(row: number, scriptId: string): ManualPlan | ManualReject {
    const p = this.rows[row];
    if (!p) throw new Error('还没有这个调用点的计划');
    if (!Array.isArray(p)) return p;
    const callText = this.callText(row);
    return { ...this.heads[p[0]], scriptId, callLocation: { lineNumber: this.table.line[row], columnNumber: this.table.col[row] }, expression: p[1] || callText, args: this.args(row), callText };
  }
}
