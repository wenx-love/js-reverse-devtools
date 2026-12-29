/**
 * 2026-12-26（docs/OB-Recover-功能缺口-开发流程.md 第 3 步）：后台收 WebSocket、SSE 的消息，攒一小会儿再一起交给面板。
 *  - WebSocket：Network.webSocketFrameSent / Received（Chrome 按整条消息报，分片的已经拼好）
 *  - EventSource：Network.eventSourceMessageReceived
 *  - fetch 收的事件流（text/event-stream）：Chrome 不报每条消息。让它把收到的数据也报出来（Network.streamResourceContent，只读，不影响页面），自己拆
 */
import { base64ToBytes } from '../../core/binary-payload.js';
import { MESSAGE_CHARS_MAX, SseParser, TOTAL_CHARS, type SocketMessage } from '../../core/socket-messages.js';
import type { DebuggerPanelMessage } from './types.js';

type Event = DebuggerPanelMessage['event'];
/** 攒多久交一次；攒到多少个字符马上交 */
const FLUSH_MS = 120;
const FLUSH_CHARS = 1_000_000;
/** 交给面板的一次最多几条：一秒几千条的，面板只留最近 500 条，前面的不用传 */
const FLUSH_ROWS = 600;

export class SocketFeed {
  private buf: SocketMessage[] = [];
  private chars = 0;
  private dropped = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private no = new Map<string, number>();
  /** fetch 的事件流：early 是答复还没到就来了的数据 */
  private streams = new Map<string, { parser: SseParser; early: string[] | null; done?: true }>();

  constructor(private emit: (e: Event) => void, private send: (method: string, params: Record<string, unknown>) => Promise<any>,
    /** 发出这一条以前页面停着多久（认时间用；没停过的没有） */
    private stops: () => Pick<SocketMessage, 'held' | 'stops'>) {}

  /** 是消息的事件：收下，返回 true */
  event(method: string, p: any): boolean {
    const id = String(p?.requestId ?? '');
    if (!id) return false;
    switch (method) {
      case 'Network.webSocketFrameSent':
      case 'Network.webSocketFrameReceived': {
        const f = p.response, op = Number(f?.opcode);
        // 1 文字，2 二进制；ping、pong、关闭这些控制帧不算
        if (op !== 1 && op !== 2) return true;
        const sent = method.endsWith('Sent');
        this.add(id, sent ? 'sent' : 'received', String(f.payloadData ?? ''), op === 2, sent ? this.stops() : {});
        return true;
      }
      case 'Network.webSocketFrameError':
        this.state({ requestId: id, time: Date.now(), error: String(p.errorMessage ?? '').slice(0, 300) });
        return true;
      case 'Network.webSocketClosed':
        this.state({ requestId: id, time: Date.now(), closed: true });
        this.no.delete(id);
        return true;
      case 'Network.eventSourceMessageReceived':
        this.add(id, 'received', String(p.data ?? ''), false, { ...(p.eventName ? { event: String(p.eventName) } : {}), ...(p.eventId ? { id: String(p.eventId) } : {}) });
        return true;
      case 'Network.dataReceived': {
        const s = this.streams.get(id);
        if (!s || typeof p.data !== 'string') return false;
        if (s.early) s.early.push(p.data); else this.feed(id, s.parser, p.data);
        return true;
      }
      default: return false;
    }
  }

  /** fetch 的返回头到了：是事件流的，开始收 */
  response(id: string, type: string, mime: string): void {
    if (type === 'EventSource' || !/^text\/event-stream\b/i.test(mime) || this.streams.has(id)) return;
    const s: { parser: SseParser; early: string[] | null; done?: true } = { parser: new SseParser(), early: [] };
    this.streams.set(id, s);
    void this.send('Network.streamResourceContent', { requestId: id }).then((r) => {
      if (this.streams.get(id) !== s) return;
      if (typeof r?.bufferedData === 'string') this.feed(id, s.parser, r.bufferedData);
      for (const d of s.early ?? []) this.feed(id, s.parser, d);
      s.early = null;
      if (s.done) this.streams.delete(id);
      // 已经收完了的、旧版 Chrome 没有这个命令的：不收，返回内容照样能整个看
    }).catch(() => { if (this.streams.get(id) === s) this.streams.delete(id); });
  }
  finished(id: string): void { const s = this.streams.get(id); if (!s) return; if (s.early) s.done = true; else this.streams.delete(id); }

  /** 页面换了、断开了：攒着的先交（面板随后清掉），别的都忘掉 */
  reset(): void { this.flush(); this.no.clear(); this.streams.clear(); }

  private feed(id: string, parser: SseParser, b64: string): void {
    const b = base64ToBytes(b64);
    if (b) for (const e of parser.push(b)) this.add(id, 'received', e.data, false, { event: e.event, ...(e.id ? { id: e.id } : {}) });
  }

  private state(state: Extract<Event, { kind: 'socket-state' }>['state']): void { this.flush(); this.emit({ kind: 'socket-state', state }); }

  private add(conn: string, dir: SocketMessage['dir'], data: string, binary: boolean, more: Partial<SocketMessage>): void {
    const no = (this.no.get(conn) ?? 0) + 1;
    this.no.set(conn, no);
    const size = binary ? Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0) : data.length;
    const long = data.length > MESSAGE_CHARS_MAX;
    // Base64 要在 4 的倍数处截断
    this.buf.push({ conn, no, dir, time: Date.now(), data: long ? data.slice(0, MESSAGE_CHARS_MAX) : data, size, ...(binary ? { binary: true as const } : {}), ...(long ? { truncated: true as const } : {}), ...more });
    this.chars += Math.min(data.length, MESSAGE_CHARS_MAX);
    while (this.buf.length > FLUSH_ROWS || this.chars > TOTAL_CHARS) { this.chars -= this.buf.shift()!.data.length; this.dropped++; }
    if (this.chars >= FLUSH_CHARS) this.flush();
    else this.timer ??= setTimeout(() => { this.timer = null; this.flush(); }, FLUSH_MS);
  }

  flush(): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (!this.buf.length) return;
    const list = this.buf, dropped = this.dropped;
    this.buf = [];
    this.chars = this.dropped = 0;
    this.emit({ kind: 'socket-messages', list, ...(dropped ? { dropped } : {}) });
  }
}
