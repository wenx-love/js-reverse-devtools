/**
 * 核对加密方式时每个脚本都要的几样：写入位置和摘要调用附近的字面量、认出的摘要常量、加密的调用。做过的留着。
 *
 * 2026-12-29（用户：「解决插件卡顿问题，保证用户体验流畅」）：原来写入位置全列出来以后才从头一样样做，网易云的 params 要再等十来秒。
 * 等别的脚本的还原视图时分析字段的 Worker 是闲着的：看过的脚本先做起来（warmVerdict），写入位置一定下来就接着往下核对
 */
import { valueShape } from '../../../core/field-verdict.js';
import type { WireField } from '../../../core/semantic-names.js';
import type { NearLiterals } from '../../../core/local-analysis.js';
import type { Script } from './types.js';
import { shortUrl } from './text.js';
import { session } from './session.js';
import { scripts } from './script-store.js';
import { unlistedScripts } from './decoder-list.js';
import { type LocalOwner, localShared } from './local-worker.js';
import { codeKey, siteJobs } from './decrypt-sites.js';
import { pumpSites } from './decrypt-local.js';
import { viewInFlight } from './restored-view.js';
import { DIGEST_MARK, DIGEST_PAIRS, HASH_CALL, cryptoOf } from './field-origin.js';
import type { Prep } from './writer-rows.js';

type Looked = Pick<Prep, 'sc' | 'restored' | 'code' | 'writers'>;
const nearBy = new Map<string, NearLiterals>();
/** 这个脚本里写入位置和摘要调用附近的字面量、它们跟别的值拼在一起的样子、附近的整数。分析不了的 null */
export async function nearOf(p: Looked, early = false, owner: LocalOwner = 'field'): Promise<NearLiterals | null> {
  const offsets = p.writers.slice(0, 6).map((w) => w.start), key = codeKey(p.sc, p.restored, p.code) + ':' + offsets.join(',');
  const had = nearBy.get(key);
  if (had) return had;
  const got = await localShared<NearLiterals>('near:' + key, owner, '加密方式核对：分析 ' + shortUrl(p.sc.url) + ' 出错', early, () => ({ job: 'near-literals', code: p.code, offsets, hashCall: HASH_CALL.source }));
  if (got) { if (nearBy.size >= 24) nearBy.delete(nearBy.keys().next().value as string); nearBy.set(key, got); }
  return got;
}
/** 这几个脚本的都排上。倒着排：Worker 里留着的语法树是最后看过的几个脚本的，先做它们就不用重新解析 */
export function askLooked(list: Looked[], early = false): void {
  for (const p of list.slice(0, 8).reverse()) { void nearOf(p, early); void cryptoOf(p.sc, p.restored, p.code, early); }
}
const marks = new WeakMap<Script, { source: string; has: boolean; odd: boolean }>();
/** 原文里有没有标准摘要的常量；odd：一对常量只剩一个的（多半改过） */
export function digestMarks(sc: Script): { has: boolean; odd: boolean } {
  let m = marks.get(sc);
  if (!m || m.source !== sc.source) {
    const has = DIGEST_MARK.test(sc.source);
    m = { source: sc.source, has, odd: has && DIGEST_PAIRS.some(([a, b]) => a.test(sc.source) !== b.test(sc.source)) };
    marks.set(sc, m);
  }
  return m;
}
/**
 * 摘要的实现常常在单独的库里、不在调用栈上：原文里有标准摘要常量的脚本也看（最多 8 个；一对常量只剩一个的多半改过，排前面），找改过的常量
 * 2026-12-15（猿人学 match/1：md5 库每次调用都 eval 一次）：还不在列表里的内联脚本、eval 出来的脚本也看（只差几个字面量的只看最新的一份）
 */
export function digestLibs(skip: Looked[]): Script[] {
  return [...scripts, ...(session.rtStatus === 'connected' ? unlistedScripts(true) : [])]
    .filter((sc) => !skip.some((x) => x.sc === sc) && sc.source.length <= 3_000_000 && digestMarks(sc).has)
    .sort((a, b) => Number(digestMarks(b).odd) - Number(digestMarks(a).odd)).slice(0, 8);
}
/** 写入位置还没定下来（在等别的脚本）：看过的这几个脚本先做起来，排在别的活后面 */
export function warmVerdict(f: WireField, looked: Looked[], alive: () => boolean): void {
  if (!looked.length) return;
  askLooked(looked, true);
  // 正在生成还原视图的，等一下看的多半是还原后的代码：不先看原文
  for (const sc of digestLibs(looked)) if (!viewInFlight.has(sc)) void cryptoOf(sc, false, sc.source, true);
  const bytes = valueShape(f.value).bytes;
  if (bytes && bytes.length >= 8) void pumpSites(siteJobs(looked.map((p) => p.sc), 'encrypt'), 'encrypt', 'scan', alive, true);
}
