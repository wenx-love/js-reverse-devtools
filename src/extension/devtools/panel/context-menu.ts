/**
 * 两栏和请求列表的右键菜单
 */
import { paneSelection } from '../code-reading.js';
import { pythonCode, fetchCode } from '../../../core/request-code.js';
import type { NetworkRequestInfo } from '../../debugger/types.js';
import { codeBytecode, codeMapped, codeOriginal, codeRecovered, contextMenu, ctxBpRemove, ctxBpSet, ctxCopy, ctxCopyFetch, ctxCopyMessage, ctxCopyPython, ctxCopySocket, ctxLocate, ctxToOriginal, ctxToRecovered } from './dom.js';
import { setStatus } from './log.js';
import { session } from './session.js';
import { bpsOnPaneLine, gutterLineAt, paneLineOffset } from './breakpoints.js';
import { copyInputOf } from './locate.js';
import { hideSelTip } from './selection.js';
import { sourceLayout } from './pane-search.js';
import { base64ToBytes, hexOfBytes } from '../../../core/binary-payload.js';
import { socketPython, type SocketMessage } from '../../../core/socket-messages.js';
import { bpRequest } from './breakpoints.js';
import { sockets } from './message-store.js';
import { requests } from './requests.js';

// ── 右键菜单：定位到源代码、复制（2026-12-01 用户：「选中后右键不要出现求值选中表达式，改成『定位到源代码』，源代码跳到最中间方便查看，
// 包括原始代码这里也一样」）。原来的「求值选中表达式」用 inspectedWindow.eval 在页面里直接 eval 选中的文字（有副作用），已去掉；
// 只读地看值用「选中后鼠标停在上面」（断点暂停时，throwOnSideEffect）。
// 「源代码」是 DevTools 的 Sources 面板：选中的位置换成原文里的偏移，用 chrome.devtools.panels.openResource 在那里打开并滚过去 ──
export let ctxPane: HTMLPreElement | null = null;
export function handleContextMenu(e: MouseEvent): void {
  const pre = e.currentTarget as HTMLPreElement;
  hideCopyItems();
  if (pre === codeBytecode) { bytecodeMenu(pre, e); return; }
  // 2026-12-04 用户：「右键行号可以选择放开断点和下断点」
  const ln = session.activeScript ? gutterLineAt(pre, e) : -1;
  ctxBpSet.hidden = ctxBpRemove.hidden = ln < 0;
  if (ln >= 0 && session.activeScript) {
    e.preventDefault();
    ctxPane = pre;
    ctxBpLine = ln;
    hideSelTip();
    for (const it of [ctxLocate, ctxToRecovered, ctxToOriginal, ctxCopy]) it.hidden = true;
    const has = bpsOnPaneLine(pre, session.activeScript, ln).length > 0;
    const off = paneLineOffset(pre, session.activeScript, ln);
    ctxBpSet.textContent = '● 下断点（第 ' + (ln + 1) + ' 行）';
    ctxBpSet.classList.toggle('disabled', has || off < 0);
    ctxBpSet.title = off < 0 ? '这一行没有对应的原文位置（例如插件加的注释），换一行下断点' : has ? '这一行已经有插件下的断点' : '在这一行下断点：页面运行到这里时暂停，插件自动分析这一处。断点下在插件自己的调试会话里，DevTools「源代码」的断点列表里看不到';
    // 2026-12-04 用户：「我在源代码面板下的断点 OB 面板为什么不能放开？」那是 DevTools 自己的调试连接下的断点，
    // 插件的连接看不到也删不掉（Chrome 不给扩展这个接口）。这一行没有插件下的断点时，改为在「源代码」里打开这一行去放开
    const toSources = !has && !!session.activeScript.url && /^(https?|file):/i.test(session.activeScript.url) && off >= 0;
    ctxBpRemoveMode = has ? 'own' : toSources ? 'sources' : 'none';
    ctxBpRemove.textContent = has ? '○ 放开断点' : '○ 放开断点（在「源代码」里放开）';
    ctxBpRemove.title = has ? '放开这一行上由插件下的断点'
      : '「源代码」面板下的断点属于 DevTools 自己的调试连接，插件看不到也删不掉。点这里在「源代码」里打开这一行，点行号上的蓝色标记放开（Ctrl+F8 停用全部断点）';
    ctxBpRemove.classList.toggle('disabled', ctxBpRemoveMode === 'none');
    showContextMenuAt(e);
    return;
  }
  ctxLocate.hidden = ctxCopy.hidden = false;
  const sel = paneSelection(pre);
  // 没有选中文字：用浏览器自己的菜单
  if (!sel || !sel.text.trim()) { contextMenu.classList.remove('visible'); ctxPane = null; return; }
  e.preventDefault();
  ctxPane = pre;
  hideSelTip();
  // 2026-12-01 用户：左栏多一项「定位到还原后代码」，右栏多一项「定位到原始代码」
  ctxToRecovered.hidden = pre !== codeOriginal;
  // 源码布局没有原始代码那一栏，不给这一项
  ctxToOriginal.hidden = (pre !== codeRecovered && pre !== codeMapped) || sourceLayout();
  ctxToRecovered.classList.toggle('disabled', !(session.activeScript && typeof session.activeScript.recovered === 'string'));
  showContextMenuAt(e);
}
/** 「字节码还原」那一栏：行号上下断点、放开；选中了代码只有复制（翻出来的，原文里没有对应的一段） */
function bytecodeMenu(pre: HTMLPreElement, e: MouseEvent): void {
  const ln = gutterLineAt(pre, e), sel = ln < 0 ? paneSelection(pre) : null, has = ln >= 0 && !!session.bytecode?.hasStop(ln);
  for (const it of [ctxLocate, ctxToRecovered, ctxToOriginal]) it.hidden = true;
  ctxBpSet.hidden = ctxBpRemove.hidden = ln < 0;
  ctxCopy.hidden = ln >= 0;
  if (ln < 0 && !sel?.text.trim()) { contextMenu.classList.remove('visible'); ctxPane = null; return; }
  e.preventDefault();
  ctxPane = pre;
  ctxBpLine = ln;
  ctxBpRemoveMode = has ? 'own' : 'none';
  hideSelTip();
  ctxBpSet.textContent = '● 下断点（第 ' + (ln + 1) + ' 行）';
  ctxBpSet.classList.toggle('disabled', has);
  ctxBpSet.title = has ? '这一行已经有断点' : '网页执行到这一行时停下，行尾写出变量此刻的值。点一下行号也行';
  ctxBpRemove.textContent = '○ 放开断点';
  ctxBpRemove.title = '放开这一行的断点';
  ctxBpRemove.classList.toggle('disabled', !has);
  showContextMenuAt(e);
}
function showContextMenuAt(e: MouseEvent): void {
  contextMenu.classList.add('visible');
  const w = contextMenu.offsetWidth || 160;
  const h = contextMenu.offsetHeight || 60;
  contextMenu.style.left = Math.min(e.clientX, window.innerWidth - w - 4) + 'px';
  contextMenu.style.top = Math.min(e.clientY, window.innerHeight - h - 4) + 'px';
}
export let ctxBpLine = -1;
export let ctxBpRemoveMode: 'own' | 'sources' | 'none' = 'none';
let ctxReq: NetworkRequestInfo | null = null;
export function showRequestMenu(e: MouseEvent, r: NetworkRequestInfo): void {
  onlyCopyItems(e);
  ctxReq = r;
  // 套接字不是一次请求：写成 Python 的 websockets
  if (r.type === 'WebSocket') ctxCopySocket.hidden = false;
  else ctxCopyPython.hidden = ctxCopyFetch.hidden = false;
  showContextMenuAt(e);
}
function hideCopyItems(): void {
  for (const it of [ctxCopyPython, ctxCopyFetch, ctxCopyMessage, ctxCopySocket]) it.hidden = true;
  ctxReq = null;
  ctxMessage = null;
}
function onlyCopyItems(e: MouseEvent): void {
  e.preventDefault();
  hideCopyItems();
  ctxPane = null;
  hideSelTip();
  for (const it of [ctxLocate, ctxToRecovered, ctxToOriginal, ctxCopy, ctxBpSet, ctxBpRemove]) it.hidden = true;
}
let ctxMessage: SocketMessage | null = null;
/** 右键一条 WebSocket、SSE 消息 */
export function showMessageMenu(e: MouseEvent, m: SocketMessage): void {
  onlyCopyItems(e);
  ctxMessage = m;
  ctxReq = requests.find((x) => x.requestId === m.conn) ?? null;
  ctxCopyMessage.hidden = false;
  ctxCopySocket.hidden = !(ctxReq?.type === 'WebSocket' && /^wss?:/i.test(ctxReq.url));
  showContextMenuAt(e);
}
const writeClip = async (text: string, what: string, note = ''): Promise<void> => {
  try { await navigator.clipboard.writeText(text); setStatus('✅ 已复制' + what + '（' + text.length.toLocaleString() + ' 个字符）' + note); } catch (e: any) { setStatus('复制失败：' + String(e?.message ?? e)); }
};
/** 复制这条消息：文字照原样，二进制的写成十六进制 */
export async function copyMessage(): Promise<void> {
  contextMenu.classList.remove('visible');
  const m = ctxMessage;
  hideCopyItems();
  if (m) await writeClip(m.binary ? hexOfBytes(base64ToBytes(m.data) ?? new Uint8Array(0)) : m.data, m.binary ? '消息（十六进制）' : '消息', m.truncated ? '；太长，只有前一部分' : '');
}
/** 复制成 Python 的 websockets。右键一条消息：发那一条（收到的：只连上、打印收到的）；右键连接：发这个连接最早的 5 条（多半是登录、订阅） */
export async function copySocket(): Promise<void> {
  contextMenu.classList.remove('visible');
  const r = ctxReq, m = ctxMessage;
  hideCopyItems();
  if (!r) return;
  // 这个地址现在会带上的 Cookie（含 HttpOnly 的）：只写进复制的代码，不存
  const got = session.rtStatus === 'connected' ? await bpRequest({ type: 'network-get-cookies', url: r.url.replace(/^ws/i, 'http') }) : null;
  const cookies: { name: string; value: string }[] = got?.ok && Array.isArray(got.data?.cookies) ? got.data.cookies.map((c: any) => ({ name: String(c.name), value: String(c.value) })) : [];
  const sends = m ? (m.dir === 'sent' ? [m] : []) : sockets.list(r.requestId).filter((x) => x.dir === 'sent').slice(0, 5);
  await writeClip(socketPython({ url: r.url, headers: r.sentHeaders ?? [], cookies, sends }), '为 Python 的 websockets 代码', got?.ok ? '' : '；没取到 Cookie（没连接），要的话自己补上');
}
export async function copyRequestAs(kind: 'python' | 'fetch'): Promise<void> {
  contextMenu.classList.remove('visible');
  const r = ctxReq;
  hideCopyItems();
  if (!r) return;
  const input = await copyInputOf(r, kind === 'python');
  const text = kind === 'python' ? pythonCode(input) : fetchCode(input);
  const what = kind === 'python' ? 'Python 请求' : 'fetch 请求';
  const miss = (input.cookiesWithoutValue?.length ? '；' + input.cookiesWithoutValue.length + ' 个 HttpOnly 的 Cookie 没取到值（没连接），写成了注释' : '')
    + (input.truncated ? '；正文太大，浏览器那里取不到整个的：代码里注明了' : '');
  try {
    await navigator.clipboard.writeText(text);
    setStatus('✅ 已复制为 ' + what + '（' + text.length.toLocaleString() + ' 个字符）' + miss);
  } catch (e: any) {
    setStatus('复制失败：' + String(e?.message ?? e));
  }
}
