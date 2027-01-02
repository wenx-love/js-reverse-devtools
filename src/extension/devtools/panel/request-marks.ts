/**
 * 2027-01-01 用户：「响应哪些不需要解密的哪些要解密的还分不清」。返回内容是密文的请求，在列表里直接标「要解密」，不用一个个点开看；
 * 没标的是看过不用解的，或者还没看到。判断和点开以后写的是同一个（response-section.ts 的 judgeResponse）。
 *
 * 不拖慢页面和面板：只看接口那一类、已经收完、不太大的；「请求」页开着才看，最近的先看，一次一个；正在记录加密调用、页面停着的时候不看，过一会儿再来
 */
import { bytesString, base64ToBytes, knownBinaryFormat, legacyTextOf, utf8TextOf } from '../../../core/binary-payload.js';
import { judgeBinary, type PayloadPart } from '../../../core/response-kind.js';
import type { NetworkRequestInfo } from '../../debugger/types.js';
import { bpRequest } from './breakpoints.js';
import { callRec } from './recording-store.js';
import { listedOne, reqCatOf, reqPaneVisible, reqRowOf, requests } from './requests.js';
import { judgeResponse } from './response-section.js';
import { session } from './session.js';

const MAX = 1_500_000, MAX_BINARY = 300_000, GAP_MS = 60, LATER_MS = 2000;
/** 收完了的：网上传了多少字节（压缩过的） */
const finished = new WeakMap<NetworkRequestInfo, number>();
/** 看过的：要解密的是哪几段；不用解的是空的 */
const seen = new WeakMap<NetworkRequestInfo, PayloadPart[]>();
const failed = new WeakSet<NetworkRequestInfo>();
let running = false, timer: number | null = null;

export function requestDone(requestId: string, size: number): void {
  for (let i = requests.length - 1; i >= 0; i--) if (requests[i].requestId === requestId) { finished.set(requests[i], size); markSoon(); return; }
}
/** 列表重画了、又收完一个：攒一下再看 */
export function markSoon(ms = 400): void {
  if (running || timer !== null) return;
  timer = window.setTimeout(() => { timer = null; void run(); }, ms);
}
const worth = (r: NetworkRequestInfo): boolean => {
  const size = finished.get(r), mime = (r.mimeType ?? '').toLowerCase();
  if (size === undefined || seen.has(r) || size > MAX || reqCatOf(r) !== 'xhr' || !listedOne(r) || (r.status ?? 0) >= 300 || /^(?:image|video|audio|font)\/|css|wasm/.test(mime)) return false;
  // 网页脚本插入的 <script>：JSONP 要看，大的是代码
  return size <= (r.type === 'Script' ? 200_000 : MAX_BINARY) || (r.type !== 'Script' && /json|text|javascript|xml|html/.test(mime));
};
function next(): NetworkRequestInfo | null {
  for (let i = requests.length - 1; i >= 0; i--) if (worth(requests[i])) return requests[i];
  return null;
}
async function run(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (let r = next(); r && reqPaneVisible() && session.rtStatus === 'connected'; r = next()) {
      // 记录着、页面停着：这时候别再添命令
      if (callRec.active || callRec.starting || session.rtIsPaused) { window.setTimeout(() => markSoon(0), LATER_MS); return; }
      seen.set(r, []);
      const parts = await sealedParts(r);
      // 后台、页面没答复（正忙、刚断开）：歇一会儿再来
      if (!parts) { if (!failed.has(r)) { failed.add(r); seen.delete(r); } window.setTimeout(() => markSoon(0), LATER_MS); return; }
      if (parts.length) { seen.set(r, parts); const row = reqRowOf.get(r); if (row) { const tag = sealedTag(r)!; row.insertBefore(tag, row.querySelector('.req-url')); } }
      await new Promise<void>((done) => { window.setTimeout(done, GAP_MS); });
    }
  } finally { running = false; }
}
/** 没看成的 null；看过一次又没看成的，不再来 */
async function sealedParts(r: NetworkRequestInfo): Promise<PayloadPart[] | null> {
  const res = await bpRequest({ type: 'network-peek-body', netRequestId: r.requestId }), got = res.data as { body: string; base64Encoded: boolean } | null | undefined;
  if (!res.ok || !got) return /No data found|No resource with given identifier/i.test(res.error ?? '') || res.data === null ? [] : null;
  let text = got.body;
  if (got.base64Encoded) {
    const b = base64ToBytes(got.body);
    if (!b || !b.length || knownBinaryFormat(b, r.mimeType ?? '')) return [];
    const t = utf8TextOf(b) ?? legacyTextOf(b, r.mimeType ?? '');
    if (t === null) { const j = judgeBinary(b); return j.kind === 'cipher' && b.length >= 16 ? [{ path: '(正文)', value: bytesString(b.subarray(0, 64)), kind: 'cipher', why: '二进制，' + j.why }] : []; }
    text = t;
  }
  const j = await judgeResponse(r, text, 'ahead');
  return j && j.parts.filter((p) => p.kind === 'cipher');
}
/** 请求那一行里的「要解密」；没看过、不用解的 null */
export function sealedTag(r: NetworkRequestInfo): HTMLElement | null {
  const parts = seen.get(r);
  if (!parts?.length) return null;
  const tag = document.createElement('span');
  tag.className = 'req-kind sealed';
  tag.textContent = '要解密';
  tag.title = '返回内容是密文：' + parts.slice(0, 3).map((p) => (p.path === '(正文)' ? '整个返回内容' : p.path) + '（' + p.why + '）').join('；') + '。点开看怎么解';
  return tag;
}
