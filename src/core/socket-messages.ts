/**
 * WebSocket、SSE 的消息（docs/OB-Recover-功能缺口-开发流程.md 第 3 步）。纯函数，不碰浏览器：
 * 一条消息去掉外面那层壳（socket.io 的编号、二进制的消息头、压缩），看是不是 JSON；形状相同的算同一种消息；按条数、大小留最近的；写成 Python。
 * 二进制照 binary-payload.ts 的约定写成字符串：每个字符一个字节
 */
import { base64ToBytes, bytesString, hexOfBytes, latin1Bytes, utf8TextOf, type Bytes } from './binary-payload.js';
import { inflated } from './cipher-search.js';
import { jsonPy, pyBytes, pyStr, wellFormed, type CopyHeader } from './request-code.js';

export interface SocketMessage {
  /** 哪个连接（请求的编号） */
  conn: string;
  /** 这个连接里第几条，从 1 数 */
  no: number;
  dir: 'sent' | 'received';
  time: number;
  /** 文字的是原文，二进制的是 Base64 */
  data: string;
  binary?: true;
  /** 太长，只有前一部分 */
  truncated?: true;
  /** 原来多少（文字算字符，二进制算字节） */
  size: number;
  /** SSE 的事件名、编号 */
  event?: string;
  id?: string;
  /** 发出的：这之前页面停着多久（同请求的 held、stops） */
  held?: number;
  stops?: number[];
}

/** 一条最多留多少：再长的只留前一部分，不拿去分析 */
export const MESSAGE_CHARS_MAX = 1_000_000;
/** 一个连接最多留几条、全部连接合计最多多少个字符 */
export const PER_SOCKET = 500;
export const TOTAL_CHARS = 8_000_000;

/** 按连接留最近的消息 */
export class MessageStore {
  private by = new Map<string, SocketMessage[]>();
  private total = 0;
  /** 每个连接一共来过几条（留着的只是最近的） */
  private seen = new Map<string, { sent: number; received: number }>();
  constructor(private per = PER_SOCKET, private max = TOTAL_CHARS) {}
  add(m: SocketMessage): void {
    let l = this.by.get(m.conn);
    if (!l) this.by.set(m.conn, (l = []));
    l.push(m);
    this.total += m.data.length;
    const n = this.seen.get(m.conn) ?? { sent: 0, received: 0 };
    n[m.dir]++;
    this.seen.set(m.conn, n);
    if (l.length > this.per) this.total -= l.shift()!.data.length;
    // 合计超了：每次从最长的那个连接里丢最早的（一个刷得凶的连接不把别的连接挤空）
    while (this.total > this.max) {
      let big: SocketMessage[] | null = null, most = 0;
      for (const x of this.by.values()) { if (x.length < 2) continue; let n2 = 0; for (const y of x) n2 += y.data.length; if (n2 > most) { most = n2; big = x; } }
      if (!big) break;
      this.total -= big.shift()!.data.length;
    }
  }
  list(conn: string): readonly SocketMessage[] { return this.by.get(conn) ?? []; }
  count(conn: string): { sent: number; received: number } { return this.seen.get(conn) ?? { sent: 0, received: 0 }; }
  drop(conn: string): void { for (const m of this.by.get(conn) ?? []) this.total -= m.data.length; this.by.delete(conn); this.seen.delete(conn); }
  keep(has: (conn: string) => boolean): void { for (const k of [...this.by.keys()]) if (!has(k)) this.drop(k); }
  clear(): void { this.by.clear(); this.seen.clear(); this.total = 0; }
  chars(): number { return this.total; }
}

/** 一条消息拆开：壳（开头、结尾）和里面的正文 */
export interface MessageParts {
  /** 正文前面的（socket.io 的 42、二进制的消息头）；二进制的每个字符一个字节 */
  head: string;
  /** 正文：文字，或者二进制（每个字符一个字节） */
  body: string;
  tail: string;
  /** json：正文是 JSON 的对象或数组；binary：看不成文字 */
  kind: 'json' | 'text' | 'binary';
  /** 原来压缩过 */
  packed?: 'gzip' | 'zlib';
}

const isJson = (s: string): boolean => { try { const v = JSON.parse(s); return v !== null && typeof v === 'object'; } catch { return false; } };
/** 结尾的分隔符：SignalR 的 \x1e、STOMP 的 \0、换行 */
const TAIL = /[\u0000\u001e\s]*$/;
/**
 * 文字里的 JSON：前面最多 2000 个字符的壳（socket.io 的 42/chat,17、STOMP 的命令和头），后面只剩分隔符。
 * 只试最前面 6 处（结尾是 } 的找 {，是 ] 的找 [），都不成就是普通文字
 */
function jsonIn(s: string): { head: string; body: string; tail: string } | null {
  const tail = TAIL.exec(s)![0], end = s.length - tail.length, last = s[end - 1];
  if (last !== '}' && last !== ']') return null;
  const open = last === '}' ? '{' : '[';
  for (let k = 0, i = s.indexOf(open); k < 6 && i >= 0 && i <= 2000; k++, i = s.indexOf(open, i + 1)) {
    const body = s.slice(i, end);
    if (isJson(body)) return { head: s.slice(0, i), body, tail };
  }
  return null;
}

const textParts = (s: string): MessageParts => { const j = jsonIn(s); return j ? { ...j, kind: 'json' } : { head: '', body: s, tail: '', kind: 'text' }; };

/** 二进制：消息头最多几个字节；里面最多试几处 { 和 [ */
const HEAD_MAX = 256, HEAD_TRIES = 24;
const strictUtf8 = (b: Bytes): string | null => { try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b); } catch { return null; } };

export function messageParts(m: Pick<SocketMessage, 'data' | 'binary' | 'truncated'>): MessageParts {
  if (!m.binary) return m.truncated ? { head: '', body: m.data, tail: '', kind: 'text' } : textParts(m.data);
  let b = base64ToBytes(m.data);
  if (!b) return { head: '', body: '', tail: '', kind: 'binary' };
  let packed: MessageParts['packed'];
  if (!m.truncated && b.length > 10) {
    const z = inflated(b);
    if (z) { b = z.out; packed = z.kind; }
  }
  const with2 = (p: MessageParts): MessageParts => (packed ? { ...p, packed } : p);
  const text = utf8TextOf(b);
  if (text !== null) return with2(m.truncated ? { head: '', body: text, tail: '', kind: 'text' } : textParts(text));
  // 消息头后面跟着 JSON（没有消息头、短得把结尾的分隔符也当成了二进制的，从 0 起）。JSON 的结尾去掉分隔符必须是 } 或 ]：不是的不用逐处试
  let last = b.length - 1;
  while (last > 0 && (b[last] <= 0x20 || b[last] === 0x7f)) last--;
  const close = b[last], open = close === 0x7d ? 0x7b : close === 0x5d ? 0x5b : -1;
  for (let i = 0, tries = 0; i < Math.min(b.length, HEAD_MAX) && tries < HEAD_TRIES && open >= 0 && !m.truncated; i++) {
    if (b[i] !== open) continue;
    // { 后面只能是空白、引号或 }；[ 后面是空白或一个值的开头：消息头里碰巧有这个字节的，不拿去整段解析
    const next = b[i + 1];
    if (open === 0x7b ? !(next === 0x22 || next === 0x7d || next <= 0x20) : !(next <= 0x20 || /["\[\]{\-0-9tfn]/.test(String.fromCharCode(next)))) continue;
    tries++;
    const rest = strictUtf8(b.subarray(i));
    if (rest === null) continue;
    const j = jsonIn(rest);
    if (j && !j.head) return with2({ head: bytesString(b.subarray(0, i)), body: j.body, tail: j.tail, kind: 'json' });
  }
  return with2({ head: '', body: bytesString(b), tail: '', kind: 'binary' });
}

/**
 * 二进制的消息里密文从第几个字节开始。seen：记录到的加解密调用收到、返回的字节（十六进制）：原样在这条消息里、而且一直到结尾的，前面的就是消息头，这是确定的。
 * 没有时按长度推：长度除以 16 有余数，余下的那几个开头的字节在同类的别的消息里大多一样（至少 2 条，一半以上的位置相同）。看不出来是 0
 */
export function cipherStart(body: string, others: readonly string[], seen: Iterable<string> = []): { at: number; sure: boolean } {
  const n = body.length;
  if (n < 17) return { at: 0, sure: false };
  let hex: string | null = null;
  for (const h of seen) {
    if (h.length < 32 || h.length >= n * 2) continue;
    hex ??= hexOfBytes(latin1Bytes(body));
    if (hex.endsWith(h.toLowerCase())) return { at: n - h.length / 2, sure: true };
  }
  const k = n % 16;
  if (k < 2) return { at: 0, sure: false };
  const same = others.filter((o) => o !== body && o.length % 16 === k);
  if (!same.length) return { at: 0, sure: false };
  let fixed = 0;
  for (let i = 0; i < k; i++) if (same.every((o) => o[i] === body[i])) fixed++;
  return fixed * 2 >= k && fixed >= 2 ? { at: k, sure: false } : { at: 0, sure: false };
}

/** 说明这是哪种消息的字段：值短、固定的几个词 */
const TOPIC = /^(?:type|t|cmd|command|op|opcode|event|evt|action|act|method|kind|api|path|route|channel|topic|service|msg_?type|msg_?id|cmd_?id|code)$/i;
/** 消息的形状：形状相同的算「同一个接口」的消息，一起拿来核对 */
export function messageShape(p: MessageParts): string {
  if (p.kind === 'binary') return 'binary';
  if (p.kind === 'text') {
    const s = p.body.trim();
    if (s.length >= 16 && /^(?:[0-9a-f]{2})+$/i.test(s)) return 'text:hex';
    if (s.length >= 16 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return 'text:base64';
    return s.length <= 16 ? 'text:' + s : 'text';
  }
  let v: unknown;
  try { v = JSON.parse(p.body); } catch { return 'text'; }
  const topic = (x: unknown): string | null => (typeof x === 'string' && x.length <= 60 ? x : typeof x === 'number' && Number.isInteger(x) && Math.abs(x) < 1e6 ? String(x) : null);
  const of = (x: unknown, depth: number): string => {
    if (Array.isArray(x)) return '[' + x.slice(0, 4).map((y, i) => (i === 0 && typeof y === 'string' && y.length <= 60 ? JSON.stringify(y) : of(y, depth + 1))).join(',') + ']';
    if (!x || typeof x !== 'object') return typeof x;
    if (depth > 1) return '{}';
    return '{' + Object.entries(x).map(([k, y]) => {
      const tp = TOPIC.test(k) ? topic(y) : null;
      return k + (tp !== null ? '=' + tp : y && typeof y === 'object' && !Array.isArray(y) ? of(y, depth + 1) : '');
    }).sort().join(',') + '}';
  };
  // 壳里的数字（socket.io 的回执编号）每条都不一样，不算
  return 'json:' + (p.head.length <= 20 ? p.head.replace(/\d{2,}(?=$)/, '#') : '') + of(v, 0);
}

/** 消息在列表里那一行显示的开头 */
export function messagePreview(m: SocketMessage, max = 300): string {
  if (!m.binary) return m.data.slice(0, max);
  // 只看开头：不为了列表里的一行把整条解开
  const b = base64ToBytes(m.data.slice(0, 256)) ?? new Uint8Array(0);
  return Array.from(b.subarray(0, 48), (x) => (x < 16 ? '0' : '') + x.toString(16)).join(' ') + (m.size > 48 ? ' …' : '');
}

// ── SSE：fetch 收的事件流（Chrome 只对 EventSource 报每条消息） ──

/** 按 HTML 标准的规则把事件流一块一块拆成事件 */
export class SseParser {
  private rest = '';
  private data: string[] = [];
  private event = '';
  private id = '';
  private first = true;
  private dec = new TextDecoder('utf-8', { ignoreBOM: true });
  push(bytes: Bytes): { event: string; id: string; data: string }[] {
    let s = this.rest + this.dec.decode(bytes, { stream: true });
    if (this.first && s.length) { this.first = false; if (s[0] === '\ufeff') s = s.slice(1); }
    const out: { event: string; id: string; data: string }[] = [];
    let at = 0;
    for (;;) {
      const m = /\r\n|\n|\r/g;
      m.lastIndex = at;
      const e = m.exec(s);
      // 结尾单独一个 \r：后面可能跟着 \n，等下一块
      if (!e || (e[0] === '\r' && e.index === s.length - 1)) break;
      this.line(s.slice(at, e.index), out);
      at = e.index + e[0].length;
    }
    this.rest = s.slice(at);
    // 一直没有换行的不是事件流：不攒着
    if (this.rest.length > MESSAGE_CHARS_MAX * 4) this.rest = '';
    return out;
  }
  private line(l: string, out: { event: string; id: string; data: string }[]): void {
    if (l === '') {
      if (this.data.length) out.push({ event: this.event || 'message', id: this.id, data: this.data.join('\n') });
      this.data = [];
      this.event = '';
      return;
    }
    if (l[0] === ':') return;
    const c = l.indexOf(':'), k = c < 0 ? l : l.slice(0, c);
    let v = c < 0 ? '' : l.slice(c + 1);
    if (v[0] === ' ') v = v.slice(1);
    if (k === 'data') this.data.push(v);
    else if (k === 'event') this.event = v;
    else if (k === 'id' && !v.includes('\0')) this.id = v;
  }
}

// ── 右键复制成 Python ──

export interface SocketCodeIn {
  url: string;
  headers: CopyHeader[];
  cookies: CopyHeader[];
  /** 要发的那几条，按先后 */
  sends: Pick<SocketMessage, 'data' | 'binary' | 'truncated'>[];
}
/** 由 websockets 自己写的握手头 */
const HANDSHAKE = new Set(['host', 'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol', 'origin', 'user-agent', 'cookie', 'accept-encoding', 'content-length']);
/** 写成 Python 的 websockets：连上、发这几条、一直打印收到的 */
export function socketPython(o: SocketCodeIn): string {
  const L: string[] = [];
  let json = false;
  const head = (n: string): string => o.headers.find((h) => h.name.toLowerCase() === n)?.value ?? '';
  const more: [string, string][] = o.headers.filter((h) => !HANDSHAKE.has(h.name.toLowerCase()) && !/[\r\n\0]/.test(h.value)).map((h) => [h.name, h.value]);
  if (o.cookies.length) more.push(['Cookie', o.cookies.map((c) => (c.name === '' ? c.value : c.name + '=' + c.value)).join('; ')]);
  const args = [pyStr(o.url.split('#')[0])];
  if (head('origin')) args.push('origin=' + pyStr(head('origin')));
  if (head('user-agent')) args.push('user_agent_header=' + pyStr(head('user-agent')));
  const protocols = head('sec-websocket-protocol').split(',').map((x) => x.trim()).filter(Boolean);
  if (protocols.length) args.push('subprotocols=[' + protocols.map((x) => pyStr(x)).join(', ') + ']');
  if (more.length) args.push('additional_headers=headers');
  if (more.length) L.push('headers = {', more.map(([k, v]) => '    ' + pyStr(k) + ': ' + pyStr(v)).join(',\n'), '}', '', '');
  L.push('async def main():');
  L.push('    # max_size=None：不限制收到的消息多大');
  L.push('    async with websockets.connect(', ...args.map((a) => '        ' + a + ','), '        max_size=None,', '    ) as ws:');
  o.sends.forEach((m, i) => {
    const name = o.sends.length > 1 ? 'message' + (i + 1) : 'message';
    if (m.truncated) L.push('        # 这一条太长，面板只留了前一部分：下面的不完整');
    if (m.binary) L.push('        ' + name + ' = ' + pyBytes(bytesString(base64ToBytes(m.data) ?? new Uint8Array(0))));
    else {
      const text = wellFormed(m.data), p = m.truncated ? null : jsonIn(text), py = p ? jsonPy(p.body) : null;
      // 只有重新转出来和原来一字不差的才写成字典
      if (p && py && py.compact === p.body) {
        json = true;
        const lit = 'json.dumps(' + py.literal.split('\n').join('\n        ') + ', ensure_ascii=False, separators=(",", ":"))';
        L.push('        ' + name + ' = ' + (p.head ? pyStr(p.head) + ' + ' : '') + lit + (p.tail ? ' + ' + pyStr(p.tail) : ''));
      } else L.push('        ' + name + ' = ' + pyStr(text));
    }
    L.push('        await ws.send(' + name + ')');
  });
  L.push('        async for received in ws:', '            print(received)', '', '', 'asyncio.run(main())', '');
  return ['import asyncio', ...(json ? ['import json'] : []), '', '# pip install "websockets>=14"', 'import websockets', '', '', ...L].join('\n');
}
