/**
 * 看值的样子像明文、其实是页面算出来的字段。
 *
 * 2027-01-01 用户（截图：m=599611550，点开写着「加密方式：WASM 函数 encrypt」，却列在「明文字段」里）：「m明明能分析出来是加密的但是显示在明文字段那里」。
 * 列字段时只看名字和值的样子（core/request-secrets.ts）：9 位整数、名字又不是 sign 这类词，就成了明文。有这两样证据的列进「加密字段」：
 *   - 记录到的加密调用、WASM 导出函数返回的就是这个值（不用点开）；
 *   - 点开核对过，加密方式定下来了（analysis-store.ts 里记着）。
 * 同一个接口的同一个字段有一次定了，别的请求里的它也算：记录之前发的、这次没记到的，也是同样算出来的
 */
import { isPlainHeader, isTrackingCookie } from '../../../core/request-secrets.js';
import { requestLabel, type WireField } from '../../../core/semantic-names.js';
import type { CallRecordRow, NetworkRequestInfo } from '../../debugger/types.js';
import { signKey, signLater, signNotes } from './analysis-store.js';
import { wireFieldsOf } from './field-origin.js';
import { peersOf } from './message-store.js';
import { cryptoCalls } from './recording-store.js';
import { placeOf } from './request-store.js';
import { hostOf } from './text.js';

/** 返回值至少这么长才算对上：再短的碰巧相同的多（和核对加密方式时一样，crypto-calls.ts 的 matchCalls） */
const MIN_RETURN = 8;
/** 同一个字段在别的请求里已经定了的：这一次的值至少这么长才跟着算（空的、0、true 是没算的时候填的） */
const MIN_VALUE = 6;
const ENCRYPTS = new Set(['digest', 'hmac', 'cipher', 'sign']);
/** 算东西的调用：认出的摘要、加密、签名函数，WASM 导出函数。页面自己的普通函数（what 是 fn）返回的可能只是取出来的一个值，不算；原样返回参数的也不算 */
const computes = (c: CallRecordRow): boolean => (c.kind === 'wasm' || ENCRYPTS.has(c.what)) && !c.args.some((a) => a.s === c.ret?.s);

let kept: { n: number; last: CallRecordRow | undefined; returns: Set<string> } = { n: -1, last: undefined, returns: new Set() };
/** 这些调用返回过的字符串、数字 */
function returned(): Set<string> {
  const n = cryptoCalls.length, last = cryptoCalls[n - 1];
  if (kept.n !== n || kept.last !== last) kept = { n, last, returns: new Set(cryptoCalls.filter((c) => (c.ret?.s?.length ?? 0) >= MIN_RETURN && computes(c)).map((c) => c.ret!.s!)) };
  return kept.returns;
}

/** 定过的字段（接口 + 字段），刷新页面以后照样算 */
const known = new Set<string>();
const KNOWN_MAX = 200;
const keyOf = (r: NetworkRequestInfo, f: WireField): string => [placeOf(r), hostOf(r.url), requestLabel({ method: r.method, url: r.url }), f.where, f.path].join('\n');
function remember(k: string): void {
  known.delete(k);
  known.add(k);
  if (known.size > KNOWN_MAX) known.delete(known.values().next().value as string);
}

/** fields（按样子算成明文的）里其实是算出来的那几个 */
export function computedFields(r: NetworkRequestInfo, fields: readonly WireField[]): WireField[] {
  const open = fields.filter((f) => f.value.trim().length >= MIN_VALUE && !(f.where === 'header' && isPlainHeader(f.path)) && !(f.where === 'cookie' && isTrackingCookie(f.path)));
  if (!open.length) return [];
  const rets = returned();
  let peers: WireField[][] | null = null;
  const inPeers = (f: WireField): boolean => {
    const label = requestLabel({ method: r.method, url: r.url });
    peers ??= peersOf(r).filter((x) => x !== r && hostOf(x.url) === hostOf(r.url) && requestLabel({ method: x.method, url: x.url }) === label).slice(-20).map(wireFieldsOf);
    return peers.some((l) => l.some((g) => g.where === f.where && g.path === f.path && rets.has(g.value.trim())));
  };
  return open.filter((f) => {
    const settled = !r.message && (signNotes.has(signKey(r, f)) || signLater.has(signKey(r, f)));
    if (!settled && !rets.has(f.value.trim()) && !(rets.size > 0 && inPeers(f))) return !r.message && known.has(keyOf(r, f));
    // 一条消息的地址就是连接的地址，不同的消息可能有同名的字段：只看同类的消息，不记
    if (!r.message) remember(keyOf(r, f));
    return true;
  });
}
/** 算出来的字段旁边的短标签 */
export const computedTag = (f: WireField): string => { const v = f.value.trim(); return /^-?\d+$/.test(v) ? v.replace(/^-/, '').length + ' 位数字' : v.length + ' 个字符'; };
