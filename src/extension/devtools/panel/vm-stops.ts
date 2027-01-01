/**
 * 2027-01-02 JSVMP 升级第 6 步：在「字节码还原」的代码上下断点，停下时显示翻出来的变量此刻的值（后台那一半是 debugger/vm-stops.ts）。
 *
 * 翻出来的一行停在解释器的哪里、变量怎么读，由 core/vm-places.ts 给。断点按脚本内容下，网页刷新以后还在；放开、调试器断开、翻出来的代码换了就没有了。
 * 打开哪份代码、右栏怎么切，归 vm-bytecode.ts
 */
import { type VmDebug, type VmFrame, type VmStop, fnAt, stopAt, varsOf, whereAt } from '../../../core/vm-places.js';
import type { DebuggerPausedInfo } from '../../debugger/types.js';
import type { CdpPos, VmStopAsk, VmStopRange } from '../../debugger/vm-stops.js';
import type { VmStopRead } from '../../debugger/manual-capture.js';
import { paneRow, refreshGutterMarks } from '../code-reading.js';
import type { Script } from './types.js';
import { codeBytecode, inspectedTabId } from './dom.js';
import { rtLog, setStatus } from './log.js';
import { session } from './session.js';
import { discoveredScripts } from './script-store.js';
import { bpRequest, cdpPosOf, runtimeOf } from './breakpoints.js';
import { decorateBytecode } from './inline-values.js';
import { markPauseRow } from './pause-rows.js';
import { type StopValues, shownValues, stopValues } from './value-text.js';

/** 一份翻出来的代码。它自己就是原来的那个脚本 */
export interface Translated extends Script { result: { debug?: VmDebug; functions: { id: string; name: string }[] } | null }
/** 下了断点的一行 */
interface StopLine { w: Translated; to: VmStop; condition: string }
/**
 * 解释器里的一处。V8 一处只留一个断点，几行停在同一处的，条件用 || 接起来，停下以后再看是哪一行。
 * 改条件要先去掉再下：同一处再下一次 V8 会拒绝，却把新条件记下了，网页刷新以后用的是它（2027-01-02 实测，Chrome 159）
 */
interface StopPlace { key: string; id: string; where: { scriptHash: string } | { scriptId: string }; at: CdpPos; lines: StopLine[] }
const places: StopPlace[] = [];
/**
 * 这次停在哪：可能是哪几行（一般只有一行），确定了的是 now；values：读到的变量。
 * own：停在这里下的断点上；不是的，停在别处（字节码调用的网页函数里、用户在解释器里下的断点上），那一行是它正执行到的
 */
interface Stop { own: boolean; lines: StopLine[]; now: StopLine | null; values: StopValues | null }
let stop: Stop | null = null;

/** 每 100 条字节码要判断这么多次以上，就说一声会慢（判断一次约 0.01～0.03 毫秒；抖音算一次签名要执行 70 万条） */
const SLOW_SHARE = 20;
const nameOf = (x: StopLine): string => x.w.result?.functions.find((f) => f.id === x.to.fn.id)?.name ?? '';
/** 「字节码还原第 12 行（sign）」 */
const placeText = (x: StopLine): string => '字节码还原第 ' + x.to.line.toLocaleString() + ' 行' + (nameOf(x) ? '（' + nameOf(x) + '）' : '');
const allLines = (): StopLine[] => places.flatMap((p) => p.lines);
/** 下了断点的行（从 1 数），从小到大 */
export const stopLines = (w: Translated): number[] => allLines().filter((x) => x.w === w).map((x) => x.to.line).sort((a, b) => a - b);
/** 停在哪一份代码里（own：只算停在这里下的断点上的） */
export const stoppedIn = (own = false): Translated | null => (stop && (stop.own || !own) ? stop.lines[0].w : null);
/** 停在哪，给别处说的话 */
export const stoppedAt = (): string => (stop ? placeText(stop.now ?? stop.lines[0]) : '');
/** 列表里那一项后面写的：「停在第 12 行」「正执行到第 12 行」 */
export const stopNote = (w: Translated): string => (stop?.now?.w === w ? (stop.own ? '停在第 ' : '正执行到第 ') + stop.now.to.line.toLocaleString() + ' 行' : '');

/** 停下时分不清的：同一条指令写成了几行（循环的第一遍单独写出来的时候）、字节码一模一样的几个函数 */
const blurred = (to: VmStop): string => (to.also.length ? '同一条指令还写在第 ' + to.also.map((n) => n.toLocaleString()).join('、') + ' 行，执行到那里也停在这一行。' : '') + (to.twins ? '还有 ' + to.twins + ' 个函数的字节码和它一模一样，执行到它们也会停。' : '');
/** 一件一件来：点得快的时候，同一处的条件不会接漏 */
let busy: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> { const p = busy.then(job, job); busy = p.catch(() => undefined); return p; }

/** 照这一处现在有的几行重新下。返回没下成的原因 */
async function arm(p: StopPlace): Promise<string> {
  const old = p.id;
  p.id = '';
  if (old) await bpRequest({ type: 'debugger-remove-breakpoint', breakpointId: old });
  if (!p.lines.length) { const i = places.indexOf(p); if (i >= 0) places.splice(i, 1); return ''; }
  const r = await bpRequest({ type: 'debugger-set-breakpoint', ...p.where, ...p.at, condition: p.lines.map((x) => '(' + x.condition + ')').join(' || ') });
  p.id = r.ok ? String(r.data?.breakpointId ?? '') : '';
  return p.id ? '' : String(r.error ?? '没有返回断点编号');
}

/** 下断点。这一行自己停不了的（字节码里没有单独的指令），落到接着执行的那一行 */
export const setStop = (w: Translated, line: number): Promise<void> => inTurn(async () => {
  const no = (why: string): void => setStatus('第 ' + line.toLocaleString() + ' 行下不了断点：' + why);
  if (session.rtStatus !== 'connected') { setStatus('未连接：先点「连接」再下断点'); return; }
  const to = w.result?.debug ? stopAt(w.result.debug, line) : { why: '这份代码里没有记下它对应字节码的哪里' };
  if ('why' in to) { no(to.why); return; }
  if (stopLines(w).includes(to.line)) { setStatus('第 ' + to.line.toLocaleString() + ' 行已经有断点了'); return; }
  const d = runtimeOf(w);
  if (!d) { no('页面里没有找到这个脚本，刷新网页，它出现以后再下'); return; }
  const pos = (offset: number): CdpPos => cdpPosOf(w, offset, d)!;
  let why = '解释器里没有能停的位置';
  // 依次试：最前面的判断得最少，后面的是退路
  for (let left = to.places; left.length;) {
    const ranges: VmStopRange[] = left.map((x) => ({ start: pos(x.start), end: pos(x.end) }));
    const r = await bpRequest({ type: 'vm-stop-find', scriptId: d.scriptId, ranges }), at: { index: number; at: CdpPos } | null = r.ok ? r.data.found : null;
    if (!at) { if (!r.ok) why = String(r.error); break; }
    const where: StopPlace['where'] = r.data.hash ? { scriptHash: String(r.data.hash) } : { scriptId: d.scriptId }, key = Object.values(where)[0] + ':' + at.at.lineNumber + ':' + at.at.columnNumber;
    const had = places.find((p) => p.key === key), p: StopPlace = had ?? { key, id: '', where, at: at.at, lines: [] }, { condition, share } = left[at.index], mine: StopLine = { w, to, condition };
    p.lines.push(mine);
    const bad = await arm(p);
    if (!bad) {
      if (!had) places.push(p);
      setStatus('已下断点：' + placeText(mine) + (to.line === line ? '' : '，第 ' + line.toLocaleString() + ' 行没有可停的地方') + '。' + blurred(to) + (share >= SLOW_SHARE ? '解释器常常经过这一处，网页执行到它时会慢很多，用完就放开。' : '') + '停的时候 DevTools 会自己跳到「源代码」，点回 OB-Recover 看');
      rtLog('info', '已下断点：' + placeText(mine) + '，每 100 条字节码判断约 ' + (share < 1 ? '不到 1' : Math.round(share)) + ' 次');
      return;
    }
    // 没下成：这一处原来的几行照旧
    p.lines.pop();
    if (had) await arm(had);
    why = /already exists/i.test(bad) ? '解释器的这一处已经有别的断点了，先放开它' : bad;
    left = left.slice(at.index + 1);
  }
  no(why);
  rtLog('warn', '字节码还原第 ' + line + ' 行下断点失败：' + why);
});

/** 放开：line 不给就是这一份的全部。停住的正是它时接着执行（和两栏的断点一样） */
export const removeStop = (w: Translated, line?: number): Promise<void> => inTurn(async () => {
  const mine = (x: StopLine): boolean => x.w === w && (line === undefined || x.to.line === line), gone = allLines().filter(mine), here = session.rtIsPaused && !!stop?.own && !!stop.now && mine(stop.now);
  for (const p of places.filter((q) => q.lines.some(mine))) { p.lines = p.lines.filter((x) => !mine(x)); const why = await arm(p); if (why) rtLog('warn', '断点没有放回去：' + why); }
  if (!gone.length) return;
  setStatus('已放开 ' + (gone.length > 1 ? gone.length + ' 处断点' : placeText(gone[0]) + '的断点') + (here ? '，页面继续执行' : ''));
  if (here) session.rtPort?.postMessage({ type: 'debugger-resume', tabId: inspectedTabId });
});

/** 这份代码不要了、换了：断点跟着去掉。返回原来有几处 */
export function dropStops(w: Translated): number {
  const n = stopLines(w).length;
  if (stop?.lines[0].w === w) stop = null;
  if (n) void inTurn(async () => { for (const p of places.filter((q) => q.lines.some((x) => x.w === w))) { p.lines = p.lines.filter((x) => x.w !== w); await arm(p); } });
  return n;
}
/** 调试器断开了：断点都在它那里，没有了 */
export function loseStops(): void { places.length = 0; stop = null; }

/** 停下了。停在这里下的断点上的返回是哪份代码，别的返回 null */
export function hitStop(info: DebuggerPausedInfo): Translated | null {
  const lines = places.filter((p) => !!p.id && info.hitBreakpoints?.includes(p.id)).flatMap((p) => p.lines);
  stop = lines.length ? { own: true, lines, now: lines.length === 1 ? lines[0] : null, values: null } : null;
  return stoppedIn();
}
/** 解释器函数在哪个脚本的哪里（行列是文档里的） */
function frameAt(w: Translated, f: VmFrame, scriptId: string): VmStopAsk['frame'] { const d = discoveredScripts.get(scriptId); return { scriptId, start: cdpPosOf(w, f.start, d)!, body: cdpPosOf(w, f.body, d)! }; }
async function readBack(asks: VmStopAsk[]): Promise<VmStopRead> { const r = await bpRequest({ type: 'vm-stop-read', asks }); return r.ok ? r.data : { success: false, error: String(r.error) }; }
/**
 * 停在别处：调用栈上有翻过的解释器的，看它正执行到翻出来的哪一行，连同变量此刻的值。list：翻过的各份
 */
export async function findRunning(info: DebuggerPausedInfo, list: Translated[]): Promise<Translated | null> {
  for (const scriptId of new Set(info.callFrames.map((f) => String(f.location.scriptId)))) {
    const source = discoveredScripts.get(scriptId)?.source, w = list.find((x) => x.source === source && x.result?.debug), debug = w?.result?.debug;
    if (!w || !debug) continue;
    const at = debug.engines.map((_, i) => whereAt(debug, i)), got = await readBack(at.map((x, i) => ({ test: '', frame: frameAt(w, debug.engines[i].frame, scriptId), vars: [{ name: 'at', expr: 'JSON.stringify(' + x.expr + ')' }] })));
    if (session.rtPauseInfo !== info) return null;
    const now = got.success && typeof got.scope.variables.at?.value === 'string' ? at[got.index].find(JSON.parse(got.scope.variables.at.value)) : null;
    if (!got.success || !now) continue;
    // 只在断点那一处才读得到的变量（还在栈上的）不算
    const row = now.fn.rows.find((x) => x[0] === now.line)!, vars = varsOf(debug, now.fn, [row[0], row[1], row[2], row[3], [], row[5], row[6]]), line: StopLine = { w, condition: '', to: { line: now.line, fn: now.fn, also: [], twins: 0, places: [], vars, self: now.fn.self, frame: debug.engines[got.index].frame } };
    stop = { own: false, lines: [line], now: line, values: null };
    return (await readStop(info)) ? w : null;
  }
  return null;
}
/** 读变量，顺便看停的是哪一行。网页已经继续了的返回 false */
export async function readStop(info: DebuggerPausedInfo): Promise<boolean> {
  const s = stop;
  if (!s) return false;
  const ids = [...new Set(info.callFrames.map((f) => String(f.location.scriptId)))], idOf = (w: Translated): string => ids.find((id) => discoveredScripts.get(id)?.source === w.source) ?? ids[0] ?? '';
  const asks: VmStopAsk[] = s.lines.map((x) => ({ test: x.condition, frame: frameAt(x.w, x.to.frame, idOf(x.w)), vars: [...x.to.vars, ...(x.to.self ? [{ name: 'this', expr: x.to.self }] : [])] }));
  const got = await readBack(asks);
  if (stop !== s) return false;
  s.now = s.lines[got.success ? got.index : 0];
  if (got.success) s.values = stopValues(shownValues([got.scope], got.pauseId)); else rtLog('warn', '停在' + placeText(s.now) + '，变量没有读到：' + got.error);
  return true;
}
export function releaseStop(): void { stop = null; }

/** 右栏现在是 w 的代码：行号上标出断点，停住的那一行和它那个函数里各行的值。scroll：滚到停住的那一行 */
export function paintStops(w: Translated, scroll = false): void {
  for (const c of ['bp-line', 'pause-line']) for (const r of [...codeBytecode.querySelectorAll('tr.code-row.' + c)]) r.classList.remove(c);
  for (const n of stopLines(w)) paneRow(codeBytecode, n - 1)?.classList.add('bp-line');
  const on = stop?.now?.w === w ? stop.now.to : null, v = on && stop?.values;
  // 里面的小函数不标：同名的是它自己的变量
  decorateBytecode(on && v ? { ...v, has: (ln) => { const f = fnAt(w.result!.debug!, ln + 1); return f?.id === on.fn.id && f.from === on.fn.from; } } : null);
  if (on) markPauseRow(codeBytecode, on.line - 1, scroll); else refreshGutterMarks(codeBytecode);
}
