/**
 * 解码用的 Worker：要走语法树的活（core/script-jobs.ts）都在这里做，面板主线程只管读值和显示。
 *
 * 2026-12-04 用户：「刚分析完的话滚动代码、调整宽度等会卡，过一会就好了」：不下断点解码之前的静态规划原来在面板主线程上算，3.4 MB 的脚本连续占 5 秒。
 * 2026-12-06 nhsa：应用解码值之前的验证与预检也用这一个（offThread）：规划时解析过的脚本、建过的位置索引接着用。
 * 另开一个 Worker 时，验证 6 万个解码值要 117 秒。
 * 2026-12-29 用户：「解决插件卡顿问题，保证用户体验流畅」：断点停下、悬停求值时走语法树的活也搬过来。原来想着「用户在等值，源码也已经解析过，不多绕一圈」，
 * 实测 nhsa 第一次停下，主线程连着 4.2 秒、3.7 秒、1.6 秒什么都点不动，语法树留在面板里，垃圾回收一次又是 0.5 秒。
 */
import { runScriptJob, type ScriptJobArgs, type ScriptJobName, type ScriptJobReply, type ScriptJobResult } from '../../core/script-jobs.js';
import type { ValidationScript } from '../../core/capture-validation.js';
import { panelBudget, estimateBytes, sourceChars, PLAN_BYTES_PER_CHAR } from './worker-budget.js';

export interface PlanWorker {
  /** 发一个带 op 的请求（decoder-analysis.worker.ts）。Worker 用不了、出错、超时：null，调用的地方照旧在主线程上算 */
  offThread<T>(req: Record<string, unknown>, timeoutMs?: number): Promise<T | null>;
  /** 走语法树的活。Worker 用不了时在这里算（同一个函数、同一份结果）；活自己出错、等得太久都抛错 */
  onTree<K extends ScriptJobName>(name: K, script: ValidationScript, ...args: ScriptJobArgs<K>): Promise<ScriptJobResult<K>>;
  /** 断点停下了：排着的活不再等内存预算 */
  rush(): void;
}

/** 等多久就不等了 */
const TIMEOUT_MS = 60000;
/** 出错几次以后不再开新的 */
const MAX_FAILURES = 2;
type Answer = { result: unknown } | { lost: 'unavailable' | 'failed' | 'slow' };

/** chained：正在一连串活的中间（不下断点解码、断点的分析）；urgent：断点停着，用户在等值 */
export function openPlanWorker(state: { chained(): boolean; urgent(): boolean }): PlanWorker {
  let worker: Worker | null = null;
  let failures = 0;
  let seq = 0;
  const pending = new Map<number, (a: Answer) => void>();
  function close(): void {
    if (worker) { try { worker.terminate(); } catch { /* 已经结束 */ } worker = null; }
  }
  // 2026-12-07 内存预算（worker-budget.ts）：面板和它的 Worker 合用 4 GB。这个 Worker 解码一个 4.7 MB 的脚本时到过 1.6 GB，
  // 算完留下的垃圾闲着不回收。每个请求按要解析的源码大小报一个估计值，放行了才发给 Worker；别的活放不下、别的闲着的都关了还不够时，
  // 这个 Worker 没有在算的请求就关掉（排最后：里面留着解析过的脚本和位置索引，关了下次要重新解析）。
  // 正在一连串活的中间时（规划、验证一步接一步，用的都是这里解析过的那一份；实测中途被关掉，这一步从 12 秒变成 37 秒）先不关：
  // 要地方的活等这一轮做完，等得太久了（force）才关
  const slot = panelBudget.open('解码用的 Worker', (force) => {
    if (pending.size > 0) return false;
    if (state.chained() && !force) return 'later';
    close();
    return true;
  }, { last: true });

  function open(): Worker {
    const w = new Worker(new URL('../workers/decoder-analysis.worker.ts', import.meta.url), { type: 'module', name: 'ob-plan' });
    w.onmessage = (ev: MessageEvent) => {
      const d = ev.data, done = pending.get(d?.id);
      if (!done) return;
      pending.delete(d.id);
      done(d.ok ? { result: d.result } : { lost: 'failed' });
    };
    w.onerror = () => {
      failures++;
      lose('unavailable');
    };
    return w;
  }
  /** 关掉这个 Worker：等着结果的都拿不到了 */
  function lose(why: 'unavailable' | 'slow'): void {
    close();
    for (const done of [...pending.values()]) done({ lost: why });
    pending.clear();
    panelBudget.released(slot);
  }
  function post(req: Record<string, unknown>, timeoutMs: number): Promise<Answer> {
    if (failures >= MAX_FAILURES) return Promise.resolve({ lost: 'unavailable' });
    try {
      const w = worker ??= open(), id = ++seq;
      return new Promise<Answer>((resolve) => {
        // 到点还没做完的不再占着它：下一个活开新的
        const timer = setTimeout(() => { if (pending.has(id)) lose('slow'); }, timeoutMs);
        pending.set(id, (a) => { clearTimeout(timer); resolve(a); });
        w.postMessage({ id, ...req });
      });
    } catch {
      failures = MAX_FAILURES;
      return Promise.resolve({ lost: 'unavailable' });
    }
  }
  async function ask(req: Record<string, unknown>, timeoutMs: number): Promise<Answer> {
    if (failures >= MAX_FAILURES || typeof Worker === 'undefined') return { lost: 'unavailable' };
    // 内存预算放行了才发给 Worker（等多久的计时也从那时起）；做完、超时、出错都把放行还回去
    await panelBudget.begin(slot, estimateBytes(sourceChars(req), PLAN_BYTES_PER_CHAR), state.urgent());
    try { return await post(req, timeoutMs); } finally { panelBudget.endSoon(slot); }
  }

  return {
    async offThread<T>(req: Record<string, unknown>, timeoutMs = TIMEOUT_MS): Promise<T | null> {
      const a = await ask(req, timeoutMs);
      return 'result' in a ? a.result as T : null;
    },
    async onTree<K extends ScriptJobName>(name: K, script: ValidationScript, ...args: ScriptJobArgs<K>): Promise<ScriptJobResult<K>> {
      const a = await ask({ op: 'script', name, script, args }, TIMEOUT_MS);
      if ('lost' in a) {
        if (a.lost === 'slow') throw new Error('分析这个脚本用了 ' + TIMEOUT_MS / 1000 + ' 秒还没有结果，没有再等');
        return runScriptJob(name, script, args);
      }
      const r = a.result as ScriptJobReply<K>;
      if ('error' in r) throw new Error(r.error);
      return r.value;
    },
    rush: () => { panelBudget.rush(slot); },
  };
}
