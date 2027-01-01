/**
 * 点加密字段要用到的，提前做（2026-12-29 用户：「解决插件卡顿问题，保证用户体验流畅」）。
 *
 * 点一个字段，要先在调用栈上的脚本里看一遍哪些得等还原视图，再等它们生成。实测网易云点 params 到列出写入位置 8.5 秒，6.9 秒在等一个 690 KB 脚本的还原视图。
 * 打开请求时就在后台做起来，点的时候多半已经好了；还没好的接着用，不从头再来。
 * 只先做看得出用得上的：没有加密字段的请求不做；脚本在原文上看过、确实要等还原视图的才生成（2026-12-06 chng：调用栈上的脚本全生成一遍，2.4 MB 的打包文件一个就要 40 秒，里面既没有那个字段名、还原视图也变不出来）
 */
import type { WireField } from '../../../core/semantic-names.js';
import { classifyFields } from '../../../core/request-secrets.js';
import type { FieldWriter } from '../../../core/field-writers.js';
import type { FieldScan } from '../../../core/local-analysis.js';
import type { ViewGain } from '../../../core/view-gain.js';
import type { NetworkRequestInfo } from '../../debugger/types.js';
import type { Script } from './types.js';
import { rtLog } from './log.js';
import { dropEarlyJobs, dropLocalJobs, localShared } from './local-worker.js';
import { codeKey } from './decrypt-sites.js';
import { viewEvidenceCheck, viewGainBy, viewPrefetchFailed } from './view-workers.js';
import { ensureRestoredViews, prefetchView, viewInFlight } from './restored-view.js';
import { PROV_SCRIPT_MAX, capturedDocuments, frameScriptOffset, wireFieldsOf, writersBy } from './field-origin.js';
import { scriptLabel } from './native-calls.js';
import { session } from './session.js';
import { callRec, requestPlace } from './recording-store.js';
import { listedRequests, reqPaneVisible } from './requests.js';


export type FieldAt = Pick<WireField, 'where' | 'field'>;
/** 脚本里写某个字段的位置、要不要等还原视图，都按它记 */
export const fieldKey = (sc: Script, restored: boolean, code: string, f: FieldAt): string => codeKey(sc, restored, code) + ':' + f.where + ':' + f.field;
export function keepWriters(wk: string, ws: FieldWriter[]): void { if (writersBy.size >= 64) writersBy.delete(writersBy.keys().next().value as string); writersBy.set(wk, ws); }

/** 和找哪个字段无关、整份脚本都要还原视图的原因：换一个字段不用再看 */
const WHOLE = new Set<ViewGain>(['dispatch', 'split', 'numbers', 'wrappers']);
const wholeGainBy = new Map<string, ViewGain>();
/** 在原文上看过的：等还原视图有没有帮助（null 没有）；没看过 undefined */
export function knownGain(sc: Script, f: FieldAt): ViewGain | undefined {
  const g = viewGainBy.get(fieldKey(sc, false, sc.source, f));
  return g === undefined ? wholeGainBy.get(codeKey(sc, false, sc.source)) : g;
}
/** 在原文上看一遍：等还原视图有没有帮助、不等的话写入位置在哪（都记下来）；没看成返回 undefined。early：用户还没点，排在点了要的后面 */
export async function scanField(sc: Script, f: FieldAt, early = false): Promise<ViewGain | undefined> {
  const wk = fieldKey(sc, false, sc.source, f);
  const scan = await localShared<FieldScan>('scan:' + wk, 'field', '字段溯源：分析 ' + scriptLabel(sc) + ' 出错', early,
    () => ({ job: 'field-scan', code: sc.source, field: f.field, header: f.where === 'header', cookie: f.where === 'cookie' }));
  if (!scan) return undefined;
  for (const m of [viewGainBy, wholeGainBy]) if (m.size >= 256) m.delete(m.keys().next().value as string);
  viewGainBy.set(wk, scan.gain);
  if (WHOLE.has(scan.gain)) wholeGainBy.set(codeKey(sc, false, sc.source), scan.gain);
  if (scan.writers) keepWriters(wk, scan.writers);
  return scan.gain;
}

/** 调用栈上要看的脚本：离发请求最近的几个（和点字段时看的一样） */
function stackScripts(r: NetworkRequestInfo): Script[] {
  const seen = new Set<Script>();
  for (const fr of r.frames) {
    const at = frameScriptOffset(fr);
    if (at) seen.add(at.sc);
    if (seen.size >= PROV_SCRIPT_MAX) break;
  }
  return [...seen];
}
/** 打开一个请求时先看这么多个字段 */
const AHEAD_FIELDS = 6;
let aheadSeq = 0;
/** 一个脚本一个脚本来：看出要等还原视图的，马上开始生成，接着看下一个。返回这一趟的编号：和 aheadSeq 不一样了就是有别的插进来 */
async function prepare(list: Script[], fields: FieldAt[]): Promise<number> {
  const seq = ++aheadSeq, evidence = viewEvidenceCheck();
  for (const sc of list) for (const f of fields) {
    if (typeof sc.recovered === 'string' || evidence(sc)) break;
    let g = knownGain(sc, f);
    if (g === undefined) { g = await scanField(sc, f, true); if (seq !== aheadSeq) return seq; }
    if (g) { prefetchView(sc); break; }
  }
  return seq;
}
/** 先看哪几个字段：Cookie 往往是更早写好的，排在后面；整段请求体没有字段名可找 */
const firstOf = (fields: WireField[]): FieldAt[] => {
  const named = fields.filter((f) => f.where !== 'raw-body');
  return [...named.filter((f) => f.where !== 'cookie'), ...named.filter((f) => f.where === 'cookie')].slice(0, AHEAD_FIELDS);
};
/** 每个请求做过一次就不再做；调用栈上又认出了别的脚本（刚加进列表）时再做一次 */
const prepared = new WeakMap<NetworkRequestInfo, number>();
/** 打开一个有加密字段的请求：有解码值的脚本直接生成还原视图；没有的先在原文上看一遍，要等还原视图的才生成 */
export function prepareRequest(r: NetworkRequestInfo, fields: WireField[]): void {
  const list = stackScripts(r);
  const evidence = viewEvidenceCheck();
  const todo = list.filter((sc) => typeof sc.recovered !== 'string' && !viewPrefetchFailed.has(sc) && !viewInFlight.has(sc) && !!evidence(sc));
  if (todo.length) {
    rtLog('info', '这个请求有加密字段：先在后台生成调用栈上 ' + todo.length + ' 个有解码值的脚本的还原视图（点字段时不用再等）');
    ensureRestoredViews(todo);
  }
  if (list.length <= (prepared.get(r) ?? 0)) return;
  prepared.set(r, list.length);
  // 点字段时先看值是不是写在页面的 HTML 里：刚打开页面时读一次要一两秒，先读好
  void capturedDocuments();
  dropEarlyJobs('field');
  void prepare(list, firstOf(fields));
}

/** 这么久没有新请求再动手：一起发出来的几个请求一次看完；一直有请求的（轮询）最多等这么久 */
const QUIET_MS = 500, WAIT_MS = 2000;
/** 往回看几个请求；打开一次页面一共看这么多字符的脚本，再多就等用户点 */
const LOOK_BACK = 30, SOON_CHARS = 4_000_000;
let soonTimer: number | null = null, soonSince = 0, soonPage = '', soonChars = 0;
const soonDone = new WeakSet<NetworkRequestInfo>(), soonScripts = new WeakSet<Script>();
/**
 * 请求列出来了、还没有点：给最近几个有加密字段的先准备（2026-12-30）。生成还原视图要几秒，从看到请求到点它、点字段，这几秒正好用上。
 * 只备着，不动界面；用户点开了请求以后按点开的那个来（prepareRequest）
 */
export function prepareSoon(): void {
  const now = Date.now();
  if (soonTimer === null) soonSince = now;
  else if (now - soonSince > WAIT_MS) return;
  else clearTimeout(soonTimer);
  soonTimer = window.setTimeout(() => { soonTimer = null; void prepareRecent(); }, QUIET_MS);
}
async function prepareRecent(): Promise<void> {
  if (session.reqSelected || session.rtIsPaused || session.rtStatus !== 'connected' || callRec.active || !reqPaneVisible()) return;
  if (soonPage !== session.pageLoadId) { soonPage = session.pageLoadId; soonChars = 0; }
  /** 脚本 → 几个请求的调用栈上有它、这些请求里要看的字段（新的请求在前） */
  const todo = new Map<Script, { n: number; fields: FieldAt[] }>();
  for (const r of listedRequests().slice(-LOOK_BACK).reverse()) {
    if (soonDone.has(r)) continue;
    // 调用栈上的脚本还没取到源码：下次再看
    const list = stackScripts(r);
    if (!list.length) continue;
    soonDone.add(r);
    const fields = firstOf(classifyFields(wireFieldsOf(r), r.time).secret.map((x) => x.f));
    if (fields.length) for (const sc of list) {
      const x = todo.get(sc) ?? { n: 0, fields: [] };
      x.n++;
      x.fields.push(...fields.filter((f) => !x.fields.some((g) => g.where === f.where && g.field === f.field)));
      todo.set(sc, x);
    }
  }
  if (!todo.size) return;
  void capturedDocuments();
  const evidence = viewEvidenceCheck();
  // 几个请求共用的脚本在前：发请求、做加密的多半是它
  const list = [...todo].sort((a, b) => b[1].n - a[1].n).filter(([sc]) => {
    if (soonScripts.has(sc) || soonChars + sc.source.length > SOON_CHARS) return false;
    soonScripts.add(sc);
    soonChars += sc.source.length;
    if (!evidence(sc)) return true;
    prefetchView(sc);
    return false;
  });
  if (list.length) rtLog('info', '最近的请求里有加密字段：先在后台看 ' + list.map(([sc, x]) => scriptLabel(sc) + '（' + x.n + ' 个请求）').join('，'));
  // 一轮看一个字段：要等还原视图的，多半看第一个字段就知道，不让后面的脚本等前面的把字段都看完
  for (let i = 0; i < AHEAD_FIELDS; i++) for (const [sc, { fields }] of list) {
    if (!fields[i] || fields.slice(0, i).some((f) => knownGain(sc, f))) continue;
    if (await prepare([sc], [fields[i]]) !== aheadSeq) return;
  }
}
/**
 * 点了一个字段：别的字段的活不要了；先做起来、正算到一半的，这次也要看的那个脚本就让它算完。
 * f：这个字段在调用栈上的脚本里马上开始看（后面核对值的来源要一会儿，两边同时做）；整段请求体没有字段名可找，不给
 */
export function takeField(r: NetworkRequestInfo, f: FieldAt | null): void {
  // 换了接口（换了网站）：看上一个接口的字段时记下的起点、要盯的函数不再用
  const of = requestPlace(r);
  if (session.fieldOf !== of) { session.fieldOf = of; session.traceSeedsFor = null; session.watchFor = null; session.btoaWanted = null; }
  const list = stackScripts(r);
  dropLocalJobs('field', (j) => j.job === 'field-scan' && list.some((sc) => sc.source === j.code));
  dropLocalJobs('ahead');
  aheadSeq++;
  if (f) void prepare(list, [f]);
}
