/**
 * 每份源码静态算出来的东西：解码函数的调用点、求值计划、缓存怎么读、切出的沙箱程序……都由 Worker 算（plan-worker.ts），这里留着接着用。
 *
 * 只取决于源码，所以按源码内容记，不按脚本编号：同一个脚本停几次只算一次；页面刷新后脚本换了编号、源码没变的，也不用重新算
 * （2026-12-29 实测 nhsa 的 app.js：找调用点 3.1 秒、规划 2.6 秒）。留最近用过的几份
 */
import { PlanStore, type SiteTable } from '../../core/call-sites.js';
import type { ValidationScript } from '../../core/capture-validation.js';
import type { ScriptJobArgs, ScriptJobName, ScriptJobResult } from '../../core/script-jobs.js';
import type { PlanWorker } from './plan-worker.js';

const KEEP = 12;
const KEEP_CHARS = 20_000_000;
/** 一份源码留几个结果：断点停在哪个函数里每个位置一份，长时间单步会越积越多 */
const KEEP_ANSWERS = 400;
/** 一次规划多少个调用：一次交回太多，收的时候主线程也要卡一下 */
export const PLAN_CHUNK = 8000;

/** 一处解码调用：哪个表的第几个 */
export interface SiteRef { table: SiteTable; row: number }

export class ScriptFacts {
  /** 最近用过的在前 */
  private list: { source: string; got: Map<string, Promise<unknown>> }[] = [];
  private stores = new WeakMap<SiteTable, PlanStore>();
  constructor(private readonly onTree: PlanWorker['onTree']) {}

  private of(source: string): Map<string, Promise<unknown>> {
    const i = this.list.findIndex((x) => x.source === source);
    const hit = i >= 0 ? this.list.splice(i, 1)[0] : { source, got: new Map<string, Promise<unknown>>() };
    // 内容相同、不是同一个字符串时，上面的比较要从头比到尾：记下现在这一份，下次只看是不是同一个
    hit.source = source;
    this.list.unshift(hit);
    let chars = 0;
    this.list = this.list.filter((x, k) => k === 0 || ((chars += x.source.length) + source.length <= KEEP_CHARS && k < KEEP));
    return hit.got;
  }

  /** 同一份源码、同样的参数只算一次；出错的不留，下次再试 */
  get<K extends ScriptJobName>(name: K, script: ValidationScript, ...args: ScriptJobArgs<K>): Promise<ScriptJobResult<K>> {
    const got = this.of(script.source), key = name + JSON.stringify(args);
    let p = got.get(key) as Promise<ScriptJobResult<K>> | undefined;
    if (p) got.delete(key); // 放回最后：最久没用的在最前面
    else {
      p = this.onTree(name, script, ...args);
      p.catch(() => { if (got.get(key) === p) got.delete(key); });
    }
    got.set(key, p);
    if (got.size > KEEP_ANSWERS) got.delete(got.keys().next().value as string);
    return p;
  }

  plans(script: ValidationScript, table: SiteTable): PlanStore {
    let s = this.stores.get(table);
    if (!s) { s = new PlanStore(table, script.source); this.stores.set(table, s); }
    return s;
  }

  /** 这几处调用的计划取来（已经有的不再取）。cand.name：解码函数的名字；alive 说不用了就停下 */
  async loadPlans(script: ValidationScript, refs: (SiteRef & { cand: { name: string | null } })[], alive?: () => boolean): Promise<void> {
    const by = new Map<SiteTable, { name: string; rows: number[] }>();
    for (const r of refs) {
      const g = by.get(r.table);
      if (g) g.rows.push(r.row); else by.set(r.table, { name: r.cand.name as string, rows: [r.row] });
    }
    for (const [table, { name, rows }] of by) {
      const store = this.plans(script, table), need = store.missing(rows);
      for (let i = 0; i < need.length; i += PLAN_CHUNK) {
        if (alive && !alive()) return;
        const part = need.slice(i, i + PLAN_CHUNK), at = new Int32Array(part.length * 2);
        part.forEach((row, k) => { at[2 * k] = table.line[row]; at[2 * k + 1] = table.col[row]; });
        store.add(part, await this.onTree('plans', script, table.entry!, name, at));
      }
    }
  }

  clear(): void { this.list = []; this.stores = new WeakMap(); }
}
