/**
 * WebSocket、SSE 消息的数据（docs/OB-Recover-功能缺口-开发流程.md 第 3 步）。
 * 一条消息写成一个「请求」（NetworkRequestInfo，带 message）：字段、加密方式、写入位置、返回内容的解密都用现成的那一套。
 * 同一个地址、同一个方向、形状相同的消息算「同一个接口」，核对时互相比（peersOf）
 */
import { latin1Bytes } from '../../../core/binary-payload.js';
import { requestLabel } from '../../../core/semantic-names.js';
import { cipherStart, messageParts, messageShape, MessageStore, type MessageParts, type SocketMessage } from '../../../core/socket-messages.js';
import type { CallRecordRow, NetworkRequestInfo, RequestFrame, SocketState } from '../../debugger/types.js';
import { cryptoCalls, nativeCalls } from './recording-store.js';
import { discoveredScripts } from './script-store.js';
import { session } from './session.js';
import { requests, samePlace } from './request-store.js';

export const sockets = new MessageStore();
/** 每个连接：断开了没有、出过什么错、来不及收丢了几条 */
export const socketStates = new Map<string, { closed?: number; error?: string; dropped: number }>();
/** 又来了消息、清空了就加一：按它判断下面记着的「同类消息」还能不能用 */
let version = 0;
/** 点开的那条消息（写成的请求）；看着连接本身时是 null */
export const openMessage: { at: NetworkRequestInfo | null } = { at: null };
/** 正在看的：点开的消息，没有就是选中的请求 */
export function selectedRequest(): NetworkRequestInfo | undefined {
  if (openMessage.at && openMessage.at.message?.conn === session.reqSelected) return openMessage.at;
  return session.reqSelected ? requests.find((x) => x.requestId === session.reqSelected) : undefined;
}

const partsKept = new WeakMap<SocketMessage, MessageParts>();
export function partsOf(m: SocketMessage): MessageParts {
  let p = partsKept.get(m);
  if (!p) partsKept.set(m, (p = messageParts(m)));
  return p;
}
const shapeKept = new WeakMap<SocketMessage, string>();
function shapeOf(m: SocketMessage): string {
  let s = shapeKept.get(m);
  if (s === undefined) shapeKept.set(m, (s = (m.event !== undefined ? m.event + ' ' : '') + messageShape(partsOf(m))));
  return s;
}

/** 连接的地址，去掉参数（参数是连接的，不是每条消息的） */
const bare = (url: string): string => url.split(/[?#]/)[0];
const requestKept = new WeakMap<SocketMessage, NetworkRequestInfo>();
/** 一条消息写成一个请求 */
export function messageRequest(m: SocketMessage): NetworkRequestInfo {
  let r = requestKept.get(m);
  if (r) return r;
  const c = requests.find((x) => x.requestId === m.conn), p = partsOf(m);
  r = {
    requestId: m.conn + '#' + m.no, method: m.dir === 'sent' ? 'SEND' : 'RECV', url: bare(c?.url ?? ''), type: 'Message', time: m.time, frames: c?.frames ?? [], headers: [], message: m, ...(c?.target ? { target: c.target } : {}),
    ...(c?.documentURL ? { documentURL: c.documentURL } : {}), ...(m.held ? { held: m.held } : {}), ...(m.stops ? { stops: m.stops } : {}),
    ...(m.dir === 'sent' ? { postData: p.body } : {}), ...(m.truncated ? { postDataTruncated: true } : {}),
  };
  requestKept.set(m, r);
  return r;
}

/** 形状相同的别的消息（含自己），最近的 200 条 */
const peersKept = new WeakMap<NetworkRequestInfo, { at: number; list: NetworkRequestInfo[] }>();
/** 和 r 放在一起比的请求：消息是同类的消息，别的就是这次页面加载里的全部请求；都只要同一处（主页面、同一个 Worker 脚本、同一个 iframe）的 */
export function peersOf(r: NetworkRequestInfo): readonly NetworkRequestInfo[] {
  const m = r.message;
  if (!m) return requests.some((x) => x.target) ? requests.filter((x) => samePlace(x, r)) : requests;
  const kept = peersKept.get(r);
  if (kept && kept.at === version) return kept.list;
  const shape = shapeOf(m), same: SocketMessage[] = [];
  for (const c of requests) if (bare(c.url) === r.url && samePlace(c, r)) for (const x of sockets.list(c.requestId)) if (x.dir === m.dir && !x.truncated && shapeOf(x) === shape) same.push(x);
  same.sort((a, b) => a.time - b.time);
  const list = same.slice(-200).map(messageRequest);
  if (!list.includes(r)) list.push(r);
  peersKept.set(r, { at: version, list });
  return list;
}
/** 更早收到的消息（最近的在前）：r 里的值可能是它们给的 */
export function earlierReceived(r: NetworkRequestInfo, max = 100): NetworkRequestInfo[] {
  const all: SocketMessage[] = [];
  for (const c of requests) for (const x of sockets.list(c.requestId)) if (x.dir === 'received' && !x.truncated && x.time <= r.time && x !== r.message) all.push(x);
  return all.sort((a, b) => b.time - a.time).slice(0, max).map(messageRequest);
}
/** 最近发出的消息（记录加密调用时，看函数返回的值有没有发出去） */
export function recentSent(max = 40): NetworkRequestInfo[] {
  const all: SocketMessage[] = [];
  for (const c of requests) for (const x of sockets.list(c.requestId)) if (x.dir === 'sent' && !x.truncated) all.push(x);
  return all.sort((a, b) => a.time - b.time).slice(-max).map(messageRequest);
}
export const messagesVersion = (): number => version;

/** 写给人看的名字：请求是「POST /api/x」，消息是「/ws 发出的消息」 */
export function nameOf(x: NetworkRequestInfo): string {
  if (!x.message) return requestLabel({ method: x.method, url: x.url });
  let path = x.url;
  try { path = new URL(x.url).pathname; } catch { /* 照原样 */ }
  return path + (x.message.dir === 'sent' ? ' 发出的消息' : ' 收到的消息') + (x.message.event && x.message.event !== 'message' ? '（' + x.message.event + '）' : '');
}

// ── 二进制的消息头 ──

/** 记录到的加解密调用收到的、返回的字节（十六进制） */
function* recordedBytes(): Generator<string> {
  for (const list of [cryptoCalls, nativeCalls]) for (let i = list.length - 1; i >= 0; i--) {
    const c = list[i];
    if (c.what === 'ws-send') continue;
    if (c.ret?.h && !c.ret.big) yield c.ret.h;
    for (const a of c.args) if (a.h && !a.big) yield a.h;
  }
}
/** 二进制消息的消息头有几个字节 */
export function headBytes(m: SocketMessage): { at: number; sure: boolean } {
  const p = partsOf(m);
  if (p.kind !== 'binary') return { at: 0, sure: false };
  return cipherStart(p.body, peersOf(messageRequest(m)).map((x) => partsOf(x.message!).body), recordedBytes());
}
/** 发出的二进制消息：正文去掉消息头（以后记录到了、来了同类的消息，才看得出头有多长，所以每次点开都重算） */
export function trimSent(r: NetworkRequestInfo): void {
  const m = r.message;
  if (!m || m.dir !== 'sent' || partsOf(m).kind !== 'binary') return;
  const body = partsOf(m).body, at = headBytes(m).at, want = at ? body.slice(at) : body;
  if (r.postData !== want) r.postData = want;
}

export type Body = { body: string; base64Encoded: boolean; truncated: boolean; via?: string };
/** 返回内容：请求向浏览器要，收到的消息就是它自己 */
export async function bodyOf(r: NetworkRequestInfo): Promise<Body | { error: string }> {
  const m = r.message;
  if (!m) return session.manualPanel ? session.manualPanel.responseBody(r.requestId, r.url) : { error: '没有连接调试器' };
  if (m.dir === 'sent') return { error: '这是发出去的消息，没有返回内容' };
  const p = partsOf(m), notes: string[] = [];
  if (p.packed) notes.push('收到的是 ' + p.packed + ' 压缩过的，下面是解压以后的');
  if (p.kind !== 'binary') {
    if (p.head) notes.push('JSON 前面还有一段' + (m.binary ? ' ' + p.head.length + ' 个字节的消息头：' + hexText(p.head) : '：' + JSON.stringify(p.head.slice(0, 200))));
    return { body: p.body, base64Encoded: false, truncated: !!m.truncated, ...(notes.length ? { via: notes.join('；') } : {}) };
  }
  const h = headBytes(m);
  if (h.at) notes.push('开头 ' + h.at + ' 个字节是消息头（' + hexText(p.body.slice(0, h.at)) + '），下面是它后面的' + (h.sure ? '：和记录到的那次调用收到的字节一样' : '。按同类消息开头相同、后面的长度是 16 的倍数推测的'));
  return { body: btoa(p.body.slice(h.at)), base64Encoded: true, truncated: !!m.truncated, ...(notes.length ? { via: notes.join('；') } : {}) };
}
export const hexText = (s: string): string => Array.from(latin1Bytes(s), (b) => b.toString(16).padStart(2, '0')).join(' ');

// ── 发出的消息是哪里发的 ──

interface SentBy { frames: RequestFrame[]; row: CallRecordRow; byOrder: boolean }
const sentBy = new WeakMap<SocketMessage, SentBy>();
const rowUsed = new WeakSet<CallRecordRow>();
const hexOfB64 = (b64: string): string => { try { return hexText(atob(b64)).replace(/ /g, ''); } catch { return ''; } };
/**
 * 记录加密调用时停在 WebSocket.send 上的每一次，对上是哪一条消息。停在 send 上时消息还没发出去：先停下、后有消息。
 * 按内容对（实参是字符串或字节）；内容没读到的，按先后对，只在那 2 秒里正好只有一条没对上的时候算
 */
export function matchSent(): void {
  const rows = nativeCalls.filter((c) => c.what === 'ws-send' && !rowUsed.has(c));
  if (!rows.length) return;
  const open: SocketMessage[] = [];
  for (const c of requests) for (const m of sockets.list(c.requestId)) if (m.dir === 'sent' && !sentBy.has(m)) open.push(m);
  open.sort((a, b) => a.time - b.time);
  const take = (row: CallRecordRow, m: SocketMessage, byOrder: boolean): void => {
    rowUsed.add(row);
    open.splice(open.indexOf(m), 1);
    const frames = row.frames.map((f): RequestFrame => ({ functionName: f.functionName, scriptId: f.scriptId, url: f.url || (discoveredScripts.get(f.scriptId)?.url ?? ''), lineNumber: f.lineNumber, columnNumber: f.columnNumber }));
    sentBy.set(m, { frames, row, byOrder });
    messageRequest(m).frames = frames;
  };
  const argOf = (row: CallRecordRow): { s?: string; h?: string } | undefined => row.args.find((a) => a.arg === 0 && a.frame === 0 && a.name === '#0');
  for (const row of rows) {
    const a = argOf(row);
    if (!a) continue;
    const m = open.find((x) => x.time >= row.time - 5 && x.time <= row.time + 10_000 && (x.binary ? a.h !== undefined && a.h.toLowerCase() === hexOfB64(x.data) : a.s === x.data));
    if (m) take(row, m, false);
  }
  for (const row of rows) {
    if (argOf(row)) continue;
    const near = open.filter((x) => x.time >= row.time - 5 && x.time <= row.time + 2000);
    if (near.length === 1) take(row, near[0], true);
  }
}
/** 这条消息发出时的调用栈（记录到了才有） */
export const sentStack = (m: SocketMessage): SentBy | undefined => sentBy.get(m);

// ── 收 ──

/** 超过上限被删掉的请求：它的消息以后不再收 */
export const goneConns = new Set<string>();
export function takeMessages(list: SocketMessage[], dropped = 0): Set<string> {
  const conns = new Set<string>();
  for (const m of list) if (!goneConns.has(m.conn)) { sockets.add(m); conns.add(m.conn); }
  if (dropped && list.length) { const s = socketStates.get(list[0].conn) ?? { dropped: 0 }; s.dropped += dropped; socketStates.set(list[0].conn, s); }
  version++;
  return conns;
}
export function takeState(s: SocketState): void {
  const st = socketStates.get(s.requestId) ?? { dropped: 0 };
  if (s.closed) st.closed = s.time;
  if (s.error) st.error = s.error;
  socketStates.set(s.requestId, st);
}
/** 请求列表清掉了一些：只留还在的那些连接的消息 */
export function pruneMessages(): void {
  const has = new Set(requests.map((r) => r.requestId));
  sockets.keep((c) => has.has(c));
  for (const k of [...socketStates.keys()]) if (!has.has(k)) socketStates.delete(k);
  if (openMessage.at && !has.has(openMessage.at.message!.conn)) openMessage.at = null;
  goneConns.clear();
  version++;
}
