/**
 * 记录加密调用：主页面、每个 Worker、每个跨站 iframe 各有一个记录器（call-recorder.ts 只管一个调试会话），这里合成一个
 * （docs/OB-Recover-功能缺口-开发流程.md 第 4 步）。
 *  - 开始时按函数所在的脚本分给各个会话；同一个地址的脚本在几个会话里都有的，都下。
 *  - 每个记录器自己给函数、调用编号：交给面板之前换成合在一起的编号。
 *  - 页面刷新后 Worker、iframe 是新建的，断点不像主页面那样还在：同类型、同地址的再连上时，在它放行之前把断点原样补下，
 *    对记录器来说和主页面刷新一样
 */
import { CallRecorder, type CallRecorderHooks } from './call-recorder.js';
import type { ChildTarget } from './cdp-client.js';
import { targetKey, targetNo } from './target-ids.js';
import type { WasmModuleFuncs } from './wasm-frames.js';
import type { CallRecordFind, CallRecordHooked, CallRecordPlan, CallRecordPoint, CallRecordRow } from './types.js';

type Event = Parameters<CallRecorderHooks['emit']>[0];
type Started = Awaited<ReturnType<CallRecorder['start']>>;
type Armed = Started['points'][number];
export interface RecorderIo {
  send(sid: string, method: string, params?: any): Promise<any>;
  emit(ev: Event): void;
  quiet: CallRecorderHooks['quiet'];
  log: CallRecorderHooks['log'];
  /** 第 n 个子目标（主页面是 0）里的 WASM 模块 */
  wasm(n: number): WasmModuleFuncs[];
  script: NonNullable<CallRecorderHooks['script']>;
  /** 所有会话里这个地址的脚本 */
  scriptsAt(url: string): string[];
  /** 现在连着的子目标 */
  targets(): ChildTarget[];
  /** 这个会话里插件自己的只读调用还没返回（见 call-gate.ts） */
  calling?(sid: string): boolean;
}

/** 不同会话的调用编号错开这么多：先后（in、out）只在一个会话里比得出 */
const SEQ_STEP = 1e9;
interface Side {
  n: number;
  /** 哪个会话；null：没了，等同一个（key 相同）重新建 */
  sid: string | null;
  key: string;
  rec: CallRecorder;
  /** 它的第几个函数是合在一起的第几个 */
  map: number[];
  /** 会话没了要补下的：按地址、哈希下的断点（编号 → 参数），文档最前面的那句，不用缓存 */
  puts: Map<string, any>;
  first: { id: string; now: string; params: any } | null;
  cacheOff: boolean;
}

export class RecorderGroup {
  private sides: Side[] = [];
  private count = 0;
  private total = 0;
  private ending: Promise<void> | null = null;
  private on = false;

  constructor(private readonly io: RecorderIo) {}

  isActive(): boolean { return this.on; }

  private side(n: number): Side {
    const had = this.sides.find((x) => x.n === n);
    if (had && (!n || had.rec.isActive())) return had;
    // 不在记录的子目标可能已经重新建过：重新认
    if (had) this.sides.splice(this.sides.indexOf(had), 1);
    const t = this.io.targets().find((x) => x.n === n);
    const made: Side = { n, sid: n ? t?.sid ?? null : '', key: t ? targetKey(t.type, t.url) : '', map: [], puts: new Map(), first: null, cacheOff: false, rec: null as unknown as CallRecorder };
    made.rec = new CallRecorder((method, params) => this.sendTo(made, method, params), {
      emit: (ev) => this.take(made, ev),
      quiet: this.io.quiet,
      log: this.io.log,
      wasm: () => this.io.wasm(n),
      script: this.io.script,
      scriptsAt: (url) => this.io.scriptsAt(url).filter((id) => targetNo(id) === n),
      acting: () => this.acting(),
      calling: () => made.sid !== null && !!this.io.calling?.(made.sid),
      ...(t?.type === 'worker' ? { worker: true } : {}),
    });
    this.sides.push(made);
    return made;
  }

  /** 用户是不是五秒内在页面上点过、按过键（点在哪个 iframe 里，外面的主页面都算）。读不到的当成是 */
  private async acting(): Promise<boolean> {
    try { return (await this.io.send('', 'Runtime.evaluate', { expression: 'navigator.userActivation.isActive', returnByValue: true, throwOnSideEffect: true, silent: true }))?.result?.value !== false; } catch { return true; }
  }

  private async sendTo(s: Side, method: string, params?: any): Promise<any> {
    if (!s.n) return this.io.send('', method, params);
    if (method === 'Debugger.removeBreakpoint') s.puts.delete(String(params?.breakpointId ?? ''));
    const removing = method === 'Page.removeScriptToEvaluateOnNewDocument' && s.first?.id === params?.identifier ? s.first : null;
    if (removing) { s.first = null; params = { identifier: removing.now }; }
    if (s.sid === null) throw new Error('这个 Worker 或 iframe 已经没了');
    const r = await this.io.send(s.sid, method, params);
    if (method === 'Debugger.setBreakpointByUrl' && r?.breakpointId) s.puts.set(String(r.breakpointId), params);
    else if (method === 'Page.addScriptToEvaluateOnNewDocument' && r?.identifier) s.first = { id: String(r.identifier), now: String(r.identifier), params };
    else if (method === 'Network.setCacheDisabled') s.cacheOff = !!params?.cacheDisabled;
    return r;
  }

  /** 这个函数在哪几个会话里有：会话 → 那里的脚本编号 */
  private owners(p: CallRecordPoint): Map<number, string> {
    const out = new Map<number, string>([[targetNo(p.scriptId), String(p.scriptId)]]);
    if (p.url) for (const id of this.io.scriptsAt(p.url)) if (!out.has(targetNo(id))) out.set(targetNo(id), id);
    return out;
  }
  /** 分给各个会话：n → 函数和它们合在一起的编号 */
  private split(points: CallRecordPoint[], base: number): Map<number, { points: CallRecordPoint[]; at: number[] }> {
    const out = new Map<number, { points: CallRecordPoint[]; at: number[] }>();
    points.forEach((p, i) => {
      for (const [n, scriptId] of this.owners(p)) {
        const part = out.get(n) ?? { points: [], at: [] };
        part.points.push(scriptId === p.scriptId ? p : { ...p, scriptId });
        part.at.push(base + i);
        out.set(n, part);
      }
    });
    return out;
  }
  private merge(into: Armed[], at: number[], got: Armed[]): void {
    at.forEach((i, j) => { const g = got[j], had = into[i]; if (g && (!had || (!had.ok && g.ok))) into[i] = g; });
  }

  /** plan.target：正在看的请求是哪个子目标发的（盯浏览器自带的函数时，除了有函数要记的会话，也盯它） */
  async start(plan: CallRecordPlan): Promise<Started> {
    await this.stop('重新开始');
    const parts = this.split(plan.points, 0), from = plan.target ?? 0, watches = plan.watches ?? [];
    this.sides = this.sides.filter((s) => !s.n);
    for (const s of this.sides) s.map = [];
    this.count = plan.points.length;
    this.total = 0;
    this.on = true;
    const out: Started = { points: [], watches: watches.map(() => ({ ok: false })), wasm: [] };
    if (!parts.has(from)) parts.set(from, { points: [], at: [] });
    await Promise.all([...parts].map(async ([n, part]) => {
      const s = this.side(n);
      if (s.sid === null) { this.merge(out.points, part.at, part.points.map(() => ({ ok: false, error: '所在的 Worker 或 iframe 已经没了' }))); return; }
      s.map = [...part.at];
      const got = await s.rec.start({ points: part.points, maxRows: plan.maxRows, maxMs: plan.maxMs, ...(watches.length ? { watches } : {}), ...(plan.want ? { want: plan.want } : {}) });
      this.merge(out.points, part.at, got.points);
      got.watches.forEach((w, i) => { const had = out.watches[i]; if (w.ok ? !had.ok || w.native === false : !had.ok && !had.error) out.watches[i] = w; });
      out.wasm.push(...got.wasm);
    }));
    for (let i = 0; i < plan.points.length; i++) out.points[i] ??= { ok: false, error: '没有下上' };
    this.sides = this.sides.filter((s) => !s.n || s.rec.isActive());
    this.on = this.sides.some((s) => s.rec.isActive());
    return out;
  }

  async add(points: CallRecordPoint[]): Promise<{ base: number; points: Armed[] }> {
    if (!this.on) return { base: -1, points: [] };
    const base = this.count, out: Armed[] = [];
    this.count += points.length;
    await Promise.all([...this.split(points, base)].map(async ([n, part]) => {
      const s = this.sides.find((x) => x.n === n && x.rec.isActive());
      const at = part.at.map((i) => i - base);
      if (!s) { this.merge(out, at, part.points.map(() => ({ ok: false, error: '所在的 Worker 或 iframe 没有在记录' }))); return; }
      // 记录器当场占好编号（下断点要等，等的时候它自己也会往上找到新的）
      const from = s.rec.size, wait = s.rec.add(part.points);
      for (let j = from; j < s.rec.size; j++) s.map[j] = part.at[j - from];
      this.merge(out, at, (await wait).points);
    }));
    for (let i = 0; i < points.length; i++) out[i] ??= { ok: false, error: '没有下上' };
    return { base, points: out };
  }

  /** 它的第几个函数 → 合在一起的第几个；没见过的（它自己往上找到的）现在给一个 */
  private at(s: Side, i: number): number { return s.map[i] ??= this.count++; }
  private row(s: Side, r: CallRecordRow): CallRecordRow {
    const point = r.point >= 0 ? this.at(s, r.point) : r.point, by = s.n * SEQ_STEP;
    if (!by) return point === r.point ? r : { ...r, point };
    return {
      ...r, point, seq: r.seq + by, ...(r.in !== undefined ? { in: r.in + by } : {}), ...(r.out !== undefined ? { out: r.out + by } : {}),
      ...(r.within !== undefined ? { within: r.within + by } : {}), // 0 是「没记着的一次」，不是编号
      ...(r.under ? { under: r.under.map((l) => l.map((x) => (x ? x + by : 0))) } : {}),
    };
  }

  private take(s: Side, ev: Event): void {
    if (ev.kind === 'call-record-rows') this.io.emit({ ...ev, rows: ev.rows.map((r) => this.row(s, r)) });
    else if (ev.kind === 'call-record-climbed') this.io.emit({ ...ev, from: this.at(s, ev.from), points: ev.points.map((p) => ({ ...p, index: this.at(s, p.index) })) });
    else if (ev.kind === 'call-record-stopped') {
      this.total += ev.total;
      if (this.ending || !this.on) return;
      // 只是这一个会话里没有可记的了（页面刷新后要记的函数都没有地址）：别的还在记
      if (/^页面/.test(ev.reason) && this.sides.some((x) => x !== s && x.rec.isActive())) return;
      void this.stop(ev.reason);
    } else if (ev.kind === 'call-record-unwatched') { if (!s.n) this.io.emit(ev); }
    else this.io.emit({ ...ev, point: this.at(s, ev.point) });
  }

  setResolve(index: number, resolve: string[]): void {
    for (const s of this.sides) { const i = s.map.indexOf(index); if (i >= 0) s.rec.setResolve(i, resolve); }
  }
  /** 这几个函数不用再记了、一定要留着（见 types.ts 的 call-record-drop、call-record-keep） */
  drop(points: number[]): void { for (const s of this.sides) s.rec.forget(points.map((p) => s.map.indexOf(p)).filter((i) => i >= 0)); }
  keep(points: number[]): void { for (const s of this.sides) void s.rec.keep(points.map((p) => s.map.indexOf(p)).filter((i) => i >= 0)); }
  openWith(find: CallRecordFind): CallRecordRow[] { return this.sides.flatMap((s) => s.rec.openWith(find).map((r) => this.row(s, r))); }
  hooksNow(n = 0): Promise<CallRecordHooked[]> { const s = this.side(n); return s.sid === null ? Promise.resolve([]) : s.rec.hooksNow(); }

  /** 停止。几个记录器都停下了才告诉面板 */
  async stop(reason: string): Promise<void> {
    if (this.ending) return this.ending;
    if (!this.on) return;
    this.ending = (async () => {
      await Promise.all(this.sides.map((s) => s.rec.stop(reason)));
      this.sides = this.sides.filter((s) => !s.n);
      this.on = false;
      this.io.emit({ kind: 'call-record-stopped', reason, total: this.total });
    })();
    try { await this.ending; } finally { this.ending = null; }
  }

  private of(sid: string): Side | undefined { return this.sides.find((s) => s.sid === sid); }
  onPaused(params: any): boolean { return this.of(String(params?.obSid ?? ''))?.rec.onPaused(params) ?? false; }
  onResumed(sid: string): void { this.of(sid)?.rec.onResumed(); }
  /** 这个会话里一个断点的条件又判断了一次（见 condition-checks.ts） */
  onCondition(sid: string, length: number): void { this.of(sid)?.rec.onCheck(length); }
  /** 页面收发了一个请求（见 self-calls.ts）：发请求的和算签名、解密的可能不在一个会话里，都告诉 */
  onTraffic(url: string, type: string, sent: boolean, stack?: unknown): void { for (const s of this.sides) s.rec.onTraffic(url, type, sent, stack); }
  onScript(scriptId: string): void { this.sides.find((s) => s.n === targetNo(scriptId) && s.sid !== null)?.rec.onScript(scriptId); }
  onWasmScript(scriptId: string): void { this.sides.find((s) => s.n === targetNo(scriptId) && s.sid !== null)?.rec.onWasmScript(scriptId); }

  /** 主页面刷新、跳转，或者调试器断开 */
  reset(reason: string): void {
    const page = reason.startsWith('page');
    for (const s of [...this.sides]) if (!s.n || !page) s.rec.reset(reason);
  }

  /** 子目标没了，或者 iframe 自己换了网页 */
  onTargetReset(t: ChildTarget, gone: boolean): void {
    const s = this.of(t.sid);
    if (!s || !s.n) return;
    if (gone) { s.sid = null; s.rec.onResumed(); } else s.rec.reset('page navigated');
  }

  /** 连上了一个子目标，还没放行：是原来那一个重新建的，断点补下 */
  async onTargetReady(t: ChildTarget): Promise<void> {
    const key = targetKey(t.type, t.url), s = this.on && !this.ending ? this.sides.find((x) => x.sid === null && x.n === t.n && x.key === key && x.rec.isActive()) : undefined;
    if (!s) return;
    s.sid = t.sid;
    const send = (method: string, params?: any): Promise<any> => this.io.send(t.sid, method, params).catch(() => null);
    // 补下的断点编号和原来的一样（V8 按位置和地址编，前缀也沿用）；不一样的当没下，免得停下来没人认
    await Promise.all([...s.puts].map(async ([id, params]) => {
      const r = await send('Debugger.setBreakpointByUrl', params);
      if (r?.breakpointId && String(r.breakpointId) !== id) { s.puts.delete(id); await send('Debugger.removeBreakpoint', { breakpointId: r.breakpointId }); }
    }));
    if (s.cacheOff) await send('Network.setCacheDisabled', { cacheDisabled: true });
    if (s.first) { await send('Page.enable'); const r = await send('Page.addScriptToEvaluateOnNewDocument', s.first.params); if (r?.identifier) s.first.now = String(r.identifier); }
    s.rec.reset('page navigated');
    // Worker 没有「新文档」：让它停在第一句，在那里盯上浏览器自带的函数
    if (t.type === 'worker' && s.rec.wantsFirst()) await send('Debugger.pause');
  }
}
