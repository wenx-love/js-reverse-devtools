/**
 * 请求详情里的「消息」一节：WebSocket、SSE 的每条消息；点一条，按请求体或返回内容分析（docs/OB-Recover-功能缺口-开发流程.md 第 3 步）
 */
import { hexDump, latin1Bytes } from '../../../core/binary-payload.js';
import { messagePreview, type SocketMessage } from '../../../core/socket-messages.js';
import type { NetworkRequestInfo, SocketState } from '../../debugger/types.js';
import { bodyBlock } from './body-block.js';
import { callRecBar, scheduleExpand } from './call-recording.js';
import { showMessageMenu } from './context-menu.js';
import { provLine, reqSection } from './detail-lines.js';
import { reqDetailEl } from './dom.js';
import { hexText, matchSent, messageRequest, openMessage, partsOf, sentStack, socketStates, sockets, takeMessages, takeState, trimSent } from './message-store.js';
import { callRec } from './recording-store.js';
import { requests } from './request-store.js';
import { responseBox } from './response-section.js';
import { session } from './session.js';

/** 列表最快多久重画一次：一秒几百条时合在一起画 */
const PAINT_MS = 250;
const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
const clock = (t: number): string => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3); };
const sizeText = (m: SocketMessage): string => m.size.toLocaleString() + (m.binary ? ' 字节' : ' 字符');

/** 现在画着的那一节 */
let shown: { conn: string; paint: () => void } | null = null;
let timer: number | null = null;
function paintSoon(): void {
  if (timer !== null) return;
  timer = window.setTimeout(() => { timer = null; shown?.paint(); }, PAINT_MS);
}

/** 请求详情里现成的两节：字段、调用栈（request-detail.ts 交进来） */
export interface MessageDraw { fields: (r: NetworkRequestInfo) => HTMLElement; stack: (r: NetworkRequestInfo, note: string) => HTMLElement }

/** 这个请求的「消息」一节。还没有消息、也不是套接字的，是一个空的占位：以后来了消息再填进去（fetch 收的事件流） */
export function messagesSection(r: NetworkRequestInfo, draw: MessageDraw): HTMLElement {
  const holder = document.createElement('div');
  holder.className = 'msg-holder';
  const conn = r.requestId, socket = r.type === 'WebSocket' || r.type === 'EventSource';
  let build: (() => void) | null = () => {
    if (!socket && !sockets.list(conn).length) return;
    build = null;
    const { box, body } = reqSection('消息', '这个连接收发的每条消息，最近的在最下面。每个连接留最近 500 条。点一条：发出的看字段和加密方式，收到的解密；右键可以复制');
    const bar = document.createElement('div');
    bar.className = 'msg-bar';
    const dirs = document.createElement('select');
    dirs.className = 'msg-dir';
    for (const [v, t] of [['', '全部'], ['sent', '↑ 发出的'], ['received', '↓ 收到的']]) { const o = document.createElement('option'); o.value = v; o.textContent = t; dirs.appendChild(o); }
    const words = document.createElement('input');
    words.type = 'search';
    words.className = 'msg-words';
    words.placeholder = '筛选：消息里的文字（二进制的按十六进制）';
    const count = document.createElement('span');
    count.className = 'msg-count';
    bar.append(...(socket && r.type === 'WebSocket' ? [dirs] : []), words, count);
    const list = document.createElement('div');
    list.className = 'msg-list';
    const state = document.createElement('div');
    const detail = document.createElement('div');
    detail.className = 'msg-detail';
    body.append(bar, list, state, detail);
    holder.replaceChildren(box);

    /** 画着的行，按先后 */
    let rows: { m: SocketMessage; el: HTMLElement }[] = [];
    /** 看到第几条了（没筛中的也算看过） */
    let last = 0;
    const want = (m: SocketMessage): boolean => {
      if (dirs.value && m.dir !== dirs.value) return false;
      const w = words.value.trim().toLowerCase();
      if (!w) return true;
      if (m.event?.toLowerCase().includes(w)) return true;
      const p = partsOf(m);
      if (p.kind !== 'binary') return (p.head + p.body).toLowerCase().includes(w);
      const h = w.replace(/\s+/g, '');
      return /^[0-9a-f]+$/.test(h) && hexText(p.body).replace(/ /g, '').includes(h);
    };
    const rowOf = (m: SocketMessage): HTMLElement => {
      const el = document.createElement('div');
      el.className = 'msg-row ' + m.dir + (openMessage.at?.message === m ? ' active' : '');
      const cell = (cls: string, text: string): void => { const s = document.createElement('span'); s.className = cls; s.textContent = text; el.appendChild(s); };
      cell('msg-arrow', m.dir === 'sent' ? '↑' : '↓');
      cell('msg-time', clock(m.time));
      cell('msg-size', sizeText(m));
      if (m.event && m.event !== 'message') cell('msg-event', m.event);
      cell('msg-text', messagePreview(m));
      el.title = (m.dir === 'sent' ? '发出' : '收到') + '的第 ' + m.no + ' 条' + (m.binary ? '（二进制）' : '');
      el.addEventListener('click', () => {
        list.querySelectorAll('.msg-row.active').forEach((x) => x.classList.remove('active'));
        el.classList.add('active');
        showMessage(m, detail, draw);
      });
      el.addEventListener('contextmenu', (e) => showMessageMenu(e, m));
      return el;
    };
    const paint = (): void => {
      // 换到别的请求了
      if (!holder.isConnected && rows.length) { if (shown?.paint === paint) shown = null; return; }
      const all = sockets.list(conn), bottom = list.scrollHeight - list.scrollTop - list.clientHeight < 8;
      const first = all[0]?.no ?? Infinity;
      let gone = 0;
      while (gone < rows.length && rows[gone].m.no < first) rows[gone++].el.remove();
      if (gone) rows = rows.slice(gone);
      const add: { m: SocketMessage; el: HTMLElement }[] = [];
      for (const m of all) if (m.no > last) { last = m.no; if (want(m)) add.push({ m, el: rowOf(m) }); }
      if (add.length) { list.append(...add.map((x) => x.el)); rows.push(...add); }
      if (bottom && add.length) list.scrollTop = list.scrollHeight;
      const n = sockets.count(conn), kept = all.length, total = n.sent + n.received;
      count.textContent = (r.type === 'WebSocket' ? '↑ ' + n.sent + '　↓ ' + n.received : '收到 ' + n.received + ' 条') + (total > kept ? '，留着最近 ' + kept + ' 条' : '') + (rows.length < kept ? '，筛出 ' + rows.length + ' 条' : '');
      const st = socketStates.get(conn), lines: HTMLElement[] = [];
      if (!total) lines.push(provLine('info muted', st?.closed ? '没有消息，连接已经断开' : '还没有消息'));
      if (st?.error) lines.push(provLine('warn', '连接出错：' + st.error));
      if (st?.closed && total) lines.push(provLine('info muted', '连接在 ' + clock(st.closed) + ' 断开了'));
      if (st?.dropped) lines.push(provLine('warn', '来得太密，有 ' + st.dropped + ' 条没有收下'));
      state.replaceChildren(...lines);
    };
    const again = (): void => { rows = []; last = 0; list.replaceChildren(); paint(); list.scrollTop = list.scrollHeight; };
    dirs.addEventListener('change', again);
    words.addEventListener('input', again);
    shown = { conn, paint };
    paint();
    // 放到页面上以后才知道高度：滚到最下面
    setTimeout(() => { list.scrollTop = list.scrollHeight; }, 0);
  };
  shown = { conn, paint: () => build?.() };
  openMessage.at = null;
  build();
  return holder;
}

/** 点开一条消息 */
function showMessage(m: SocketMessage, out: HTMLElement, draw: MessageDraw): void {
  matchSent();
  const r = messageRequest(m), p = partsOf(m);
  openMessage.at = r;
  const kids: HTMLElement[] = [];
  const facts = [(m.dir === 'sent' ? '发出' : '收到') + '的第 ' + m.no + ' 条', clock(m.time), sizeText(m)];
  if (m.id) facts.push('编号 ' + m.id);
  kids.push(provLine('info', facts.join(' · ')));
  if (m.truncated) kids.push(provLine('warn', '太长，只留了前一部分，不能分析'));
  // 连接那一节里的「记录加密调用」收起来：同一时间只有一行是活的
  callRecBar?.remove();
  if (m.dir === 'sent') {
    trimSent(r);
    const { box, body } = reqSection('消息内容');
    if (p.packed) body.appendChild(provLine('info', '发出的是 ' + p.packed + ' 压缩过的，下面是解压以后的'));
    if (p.head) body.appendChild(provLine('info', 'JSON 前面还有一段：' + (m.binary ? p.head.length + ' 个字节的消息头 ' + hexText(p.head) : JSON.stringify(p.head.slice(0, 200)))));
    body.appendChild(p.kind === 'binary' ? bodyBlock(hexDump(latin1Bytes(p.body)), {}) : bodyBlock(p.body, { encoded: p.kind === 'text' && !/\s/.test(p.body.trim()) && p.body.length > 64 }));
    kids.push(box, draw.fields(r));
    const by = sentStack(m), stack = draw.stack(r, by ? '' : '这是建立这个连接时的调用栈，不是发这一条的：Chrome 不给发消息的调用栈。点「开始记录」，让页面再发一次，再点新的那条，就有发它的调用栈');
    if (by?.byOrder) stack.querySelector('.req-section-body')?.prepend(provLine('info', '按先后对上的：发这一条的时候没读到内容'));
    kids.push(stack);
  } else kids.push(responseBox(r, '消息内容'));
  out.replaceChildren(...kids);
}

// ── 收后台交来的 ──

/** 返回请求列表要不要重画（补了一行） */
export function onSocketMessages(list: SocketMessage[], dropped = 0): boolean {
  let added = false;
  // 插件连上以前就建立的连接：没见过它的地址，补一行
  for (const m of list) {
    if (sockets.list(m.conn).length || requests.some((x) => x.requestId === m.conn)) continue;
    if (sockets.count(m.conn).received + sockets.count(m.conn).sent) continue;
    requests.push({ requestId: m.conn, method: 'GET', url: '（连接以前就建立的' + (m.event !== undefined ? '事件流' : ' WebSocket') + '，地址要刷新页面才有）', type: m.event !== undefined ? 'EventSource' : 'WebSocket', time: m.time, frames: [] });
    added = true;
  }
  const conns = takeMessages(list, dropped);
  if (callRec.active && list.some((m) => m.dir === 'sent')) scheduleExpand();
  if (shown && conns.has(shown.conn) && session.reqSelected === shown.conn && reqDetailEl) paintSoon();
  return added;
}
export function onSocketState(s: SocketState): void {
  takeState(s);
  if (shown?.conn === s.requestId) paintSoon();
}
