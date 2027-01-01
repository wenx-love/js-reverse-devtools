/**
 * 2027-01-01 JSVMP 升级第 3 步：读一次字节码（后台，每个标签页一个）。用户点了才设断点；在取指语句停一次，只读地把要的几样东西抄成快照
 * （core/vm-read-page.ts），撤掉断点、立刻继续，再把快照分段取走——这时页面已经在跑了，快照是抄出来的文字，不会跟着变。
 *
 * 这次暂停不交给面板（面板看不到）；用户自己的断点照常停下、照常交给面板，正好下在同一处的也是：读完不继续，留给用户。
 * 断点按脚本内容设（刷新以后同样的脚本一出现就有）：只在打开网页时执行一次的解释器，等着的时候刷新一下网页就读得到。
 * 面板关闭、调试器断开、等的时间到了、用户取消，断点都撤掉，结果里写明原因。
 */
import { CHUNK_FN, HAS_FN, SIZE_FN, VM_READ_LIMITS, scopeSnapshotFn, snapshotExpression, type VmReadPlan, type VmReadRaw, type VmReadTarget } from '../../core/vm-read-page.js';

type Send = (method: string, params?: Record<string, unknown>) => Promise<any>;

export interface VmReaderHooks {
  /** 继续运行（resumed 事件不交给面板）；stop：对着哪一次暂停（暂停参数里的 obStop） */
  quiet(method: 'Debugger.resume', stop?: number): Promise<void>;
  /** 脚本内容的哈希（调试器报脚本时给的）；没有就只能按脚本编号设断点，刷新以后作废 */
  hash?(scriptId: string): string | undefined;
  /** 现在几点（毫秒），测试用 */
  now?(): number;
}

interface Job { plan: VmReadPlan; bp: string | null; done: (r: VmReadRaw) => void; timer: ReturnType<typeof setTimeout> | null; hit: boolean; /** 断点按内容设的，刷新以后还在 */ lasting: boolean }

const GROUP = 'ob-recover-vm-read';
/** 一段取多少个字符 */
const CHUNK = 1_000_000;

const failed = (reason: string): VmReadRaw => ({ ok: false, reason, pausedMs: 0, items: {} });
const whyOf = (e: any): string => String(e?.message ?? e).slice(0, 200);
const thrownIn = (r: any): string => String(r?.exceptionDetails?.exception?.description ?? r?.exceptionDetails?.text ?? '读不到').split('\n')[0].slice(0, 200);

export class VmReader {
  private job: Job | null = null;

  constructor(private send: Send, private hooks: VmReaderHooks) {}

  isActive(): boolean { return this.job !== null; }

  async read(plan: VmReadPlan): Promise<VmReadRaw> {
    if (this.job) return failed('上一次读取还没有结束');
    let done!: (r: VmReadRaw) => void;
    const result = new Promise<VmReadRaw>((r) => { done = r; });
    const job: Job = { plan, bp: null, done, timer: null, hit: false, lasting: false };
    this.job = job;
    try {
      const { scriptId, ...pos } = plan.at, hash = this.hooks.hash?.(scriptId), when = plan.condition ? { condition: plan.condition } : {};
      let r = hash ? await this.send('Debugger.setBreakpointByUrl', { scriptHash: hash, ...pos, ...when }) : null;
      // 现在这一份上没有设上：这个位置按内容找不到，改按编号
      if (r && !r.locations?.length) { if (r.breakpointId) await this.drop(r.breakpointId); r = null; }
      job.lasting = !!r;
      r ??= await this.send('Debugger.setBreakpoint', { location: plan.at, ...when });
      // 设断点的时候已经取消了
      if (this.job !== job) { if (r?.breakpointId) await this.drop(r.breakpointId); return result; }
      if (!r?.breakpointId) { this.finish(failed('取指语句上设不了断点')); return result; }
      job.bp = r.breakpointId;
      job.timer = setTimeout(() => { void this.cancel('等了 ' + Math.round(plan.maxMs / 1000) + ' 秒，没有执行到取指语句'); }, plan.maxMs);
    } catch (e) { if (this.job === job) this.finish(failed(/already exists/.test(whyOf(e)) ? '取指语句上已经有一个断点了，去掉它再读' : '取指语句上设不了断点：' + whyOf(e))); }
    return result;
  }

  /** 返回 true：这次暂停是读取用的，已处理（不交给面板） */
  onPaused(params: any): boolean {
    const job = this.job, hits: string[] = Array.isArray(params?.hitBreakpoints) ? params.hitBreakpoints : [];
    if (!job?.bp || !hits.includes(job.bp)) return false;
    const users = hits.some((h) => h !== job.bp);
    if (!job.hit) { job.hit = true; void this.take(job, params, users); } else if (!users) this.resume(params);
    return !users;
  }

  private resume(params: any): Promise<void> { return this.hooks.quiet('Debugger.resume', params?.obStop).catch(() => undefined); }

  private async take(job: Job, params: any, users: boolean): Promise<void> {
    const now = this.hooks.now ?? (() => performance.now()), t0 = now(), { plan } = job, top = params.callFrames?.[0];
    if (job.timer) { clearTimeout(job.timer); job.timer = null; }
    const items: VmReadRaw['items'] = {}, held: [string, string][] = [];
    for (const item of plan.items) {
      const spent = now() - t0;
      if (this.job !== job) break;
      if (spent > plan.maxPauseMs) { items[item.key] = { error: '页面已经停了 ' + Math.round(spent) + ' 毫秒，这一项没有读' }; continue; }
      try {
        let r = await this.snapshot(top, item, plan, plan.maxPauseMs - spent, false);
        // 读到有副作用的 getter，整条求值被拒绝：换成不碰 getter 的再来一次
        if (/side-effect/.test(r?.exceptionDetails ? thrownIn(r) : '')) r = await this.snapshot(top, item, plan, plan.maxPauseMs - (now() - t0), true);
        if (r?.exceptionDetails || !r?.result?.objectId) items[item.key] = { error: thrownIn(r) }; else held.push([item.key, r.result.objectId]);
      } catch (e) { items[item.key] = { error: whyOf(e) }; }
    }
    // 先撤断点再继续：不然马上又停在这里
    const bp = job.bp;
    job.bp = null;
    if (bp) await this.drop(bp);
    if (!users) await this.resume(params);
    const pausedMs = Math.round(now() - t0);
    for (const [key, objectId] of held) {
      if (this.job !== job) break;
      try { items[key] = { text: await this.fetch(objectId) }; } catch (e) { items[key] = { error: '取快照时断了：' + whyOf(e) }; }
    }
    try { await this.send('Runtime.releaseObjectGroup', { objectGroup: GROUP }); } catch { /* 页面已经走了 */ }
    if (this.job !== job) return;
    const bad = plan.items.filter((i) => !i.extra && items[i.key]?.error !== undefined);
    this.finish({ ok: bad.length === 0, ...(bad.length ? { reason: bad.map((i) => i.key.split('@')[0] + '：' + items[i.key].error).join('；') } : {}), pausedMs, items });
  }

  /** 抄一样东西，只拿到临时对象的编号 */
  private async snapshot(top: any, item: VmReadTarget, plan: VmReadPlan, leftMs: number, only: boolean): Promise<any> {
    const limits = plan.limits ?? VM_READ_LIMITS, readOnly = { objectGroup: GROUP, returnByValue: false, throwOnSideEffect: true, silent: true };
    if ('expr' in item) return this.send('Debugger.evaluateOnCallFrame', { callFrameId: top?.callFrameId, expression: snapshotExpression(item.expr, limits, leftMs, only), ...readOnly });
    let seen = 0;
    for (const scope of top?.scopeChain ?? []) {
      const objectId = scope?.object?.objectId;
      if (!objectId) continue;
      const has = await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: HAS_FN, arguments: [{ value: item.name }], returnByValue: true, throwOnSideEffect: true, silent: true });
      if (has?.result?.value !== true) continue;
      if (seen++ === item.skip) return this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: scopeSnapshotFn(limits, leftMs, only), arguments: [{ value: item.name }], ...readOnly });
    }
    throw new Error('没找到：作用域链上有 ' + seen + ' 个 ' + item.name + '，要的是第 ' + (item.skip + 1) + ' 个');
  }

  /** 把快照分段取走 */
  private async fetch(objectId: string): Promise<string> {
    const call = async (functionDeclaration: string, ...args: number[]): Promise<any> => {
      const r = await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration, arguments: args.map((value) => ({ value })), returnByValue: true, throwOnSideEffect: true, silent: true });
      if (r?.exceptionDetails) throw new Error(thrownIn(r));
      return r?.result?.value;
    };
    const size = await call(SIZE_FN), parts: string[] = [];
    for (let at = 0; at < size;) {
      const part = await call(CHUNK_FN, at, CHUNK);
      if (typeof part !== 'string' || !part) throw new Error('取到第 ' + at + ' 个字符以后没有了');
      parts.push(part);
      at += part.length;
    }
    return parts.join('');
  }

  /** 用户取消、面板关了、时间到了 */
  async cancel(reason: string): Promise<void> {
    const job = this.job;
    if (!job) return;
    // 正在抄的（已经停下了）：take 自己撤断点、继续
    const bp = job.hit ? null : job.bp;
    this.finish(failed(reason));
    if (bp) await this.drop(bp);
  }

  /** 网页刷新了：按内容设的断点还在，接着等；按编号设的没用了 */
  reloaded(reason: string): void { if (!this.job?.lasting || this.job.hit) this.reset(reason); }

  /** 调试器断开、所在的 Worker 没了：断点跟着没了，不用撤 */
  reset(reason: string): void { if (this.job) this.finish(failed(reason)); }

  private async drop(breakpointId: string): Promise<void> { try { await this.send('Debugger.removeBreakpoint', { breakpointId }); } catch { /* 调试器已断开 */ } }

  private finish(r: VmReadRaw): void {
    const job = this.job;
    if (!job) return;
    if (job.timer) clearTimeout(job.timer);
    this.job = null;
    job.done(r);
  }
}
