/**
 * 「字节码还原」：脚本里有字节码解释器（JSVMP）的，文件列表里它下面多这一项；点了，右栏盖上从字节码翻出来的 JS 代码。
 *
 * 翻译（core/vm-decompile.ts）在还原视图的 Worker 池里做，用户选了别的就停掉。字节码要等网页运行才有的，用户点了「读取字节码」才去读：
 * 后台在解释器取指的那一句停一次，抄完马上继续（extension/debugger/vm-reader.ts）。
 * 读到的、翻出来的按脚本内容留着：刷新页面以后脚本编号变了、内容没变的接着用；内容变了就丢掉。
 * 翻出来的代码上能下断点（第 6 步，vm-stops.ts）：点行号，或者右键行号；停下时打开停住的那一份，滚到那一行
 */
import type { VmDecompileResult } from '../../../core/vm-decompile.js';
import { lineStartOffsets } from '../../../core/generator.js';
import type { VmReadPlan, VmReadRaw, VmReadTarget } from '../../../core/vm-read-page.js';
import { type PackedSpans, spanCount } from '../../../core/packed-spans.js';
import { onFoldArrow, paneCodeText, paneLineCount } from '../code-reading.js';
import type { Script } from './types.js';
import { btnBytecodeBack, btnBytecodeCopy, btnRecover, bytecodeBox, bytecodeInfo, bytecodeNote, bytecodeSay, codeBytecode, codeOriginal, codeRecovered, inspectedTabId } from './dom.js';
import { errText, fmtAgo, formatBytes, shortUrl } from './text.js';
import { rtLog, setStatus } from './log.js';
import { session } from './session.js';
import { discoveredScripts, scripts } from './script-store.js';
import { retiredScriptIds } from './decoder-list.js';
import { isGoneId, preferLive, targetWord } from './targets.js';
import { cdpPosOf, gutterLineAt } from './breakpoints.js';
import { type JobStep, type VmTranslated, decompileInPool } from './view-workers.js';
import { renderCodeWithLineNumbers } from './code-panes.js';
import { turnToPane } from './locate.js';
import { flashRow, scriptLi } from './jump.js';
import { moveSearch } from './mapped-view.js';
import { liveScriptOf, selectScriptSoon } from './script-flow.js';
import { decodedSpansOf } from './selection.js';
import { dropStops, findRunning, hitStop, loseStops, paintStops, readStop, releaseStop, removeStop, setStop, stopLines, stopNote, stoppedAt, stoppedIn } from './vm-stops.js';

/** 测试里的替身可以不给认出的算法 */
type Result = VmDecompileResult & Partial<Pick<VmTranslated, 'facts' | 'crypto'>>;
type FnState = VmDecompileResult['functions'][number]['state'];
const STATE: Record<FnState, string> = { checked: '核对过', unchecked: '没核对过', partial: '只翻出一部分', failed: '没翻出来', differs: '和原来不一样' };
const STATE_TITLE: Record<FnState, string> = {
  checked: '和原来的脚本用同样的输入各执行了一遍，做的事、结果都一样，里面的岔路都走到了', unchecked: '翻出来了，还没有和原来的脚本比完，右边写着比到哪里', partial: '里面有翻不出来的函数', failed: '没有翻出来',
  differs: '用同样的输入，做的事和原来的脚本不一样：这个函数翻错了，不要照着用',
};

/** 代码先给出来了，还在核对 */
const CHECKING = '正在核对…';
/** 最多等网页多久执行到；网页最多停多久；抄完以后最多再等多久送过来 */
const READ_MS = 30_000, PAUSE_MS = 3000, REPLY_MS = 60_000;
/** 留最近看过的几份 */
const KEEP = 6;

/** 一份脚本内容：从网页读到的、翻出来的、正在做的。按内容认，所以它自己就能当脚本用（在页面里找、换算位置） */
interface Work extends Script {
  /** 读到的，还是文字（在 Worker 里才解开） */
  items: VmReadRaw['items'] | null;
  /** 还原视图里的解码值（取字符串的调用 → 值），翻的时候一起给。没有就是 null */
  spans: PackedSpans | null;
  result: Result | null;
  /** 翻出来的代码当成一份脚本：字段核对拿它和别的脚本一起看 */
  made: Script | null;
  /** 正在翻：怎么停，什么时候开始的，做到哪一步，谁在等。wanted：字段核对要的，收起右栏也不停 */
  run: { stop: () => void; from: number; step: JobStep | null; done: Promise<void>; /** 代码已经有了，还在核对；ready：到有代码为止 */ drafted: boolean; ready: Promise<void>; wanted: boolean } | null;
  /** 正在等后台读。id 是 0：网页刷新过，等同样的脚本再出现；copy：页面里有几份这个脚本时，等的是哪一份 */
  read: { id: number; scriptId: string; timer: number; copy: string } | null;
  /** 第几次点「读取字节码」（从 0 数）：页面里有几份一样的脚本时，一次换一份 */
  tries: number;
  /** 上一步没做成的原因 */
  bad: string;
  /** 代码滚到哪里 */
  top: number;
  /** 在等翻译的别处：做到哪里也告诉它们 */
  ears: Set<(text: string) => void>;
}
const works = new Map<string, Work>();
/** 右栏现在盖着哪一份 */
let shown: Work | null = null;
/** 用户点了要看的是哪份内容。网页刷新以后它又选中时接着看；跳转过（jump 变了）、在列表里点了别的就不接了 */
let want: { source: string; jump: number } | null = null;
/** 刚点的是哪个脚本下面的「字节码还原」。这一下点击接着会传到脚本那一行上（script-flow.ts 的 pickScript） */
let asked: Script | null = null;
let readSeq = 0;
/** 从别处跳过来的：选中那个脚本、盖上以后再定位 */
let after: (() => void) | null = null;
/** 停下了，可是列表里还没有那个脚本（网页刚刷新）：它列出来时再打开 */
let awaited = false;

const el = (tag: string, cls = '', text = ''): HTMLElement => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
const nameOf = (w: Script): string => (w.url ? shortUrl(w.url) : '动态执行的脚本');
const send = (msg: object): boolean => { try { session.rtPort!.postMessage({ ...msg, tabId: inspectedTabId }); return true; } catch { return false; } };

// ── 留着的 ──
function workOf(sc: Script): Work {
  const w = works.get(sc.source) ?? { url: '', source: sc.source, size: sc.size, items: null, spans: null, result: null, made: null, run: null, read: null, tries: -1, bad: '', top: 0, ears: new Set() };
  w.url = sc.url;
  // 最近看的排到最后
  works.delete(sc.source);
  works.set(sc.source, w);
  // 下着断点的、正停着的不丢
  for (const old of [...works.values()].slice(0, -KEEP)) if (!stopLines(old).length && stoppedIn() !== old) drop(old);
  return w;
}
function drop(w: Work): number {
  stopRun(w);
  cancelRead(w);
  works.delete(w.source);
  return dropStops(w);
}
/** 同一个地址的脚本内容变了：上一份不留。页面里还有上一份的留着（同一个网页里的几段内联脚本地址相同） */
function dropChanged(sc: Script): void {
  for (const w of [...works.values()]) {
    if (!w.url || w.url !== sc.url || w.source === sc.source || [...scripts, ...discoveredScripts.values()].some((s) => s.source === w.source)) continue;
    const waiting = !!w.read, stops = drop(w);
    if (waiting || stops) setStatus(nameOf(w) + ' 刷新以后内容变了，' + (stops ? '翻出来的代码上的断点不在了' : '刚才等着读的字节码不读了'));
  }
}

/** 没有认出来的（不是要从网页里读的那种） */
const unread = (r: Result | null): boolean => !!r && !r.code && !r.needs;
/**
 * 还原视图里的解码值比手里的多：换成新的。上次就因为没有它们认不出来的，那次的结果不算了，给 true。
 * 字符串混淆过的脚本（jsjiami、obfuscator.io 包着的解释器）分发的判断都藏在取字符串的调用里（见 core/known-calls.ts）；翻出来了的不重翻
 */
function revalue(sc: Script, w: Work): boolean {
  const spans = decodedSpansOf.get(sc);
  if (!spans || spanCount(spans) <= (w.spans ? spanCount(w.spans) : 0)) return false;
  w.spans = spans;
  if (w.run || !unread(w.result)) return false;
  w.result = null;
  return true;
}

// ── 文件列表里的那一项 ──
function hasVm(sc: Script): boolean {
  const list: unknown[] | undefined = (sc as any)._interpreters;
  // 从缓存恢复的只有个数；这份内容看过的，刷新页面以后还没有还原视图也列出来
  return list ? list.length > 0 : (sc.stats?.vms ?? 0) > 0 || works.has(sc.source);
}
function listed(sc: Script): void {
  dropChanged(sc);
  const li = scripts.includes(sc) ? scriptLi(sc) : undefined;
  if (!li) return;
  let item = li.querySelector<HTMLElement>('.script-vm');
  if (!hasVm(sc)) { item?.remove(); return; }
  if (!item) {
    item = el('span', 'script-vm');
    item.title = '从字节码翻出来的 JS 代码（这个脚本里有 JSVMP 解释器）';
    item.addEventListener('click', () => { asked = (li as any).__obScript ?? sc; });
    li.append(item);
  }
  const w = works.get(sc.source);
  // 正看着的没认出来，现在解出字符串了：接着翻
  if (w && revalue(sc, w) && shown === w) { run(w); paint(w); return; }
  const note = w ? (w.read ? '等着读' : stopNote(w)) : '';
  item.textContent = '字节码还原' + (note && '（' + note + '）');
  item.classList.toggle('active', !!shown && shown.source === sc.source && session.activeScript === sc);
}
const relist = (w: Work): void => { for (const sc of scripts) if (sc.source === w.source) listed(sc); };

// ── 翻 ──
function run(w: Work): void {
  const spans = w.spans, { done, cancel } = decompileInPool(w.source, w.items, spans, (s) => { now.step = s; if (shown === w && performance.now() - said > 250) { said = performance.now(); paintSay(w); } for (const say of w.ears) say(stepText(w)); }, (r) => {
    // 代码先看着，核对接着做
    if (w.run !== now || !r.code) return;
    now.drafted = true;
    w.result = { ...r, functions: r.functions.map((f) => (f.state === 'unchecked' ? { ...f, why: CHECKING } : f)) };
    w.made = { url: w.url, source: r.code, size: r.code.length, vmOf: w };
    w.top = 0;
    paint(w);
    first();
  });
  let said = 0, first!: () => void;
  const now: NonNullable<Work['run']> = { stop: cancel, from: performance.now(), step: null, done: Promise.resolve(), drafted: false, ready: new Promise((ok) => { first = ok; }), wanted: false };
  w.run = now;
  w.bad = '';
  const mine = (): boolean => { if (w.run !== now) return false; w.run = null; return true; };
  now.done = done.then((r) => {
    if (!mine()) return;
    // 没认出来，可是翻的这会儿又解出了更多字符串：用新的再翻一遍
    if (w.spans !== spans && unread(r)) {
      w.result = null;
      run(w);
      const again = w.run!;
      again.wanted = now.wanted;
      void again.ready.then(first);
      paint(w);
      return again.done;
    }
    w.result = r;
    // 核对完代码没有变：还是那一份（字段核对、跳转认的是它），停在原处
    if (w.made?.source !== r.code || !r.code) { dropStops(w); w.made = r.code ? { url: w.url, source: r.code, size: r.code.length, vmOf: w } : null; w.top = 0; }
    rtLog('info', '字节码还原：' + nameOf(w) + ' 用了 ' + fmtAgo(performance.now() - now.from) + '，' + (r.functions.length ? r.functions.length + ' 个函数' : r.needs ? '字节码要从网页里读' : '没有翻出代码'));
    paint(w);
  }, (e) => {
    if (!mine()) return;
    // 核对到一半断了：代码照样能看
    if (now.drafted && w.result) w.result = { ...w.result, functions: w.result.functions.map((f) => (f.why === CHECKING ? { ...f, why: '核对没有做完：' + errText(e) } : f)) }; else w.bad = errText(e);
    paint(w);
  });
}
function stopRun(w: Work): void { const on = w.run; w.run = null; on?.stop(); }

// ── 从网页里读 ──
/** 用户点了「读取字节码」 */
function startRead(w: Work): void {
  // 后台一次只读一份
  for (const o of works.values()) if (o !== w && o.read) { stopRead(o, '又去读别的脚本了'); relist(o); }
  w.read = { id: 0, scriptId: '', timer: 0, copy: '' };
  w.bad = '';
  w.tries++;
  const why = ask(w);
  if (why) stopRead(w, why);
  paint(w);
}
/** 让后台去读现在页面里的这一份；读不了的给原因 */
function ask(w: Work): string {
  const { offset, items } = w.result!.needs!;
  // 主页面、iframe、Worker 里可能各有一份，执行的是哪一份说不准：先读正在看的那一处的
  const live = session.rtStatus !== 'connected' ? [] : [...discoveredScripts.values()].filter((d) => d.source === w.source && d.url === w.url && !retiredScriptIds.has(d.scriptId) && !isGoneId(d.scriptId));
  const first = preferLive(live), list = first ? [first, ...live.filter((d) => d !== first)] : [], k = w.tries % (list.length || 1), d = list[k], pos = d ? cdpPosOf(w, offset, d) : null;
  if (!d || !pos) return liveScriptOf(w).why || '页面里没有找到这个脚本';
  const plan: VmReadPlan = {
    at: { scriptId: d.scriptId, ...pos }, maxMs: READ_MS, maxPauseMs: PAUSE_MS,
    items: items.map((i): VmReadTarget => ({ ...(i.expr === undefined ? { key: i.key, name: i.name ?? '', skip: i.skip ?? 0 } : { key: i.key, expr: i.expr }), ...(i.extra ? { extra: true } : {}) })),
  };
  Object.assign(w.read!, { id: ++readSeq, scriptId: d.scriptId, copy: list.length > 1 ? '页面里有 ' + list.length + ' 份这个脚本，这次等的是第 ' + (k + 1) + ' 份（' + (d.target ? targetWord(d.target) + ' ' : '主页面') + '里的），没读到再点一次就换下一份。' : '' });
  waitFor(w, READ_MS + REPLY_MS, '后台没有回复');
  return send({ type: 'vm-read', id: readSeq, plan }) ? '' : '和后台的连接断了，稍后再试';
}
function waitFor(w: Work, ms: number, why: string): void {
  const r = w.read!;
  clearTimeout(r.timer);
  r.timer = window.setTimeout(() => { if (w.read === r) { stopRead(w, why); paint(w); } }, ms);
}
function stopRead(w: Work, why = ''): void {
  if (w.read) clearTimeout(w.read.timer);
  w.read = null;
  w.bad = why;
}
function cancelRead(w: Work): void {
  if (w.read?.id) send({ type: 'vm-read-cancel' });
  stopRead(w);
}
function onRead(msg: any): void {
  // 取消了的，后台照样会答复
  const w = [...works.values()].find((x) => !!x.read?.id && x.read.id === msg.id), raw: VmReadRaw | undefined = msg.data;
  if (!w) return;
  const was = w.read!.scriptId;
  if (raw?.ok) {
    stopRead(w);
    w.items = { ...w.items, ...raw.items };
    w.result = null;
    rtLog('info', '字节码还原：读到了 ' + nameOf(w) + ' 的字节码，网页停了 ' + raw.pausedMs + ' 毫秒');
    if (shown === w) run(w);
  } else if (!discoveredScripts.has(was) || retiredScriptIds.has(was)) {
    // 网页刷新了（多半就是用户为了让它执行到）：旧编号作废，同样的脚本再出现时接着等
    w.read!.id = 0;
    waitFor(w, READ_MS, '页面刷新以后没有再看到这个脚本');
    ask(w);
  } else stopRead(w, raw?.reason || '后台没有说原因');
  paint(w);
}

// ── 右栏 ──
/** 面板没在显示的时候（网页一停，DevTools 就切到「源代码」）设滚动位置没有用：等显示出来，动画帧那时才来 */
function scrollTo(e: HTMLElement, top: number): void {
  if (e.clientHeight > 0) e.scrollTop = top; else requestAnimationFrame(() => { e.scrollTop = top; });
}
/** 定位到一行。刚盖上的时候上面的说明、列表还没排好，代码栏的高度接着变：看不见了再滚一次 */
function showLine(w: Work, line: number, left = 5): void {
  if (shown !== w) return;
  const a = left < 5 ? codeBytecode.querySelector('.jump-line')?.getBoundingClientRect() : null, q = codeBytecode.getBoundingClientRect();
  if (!a || a.top < q.top || a.bottom > q.bottom) flashRow(codeBytecode, line, true);
  keepTop();
  if (left > 1) setTimeout(() => showLine(w, line, left - 1), 90);
}
function keepTop(): void { if (shown && codeBytecode.clientHeight > 0) shown.top = codeBytecode.scrollTop; }
function open(sc: Script): void {
  const w = workOf(sc);
  if (shown && shown !== w) hide();
  session.mapped?.close();
  shown = w;
  bytecodeBox.hidden = false;
  turnToPane(codeRecovered);
  moveSearch(codeBytecode);
  revalue(sc, w);
  if (!w.result && !w.run && !w.bad) run(w);
  paint(w);
  // 收着的时候断点可能变了（停下、继续、断开）。正停在它里面的看那一行，别的停在上次看的地方
  const here = stoppedIn() === w;
  paintStops(w, here);
  if (!here) scrollTo(codeBytecode, w.top);
}
/** 收起来，露出还原后代码。正在翻的停掉；正在等网页执行到的接着等，读到了留着 */
function hide(): void {
  const w = shown;
  if (!w) return;
  keepTop();
  shown = null;
  // 代码已经有了、只差核对的：让它做完，几秒的事
  if (!w.run?.wanted && !w.run?.drafted) stopRun(w);
  bytecodeBox.hidden = true;
  moveSearch(codeRecovered);
  relist(w);
}
const leave = (): void => { want = null; hide(); };
/** 选中那个脚本、盖上它的字节码还原，再做 go。列表里没有它的返回 false */
function bring(w: Work, go: () => void): boolean {
  const live = scripts.find((x) => x.source === w.source);
  if (!live) return false;
  want = { source: w.source, jump: ++session.jumpSeq };
  if (session.activeScript === live) { open(live); go(); } else { after = go; selectScriptSoon(live, scriptLi(live)); }
  return true;
}
/** 说明、列表收起来，给代码让地方 */
const foldLists = (): void => { for (const d of bytecodeInfo.querySelectorAll('details')) d.open = false; };

// ── 断点（vm-stops.ts）──
/** 打开停住的那一份，滚到那一行 */
function showStop(): boolean {
  const w = stoppedIn(true) as Work | null;
  if (!w) return false;
  awaited = !bring(w, () => { turnToPane(codeRecovered); foldLists(); paintStops(w, true); });
  return true;
}
const repaintStops = (w: Work): void => { relist(w); if (shown === w) { paintStops(w); paintSay(w); } };
/** 下了哪几处断点：点一个看那一行 */
function stopsOf(w: Work): HTMLElement[] {
  const at = stopLines(w);
  if (!at.length) return [];
  const box = el('div', 'bytecode-stops', '断点'), all = el('button', 'btn btn-sm', at.length > 1 ? '全部放开' : '放开');
  for (const n of at) { const b = el('button', 'bytecode-stop', '第 ' + n.toLocaleString() + ' 行'); b.addEventListener('click', () => { flashRow(codeBytecode, n - 1, true); }); box.append(b); }
  all.addEventListener('click', () => { void removeStop(w).then(() => repaintStops(w)); });
  box.append(all);
  return [box];
}

function paint(w: Work): void {
  relist(w);
  if (shown !== w) return;
  paintSay(w);
  paintResult(w);
}
/** 翻到哪里了：「正在把字节码翻成代码：翻函数 120 / 748（8 秒）」 */
function stepText(w: Work): string {
  const r = w.run, s = r ? Math.floor((performance.now() - r.from) / 1000) : 0, at = r?.step;
  // 代码已经在下面了
  if (r?.drafted) return '正在和原来的脚本核对' + (at && at.all > 1 ? '：' + at.done.toLocaleString() + ' / ' + at.all.toLocaleString() + ' 个函数' : '…') + (s > 2 ? '（' + s + ' 秒）' : '') + '，代码可以先看';
  return '正在把字节码翻成代码' + (at ? '：' + at.text + (at.all > 1 ? ' ' + at.done.toLocaleString() + ' / ' + at.all.toLocaleString() : '') : '…') + (s > 2 ? '（' + s + ' 秒）' : '');
}
/** 网页一停，DevTools 自己就切到「源代码」；插件切不回来（见 function-export.ts 的 awaitedResult），只能先说好 */
const BACK = '停的时候 DevTools 会自己跳到「源代码」，点回 OB-Recover 看结果。';
let tick = 0;
/** 现在在做什么、要用户做什么 */
function paintSay(w: Work): void {
  clearTimeout(tick);
  const line = (text: string, cls = ''): HTMLElement => el('div', 'bytecode-line' + (cls && ' ' + cls), text), why = w.bad.replace(/。$/, '');
  const button = (text: string, act: () => void): HTMLElement => { const b = el('button', 'btn btn-sm', text); b.addEventListener('click', act); return b; };
  const kids: HTMLElement[] = [];
  if (w.run) {
    kids.push(line(stepText(w)));
    tick = window.setTimeout(() => { if (shown === w && w.run) paintSay(w); }, 1000);
  } else if (w.read) {
    kids.push(line(!w.read.id ? '网页刷新了，正在等这个脚本再出现…'
      : session.rtIsPaused ? '网页正停在断点上：点「恢复」让它继续，执行到解释器时就读。'
        : '正在等网页执行到解释器，读完自己接着翻。没有动静就在网页上操作一下，或者刷新网页（最多等 ' + READ_MS / 1000 + ' 秒）。' + w.read.copy + BACK));
    kids.push(button('取消', () => { cancelRead(w); paint(w); }));
  } else if (w.result?.needs) {
    if (why) kids.push(line('没有读到：' + why + '。', 'bad'));
    kids.push(line('这段字节码是网页运行时才生成的，源码里没有，要从网页里读。点「读取字节码」以后，网页执行到解释器时停一下（不到一秒），读完自己继续；没有动静就在网页上操作一下，让它执行到。' + BACK));
    const go = button('读取字节码', () => startRead(w)) as HTMLButtonElement;
    go.classList.add('btn-primary');
    go.disabled = session.rtStatus !== 'connected';
    kids.push(go);
    if (go.disabled) kids.push(line('要先连接调试器：点上面工具栏里的「连接」。', 'bad'));
  } else if (!w.result && why) kids.push(line('没翻出来：' + why + '。', 'bad'), button('再试一次', () => { run(w); paint(w); }));
  if (stoppedIn() === w && !stoppedIn(true)) kids.push(line('网页停在别处，这里' + stopNote(w) + '（紫色的那一行）。'));
  kids.push(...stopsOf(w));
  bytecodeSay.replaceChildren(...kids);
  bytecodeSay.hidden = !kids.length;
}
let painted: Result | null = null;
/** 核对完只换上面的说明和函数列表：代码、展开收起、筛选、滚到哪里都照旧 */
function repaintInfo(r: Result): void {
  const boxes = (): HTMLDetailsElement[] => [...bytecodeInfo.querySelectorAll('details')], was = boxes().map((d) => ({ open: d.open, only: d.dataset.only ?? '' })), top = bytecodeInfo.scrollTop;
  bytecodeInfo.replaceChildren(...infoOf(r));
  boxes().forEach((d, i) => { const o = was[i]; if (!o) return; d.open = o.open; if (!o.only || !d.querySelector('summary [data-state="' + o.only + '"]')) return; d.dataset.only = o.only; d.querySelector('summary [data-state="' + o.only + '"]')!.setAttribute('aria-pressed', 'true'); });
  bytecodeInfo.hidden = !bytecodeInfo.childElementCount;
  scrollTo(bytecodeInfo, top);
}
function paintResult(w: Work): void {
  const r = w.result, code = r?.code ?? '';
  // 已经画着的不重画：列表、代码停在原处，收起的、筛选过的照旧
  if (r && painted === r) return;
  const same = !!code && painted?.code === code && !codeBytecode.hidden;
  painted = r;
  if (same) { repaintInfo(r!); return; }
  bytecodeInfo.replaceChildren(...(r ? infoOf(r) : []));
  bytecodeInfo.hidden = !bytecodeInfo.childElementCount;
  scrollTo(bytecodeInfo, 0);
  bytecodeBox.dataset.code = code ? '1' : '0';
  btnBytecodeCopy.hidden = codeBytecode.hidden = !code;
  if (code) { renderCodeWithLineNumbers(codeBytecode, code, { key: w.url + '|vm', origins: null }, r!.facts); paintStops(w); scrollTo(codeBytecode, w.top); }
  bytecodeNote.textContent = code ? paneLineCount(codeBytecode).toLocaleString() + ' 行，' + formatBytes(code.length) : '';
}
/** 翻译的说明。同一种有好几条的（「……写成了「循环 + 状态变量」：try 有 2 个入口」）合成一行，细节放在悬停里 */
function remarks(list: string[]): HTMLElement[] {
  const by = new Map<string, string[]>();
  for (const x of list) { const at = x.indexOf('：'), head = at > 8 ? x.slice(0, at) : x; (by.get(head) ?? by.set(head, []).get(head)!).push(x); }
  return [...by].map(([head, all]) => { const e = el('div', 'bytecode-line', all.length > 1 ? head + '（' + all.length + ' 处）' : all[0]); if (all.length > 1) e.title = all.slice(0, 30).join('\n'); return e; });
}
/** 认出的加密算法：点一行跳过去。代码里那一行的末尾也写着 */
function cryptoOf(list: NonNullable<Result['crypto']>): HTMLElement {
  const box = el('details', 'bytecode-fns') as HTMLDetailsElement;
  box.open = true;
  box.append(el('summary', '', '认出的加密算法 ' + list.length + ' 处'));
  for (const c of list) {
    const row = el('div', 'bytecode-fn crypto');
    row.append(el('span', 'bytecode-crypto', c.label + (c.fn ? ' · ' + c.fn : '')), el('span', 'bytecode-at', '第 ' + c.line.toLocaleString() + ' 行'));
    row.title = c.text.replace(/^识别：/, '') + '。点一下看这一行';
    row.addEventListener('click', () => { flashRow(codeBytecode, c.line - 1, true); });
    box.append(row);
  }
  return box;
}
/** 说明和函数列表 */
function infoOf(r: Result): HTMLElement[] {
  const none = !r.code && !r.needs, out = remarks(r.notes);
  if (none || r.reason) out.unshift(el('div', 'bytecode-line' + (none ? ' bad' : ''), (none ? '没翻出来' + (r.reason ? '：' : '') : '') + (r.reason ?? '')));
  if (r.crypto?.length) out.push(cryptoOf(r.crypto));
  if (!r.functions.length) return out;
  const box = el('details', 'bytecode-fns') as HTMLDetailsElement, head = el('summary', '', r.functions.length.toLocaleString() + ' 个函数');
  box.open = true;
  box.append(head);
  // 每种有几个；点一下只看这一种
  for (const s of Object.keys(STATE) as FnState[]) {
    const n = r.functions.filter((f) => f.state === s).length;
    if (!n) continue;
    const chip = el('button', 'bytecode-state', STATE[s] + ' ' + n.toLocaleString());
    chip.dataset.state = s;
    chip.title = STATE_TITLE[s] + '。点一下只看这一种，再点看全部';
    chip.addEventListener('click', (e) => {
      // 按钮在标题里：不展开、收起
      e.preventDefault();
      box.dataset.only = box.dataset.only === s ? '' : s;
      for (const c of head.querySelectorAll<HTMLElement>('.bytecode-state')) c.setAttribute('aria-pressed', String(c.dataset.state === box.dataset.only));
    });
    head.append(chip);
  }
  for (const f of r.functions) {
    const row = el('div', 'bytecode-fn'), state = el('span', 'bytecode-state', STATE[f.state]);
    row.dataset.state = state.dataset.state = f.state;
    state.title = STATE_TITLE[f.state];
    row.append(el('span', 'bytecode-name', f.name || '(匿名函数)'), state, el('span', 'bytecode-why', f.why), el('span', 'bytecode-at', f.line > 0 ? '第 ' + f.line + ' 行' : ''));
    row.title = '字节码 ' + f.cells.toLocaleString() + ' 格' + (f.line > 0 ? '。点一下看它的代码' : '');
    if (f.line > 0) row.addEventListener('click', () => {
      for (const x of box.querySelectorAll('.bytecode-fn.active')) x.classList.remove('active');
      row.classList.add('active');
      flashRow(codeBytecode, f.line - 1, true);
    });
    box.append(row);
  }
  return [...out, box];
}

export function wireBytecode(): void {
  session.bytecode = {
    picked: (sc) => {
      const own = asked === sc;
      asked = null;
      want = own ? { source: sc.source, jump: ++session.jumpSeq } : null;
      // 两栏正显示着它：只换右栏。还在加载的（大文件先写「正在加载」）照常重新选
      const here = session.activeScript === sc && paneCodeText(codeOriginal) !== null;
      if (own && here) open(sc);
      else { const was = shown; hide(); if (!was || !here) return false; }
      ++session.pickSeq;
      return true;
    },
    selected: (sc) => {
      if (want?.jump !== session.jumpSeq) want = null;
      if (sc && want?.source === sc.source) { open(sc); after?.(); } else hide();
      after = null;
      // 网页刷新、列表清空了，还停着：再列出来时打开
      if (!sc && stoppedIn(true)) awaited = true;
      if (sc) listed(sc);
    },
    listed: (sc) => {
      listed(sc);
      // 等列它的那一段做完（它可能还要自动选中第一个脚本）
      if (awaited && stoppedIn(true)?.source === sc.source) setTimeout(() => { if (awaited) showStop(); }, 0);
    },
    uncover: leave,
    discovered: (d) => {
      for (const w of works.values()) if (w.read && !w.read.id && w.source === d.source) { w.url = d.url; if (!ask(w)) paint(w); }
    },
    onRead,
    linkChanged: () => {
      if (session.rtStatus !== 'connected') { loseStops(); awaited = false; for (const w of works.values()) if (w.read) { stopRead(w, '调试器断开了'); relist(w); } }
      if (shown) repaintStops(shown);
    },
    forget: () => {
      leave();
      for (const w of [...works.values()]) drop(w);
      scripts.forEach(listed);
    },
    translated: (sc) => works.get(sc.source)?.made ?? null,
    notes: (sc) => [...works.values()].find((x) => x.made === sc)?.result?.crypto ?? [],
    translate: async (sc, say) => {
      const w = workOf(sc);
      revalue(sc, w);
      if (!w.made && !w.result && !w.run) run(w);
      if (w.run) {
        w.run.wanted = true;
        w.ears.add(say);
        say(stepText(w));
        // 有代码就能用，不等核对
        try { await Promise.race([w.run.ready, w.run.done]); } finally { w.ears.delete(say); }
      }
      return w.made ? { sc: w.made } : { why: w.result?.needs ? '字节码是网页运行时才生成的，要先从网页里读' : w.result?.reason || w.bad || '没有翻出代码' };
    },
    reveal: (sc, offset) => {
      const w = sc.vmOf ? [...works.values()].find((x) => x.made === sc || x.made?.source === sc.source) : workOf(sc), live = w && scripts.find((x) => x.source === w.source);
      if (!w || !live) { setStatus('翻出来的代码已经不在了：在文件列表里点这个脚本下面的「字节码还原」再翻一次'); return; }
      const starts = lineStartOffsets(sc.source);
      let line = 0;
      if (offset !== undefined) while (line + 1 < starts.length && starts[line + 1] <= offset) line++;
      bring(w, () => { turnToPane(codeRecovered); if (!sc.vmOf || offset === undefined) return; foldLists(); requestAnimationFrame(() => showLine(w, line)); });
    },
    hasStop: (ln) => !!shown && stopLines(shown).includes(ln + 1),
    setStop: async (ln) => { const w = shown; if (w) { await setStop(w, ln + 1); repaintStops(w); } },
    removeStop: async (ln) => { const w = shown; if (w) { await removeStop(w, ln + 1); repaintStops(w); } },
    paused: (info) => {
      const w = hitStop(info) as Work | null;
      if (!w) {
        if (shown) paintStops(shown);
        // 停在别处：字节码正执行到哪一行，写在列表里那一项上，点开就看那一行
        void findRunning(info, [...works.values()]).then((x) => { if (x) repaintStops(x as Work); });
        return '';
      }
      // 正在搜索（看着搜索结果）：只标出来，不拉走，和两栏的断点一样
      if (!document.querySelector('.code-panel.searching')) showStop(); else repaintStops(w);
      void readStop(info).then((now) => { if (now) repaintStops(w); });
      return stoppedAt();
    },
    resumed: () => { const w = stoppedIn() as Work | null; awaited = false; if (!w) return; releaseStop(); repaintStops(w); },
    toStop: showStop,
    stopsLost: () => { loseStops(); if (shown) repaintStops(shown); },
  };
  // 点行号：下断点、放开。行首的小三角照旧是收起、展开
  codeBytecode.addEventListener('click', (e) => {
    // 横向滚开时行尾的值可能正在行号下面：点它是看完整的值
    const ln = e.button !== 0 || onFoldArrow(codeBytecode, e) || (e.target as Element).closest?.('.inl') ? -1 : gutterLineAt(codeBytecode, e), pane = session.bytecode!;
    if (ln >= 0) void (pane.hasStop(ln) ? pane.removeStop(ln) : pane.setStop(ln));
  });
  // 面板没在显示的时候读不到滚到了哪里：滚的时候就记
  codeBytecode.addEventListener('scroll', keepTop, { passive: true });
  btnBytecodeBack.addEventListener('click', leave);
  // 要看还原后代码了
  btnRecover.addEventListener('click', leave);
  btnBytecodeCopy.addEventListener('click', () => {
    if (shown?.result?.code) void navigator.clipboard.writeText(shown.result.code).then(() => setStatus('已复制字节码还原的代码'), (e) => setStatus('复制失败：' + errText(e)));
  });
}
