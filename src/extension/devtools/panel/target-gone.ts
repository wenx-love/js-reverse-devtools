/**
 * Worker 用完就没了、iframe 自己换了网页：它的脚本改个名字留着，已经解出来的值、它发过的请求还能看；
 * 新建的那个用原来的编号（后台按类型和地址认），也不会认成旧的
 */
import { tagOf } from '../../debugger/target-ids.js';
import { cryptoCalls, nativeCalls, primCalls } from './recording-store.js';
import { requests } from './request-store.js';
import { cdpHashOf, discoveredScripts, overflowWaiting, pauseTrail, renameUnlisted, scripts } from './script-store.js';
import { session } from './session.js';
import { isGoneId } from './targets.js';

/** 留着的旧脚本，按先后；最多这么多个 */
const kept: string[] = [];
const KEPT_MAX = 300;
/** 同样的源码只留一份字符串（每来一个同样的 Worker，后台都另送一份） */
const texts = new Map<string, string>();
let round = 0;

/** 页面刷新：都不留了 */
export function forgetGone(): void { kept.length = 0; texts.clear(); }

/** 第 n 个子目标没了、换了网页 */
export function retireTarget(n: number): void {
  if (!n) return;
  const tag = tagOf(n), mark = '~' + ++round;
  const to = (id: string): string => (id.startsWith(tag) && !isGoneId(id) ? id + mark : id);
  for (const [id, d] of [...discoveredScripts]) {
    if (to(id) === id) continue;
    discoveredScripts.delete(id);
    overflowWaiting.delete(id);
    d.scriptId = to(id);
    if (typeof d.source === 'string') { const same = texts.get(d.source); if (same === undefined) texts.set(d.source, d.source); else d.source = same; }
    discoveredScripts.set(d.scriptId, d);
    kept.push(d.scriptId);
  }
  while (kept.length > KEPT_MAX) { const id = kept.shift()!, d = discoveredScripts.get(id); discoveredScripts.delete(id); if (typeof d?.source === 'string') texts.delete(d.source); }
  for (const sc of scripts) if (sc.scriptId) sc.scriptId = to(sc.scriptId);
  for (const [id, h] of [...cdpHashOf]) if (to(id) !== id) { cdpHashOf.delete(id); cdpHashOf.set(to(id), h); }
  renameUnlisted(to);
  const rename = (list: { scriptId: string }[] | undefined): void => { for (const f of list ?? []) f.scriptId = to(String(f.scriptId)); };
  for (const r of requests) if (r.target?.n === n) rename(r.frames);
  for (const c of [...cryptoCalls, ...nativeCalls, ...primCalls]) { rename(c.frames); rename(c.hooked); }
  for (const p of pauseTrail) rename(p.frames);
  session.manualPanel?.onTargetGone(tag, mark);
}
