/**
 * CDP 客户端 - 封装 chrome.debugger API
 * 在 Background Service Worker 中运行
 */
import { isDebuggerStatementAt, muteBreakpointParams, shouldMuteAnonymous, stackHasRecursion } from '../../core/debugger-statement.js';
import { FIRST_STATEMENT_URL, OVER_URL, READ_URL } from './call-recorder.js';
import { asCondition, isConditionScript } from './condition-checks.js';
import { isWasmFrame } from './wasm-frames.js';
import { isTinyAnonymous, tinyKey, RecentTiny, FloodMeter } from './tiny-scripts.js';
import { DebuggerSource } from './debugger-source.js';
import { setCookieExpiry } from '../../core/value-history.js';
import { heldBefore, stopsBefore } from '../../core/held-time.js';
import { createRoundCapture } from './round-capture.js';
import { SocketFeed } from './socket-feed.js';
import { Tagger, tagOf, targetKey, targetNo, untag } from './target-ids.js';
import { Placing } from './placing.js';
import { CallGate } from './call-gate.js';
import type {
  DebuggerConnectionStatus,
  DebuggerPausedInfo,
  ScriptParsedInfo,
  DebuggerPanelMessage,
  NetworkRequestInfo,
  RequestFrame,
  TargetInfo,
} from './types.js';

// ── 全局状态（Service Worker 生命周期内有效）──

const attachedTabs = new Set<number>();
const tabStatus = new Map<number, DebuggerConnectionStatus>();
const eventListeners = new Set<(tabId: number, msg: DebuggerPanelMessage) => void>();

// ── 等待中的 CDP 命令：超时或调试器断开时统一拒绝，避免调用方永久挂起 ──
const SEND_TIMEOUT_MS = 30_000;
interface PendingCommand {
  method: string;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
const pendingCommands = new Map<number, Set<PendingCommand>>();
/** 正在下、答复还没到的断点 */
const placing = new Placing();
/** 只读调用和下断点互相等 */
const gate = new CallGate();
/** 这个会话里有插件自己的只读调用发出去了、还没返回：这时下不了断点 */
export const calling = (tabId: number, sid: string): boolean => gate.calling(tk(tabId, sid));

function rejectPending(tabId: number, reason: string): void {
  const set = pendingCommands.get(tabId);
  if (!set) return;
  pendingCommands.delete(tabId);
  for (const p of set) {
    clearTimeout(p.timer);
    p.reject(new Error(reason + '（' + p.method + ' 未得到回复）'));
  }
  set.clear();
}

// ── 暂停、恢复、页面重置钩子（由 background 注册）──
export interface CaptureHooks {
  /** 返回 true 表示这次暂停已被处理，不再转发给面板。params.obSid：子目标的会话（主页面的没有这一项） */
  onPaused?: (tabId: number, params: any) => boolean;
  /** 这次暂停要给用户看了（排着队的，轮到时才来） */
  onShown?: (tabId: number, params: any) => void;
  /** shown：继续的是面板上显示着的那一处 */
  onResumed?: (tabId: number, sid: string, shown: boolean) => void;
  onReset?: (tabId: number, reason: string) => void;
  /** 一个断点的条件判断了一次（见 condition-checks.ts）：length 是 V8 编译它的那段脚本的长度 */
  onCondition?: (tabId: number, sid: string, length: number) => void;
  /** 发出了一个请求（sent）、收完了一个返回、收发了一条套接字消息。type：CDP 的资源类型（见 self-calls.ts） */
  onTraffic?: (tabId: number, url: string, type: string, sent: boolean, stack?: unknown) => void;
  /** 2026-12-18：要停收脚本通知了（见 stopScriptNotices）：记录加密调用、跟踪这些先收尾 */
  onScriptFlood?: (tabId: number) => Promise<void> | void;
  /** 2026-12-26：连上了一个子目标（Worker、跨站 iframe），还没放行：要赶在它的第一句之前下的断点在这里下 */
  onTargetReady?: (tabId: number, target: ChildTarget) => Promise<void> | void;
  /** 子目标没了（gone），或者 iframe 自己换了网页（会话还在，里面的脚本都没了） */
  onTargetReset?: (tabId: number, target: ChildTarget, gone: boolean) => void;
}
/** 一个子目标。n：第几个（编号的前缀，见 target-ids.ts）；full：和主页面一样收脚本、请求、暂停的（别的种类只跳过 debugger 语句） */
export interface ChildTarget { sid: string; n: number; type: string; url: string; targetId: string; full: boolean }
let hooks: CaptureHooks = {};
// ── 2026-12-01 无限 debugger：自动跳过页面里的 debugger 语句（见 src/core/debugger-statement.ts）──
// 2026-12-04（mashangpa 第 8 题）：也管 worker、跨站 iframe——自动连上这些子目标，每个子目标一个会话 sid（主页面的 sid 是 ''）；
// 匿名脚本按内容区分「定时器那种」（隔一会儿又来）与「递归、死循环那种」（紧挨着反复来），前者按内容哈希设「这里不再暂停」
/** 每个 tab 是否自动跳过（默认开；面板设置可关） */
const skipDebuggerOff = new Set<number>();
/** from（2026-12-18 match/1）：没有地址的脚本（eval、new Function 生成的）是在哪里生成的：scriptParsed 带的调用栈第一帧（要设了 setAsyncCallStackDepth） */
type ScriptMetaInfo = { hash?: string; url: string; startLine: number; startColumn: number; from?: { scriptId: string; lineNumber: number; columnNumber: number } };
/** 主页面：脚本编号 → 哈希、URL、起始行列（判断暂停位置、设「这里不再暂停」断点用）；页面重置、断开时清空 */
const scriptMeta = new Map<number, Map<string, ScriptMetaInfo>>();
/** 子目标（worker、iframe）的脚本：键是 tabId|sid */
const childMeta = new Map<string, Map<string, ScriptMetaInfo>>();
const tk = (tabId: number, sid: string): string => tabId + '|' + sid;
/** 很短的匿名脚本同样内容的只记最近几份：反调试每秒能新建上万段（见 tiny-scripts.ts） */
const recentTiny = new WeakMap<Map<string, ScriptMetaInfo>, RecentTiny>();
/**
 * 正在打开 Debugger 的会话（键见 tk）。打开时 V8 把已经有的脚本补报一遍，每一份带的调用栈是补报这一刻停在哪里，不是它在哪里生成的；补报的都在答复以前到
 * （Edge、Chrome 159 实测，scripts/p61-enable-order.ts）。2027-01-01 用户（猿人学 match/1）：「这个网站的debugger在点记录加密调用的时候绕过不了」：先打开网页、后按 F12，
 * DevTools 已经停在 uzt.js 的 debugger 上，插件这时才连上，eval 出来的脚本全成了「debugger 那一句生成的」。记录加密调用在那一句上下断点等它再 eval（call-recorder.ts 的
 * evalSites），同一句上只要有一个成立的断点，「这里不再暂停」就不起作用：每 500 毫秒停一次，一直到停止记录
 */
const enabling = new Set<string>();
async function enableDebugger(tabId: number, sid = ''): Promise<void> {
  const k = tk(tabId, sid);
  enabling.add(k);
  try { await sendCommand(tabId, 'Debugger.enable', {}, SEND_TIMEOUT_MS, sid); } finally { enabling.delete(k); }
}
/** again：补报的（见 enabling），不知道是在哪里生成的 */
function noteMeta(metas: Map<string, ScriptMetaInfo>, params: any, again: boolean): void {
  const id = String(params.scriptId);
  const top = !params.url && !again ? params.stackTrace?.callFrames?.[0] : undefined;
  metas.set(id, { ...(params.hash ? { hash: String(params.hash) } : {}), url: params.url || '', startLine: params.startLine || 0, startColumn: params.startColumn || 0,
    ...(top?.scriptId ? { from: { scriptId: String(top.scriptId), lineNumber: Number(top.lineNumber ?? 0), columnNumber: Number(top.columnNumber ?? 0) } } : {}) });
  if (!isTinyAnonymous(params)) return;
  let r = recentTiny.get(metas);
  if (!r) { r = new RecentTiny(); recentTiny.set(metas, r); }
  for (const old of r.add(tinyKey(params), id)) metas.delete(old);
}
function metaOf(tabId: number, sid: string, scriptId: string): ScriptMetaInfo | undefined {
  return sid ? childMeta.get(tk(tabId, sid))?.get(scriptId) : scriptMeta.get(tabId)?.get(scriptId);
}
/** 一份脚本内容的哈希（调试器报脚本时给的）；没有的 undefined */
export const scriptHash = (tabId: number, scriptId: string): string | undefined => metaOf(tabId, sidOf(tabId, scriptId) ?? '', scriptId)?.hash;
/** 一份没有地址的脚本是在哪里生成的（eval 的那一处）；不知道的 undefined */
export const scriptFrom = (tabId: number, scriptId: string): ScriptMetaInfo['from'] => metaOf(tabId, sidOf(tabId, scriptId) ?? '', scriptId)?.from;
/** 已设的「这里不再暂停」断点：key → 断点编号与所在会话 */
const mutedDebugger = new Map<number, Map<string, { id: string; sid: string }>>();
/** 匿名脚本按内容：上次停下的时刻、是否紧挨着反复停过（递归、死循环：不设「不再暂停」）、设过的「不再暂停」、设了以后新建的时刻 */
const anonByHash = new Map<string, { last?: number; storm: boolean; mute?: { key: string; id: string }; parsed: number[] }>();
/** 已确认是 debugger 语句的位置（按内容哈希记：同样内容的脚本再停时不用取源码） */
const debuggerAt = new Set<string>();
/** 子目标会话：tabId → sid → 类型、地址 */
const childSessions = new Map<number, Map<string, ChildTarget & { tagger: Tagger }>>();
/** 每个标签页给过的编号：刷新以后同类型、同地址的子目标还用原来的编号（正用着的不给第二个），记录加密调用的断点才对得上 */
const targetNos = new Map<number, string[]>();
/** 每个标签页里 iframe 的地址（frameId → 地址）：附加上的时候 Chrome 还不给地址，从父页面报的文档请求里拿 */
const frameUrls = new Map<number, Map<string, string>>();
const childOf = (tabId: number, sid: string): (ChildTarget & { tagger: Tagger }) | undefined => (sid ? childSessions.get(tabId)?.get(sid) : undefined);
/** 编号是哪个会话的：主页面 ''；那个子目标已经没了的 null */
export function sidOf(tabId: number, id: unknown): string | null {
  const n = targetNo(id);
  if (!n) return '';
  for (const c of childSessions.get(tabId)?.values() ?? []) if (c.n === n) return c.sid;
  return null;
}
/** 现在连着的 Worker、跨站 iframe */
export const targetsOf = (tabId: number): ChildTarget[] => [...(childSessions.get(tabId)?.values() ?? [])].filter((c) => c.full);
const infoOf = (c: ChildTarget | undefined): { target?: TargetInfo } => (c ? { target: { n: c.n, type: c.type, url: c.url } } : {});
/** 收到过这个请求的返回的是哪个子目标（Worker 的主脚本、iframe 的文档是父页面报的请求、子目标报的返回）：要返回内容、正文时送到它那里 */
const reqOwner = new Map<number, Map<string, string>>();
/** 用过这个对象组的子目标：释放的命令里没有编号，照这里送 */
const groupSids = new Map<string, Set<string>>();
/** 最近暂停过的脚本源码（每个 tab 最多 8 段）：你自己的断点再次命中时不用每次重新取源码 */
const pausedSourceCache = new Map<string, Map<string, string>>();
async function pausedSource(tabId: number, sid: string, scriptId: string): Promise<string> {
  const k = tk(tabId, sid);
  let m = pausedSourceCache.get(k);
  const hit = m?.get(scriptId);
  if (hit !== undefined) return hit;
  let src = '';
  try { src = String((await sendCommand(tabId, 'Debugger.getScriptSource', { scriptId }, SEND_TIMEOUT_MS, sid))?.scriptSource ?? ''); } catch { src = ''; }
  if (!src) return src; // 取源码失败不缓存
  if (!m) { m = new Map(); pausedSourceCache.set(k, m); }
  m.set(scriptId, src);
  if (m.size > 8) m.delete(m.keys().next().value as string);
  return src;
}
/** 匿名脚本里的 debugger 暂停时刻（判断反调试风暴）；每个 tab 每次页面加载只提示一次 */
const anonDebuggerTimes = new Map<number, number[]>();
const stormNotified = new Set<number>();
/** 匿名脚本里的 debugger 第一次停下时就提示（每次页面加载一次）：只有 DevTools 也忽略匿名脚本，它们才完全不停 */
const anonNotified = new Set<number>();
/** 3 秒内匿名脚本里的 debugger 暂停到这么多次，就当作反调试风暴提示用户 */
const STORM_COUNT = 10;
const STORM_WINDOW_MS = 3000;
/**
 * 2026-12-06 用户（jianyu360）：「插件刚刚卡灰屏了，现在点连接显示错误」。实测：页面递归地生成匿名 debugger（每层一段新脚本，定时器隔几秒重来一轮），
 * DevTools 没勾「忽略匿名脚本」时每一层都真的停一下、插件再让它继续——一轮上万次来回，页面的进程 CPU 占满、30 秒从 300 MB 涨到 1 GB，最后整个窗口灰掉。
 * 停一下就继续救不了这种页面：风暴到了这个程度就不再自动继续，让页面停在那一处（停着不占 CPU、不涨内存），告诉用户去勾那一项再继续。
 * 门槛：3 秒内这么多次（调用栈里有递归的更少就算）
 */
const HOLD_COUNT = 40;
const HOLD_COUNT_RECURSION = 20;
/** 因为风暴停着没有自动继续的 tab */
const heldForStorm = new Set<number>();
/**
 * 2026-12-31 用户（码上爬第 9 题：没勾那一项时请求根本发不出来，请求列表是空的）：停住时 DevTools 自己切到「源代码」，停在一段只有 debugger 的代码上，
 * 怎么办写在 OB-Recover 面板的横幅里，看不见。扩展不能自己切到面板（panel.show() 只在用户点了它在 DevTools 里的按钮时才有效），
 * 就写在页面上 Chrome 说「已在调试程序中暂停」的那个位置：是浏览器画的，不在网页里，网页看不到。窄的页面后面会截掉，要紧的写前面
 */
const HOLD_MESSAGE = '反调试停住了页面，怎么办见 OB-Recover 面板：F1 → 忽略列表 → 勾「来自 eval 或控制台的匿名脚本」→ 刷新页面';
function holdMessage(tabId: number, on: boolean): void {
  const list: [string, Record<string, unknown>][] = on ? [['DOM.enable', {}], ['Overlay.enable', {}], ['Overlay.setPausedInDebuggerMessage', { message: HOLD_MESSAGE }]] : [['Overlay.disable', {}], ['DOM.disable', {}]];
  for (const [method, params] of list) void sendCommand(tabId, method, params, SEND_TIMEOUT_MS, '').catch(() => undefined);
}
/** 不再停着了：收掉页面上那句话。本来没停着的给 false */
function endHold(tabId: number): boolean {
  if (!heldForStorm.delete(tabId)) return false;
  holdMessage(tabId, false);
  return true;
}
/** 设了「不再暂停」的匿名脚本 1 秒内又新建超过这么多段（递归、死循环），撤掉它：静音的 debugger 每次都要算一次断点条件，递归里会把页面拖死 */
const MUTED_STORM_PER_SEC = 20;
/** 跳过的次数（日志：第 1 次和每 100 次） */
const skippedDebugger = new Map<number, number>();
/**
 * 现在停着的是第几次暂停（键见 tk）：来一次 Debugger.paused 换一个编号，写在暂停的参数里（obStop）；继续了、换了网页就是 0；后台重启以后还没见过暂停的没有这一项。
 * 插件要放行哪一次、要把哪一次交给面板，都先看它还在不在（stillPaused）。2026-12-16 5d 在 Chrome 159 里核对：换网页时旧网页停着的那一次随它没了，
 * 不报 Debugger.resumed，只报执行环境清空了；这以后才发出去的「继续」落到了新网页的第一次暂停上，用户下的断点停了不到 1 毫秒就自己继续了。
 * 新网页的暂停总在清空的通知之后才到。跨站 iframe 自己换网页时没有这个通知（它的会话没有打开 Runtime），只看有没有继续过、有没有又停过
 */
const stopNow = new Map<string, number>();
let stopCount = 0;
/**
 * 主页面现在这个网页的默认执行环境（CDP 的 uniqueId，同一个网页断开再连上还是原来那几个）。断开以后也留着：再连上时一个都对不上，
 * 就是断开的时候换了网页。2027-01-01 实测：点「断开」、打开另一个网站、再「连接」，上一个网站的脚本编号都还留着，
 * 新网站里编号一样的脚本当成已经有了，没有交给面板（11 个只到了 5 个），记录加密调用记到 0 次
 */
const docContexts = new Map<number, Set<string>>();
/** 面板没了、标签页关了：再连上时不用和以前比 */
export const forgetDocument = (tabId: number): void => { docContexts.delete(tabId); };
/** 我们自己发的 resume 带来的 resumed 事件不转给面板（面板没收到那次暂停） */
const swallowResumed = new Map<string, number>();
/**
 * 2026-12-18（8e，match/1）：主会话每次停下到继续的各段（core/held-time.ts）：发请求时算出这之前页面停着多久（NetworkRequestInfo.held），认时间那一步从差里去掉。
 * 谁停的都算：记录加密调用的断点、用户的断点、被跳过的 debugger、DevTools 的插桩、单步；插件自己放行、不转给面板的那次 resumed 也照样结束一段。
 * 两头都取后台收到事件的时间（和请求的事件同一条通道、同样的先后），段的长短里消息的延迟差不多抵掉。
 * heldSpans 平铺成 [起, 止, 起, 止, …]，留最近的 HELD_SPANS_MAX～2×HELD_SPANS_MAX 段；heldSince：现在停着的这一次从什么时候起
 */
const heldSpans = new Map<string, number[]>();
const heldSince = new Map<string, number>();
const HELD_SPANS_MAX = 4000;
/** 停下了。前一次没收到继续就又停了的（不该有）：前一次什么时候结束的不知道，不记，免得多算 */
function heldOpen(k: string): void { heldSince.set(k, Date.now()); }
/** 继续了（收到 Debugger.resumed，或者页面换了、关了 Debugger 也算这一次结束） */
function heldClose(k: string): void {
  const a = heldSince.get(k);
  if (a === undefined) return;
  heldSince.delete(k);
  const b = Date.now();
  if (!(b > a)) return;
  let s = heldSpans.get(k);
  if (!s) { s = []; heldSpans.set(k, s); }
  s.push(a, b);
  // 攒到两倍再一次删掉旧的一半：反调试的页面一秒能停几百次，每次都挪一遍太费
  if (s.length > HELD_SPANS_MAX * 4) s.splice(0, s.length - HELD_SPANS_MAX * 2);
}

export function setSkipDebuggerStatements(tabId: number, enabled: boolean): void {
  if (enabled) {
    skipDebuggerOff.delete(tabId);
    // 已经连上的 worker、iframe：现在才打开它们的 Debugger
    for (const { sid, full } of childSessions.get(tabId)?.values() ?? []) {
      if (full) continue;
      void enableDebugger(tabId, sid)
        .then(() => sendCommand(tabId, 'Debugger.setBlackboxPatterns', { patterns: [], skipAnonymous: true }, SEND_TIMEOUT_MS, sid))
        .catch(() => undefined);
    }
    return;
  }
  skipDebuggerOff.add(tabId);
  // 关掉：撤掉已设的「这里不再暂停」断点，debugger 语句照常暂停
  const m = mutedDebugger.get(tabId);
  mutedDebugger.delete(tabId);
  if (m && attachedTabs.has(tabId)) for (const b of m.values()) if (b.id) void sendCommand(tabId, 'Debugger.removeBreakpoint', { breakpointId: b.id }, SEND_TIMEOUT_MS, b.sid).catch(() => undefined);
  for (const [k, st] of anonByHash) if (k.startsWith(tabId + '|')) delete st.mute;
  for (const [k, s] of sources) if (k.startsWith(tabId + '|')) s.stop();
}

// ── 2026-12-18 用户（datasearch.nmpa.gov.cn，报告「等你定的」第 2 条答「停收」）：页面每秒新建上千段很短的匿名脚本（反调试）时，
// 关掉插件这个会话的 Debugger，不再收脚本通知。实测那个网站每秒 1.2 万段：Chrome 每段都报给插件，浏览器主进程越积越多，45～90 秒后
// DevTools、面板、网页都不答；关掉以后浏览器、面板、网页都恢复。代价：插件的断点、记录加密调用、自动解码在这一页用不了
// （DevTools 自己的会话不受影响，页面也照常执行原始脚本）。页面刷新、跳转时重新打开 ──
/**
 * 2027-01-02：先从源头停（debugger-source.ts），停不掉的才关 Debugger。用户：「我又点下一页插件什么都不触发，但是请求里会显示有一个新的请求」——
 * 关了以后记录加密调用也停了，提示又点过「知道了」不再弹出，看着就是插件没有反应
 */
const sources = new Map<string, DebuggerSource>();
function sourceOf(tabId: number, sid: string): DebuggerSource {
  const k = tk(tabId, sid);
  let s = sources.get(k);
  if (!s) {
    s = new DebuggerSource({
      send: (method, params) => sendCommand(tabId, method, params, SEND_TIMEOUT_MS, sid),
      log: (level, message) => log(tabId, level, message),
      nameOf: (id) => { const u = metaOf(tabId, sid, id)?.url; return u ? u.split(/[?#]/)[0].split('/').pop() || u : 'eval 生成的脚本'; },
    });
    sources.set(k, s);
  }
  return s;
}
const floodMeters = new Map<string, FloodMeter>();
/** 主会话现在停着的那一次是插件自己的（命中了插件的断点，或是单步）：停收时由插件放行；DevTools 自己的暂停留给用户 */
const pauseOurs = new Map<string, boolean>();
const floodOff = new Set<number>();
/** 这个标签页停收了脚本通知 */
export const scriptNoticesOff = (tabId: number): boolean => floodOff.has(tabId);
export const FLOOD_OFF_WHY = '这一页的主页面每秒新建上千段脚本（反调试），插件停收了脚本通知，断点和记录加密调用用不了；刷新页面后重新开始';
function noteFlood(tabId: number, sid: string, params: any): void {
  const k = tk(tabId, sid);
  // 打开调试时补报的：网页以前攒下的，只这一阵，调用栈也不是生成它们的地方
  if ((!sid && floodOff.has(tabId)) || enabling.has(k) || !isTinyAnonymous(params)) return;
  if (!skipDebuggerOff.has(tabId) && sourceOf(tabId, sid).parsed(params)) {
    // 递归着生成过的内容以后也不按哈希静音：静音要在每一段新脚本里下断点，一阵几千段网页就卡死了（见 guardMutedStorm）
    const ak = k + '|' + params.hash, st = anonByHash.get(ak);
    if (st) st.storm = true; else anonByHash.set(ak, { storm: true, parsed: [] });
    return;
  }
  let m = floodMeters.get(k);
  if (!m) { m = new FloodMeter(); floodMeters.set(k, m); }
  if (!m.add()) return;
  if (sid) { void stopChildNotices(tabId, sid, m.total()); return; }
  floodOff.add(tabId);
  void stopScriptNotices(tabId, m.total());
}
/** 子目标里刷脚本：关掉它自己的 Debugger（主页面和别的子目标照旧）。它刷新、重建以后重新打开 */
async function stopChildNotices(tabId: number, sid: string, count: number): Promise<void> {
  const c = childOf(tabId, sid), k = tk(tabId, sid);
  if (!c?.full) return;
  c.full = false;
  log(tabId, 'warn', whereOf(c) + ' 5 秒内新建了 ' + count + ' 段很短的匿名脚本（反调试），插件停收它的脚本通知，里面的断点和记录加密调用用不了');
  hooks.onTargetReset?.(tabId, c, true);
  if ((stopNow.get(k) ?? 0) > 0 && pauseOurs.get(k)) await sendCommand(tabId, 'Debugger.resume', {}, SEND_TIMEOUT_MS, sid).catch(() => undefined);
  await sendCommand(tabId, 'Debugger.disable', {}, SEND_TIMEOUT_MS, sid).catch(() => undefined);
  stopNow.set(k, 0);
  pauseGone(tabId, sid);
}
async function stopScriptNotices(tabId: number, count: number): Promise<void> {
  // 只数主页面的（主会话的 scriptParsed）：跨站 iframe、worker 里刷的见 stopChildNotices
  log(tabId, 'warn', '主页面 5 秒内新建了 ' + count + ' 段很短的匿名脚本（反调试），插件停收这个页面的脚本通知，免得 DevTools 卡死');
  // 记录加密调用、跟踪这些先收尾：它们要撤自己的断点
  try { await hooks.onScriptFlood?.(tabId); } catch { /* 收尾出错也照样停 */ }
  // 收尾的时候页面换了（又打开了）或断开了：不停
  if (!attachedTabs.has(tabId) || !floodOff.has(tabId)) return;
  // 停着的时候关（2026-12-18 8e 在 Node 的调试接口里实测，V8 的调试代码和 Chrome 同一份）：只有插件一个会话时页面自己接着走，插件收不到 Debugger.resumed；
  // DevTools 也开着时页面接着停着，成了 DevTools 的暂停。插件自己的暂停（记录、用户在面板下的断点、反调试风暴里留着的那一次）先放行；
  // 关掉以后还标着停着的，插件的再放一次（resume 不看 Debugger 开没开），再照收到 resumed 那样告诉面板
  const key = tk(tabId, ''), paused = (): boolean => (stopNow.get(key) ?? 0) > 0, ours = heldForStorm.has(tabId) || pauseOurs.get(key) === true;
  if (paused() && ours) await sendCommand(tabId, 'Debugger.resume', {}).catch(() => undefined);
  await sendCommand(tabId, 'Debugger.disable', {}).catch(() => undefined);
  if (!attachedTabs.has(tabId)) return;
  if (paused()) {
    if (ours) await sendCommand(tabId, 'Debugger.resume', {}).catch(() => undefined);
    stopNow.set(key, 0);
    heldClose(key);
    pauseOurs.delete(key);
    if (endHold(tabId)) emit(tabId, { type: 'debugger-event', event: { kind: 'antidebug-released' } });
    else resumedNow(tabId, '');
  }
  // 关的时候页面换了：resumeScriptNotices 已经重新打开，新页面不挂横幅、不清断点
  if (!floodOff.has(tabId)) return;
  // 这个会话的断点（「这里不再暂停」的、用户下的）随 Debugger 一起没了；worker、跨站 iframe 的会话不动
  userBpIds.delete(tabId);
  sources.get(tk(tabId, ''))?.clear();
  const m = mutedDebugger.get(tabId);
  if (m) for (const [k, b] of [...m]) if (!b.sid) m.delete(k);
  for (const k of [...anonByHash.keys()]) if (k.startsWith(tk(tabId, '') + '|')) anonByHash.delete(k);
  endHold(tabId);
  emit(tabId, { type: 'debugger-event', event: { kind: 'script-flood', count, seconds: 5 } });
}
/** 页面刷新、跳转了：停收的重新打开（新页面再刷，再停） */
async function resumeScriptNotices(tabId: number): Promise<void> {
  floodMeters.delete(tk(tabId, ''));
  if (!floodOff.delete(tabId) || !attachedTabs.has(tabId)) return;
  try {
    await enableDebugger(tabId);
    await sendCommand(tabId, 'Debugger.setBlackboxPatterns', { patterns: [], skipAnonymous: true }).catch(() => undefined);
    await sendCommand(tabId, 'Debugger.setAsyncCallStackDepth', { maxDepth: 16 }).catch(() => undefined);
    log(tabId, 'info', '页面换了，重新收脚本通知');
  } catch (e: any) {
    log(tabId, 'error', '重新打开 Debugger 没成功：' + String(e?.message ?? e));
  }
}

/** 又停了一次：给它一个编号 */
function markPaused(tabId: number, sid: string, params: any): void {
  stopNow.set(tk(tabId, sid), ++stopCount);
  if (params) { params.obStop = stopCount; if (sid) params.obSid = sid; }
}
/** 第 stop 次暂停是哪个会话的；已经过去了、不知道的算主页面（发不发由 stillPaused 决定） */
function sidOfStop(tabId: number, stop: number | undefined): string {
  const head = tabId + '|';
  if (stop !== undefined) for (const [k, v] of stopNow) if (v === stop && k.startsWith(head)) return k.slice(head.length);
  return '';
}

/** 这一次暂停（stop：暂停参数里的 obStop；没有的只看现在停着没有）还在不在 */
function stillPaused(tabId: number, sid: string, stop?: number): boolean {
  const now = stopNow.get(tk(tabId, sid));
  return now === undefined || (now > 0 && (stop === undefined || stop === now));
}

function clearDebuggerSkipState(tabId: number, keepMutes: boolean): void {
  // 换网页时不删：删了就成了「还没见过暂停的」，旧网页那一次的「继续」又会发出去
  if (!keepMutes) for (const k of [...stopNow.keys()]) if (k.startsWith(tabId + '|')) stopNow.delete(k);
  scriptMeta.delete(tabId);
  for (const k of [...childMeta.keys()]) if (k.startsWith(tabId + '|')) childMeta.delete(k);
  for (const k of [...pausedSourceCache.keys()]) if (k.startsWith(tabId + '|')) pausedSourceCache.delete(k);
  if (!keepMutes) {
    for (const m of [childSessions, targetNos, frameUrls, reqOwner, userBps, userBpIds, shownPause, waitingPauses]) m.delete(tabId);
    for (const m of [groupSids, startPauses, firstStmtScripts, ownInstr, socketFeeds, resetAwaitingDocument]) for (const k of [...m.keys()]) if (k.startsWith(tabId + '|')) m.delete(k);
    mutedDebugger.delete(tabId);
    for (const k of [...anonByHash.keys()]) if (k.startsWith(tabId + '|')) anonByHash.delete(k);
  } else {
    // 「不再暂停」按哈希、URL 设，刷新后仍然有效；子目标的会话没了，它们的断点也没了
    const m = mutedDebugger.get(tabId);
    if (m) for (const [k, b] of [...m]) if (b.sid) m.delete(k);
    for (const [k, st] of anonByHash) if (k.startsWith(tabId + '|')) { st.last = undefined; st.parsed = []; if (k.slice(String(tabId).length + 1).split('|')[0] !== '') anonByHash.delete(k); }
  }
  skippedDebugger.delete(tabId);
  for (const [k, s] of [...sources]) if (k.startsWith(tabId + '|')) { s.clear(); if (!keepMutes) sources.delete(k); }
  for (const k of [...swallowResumed.keys()]) if (k.startsWith(tabId + '|')) swallowResumed.delete(k);
  anonDebuggerTimes.delete(tabId);
  stormNotified.delete(tabId);
  anonNotified.delete(tabId);
  endHold(tabId);
  if (!keepMutes) { floodOff.delete(tabId); for (const m of [floodMeters, pauseOurs, heldSpans, heldSince]) for (const k of [...m.keys()]) if (k.startsWith(tabId + '|')) m.delete(k); }
  reqMeta.delete(tabId);
}

/** 新建了一段脚本：设过「不再暂停」的匿名内容 1 秒内新建太多（递归），撤掉 */
function guardMutedStorm(tabId: number, sid: string, hash: string | undefined): void {
  if (!hash) return;
  const st = anonByHash.get(tk(tabId, sid) + '|' + hash);
  if (!st || !st.mute) return;
  const now = Date.now();
  st.parsed = st.parsed.filter((x) => now - x < 1000);
  st.parsed.push(now);
  if (st.parsed.length <= MUTED_STORM_PER_SEC) return;
  const mute = st.mute;
  delete st.mute;
  st.storm = true;
  mutedDebugger.get(tabId)?.delete(mute.key);
  void sendCommand(tabId, 'Debugger.removeBreakpoint', { breakpointId: mute.id }, SEND_TIMEOUT_MS, sid).catch(() => undefined);
  log(tabId, 'warn', '同样内容的匿名 debugger 脚本 1 秒内新建了 ' + st.parsed.length + ' 段（递归或死循环）：撤掉按内容设的「不再暂停」（静音的 debugger 每次都要算断点条件，递归里会把页面拖死），改为停下就继续');
}

/** 暂停在 debugger 语句上：（按规则）设「这里不再暂停」并继续运行，返回 true（这次暂停不交给面板）。不是 debugger 语句返回 false */
async function skipIfDebuggerStatement(tabId: number, sid: string, params: any): Promise<boolean> {
  const top = params?.callFrames?.[0];
  const loc = top?.location;
  if (!loc || !loc.scriptId) return false;
  const meta = metaOf(tabId, sid, loc.scriptId);
  // 同样内容的脚本、同一位置已经确认过是 debugger：不再取源码（定时器、递归每次都是新脚本）
  const vkey = meta?.hash ? meta.hash + ':' + (loc.lineNumber ?? 0) + ':' + (loc.columnNumber ?? 0) : '';
  if (!vkey || !debuggerAt.has(vkey)) {
    let source = '';
    try { source = await pausedSource(tabId, sid, loc.scriptId); } catch { return false; }
    if (!isDebuggerStatementAt(source, loc.lineNumber ?? 0, loc.columnNumber ?? 0, meta?.startLine ?? 0, meta?.startColumn ?? 0)) return false;
    if (vkey) debuggerAt.add(vkey);
  }
  // 判断期间别人已经让它继续了、网页换了：不再恢复，也不交给面板
  if (!stillPaused(tabId, sid, params.obStop)) return true;
  const anonymous = !meta?.url;
  // 2027-01-02：递归着生成的，看到第三层就从源头停掉（debugger-source.ts），不用一层层停下再继续，也到不了下面「停住不再继续」那一步
  if (anonymous && stackHasRecursion(params?.callFrames) && await sourceOf(tabId, sid).cut(params.callFrames).catch(() => 'unsure') === 'done') { await passBy(tabId, sid, params.obStop); return true; }
  const where = sid ? '（' + whereOf(childOf(tabId, sid)) + '）' : '';
  let muted = mutedDebugger.get(tabId);
  if (!muted) { muted = new Map(); mutedDebugger.set(tabId, muted); }
  if (anonymous) {
    const now = Date.now();
    const times = (anonDebuggerTimes.get(tabId) ?? []).filter((x) => now - x < STORM_WINDOW_MS);
    times.push(now);
    anonDebuggerTimes.set(tabId, times);
    if (!anonNotified.has(tabId)) {
      anonNotified.add(tabId);
      emit(tabId, { type: 'debugger-event', event: { kind: 'antidebug-anonymous' } });
    }
    if (times.length >= STORM_COUNT && !stormNotified.has(tabId)) {
      stormNotified.add(tabId);
      emit(tabId, { type: 'debugger-event', event: { kind: 'antidebug-storm', count: times.length, seconds: STORM_WINDOW_MS / 1000 } });
    }
    // 风暴停不下来：不再自动继续，页面停在这一处等用户（只管主页面；这次暂停不交给面板当作用户的断点）
    if (!sid && times.length >= (stackHasRecursion(params?.callFrames) ? HOLD_COUNT_RECURSION : HOLD_COUNT)) {
      heldForStorm.add(tabId);
      holdMessage(tabId, true);
      anonDebuggerTimes.set(tabId, []);
      const n = skippedDebugger.get(tabId) ?? 0;
      log(tabId, 'warn', `页面在 ${STORM_WINDOW_MS / 1000} 秒内 ${times.length} 次执行匿名脚本里的 debugger（反调试，已自动跳过 ${n} 次）：再跳下去页面会卡死，已停在这一处不再自动继续。在 DevTools 设置 → 忽略列表 → 勾选「来自 eval 或控制台的匿名脚本」，再点面板上方提示里的「继续运行」`);
      emit(tabId, { type: 'debugger-event', event: { kind: 'antidebug-hold', count: times.length, seconds: STORM_WINDOW_MS / 1000, recursion: stackHasRecursion(params?.callFrames) } });
      return true;
    }
    // 2026-12-04：同样内容隔一会儿（≥ 300 毫秒）又停下（定时器那种），按内容哈希设「不再暂停」；紧挨着反复停过的（递归、死循环）不设
    // （2026-12-01 jianyu360 实测：obfuscator.io 的 debugProtection 递归里每层都生成，按哈希静音后页面卡死；见 debugger-statement.ts）
    if (meta?.hash) {
      const ak = tk(tabId, sid) + '|' + meta.hash;
      const st = anonByHash.get(ak) ?? { storm: false, parsed: [] };
      // 紧挨着又停（死循环、递归），或调用栈里有递归：这个内容以后都不静音
      if ((st.last !== undefined && now - st.last < 300) || stackHasRecursion(params?.callFrames)) st.storm = true;
      const doMute = !st.storm && !st.mute && shouldMuteAnonymous(st.last, now);
      st.last = now;
      anonByHash.set(ak, st);
      if (doMute) {
        const mute = muteBreakpointParams({ scriptId: loc.scriptId, lineNumber: loc.lineNumber ?? 0, columnNumber: loc.columnNumber ?? 0 }, meta);
        try {
          const r = await sendCommand(tabId, mute.method, mute.params, SEND_TIMEOUT_MS, sid);
          if (r && r.breakpointId) {
            st.mute = { key: mute.key, id: r.breakpointId };
            muted.set(mute.key, { id: r.breakpointId, sid });
            log(tabId, 'info', '同样内容的匿名 debugger' + where + '隔一会儿又出现（定时器反调试），已按内容设为以后不再暂停');
          }
        } catch (err: any) {
          log(tabId, 'warn', '给匿名 debugger 设「这里不再暂停」失败：' + (err?.message ?? err));
        }
      }
    }
  } else {
    const mute = muteBreakpointParams({ scriptId: loc.scriptId, lineNumber: loc.lineNumber ?? 0, columnNumber: loc.columnNumber ?? 0 }, meta);
    if (!muted.has(mute.key)) {
      muted.set(mute.key, { id: '', sid });
      try {
        const r = await sendCommand(tabId, mute.method, mute.params, SEND_TIMEOUT_MS, sid);
        if (r && r.breakpointId) muted.set(mute.key, { id: r.breakpointId, sid });
      } catch (err: any) {
        // 同一位置已有断点等：不影响继续运行
        log(tabId, 'warn', '给 debugger 语句设「这里不再暂停」失败：' + (err?.message ?? err));
      }
    }
  }
  // 设「不再暂停」的时候已经过去了的，不用放行（要在 swallowResumed 加一之前看：加了又没发，以后用户点的继续会被当成插件自己的，面板一直显示停着）
  if (!stillPaused(tabId, sid, params.obStop)) return true;
  const n = (skippedDebugger.get(tabId) ?? 0) + 1;
  skippedDebugger.set(tabId, n);
  if (n === 1 || n % 100 === 0) {
    log(tabId, 'info', anonymous
      ? `已跳过页面里的 debugger 语句 ${n} 次${where}（反调试；Function/eval 生成的匿名脚本 第 ${(loc.lineNumber ?? 0) + 1} 行，直接继续运行）；设置里可关`
      : `已跳过页面里的 debugger 语句 ${n} 次${where}（反调试；${meta?.url} 第 ${(loc.lineNumber ?? 0) + 1} 行）。这个位置以后不再暂停；设置里可关`);
  }
  await passBy(tabId, sid, params.obStop);
  return true;
}
/** 插件自己处理完的一次暂停：还停着就放行，这一次的 resumed 不转给面板 */
async function passBy(tabId: number, sid: string, stop: number | undefined): Promise<void> {
  if (!stillPaused(tabId, sid, stop)) return;
  const k = tk(tabId, sid);
  swallowResumed.set(k, (swallowResumed.get(k) ?? 0) + 1);
  try {
    await sendCommand(tabId, 'Debugger.resume', {}, SEND_TIMEOUT_MS, sid);
  } catch {
    swallowResumed.set(k, Math.max(0, (swallowResumed.get(k) ?? 1) - 1));
  }
}

// ── 子目标（Worker、跨站 iframe）。它们各有自己的 V8 会话 ──
// 2026-12-04：只跳过里面的 debugger 语句。2026-12-26（功能缺口第 4 步）：Worker 和跨站 iframe 和主页面一样收脚本、请求、暂停，编号加前缀（target-ids.ts）。
// Service Worker、Shared Worker、Worklet 照旧只跳过 debugger 语句

const whereOf = (c: ChildTarget | undefined): string => (!c ? '子目标' : c.type === 'worker' ? 'Worker' : c.type === 'iframe' ? '跨站 iframe' : c.type || '子目标');
/** 给一个新的子目标编号：以前同类型、同地址的用过、现在空着的接着用 */
function takeNo(tabId: number, key: string): number {
  let keys = targetNos.get(tabId);
  if (!keys) { keys = []; targetNos.set(tabId, keys); }
  const busy = new Set([...(childSessions.get(tabId)?.values() ?? [])].map((c) => c.n));
  const free = keys.findIndex((k, i) => k === key && !busy.has(i + 1));
  return free >= 0 ? free + 1 : keys.push(key);
}
/** 放行之前最多等这么久（下用户的断点、记录加密调用的断点）：等不到也放行，不让页面卡住 */
const READY_MS = 4000;

/** 自动连上了一个子目标：打开它的 Debugger（忽略匿名脚本），让它继续往下连自己的子目标，然后让它开始运行 */
function handleAttachedChild(tabId: number, params: any): void {
  const sid = String(params?.sessionId ?? '');
  const info = params?.targetInfo ?? {};
  if (!sid) return;
  let m = childSessions.get(tabId);
  if (!m) { m = new Map(); childSessions.set(tabId, m); }
  const type = String(info.type ?? ''), targetId = String(info.targetId ?? ''), url = String(info.url || frameUrls.get(tabId)?.get(targetId) || '');
  const n = takeNo(tabId, targetKey(type, url)), full = type === 'worker' || type === 'iframe';
  const c = { sid, n, type, url, targetId, full, tagger: new Tagger(n) };
  m.set(sid, c);
  // 第一份网页还没来：它来的时候报的「清空了」不算换网页
  if (type === 'iframe') resetAwaitingDocument.add(tk(tabId, sid));
  const send = (method: string, p: Record<string, unknown> = {}) => sendCommand(tabId, method, p, SEND_TIMEOUT_MS, sid);
  void (async () => {
    try {
      if (full || !skipDebuggerOff.has(tabId)) {
        await enableDebugger(tabId, sid);
        await send('Debugger.setBlackboxPatterns', { patterns: [], skipAnonymous: true }).catch(() => undefined);
      }
      if (full) {
        // 放行以前不能对 Worker 求值：2026-12-26 在 Chrome 159 里实测，读了 location 的表达式让整个渲染进程崩了
        await Promise.all([send('Runtime.enable'), send('Debugger.setAsyncCallStackDepth', { maxDepth: 16 }), send('Network.enable', { maxPostDataSize: 65536 })].map((p) => p.catch(() => undefined)));
        await Promise.all([...(userBps.get(tabId)?.values() ?? [])].map((b) => placeUserBp(tabId, b, sid)));
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.resolve(hooks.onTargetReady?.(tabId, c)).catch(() => undefined), new Promise((r) => { timer = setTimeout(r, READY_MS); })]);
        clearTimeout(timer);
      }
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => undefined);
    } catch {
      // 子目标已经没了
    } finally {
      if (params?.waitingForDebugger) await send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
    }
  })();
}

/** 一个会话里的脚本、停着的都作废（子目标没了，或 iframe 自己换了网页） */
function dropSession(tabId: number, sid: string): void {
  const k = tk(tabId, sid);
  childMeta.delete(k);
  pausedSourceCache.delete(k);
  heldClose(k);
  pauseOurs.delete(k);
  swallowResumed.delete(k);
  floodMeters.delete(k);
  sources.get(k)?.clear();
  sources.delete(k);
  firstStmtScripts.delete(k);
  startPauses.delete(k);
  socketFeeds.get(k)?.reset();
}

function forgetChild(tabId: number, sid: string): void {
  const c = childOf(tabId, sid);
  if (!c) return;
  childSessions.get(tabId)?.delete(sid);
  const k = tk(tabId, sid);
  dropSession(tabId, sid);
  for (const m of [stopNow, heldSpans, ownInstr, socketFeeds]) m.delete(k);
  resetAwaitingDocument.delete(k);
  for (const a of [...anonByHash.keys()]) if (a.startsWith(k + '|')) anonByHash.delete(a);
  const m = mutedDebugger.get(tabId);
  if (m) for (const [key, b] of [...m]) if (b.sid === sid) m.delete(key);
  for (const b of userBps.get(tabId)?.values() ?? []) b.ids.delete(sid);
  if (c.full) hooks.onTargetReset?.(tabId, c, true);
  pauseGone(tabId, sid);
  if (c.full) emit(tabId, { type: 'debugger-event', event: { kind: 'target-reset', target: infoOf(c).target!, gone: true } });
}
/** iframe 自己刷新、跳转了（还在同一个会话里） */
function childReloaded(tabId: number, sid: string): void {
  const c = childOf(tabId, sid), k = tk(tabId, sid);
  if (!c || resetAwaitingDocument.has(k)) return;
  resetAwaitingDocument.add(k);
  c.url = frameUrls.get(tabId)?.get(c.targetId) || c.url;
  dropSession(tabId, sid);
  if (c.full) hooks.onTargetReset?.(tabId, c, false);
  pauseGone(tabId, sid);
  if (c.full) emit(tabId, { type: 'debugger-event', event: { kind: 'target-reset', target: infoOf(c).target!, gone: false } });
}

// ── 面板一次只看一处暂停。主页面、Worker、跨站 iframe 可以同时停着：先停的先看，别的排队，看完继续了再轮到 ──

/** 面板上显示着的那一处。own：停在面板里下的断点上 */
const shownPause = new Map<number, { sid: string; stop: number; own: boolean }>();
/** 排着队的，按先后 */
const waitingPauses = new Map<number, { sid: string; params: any }[]>();
/** 还没放行的 Worker 要停在第一句（记录加密调用盯浏览器自带的函数用，见 recorder-group.ts）：它发过 Debugger.pause，下一次停下就是它的 */
const startPauses = new Set<string>();
/** 面板现在看的是哪个会话停着的（没有停着的是主页面） */
export const shownSid = (tabId: number): string => shownPause.get(tabId)?.sid ?? '';

/** 普通暂停：捕获钩子先处理，不属于它的交给面板 */
function deliverPaused(tabId: number, params: any): void {
  const sid = String(params?.obSid ?? '');
  if (sid && !childOf(tabId, sid)?.full) return;
  if (hooks.onPaused && hooks.onPaused(tabId, params)) return;
  const cur = shownPause.get(tabId);
  if (cur && cur.sid !== sid && stillPaused(tabId, cur.sid, cur.stop)) {
    const list = (waitingPauses.get(tabId) ?? []).filter((x) => x.sid !== sid);
    list.push({ sid, params });
    waitingPauses.set(tabId, list);
    tellWaiting(tabId);
    return;
  }
  showPause(tabId, sid, params);
}
function showPause(tabId: number, sid: string, params: any): void {
  const hits: unknown[] = Array.isArray(params?.hitBreakpoints) ? params.hitBreakpoints : [];
  shownPause.set(tabId, { sid, stop: Number(params?.obStop ?? 0), own: hits.some((id) => userBps.get(tabId)?.has(publicBp(tabId, sid, String(id)))) });
  hooks.onShown?.(tabId, params);
  handlePaused(tabId, params);
}
/** 告诉面板还有几处排着队 */
function tellWaiting(tabId: number): void {
  const list = waitingPauses.get(tabId) ?? [];
  emit(tabId, { type: 'debugger-event', event: { kind: 'pause-waiting', waiting: list.map((x) => infoOf(childOf(tabId, x.sid)).target ?? null) } });
}
/** 一个会话继续了（或者没了）：是面板上那一处的，告诉面板，再轮到下一处；是排着队的，从队里去掉 */
function resumedNow(tabId: number, sid: string): void {
  const cur = shownPause.get(tabId), list = waitingPauses.get(tabId) ?? [], left = list.filter((x) => x.sid !== sid);
  // 没见过面板显示哪一处的（后台重启过）：主页面的照旧转给面板
  const shown = cur ? cur.sid === sid : !sid;
  waitingPauses.set(tabId, left);
  hooks.onResumed?.(tabId, sid, shown);
  if (!shown) { if (left.length !== list.length) tellWaiting(tabId); return; }
  shownPause.delete(tabId);
  emit(tabId, { type: 'debugger-event', event: { kind: 'resumed' } });
  for (let next = left.shift(); next; next = left.shift()) {
    if (!stillPaused(tabId, next.sid, next.params?.obStop)) continue;
    showPause(tabId, next.sid, next.params);
    break;
  }
  if (list.length) tellWaiting(tabId);
}
/** 停着的那一次随会话、网页一起没了：Chrome 不报 Debugger.resumed */
function pauseGone(tabId: number, sid: string): void {
  if (shownPause.get(tabId)?.sid === sid || waitingPauses.get(tabId)?.some((x) => x.sid === sid)) resumedNow(tabId, sid);
}

/** 2026-12-16 「复现代码」等 await 的结果时自己拿着的那次停（finish-call.ts），读完交回正常流程；页面已经继续了的不交 */
export function redeliver(tabId: number, params: any): void {
  if (attachedTabs.has(tabId) && stillPaused(tabId, String(params?.obSid ?? ''), params?.obStop)) deliverPaused(tabId, params);
}

export function setHooks(h: CaptureHooks): void {
  hooks = h;
}

// ── 监听 CDP 事件 ──

/**
 * 一次导航会收到多个「清除」事件，旧实现每个都触发一次页面重置。任务 A 之后页面重置会推进捕获目标的文档代次，
 * 多出的重置会丢掉新文档刚建立的有效绑定。
 *
 * 真实 Chrome 的事件顺序（scripts/p47-reset-order-probe.mjs 实测，记录见 test/acceptance/p47-reset-order-*.json）：
 * 刷新和导航都是 executionContextsCleared ×2 → executionContextCreated(isDefault) → scriptParsed…，
 * 没有 globalObjectCleared；没有脚本的页面就没有 scriptParsed。
 *
 * 因此以「新文档的默认执行上下文出现」为边界：一次重置之后，新的默认上下文出现之前收到的清除事件都属于同一次导航。
 * 不用「之后有没有新脚本」作边界（没有脚本的页面连续导航两次会少算，2026-11-28 Codex 独立复核），
 * 也不按 globalObjectCleared / executionContextsCleared 配对（真实事件流里同一种事件连发两次，会多算）。
 */
const resetAwaitingDocument = new Set<string>();
/** 记录加密调用加在新文档最前面的那句 debugger 所在的脚本（按会话） */
const firstStmtScripts = new Map<string, Set<string>>();
/** 本插件自己设着的插桩断点（按会话；Debugger.setInstrumentationBreakpoint 给的编号，见 sendCommand） */
const ownInstr = new Map<string, Set<string>>();

/** 2026-12-26：每个会话的 WebSocket、SSE 消息（socket-feed.ts） */
const socketFeeds = new Map<string, SocketFeed>();
function socketFeedOf(tabId: number, sid: string): SocketFeed {
  const k = tk(tabId, sid);
  let f = socketFeeds.get(k);
  if (!f) {
    f = new SocketFeed((event) => emit(tabId, { type: 'debugger-event', event }), (method, params) => sendCommand(tabId, method, params, SEND_TIMEOUT_MS, sid), () => stopsNow(k));
    socketFeeds.set(k, f);
  }
  return f;
}
/** 到现在为止页面停着多久、停着的各段（没停过的什么都没有） */
function stopsNow(k: string): { held?: number; stops?: number[] } {
  const spans = heldSpans.get(k);
  if (!spans?.length) return {};
  const now = Date.now(), held = heldBefore(spans, now), stops = stopsBefore(spans, now);
  return { ...(held > 0 ? { held } : {}), ...(stops.length ? { stops } : {}) };
}

/** 请求的事件：记下 iframe 的地址、返回是哪个子目标收到的 */
function noteRequest(tabId: number, sid: string, method: string, p: any): void {
  const id = p?.requestId;
  if (method === 'Network.requestWillBeSent' && p?.type === 'Document' && p.frameId && p.request?.url) {
    const m = frameUrls.get(tabId) ?? new Map<string, string>();
    m.set(String(p.frameId), String(p.request.url));
    if (m.size > 500) m.delete(m.keys().next().value as string);
    frameUrls.set(tabId, m);
  }
  if (sid && typeof id === 'string' && /requestWillBeSent$|responseReceived$|loadingFinished$|webSocketCreated$/.test(method)) {
    const m = reqOwner.get(tabId) ?? new Map<string, string>();
    m.set(id, sid);
    if (m.size > 3000) for (const k of [...m.keys()].slice(0, 1000)) m.delete(k);
    reqOwner.set(tabId, m);
  }
}

function pageResetEvent(tabId: number): void {
  const k = tk(tabId, '');
  if (resetAwaitingDocument.has(k)) return;
  socketFeeds.get(k)?.reset();
  resetAwaitingDocument.add(k);
  reqOwner.delete(tabId);
  // 换了进程，编号从头数：留着的话，新网页里编号撞上的脚本，它的 debugger 会当成记录器自己那一句，只放行、不设「不再暂停」，每次都停
  firstStmtScripts.delete(k);
  // 「这里不再暂停」断点按哈希、URL 设，刷新后仍然有效（同样内容的脚本）；脚本编号作废
  clearDebuggerSkipState(tabId, true);
  void resumeScriptNotices(tabId);
  hooks.onReset?.(tabId, 'page navigated or reloaded');
  // 停着的时候换了网页：Chrome 不报 resumed，那一处不算停着了，排着队的 Worker、iframe 轮上来（2026-12-29 DeepSeek 复核 R5-C1）
  pauseGone(tabId, '');
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  if (!attachedTabs.has(tabId)) { dropStray(tabId); return; }
  // 2026-12-04：worker、跨站 iframe 的会话（自动连上的子目标）
  const sid = String((source as any).sessionId ?? ''), child = childOf(tabId, sid), k = tk(tabId, sid);
  if (method === 'Target.attachedToTarget') { handleAttachedChild(tabId, params as any); return; }
  if (method === 'Target.detachedFromTarget') { forgetChild(tabId, String((params as any)?.sessionId ?? '')); return; }

  if (sid) {
    // 已经断开的子目标晚到的事件
    if (!child) return;
    child.tagger.event(method, params);
  }

  if (method.startsWith('Network.')) {
    noteRequest(tabId, sid, method, params);
    if (hooks.onTraffic) {
      const p = params as any;
      if (method === 'Network.requestWillBeSent') hooks.onTraffic(tabId, String(p?.request?.url ?? ''), String(p?.type ?? ''), true, p?.initiator?.stack);
      else if (/^Network\.(?:loadingFinished|webSocketFrame(?:Sent|Received)|eventSourceMessageReceived)$/.test(method)) {
        const of = reqMetaOf(tabId).get(String(p?.requestId));
        if (of) hooks.onTraffic(tabId, of.url, of.type, method.endsWith('Sent'));
      }
    }
    if (socketFeedOf(tabId, sid).event(method, params)) return;
  }

  if (method === 'Debugger.paused') {
    markPaused(tabId, sid, params);
    { const mine = (Array.isArray((params as any)?.hitBreakpoints) ? (params as any).hitBreakpoints.map(String) : []).filter((id: string) => userBpIds.get(tabId)?.has(publicBp(tabId, sid, id))); if (mine.length) (params as any).obUser = mine; }
    heldOpen(k);
    pauseOurs.set(k, (Array.isArray((params as any)?.hitBreakpoints) && (params as any).hitBreakpoints.length > 0) || (params as any)?.reason === 'step');
    // 插桩暂停：不是用户的断点，不交给面板。DevTools 等其他客户端设的（例如为 source map 布断点）由设它的客户端恢复。
    // 2026-12-18：记录加密调用跟进每次重新 eval 的脚本时自己也设（call-recorder.ts 的 evalSites）：这时交给记录器，它不要的也放行，不然页面一直停着
    if ((params as any)?.reason === 'instrumentation') {
      if (ownInstr.get(k)?.size) { const p = params as any; p.obInstrumentation = true; if (!hooks.onPaused?.(tabId, p)) void sendQuiet(tabId, 'Debugger.resume', p.obStop).catch(() => undefined); }
      return;
    }
    // 2026-12-01 无限 debugger：暂停在页面的 debugger 语句上（不是本插件的断点）→ 这里不再暂停、继续运行，不交给面板
    const p = params as any;
    const src = sources.get(k);
    if (src?.mine(p)) { void src.onTrap(p).catch(() => undefined).then(() => passBy(tabId, sid, p.obStop)); return; }
    // 记录加密调用自己加在新文档最前面的那句 debugger（call-recorder.ts）：不是页面的，不按反调试处理。
    // 认脚本编号：暂停给的帧没有地址（CallFrame.url 已经不填了），脚本解析时给的地址是它的 sourceURL
    if (startPauses.delete(k) || (p?.reason === 'other' && firstStmtScripts.get(k)?.has(String(p.callFrames?.[0]?.location?.scriptId ?? '')))) { p.obFirstStatement = true; deliverPaused(tabId, p); return; }
    // 2026-12-07 gdtv.cn：停在 WASM 里的（WASM 没有 debugger 语句）不用看是不是 debugger：原来要取一遍这个脚本的源码，
    // WASM 脚本给的是整个模块的字节（几百 KB），每次都取
    if (!skipDebuggerOff.has(tabId) && p?.reason === 'other' && !(Array.isArray(p.hitBreakpoints) && p.hitBreakpoints.length) && !isWasmFrame(p.callFrames?.[0])) {
      void skipIfDebuggerStatement(tabId, sid, p).catch(() => false).then((skipped) => {
        // 看的时候已经过去了的（用户点了继续、网页换了）不再交给面板：面板会一直显示停着
        if (!skipped && attachedTabs.has(tabId) && stillPaused(tabId, sid, p.obStop)) deliverPaused(tabId, p);
      });
      return;
    }
    // 停在刚下好、答复还没处理完的断点上：等一下再交，不然认不出是谁的（见 placing.ts）
    const soon = Array.isArray(p.hitBreakpoints) ? placing.wait(k, p.hitBreakpoints.map((h: unknown) => String(untag({ breakpointId: h }).params?.breakpointId ?? h))) : null;
    if (soon) { void soon.then(() => { if (attachedTabs.has(tabId) && stillPaused(tabId, sid, p.obStop)) deliverPaused(tabId, p); }); return; }
    deliverPaused(tabId, p);
  } else if (method === 'Debugger.resumed') {
    stopNow.set(k, 0);
    pauseOurs.delete(k);
    heldClose(k);
    // 因为风暴停着的那一次被继续了（用户点了面板上的「继续运行」，或在 DevTools 里按了继续）：这次不是面板知道的暂停，不转给面板
    if (!sid && endHold(tabId)) { emit(tabId, { type: 'debugger-event', event: { kind: 'antidebug-released' } }); return; }
    const sw = swallowResumed.get(k) ?? 0;
    if (sw > 0) { swallowResumed.set(k, sw - 1); return; }
    if (sid && !child!.full) return;
    resumedNow(tabId, sid);
  } else if (method === 'Debugger.globalObjectCleared' || method === 'Runtime.executionContextsCleared') {
    stopNow.set(k, 0);
    heldClose(k);
    if (!sid) docContexts.set(tabId, new Set());
    if (sid) childReloaded(tabId, sid); else pageResetEvent(tabId);
  } else if (method === 'Network.requestServedFromCache') {
    const p = params as any;
    if (p?.requestId) { servedFromCache.add(tabId + '|' + String(p.requestId)); if (servedFromCache.size > 300) servedFromCache.delete(servedFromCache.values().next().value as string); }
  } else if (method === 'Network.responseReceived') {
    // 2026-12-03 路线第 8 项：返回的状态码与类型。2026-12-06 起所有类型都给（列表按类型筛选，Wasm 要看返回的类型才认得出）
    const p = params as any;
    if (p && p.response) {
      const status = Number(p.response.status) || 0;
      if (!sid) rounds.response(tabId, p, status);
      // 2026-12-06 同花顺：浏览器从缓存里拿的（磁盘缓存、预取，或先报了 requestServedFromCache 的内存缓存）：没有发到服务器，没带 Cookie
      const ck = tabId + '|' + String(p.requestId);
      const cached = !!(p.response.fromDiskCache || p.response.fromPrefetchCache) || servedFromCache.has(ck);
      servedFromCache.delete(ck);
      socketFeedOf(tabId, sid).response(String(p.requestId), String(p.type || ''), String(p.response.mimeType || ''));
      emit(tabId, { type: 'debugger-event', event: { kind: 'network-response', requestId: String(p.requestId), status, mimeType: String(p.response.mimeType || ''), ...(cached ? { cached: true } : {}) } });
    }
  } else if (method === 'Network.loadingFinished') {
    const id = String((params as any)?.requestId ?? '');
    if (/^(?:XHR|Fetch|Script|Other)$/.test(reqMetaOf(tabId).get(id)?.type ?? '')) emit(tabId, { type: 'debugger-event', event: { kind: 'network-done', requestId: id, size: Number((params as any)?.encodedDataLength) || 0 } });
    if (!sid) rounds.finished(tabId, String((params as any)?.requestId ?? ''), Number((params as any)?.encodedDataLength) || 0);
    socketFeedOf(tabId, sid).finished(String((params as any)?.requestId ?? ''));
  } else if (method === 'Network.loadingFailed') {
    if (!sid) rounds.failed(tabId, String((params as any)?.requestId ?? ''), String((params as any)?.errorText ?? ''));
    socketFeedOf(tabId, sid).finished(String((params as any)?.requestId ?? ''));
  } else if (method === 'Network.responseReceivedExtraInfo') {
    // 2026-12-06：每个返回（文档、412 的挑战页也算）用 Set-Cookie 设了哪些 Cookie：只要名字和 HttpOnly，不要值。
    // 「这个 Cookie 是服务器发的、页面脚本读不到」要靠它（瑞数、加速乐那种页面）；与列表显示哪些类型无关
    const p = params as any;
    if (p?.requestId && !sid) rounds.responseExtra(tabId, p, reqMetaOf(tabId).get(String(p.requestId))?.type);
    const cookies = setCookieNamesOf(p?.headers);
    if (p?.requestId && cookies.length) {
      const m = reqMetaOf(tabId).get(String(p.requestId));
      emit(tabId, { type: 'debugger-event', event: { kind: 'network-set-cookie', requestId: String(p.requestId), url: m?.url ?? '', resourceType: m?.type ?? '', documentURL: m?.documentURL ?? '', status: Number(p.statusCode) || 0, cookies } });
    }
  } else if (method === 'Network.webSocketCreated') {
    // 2026-12-06 用户：请求列表也要能看套接字（WebSocket）。建连接的那一刻记一条，调用栈是页面里 new WebSocket 的那一行
    const p = params as any;
    if (p?.requestId && typeof p.url === 'string') {
      reqMetaOf(tabId).set(String(p.requestId), { url: String(p.url), type: 'WebSocket', documentURL: '' });
      emit(tabId, { type: 'debugger-event', event: { kind: 'network-request', request: { requestId: String(p.requestId), method: 'GET', url: String(p.url), type: 'WebSocket', time: Date.now(), frames: framesOf(p.initiator?.stack), initiatorType: String(p.initiator?.type || '') } } });
    }
  } else if (method === 'Network.webSocketWillSendHandshakeRequest') {
    // 握手的请求头（复制成 Python 用）。Cookie 那一行不要：里面有 HttpOnly 的值，复制时再向浏览器要
    const p = params as any;
    const headers = Object.entries((p?.request?.headers ?? {}) as Record<string, unknown>).filter(([k]) => k && k.toLowerCase() !== 'cookie').slice(0, 80).map(([name, value]) => ({ name, value: String(value).slice(0, 8192) }));
    if (p?.requestId && headers.length) emit(tabId, { type: 'debugger-event', event: { kind: 'network-request-extra', requestId: String(p.requestId), cookies: [], headers } });
  } else if (method === 'Network.webSocketHandshakeResponseReceived') {
    const p = params as any;
    if (p?.requestId) emit(tabId, { type: 'debugger-event', event: { kind: 'network-response', requestId: String(p.requestId), status: Number(p.response?.status) || 0, mimeType: '' } });
  } else if (method === 'Network.requestWillBeSentExtraInfo') {
    // 2026-12-04 用户：「我只要加密的请求头、Cookie……」。请求实际带上的 Cookie；HttpOnly 的不带（服务器下发、页面脚本读写不到）
    const p = params as any;
    const list = Array.isArray(p?.associatedCookies) ? p.associatedCookies : [];
    const cookies = list
      .filter((c: any) => c && c.cookie && !(Array.isArray(c.blockedReasons) && c.blockedReasons.length) && !c.cookie.httpOnly)
      .slice(0, 60)
      .map((c: any) => ({ name: String(c.cookie.name), value: String(c.cookie.value ?? '').slice(0, 4096) }));
    // 2026-12-06：HttpOnly 的只给名字（值不要）：请求详情里写「另外带了这几个 HttpOnly 的 Cookie，是服务器发的」（加速乐的 __jsluid_s 这种）
    const httpOnly = list.filter((c: any) => c && c.cookie && c.cookie.httpOnly && !(Array.isArray(c.blockedReasons) && c.blockedReasons.length)).slice(0, 60).map((c: any) => String(c.cookie.name));
    // 2026-12-10（右键复制成 Python）：HttpOnly 的在这次 Cookie 那一行里排第几（associatedCookies 的先后同那一行），复制时按浏览器的先后排；值照旧不要
    const httpOnlyAt = list.filter((c: any) => c && c.cookie && !(Array.isArray(c.blockedReasons) && c.blockedReasons.length))
      .map((c: any, i: number) => (c.cookie.httpOnly ? i : -1)).filter((i: number) => i >= 0).slice(0, 60);
    // 2026-12-10 用户（右键复制成 Python / fetch 请求）：浏览器实际发出的请求头。Cookie 那一行不交（HttpOnly 的值不留），HTTP/2 的 :authority 这些不要
    const sent = Object.entries((p?.headers ?? {}) as Record<string, unknown>).filter(([k]) => k && !k.startsWith(':') && k.toLowerCase() !== 'cookie').slice(0, 80)
      .map(([name, value]) => ({ name, value: String(value).slice(0, 8192) }));
    if (p?.requestId && (cookies.length || httpOnly.length || sent.length)) emit(tabId, { type: 'debugger-event', event: { kind: 'network-request-extra', requestId: String(p.requestId), cookies, ...(httpOnly.length ? { httpOnly, httpOnlyAt } : {}), ...(sent.length ? { headers: sent } : {}) } });
    if (p?.requestId && !sid) rounds.requestExtra(tabId, p, reqMetaOf(tabId).get(String(p.requestId))?.type);
  } else if (method === 'Network.requestWillBeSent') {
    const p = params as any;
    // 每个请求的地址、类型、所在文档：Set-Cookie 到的时候要知道是哪个返回设的（重定向时同一个 requestId 换地址，先到的 Set-Cookie 属于前一个地址）
    if (p?.requestId && p.request) reqMetaOf(tabId).set(String(p.requestId), { url: String(p.request.url || ''), type: String(p.type || ''), documentURL: String(p.documentURL || '') });
    if (!sid) rounds.request(tabId, p);
    const req = networkRequestOf(p);
    // 2026-12-18：这之前页面停着多久（见 heldSpans）。从收到这个事件的时间往回数：这个请求发出以前的停顿，暂停、继续的事件都先到了
    const now = Date.now(), spans = heldSpans.get(k) ?? [];
    const held = req ? heldBefore(spans, now) : 0;
    if (req && held > 0) req.held = held;
    // 停顿段本身也带上（相对发出时刻）：认时间那一步按候选的读钟时刻算整段，或者看出多出来的时间是不是停顿
    const stops = req && spans.length ? stopsBefore(spans, now) : [];
    if (req && stops.length) req.stops = stops;
    if (req) Object.assign(req, infoOf(child));
    if (req) emit(tabId, { type: 'debugger-event', event: { kind: 'network-request', request: req } });
  } else if (method === 'Debugger.scriptParsed') {
    // 记录加密调用自己加的那句 debugger：记下编号，不当成页面的脚本
    if ((params as any)?.url === FIRST_STATEMENT_URL) {
      const ids = firstStmtScripts.get(k) ?? new Set<string>();
      ids.add(String((params as any).scriptId));
      if (ids.size > 64) ids.delete(ids.values().next().value as string);
      firstStmtScripts.set(k, ids);
      return;
    }
    // 记录加密调用读值、问页面执行完没有时交给 Runtime.callFunctionOn 的函数（每调一次 V8 编译出一段，见 call-recorder.ts 的 READ_URL、OVER_URL）：不是页面的脚本
    if ((params as any)?.url === READ_URL || (params as any)?.url === OVER_URL) return;
    // 断点的条件（每判断一次编译一段）：也不是。记录加密调用的断点按它数判断了几次
    if (isConditionScript(params as any)) { const n = Number((params as any).length); if (!sources.get(k)?.condition(n) && !isUserCondition(tabId, n)) hooks.onCondition?.(tabId, sid, n); return; }
    if (child && !child.full) { noteMeta(metasOf(tabId, sid), params, enabling.has(k)); guardMutedStorm(tabId, sid, (params as any)?.hash); } else handleScriptParsed(tabId, sid, params as any);
  } else if (method === 'Runtime.executionContextCreated') {
    // 新文档的默认上下文（扩展的隔离世界 isDefault 为 false，不算）
    const ctx = (params as any)?.context;
    if (ctx?.auxData?.isDefault === true) {
      resetAwaitingDocument.delete(k);
      if (!sid && ctx.uniqueId) docContexts.set(tabId, (docContexts.get(tabId) ?? new Set()).add(String(ctx.uniqueId)));
    }
    if (!sid) emit(tabId, {
      type: 'debugger-event',
      event: { kind: 'context-created', context: (params as any)?.context },
    });
  } else if (method === 'Runtime.executionContextDestroyed') {
    if (!sid) docContexts.get(tabId)?.delete(String((params as any)?.executionContextUniqueId ?? ''));
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  
  log(tabId, 'warn', `调试器已断开: ${reason}`);
  sessionOver(tabId, reason, reason);
});

/** 一个标签页的调试连接没了（Chrome 断开的、自己断开的）：这次连接里的状态都作废。error：告诉面板为什么断的（自己断开的不用） */
function sessionOver(tabId: number, reason: string, error?: string): void {
  hooks.onReset?.(tabId, 'debugger detached: ' + reason);
  attachedTabs.delete(tabId);
  rounds.forget(tabId);
  resetFeeds(tabId);
  clearDebuggerSkipState(tabId, false);
  rejectPending(tabId, '调试器已断开: ' + reason);
  tabStatus.set(tabId, 'disconnected');
  emit(tabId, { type: 'debugger-event', event: { kind: 'status-changed', status: 'disconnected', ...(error ? { error } : {}) } });
}

// ── 公开 API ──

const chromeAttach = (tabId: number): Promise<void> => new Promise((resolve, reject) => {
  chrome.debugger.attach({ tabId }, '1.3', () => { const e = chrome.runtime.lastError; if (e) reject(new Error(e.message)); else resolve(); });
});
const chromeDetach = (tabId: number): Promise<void> => new Promise((resolve, reject) => {
  chrome.debugger.detach({ tabId }, () => { const e = chrome.runtime.lastError; if (e) reject(new Error(e.message)); else resolve(); });
});

/** 正在断开的、上一个后台留下的调试连接（见 dropStray） */
const straying = new Set<number>();
/**
 * 没连着，却收到了这个标签页的调试事件：上一个后台没了（崩溃、被浏览器关掉），它的调试连接还留着，断点也还在，页面停下来没人放行。断开它。
 * 面板开着的，自己会再连上（panelPortLost）
 */
function dropStray(tabId: number): void {
  if (attaching.has(tabId) || straying.has(tabId)) return;
  straying.add(tabId);
  void chromeDetach(tabId).catch(() => undefined).finally(() => straying.delete(tabId));
}

/** 正在连接中的标签页：面板等不到答复会再发一次连接请求，不能对同一个标签页同时连两次（第二次会报「已有调试器连着」） */
const attaching = new Map<number, Promise<void>>();

/** again：面板以前连上过，手上有那时的脚本、请求、记录 */
export function attach(tabId: number, again = false): Promise<void> {
  if (attaching.has(tabId)) {
    emit(tabId, { type: 'debugger-event', event: { kind: 'status-changed', status: 'connecting' } });
    return Promise.resolve();
  }
  if (attachedTabs.has(tabId)) {
    log(tabId, 'info', '已连接');
    // 面板那边可能还显示着「连接中」（它重发了请求）：把实际状态再告诉它一次
    emit(tabId, { type: 'debugger-event', event: { kind: 'status-changed', status: 'connected' } });
    return Promise.resolve();
  }
  const p = open(tabId, again).finally(() => attaching.delete(tabId));
  attaching.set(tabId, p);
  return p;
}

async function open(tabId: number, again: boolean): Promise<void> {
  tabStatus.set(tabId, 'connecting');
  emit(tabId, { type: 'debugger-event', event: { kind: 'status-changed', status: 'connecting' } });
  const before = docContexts.get(tabId);

  try {
    try { await chromeAttach(tabId); } catch (e: any) {
      // 「Another debugger is already attached」只在这个扩展自己已经连着时报（DevTools、别的扩展连着不算）：上一个后台没了，它的调试连接还占着。
      // 2027-01-01 实测：原来点多少次「连接」都是这个错，只有重新加载插件才连得上。断开那一个，重新连
      if (!/already attached/i.test(String(e?.message))) throw e;
      await chromeDetach(tabId).catch(() => undefined);
      await chromeAttach(tabId);
    }

    attachedTabs.add(tabId);
    resetAwaitingDocument.delete(tk(tabId, ''));

    // 先看是不是断开以前的那个网页（见 docContexts），再收脚本：换了的，上一个网页的先作废。后台重启过、不知道以前是哪个网页的，面板手上有东西也作废
    docContexts.set(tabId, new Set());
    await sendCommand(tabId, 'Runtime.enable', {});
    const same = [...(docContexts.get(tabId) ?? [])].some((x) => before?.has(x));
    if (before?.size ? !same : again) hooks.onReset?.(tabId, 'page changed while detached');
    await enableDebugger(tabId);
    // 2026-12-01 jianyu360：obfuscator.io 的 debugProtection 在页面启动时递归生成几千段 Function("debugger")。
    // V8 只有在所有调试会话都把匿名脚本列入忽略列表时才跳过这些 debugger（几乎不花时间）；本会话先列入，
    // DevTools 那边由用户在设置 → 忽略列表里勾选「来自 eval 或控制台的匿名脚本」（插件提示）。旧版 Chrome 不支持时忽略
    await sendCommand(tabId, 'Debugger.setBlackboxPatterns', { patterns: [], skipAnonymous: true }).catch(() => undefined);
    // 2026-12-02 路线第 1 项：请求发出时的调用栈（Network.requestWillBeSent 的 initiator.stack），异步调用栈一起带上（Promise、setTimeout 之前的那一段）
    await sendCommand(tabId, 'Debugger.setAsyncCallStackDepth', { maxDepth: 16 }).catch(() => undefined);
    // 2026-12-02 路线第 2 项（字段溯源）：请求正文也要（sign 常在 JSON 正文里），每个最多 64 KB，转给面板时再截到 32 KB
    await sendCommand(tabId, 'Network.enable', { maxPostDataSize: 65536 }).catch(() => undefined);
    // 2026-12-04：worker、跨站 iframe 里的 debugger 也要跳过——自动连上子目标，各自打开 Debugger（见 handleAttachedChild）
    await sendCommand(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => undefined);

    tabStatus.set(tabId, 'connected');
    emit(tabId, { type: 'debugger-event', event: { kind: 'status-changed', status: 'connected' } });
    log(tabId, 'info', '已连接');
  } catch (err: any) {
    // 连到一半没成的断干净：不然下一次「连接」只回「已连接」，脚本一个也收不到
    if (attachedTabs.has(tabId)) { await chromeDetach(tabId).catch(() => undefined); if (attachedTabs.has(tabId)) sessionOver(tabId, '没有连成'); }
    if (before) docContexts.set(tabId, before);
    tabStatus.set(tabId, 'error');
    const message = err.message || '连接失败';
    emit(tabId, {
      type: 'debugger-event',
      event: { kind: 'status-changed', status: 'error', error: message },
    });
    log(tabId, 'error', message);
    throw err;
  }
}

/** 断开。正在连的，等它连完再断 */
export async function detach(tabId: number): Promise<void> {
  await attaching.get(tabId)?.catch(() => undefined);
  if (!attachedTabs.has(tabId)) return;
  // 2027-01-02：正停在面板里下的断点上时点「断开」，DevTools 自己的那个连接还停着，网页就一直不动，面板上又没有「恢复」可点。先放开断点、放行。
  // 停在用户在「源代码」里下的断点上的不管：那是 DevTools 的
  const at = shownPause.get(tabId);
  if (at?.own && stillPaused(tabId, at.sid, at.stop)) {
    await Promise.all([...(userBps.get(tabId)?.keys() ?? [])].map((id) => removeUserBreakpoint(tabId, id).catch(() => undefined)));
    await sendCommand(tabId, 'Debugger.resume', {}, SEND_TIMEOUT_MS, at.sid).catch(() => undefined);
  }
  // 报错也算断开了：Chrome 那边本来就没连着（标签页关了）
  try { await chromeDetach(tabId); } catch (err: any) { log(tabId, 'warn', '断开时 Chrome 报错：' + String(err?.message ?? err)); }
  if (!attachedTabs.has(tabId)) return;
  sessionOver(tabId, '主动断开');
  log(tabId, 'info', '已断开');
}

export function getStatus(tabId: number): DebuggerConnectionStatus {
  return tabStatus.get(tabId) || 'disconnected';
}

export function isAttached(tabId: number): boolean {
  return attachedTabs.has(tabId);
}

export async function sendCommand(
  tabId: number,
  method: string,
  params?: Record<string, any>,
  timeoutMs: number = SEND_TIMEOUT_MS,
  /** 哪个会话；不给就看参数里的编号是哪个子目标的，都没有的是主页面 */
  session?: string,
  /** 只读求值执行不到页面的函数（读浏览器自带的值），不用和下断点互相等（见 call-gate.ts） */
  light = false,
): Promise<any> {
  if (attachedTabs.has(tabId) && session === undefined && method === 'Runtime.releaseObjectGroup') {
    // 释放对象组：用过它的子目标都要送
    const g = tk(tabId, String(params?.objectGroup ?? '')), sids = groupSids.get(g);
    groupSids.delete(g);
    for (const s of sids ?? []) if (childOf(tabId, s)) void sendCommand(tabId, method, params, timeoutMs, s).catch(() => undefined);
  }
  let placed: (() => void) | null = null, pass: (() => void) | null = null;
  const answer = new Promise<any>((resolve, reject) => {
    if (!attachedTabs.has(tabId)) {
      reject(new Error('调试器未连接'));
      return;
    }
    const plain = untag(params), named = plain.n === undefined ? null : sidOf(tabId, tagOf(plain.n));
    const held = session === undefined && plain.n === undefined && method.startsWith('Network.') && typeof params?.requestId === 'string' ? reqOwner.get(tabId)?.get(params.requestId) : undefined;
    if ((plain.n !== undefined && named === null) || (held && !childOf(tabId, held))) { reject(new Error('这个 Worker 或 iframe 已经没了')); return; }
    const sessionId = session ?? named ?? held ?? '', child = childOf(tabId, sessionId);
    if (session !== undefined && named !== null && named !== session) { reject(new Error('编号不是这个会话的')); return; }
    if (child && typeof params?.objectGroup === 'string' && method !== 'Runtime.releaseObjectGroup') { const g = tk(tabId, params.objectGroup), s = groupSids.get(g) ?? new Set(); s.add(sessionId); groupSids.set(g, s); }
    if (method === 'Debugger.pause') startPauses.add(tk(tabId, sessionId));

    const owner = pendingCommands.get(tabId) ?? new Set<PendingCommand>();
    pendingCommands.set(tabId, owner);
    const entry: PendingCommand = {
      method,
      reject,
      timer: setTimeout(() => {
        owner.delete(entry);
        reject(new Error('CDP command timed out: ' + method + ' (' + timeoutMs + 'ms)'));
      }, timeoutMs),
    };
    owner.add(entry);
    pass = gate.pass(tk(tabId, sessionId), method, plain.params, light, () => {
      // 排着队的时候已经不等了（超时、断开）
      if (!owner.has(entry)) return;
      placed = placing.sent(tk(tabId, sessionId), method, plain.params);
      try {
        chrome.debugger.sendCommand((sessionId ? { tabId, sessionId } : { tabId }) as any, method, plain.params, (result) => {
          // 先读取 lastError：即使回复已被忽略，也不留下未检查的 runtime.lastError
          const lastError = chrome.runtime.lastError;
          clearTimeout(entry.timer);
          // 已超时或已因断开被拒绝：迟到的回复直接忽略
          if (!owner.delete(entry)) return;
          if (lastError) {
            reject(new Error(lastError.message));
          } else {
            child?.tagger.result(method, result);
            noteInstr(tk(tabId, sessionId), method, params, result);
            resolve(result);
          }
        });
      } catch (e) { clearTimeout(entry.timer); owner.delete(entry); reject(e as Error); }
    });
  });
  const done = (): void => { placed?.(); pass?.(); };
  if (placed || pass) answer.then(done, done);
  return answer;
}

/** 记下一个会话上本插件设了、撤了哪些插桩断点（插桩暂停交不交给记录器，见 Debugger.paused） */
function noteInstr(k: string, method: string, params: Record<string, any> | undefined, result: any): void {
  if (method === 'Debugger.setInstrumentationBreakpoint' && result?.breakpointId) {
    const set = ownInstr.get(k) ?? new Set<string>();
    set.add(String(result.breakpointId));
    ownInstr.set(k, set);
  } else if (method === 'Debugger.removeBreakpoint') ownInstr.get(k)?.delete(String(params?.breakpointId ?? ''));
}

/**
 * 2026-12-04 路线第 6 项：插件自己的暂停（虚拟机记录）读完后继续运行或单步越过。面板没收到那次暂停，
 * 随之而来的 resumed 事件也不转给面板（与跳过 debugger 语句相同）。
 * stop：要放行的是哪一次（暂停参数里的 obStop）。已经不在了的不发，报错（见 stopNow）；要在 swallowResumed 加一之前看
 */
export async function sendQuiet(tabId: number, method: 'Debugger.resume' | 'Debugger.stepOver' | 'Debugger.stepOut', stop?: number): Promise<void> {
  const sid = sidOfStop(tabId, stop), k = tk(tabId, sid);
  if (!stillPaused(tabId, sid, stop)) throw new Error('要放行的那一次暂停已经结束了');
  // 发出去了：同一次暂停不再发第二回
  stopNow.set(k, 0);
  swallowResumed.set(k, (swallowResumed.get(k) ?? 0) + 1);
  try {
    await sendCommand(tabId, method, {}, SEND_TIMEOUT_MS, sid);
  } catch (err) {
    swallowResumed.set(k, Math.max(0, (swallowResumed.get(k) ?? 1) - 1));
    throw err;
  }
}

/**
 * 2026-12-04 用户：「右键行号可以选择放开断点和下断点」。断点下在本插件的调试会话里（DevTools「源代码」的断点列表里看不到），
 * 命中时和用户在 Sources 下的断点一样暂停、交给手动断点流程。有地址的按地址下（页面刷新后 V8 在新脚本里重新放上），
 * 没有地址的（eval、new Function 生成的）按内容哈希下（每次新生成的同样内容的脚本也会放上），没有哈希才按脚本编号。返回 V8 实际放下的位置（可能移到同一行或后面最近的可暂停处）
 */
export async function setUserBreakpoint(tabId: number, at: { url?: string; scriptHash?: string; scriptId?: string; lineNumber: number; columnNumber: number; condition?: string }): Promise<{ breakpointId: string; location?: { scriptId: string; lineNumber: number; columnNumber: number } }> {
  if (floodOff.has(tabId)) throw new Error(FLOOD_OFF_WHY);
  const pos = { lineNumber: Math.max(0, Math.floor(at.lineNumber)), columnNumber: Math.max(0, Math.floor(at.columnNumber)), ...(at.condition ? { condition: asCondition(at.condition) } : {}) };
  if (at.url || at.scriptHash) {
    const params = { ...(at.url ? { url: at.url } : { scriptHash: at.scriptHash }), ...pos };
    const r = await sendCommand(tabId, 'Debugger.setBreakpointByUrl', params, SEND_TIMEOUT_MS, '');
    const breakpointId = String(r?.breakpointId ?? ''), bp: UserBp = { params, ids: new Map() }, all = userBps.get(tabId) ?? new Map<string, UserBp>();
    all.set(breakpointId, bp);
    userBps.set(tabId, all);
    // 同一个地址的脚本也可能在 Worker、跨站 iframe 里：现在有的都下，以后连上的在放行之前下（handleAttachedChild）
    noteUserBp(tabId, breakpointId);
    const more = await Promise.all([...(childSessions.get(tabId)?.values() ?? [])].filter((c) => c.full).map((c) => placeUserBp(tabId, bp, c.sid)));
    return { breakpointId, location: [r?.locations, ...more].find((x) => Array.isArray(x) && x.length)?.[0] };
  }
  if (!at.scriptId) throw new Error('没有脚本地址或编号');
  const { condition, ...where } = pos as typeof pos & { condition?: string };
  const r = await sendCommand(tabId, 'Debugger.setBreakpoint', { location: { scriptId: at.scriptId, ...where }, ...(condition ? { condition } : {}) });
  noteUserBp(tabId, String(r?.breakpointId ?? ''));
  return { breakpointId: String(r?.breakpointId ?? ''), location: r?.actualLocation };
}

/** 用户在面板里下的断点（按地址、内容哈希的）：面板拿着主页面那个会话给的编号，子目标里各有各的 */
interface UserBp { params: Record<string, unknown>; ids: Map<string, string> }
const userBps = new Map<number, Map<string, UserBp>>();
/**
 * 现在是用户的断点的编号（面板拿着的那个），连按脚本编号下的。V8 的编号是按行、列、地址拼的：记录加密调用在同一处下过、撤掉了的，编号和用户后来下的一样。
 * 2027-01-01 实测：记录器一直记得自己撤掉过的编号，停在上面就直接放行（call-recorder.ts 的 retired），停掉记录以后在同一处下的断点永远停不住，重开 DevTools 也没用，
 * 重新加载插件才好。停下时把用户的标出来（params.obUser），记录器不放行
 */
const userBpIds = new Map<number, Set<string>>();
/** 是用户断点的条件（翻出来的代码上的）：判断多少次都是用户要的，不算到记录加密调用的断点头上（它按条件的长度认自己的，判断得太频繁就撤，见 condition-checks.ts） */
const isUserCondition = (tabId: number, length: number): boolean => [...(userBps.get(tabId)?.values() ?? [])].some((b) => String(b.params.condition ?? '').length === length);
function noteUserBp(tabId: number, id: string): void { if (id) userBpIds.set(tabId, (userBpIds.get(tabId) ?? new Set<string>()).add(id)); }
async function placeUserBp(tabId: number, bp: UserBp, sid: string): Promise<any[] | undefined> {
  try {
    const r = await sendCommand(tabId, 'Debugger.setBreakpointByUrl', bp.params, SEND_TIMEOUT_MS, sid);
    if (r?.breakpointId) bp.ids.set(sid, String(r.breakpointId));
    return r?.locations;
  } catch { return undefined; }
}
/** 停在了用户的哪个断点上：子目标的编号换成面板拿着的 */
function publicBp(tabId: number, sid: string, id: string): string {
  if (sid) for (const [pub, b] of userBps.get(tabId) ?? []) if (b.ids.get(sid) === id) return pub;
  return id;
}

export async function removeUserBreakpoint(tabId: number, breakpointId: string): Promise<void> {
  const ids = userBps.get(tabId)?.get(breakpointId)?.ids;
  userBps.get(tabId)?.delete(breakpointId);
  userBpIds.get(tabId)?.delete(breakpointId);
  if (ids) await Promise.all([...ids].map(([sid, id]) => sendCommand(tabId, 'Debugger.removeBreakpoint', { breakpointId: id }, SEND_TIMEOUT_MS, sid).catch(() => undefined)));
  await sendCommand(tabId, 'Debugger.removeBreakpoint', { breakpointId });
}

/** 继续运行：只放行面板上正看着的那一处 */
export async function resume(tabId: number): Promise<void> {
  try {
    await sendCommand(tabId, 'Debugger.resume', {}, SEND_TIMEOUT_MS, shownSid(tabId));
    log(tabId, 'info', '已恢复执行');
  } catch (err: any) {
    log(tabId, 'error', `恢复失败: ${err.message}`);
    throw err;
  }
}

export async function getScriptSource(tabId: number, scriptId: string): Promise<string> {
  try {
    const result = await sendCommand(tabId, 'Debugger.getScriptSource', { scriptId });
    return result.scriptSource || '';
  } catch (err: any) {
    log(tabId, 'error', `获取脚本源码失败: ${err.message}`);
    return '';
  }
}

export function addEventListener(listener: (tabId: number, msg: DebuggerPanelMessage) => void): void {
  eventListeners.add(listener);
}

export function removeEventListener(listener: (tabId: number, msg: DebuggerPanelMessage) => void): void {
  eventListeners.delete(listener);
}

// ── 内部工具 ──

/** 转给面板的请求正文最多这么多个字符 */
const POST_DATA_MAX = 32768;

/** 2026-12-17 用户（有瑞数的都要有「导出这一轮」）：挑战页、瑞数页面的 HTML、返回头、脚本、请求名，按每一次文档加载抓（见 round-capture.ts） */
const rounds = createRoundCapture({
  send: (tabId, method, params, timeoutMs) => sendCommand(tabId, method, params, timeoutMs),
  emit: (tabId, event) => emit(tabId, { type: 'debugger-event', event }),
  attached: (tabId) => attachedTabs.has(tabId),
  postBody: (request) => postBodyOf(request),
  bodyText: (result) => bodyText(result),
});
/** 2026-12-06 同花顺：报过 Network.requestServedFromCache 的请求（tabId|requestId），返回到了就删 */
const servedFromCache = new Set<string>();
/** Network.getResponseBody 的结果转成文字 */
const bodyText = (r: any): string => {
  const s = String(r?.body ?? '');
  return r?.base64Encoded ? new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0))) : s;
};
/** 每个标签页最近的请求：地址、类型、所在文档（Set-Cookie 到的时候查是哪个返回设的）。最多留 3000 个 */
const reqMeta = new Map<number, Map<string, { url: string; type: string; documentURL: string }>>();
function reqMetaOf(tabId: number): Map<string, { url: string; type: string; documentURL: string }> {
  let m = reqMeta.get(tabId);
  if (!m) { m = new Map(); reqMeta.set(tabId, m); }
  if (m.size > 3000) for (const k of [...m.keys()].slice(0, 1000)) m.delete(k);
  return m;
}
/**
 * 返回头里的 Set-Cookie：每个 Cookie 的名字（区分大小写）和有没有 HttpOnly。值不要。
 * 原始返回头里同名的头只有一个键（大小写不定），多个 Set-Cookie 用换行连在一起
 */
/** 2026-12-06 华能电商（瑞数）：服务器发的种子 Cookie 有效期 10 年，要写出来；只要过期时间（Max-Age 或 Expires），值照旧不要 */
function setCookieNamesOf(headers: unknown): { name: string; httpOnly: boolean; expires?: number }[] {
  if (!headers || typeof headers !== 'object') return [];
  const now = Date.now();
  const out: { name: string; httpOnly: boolean; expires?: number }[] = [];
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() !== 'set-cookie') continue;
    for (const line of String(v).split('\n')) {
      const eq = line.indexOf('=');
      const name = (eq > 0 ? line.slice(0, eq) : '').trim();
      if (!name || out.length >= 60) continue;
      const expires = setCookieExpiry(line, now);
      out.push({ name, httpOnly: /;\s*httponly\s*(?:;|$)/i.test(line), ...(expires !== null ? { expires } : {}) });
    }
  }
  return out;
}
/** 发出请求时的调用栈（含异步之前的部分，最多 40 帧） */
function framesOf(stack: any): RequestFrame[] {
  const frames: RequestFrame[] = [];
  let st = stack;
  let asyncDesc = '';
  while (st && frames.length < 40) {
    for (const f of st.callFrames || []) {
      if (frames.length >= 40) break;
      frames.push({ functionName: String(f.functionName || ''), scriptId: String(f.scriptId), url: String(f.url || ''), lineNumber: f.lineNumber, columnNumber: f.columnNumber, ...(asyncDesc ? { async: asyncDesc } : {}) });
      asyncDesc = '';
    }
    asyncDesc = st.parent ? String(st.parent.description || '异步') : '';
    st = st.parent;
  }
  return frames;
}
/**
 * 转给面板的请求：方法、地址、类型、发起方（页面脚本、HTML 解析……）、发出时的调用栈、请求头与正文（最多 32 KB）。
 * 2026-12-06 用户：「如果我要的请求不是XHR呢，所以在设置里全部、Fetch/XHR、文档、字体、套接字、Wasm，这些，默认勾选的是Fetch/XHR」。
 * 原来只转页面脚本发出的（XHR、fetch、sendBeacon、脚本插入的 <script>（JSONP）、打点图片、EventSource）；现在什么类型都转，面板按设置筛选。
 * data:、blob:、扩展自己的地址不是网络请求，不转
 */
function networkRequestOf(p: any): NetworkRequestInfo | null {
  if (!p || !p.request) return null;
  const url = String(p.request.url || '');
  if (/^(data|blob|chrome-extension|about|chrome):/i.test(url)) return null;
  const frames = framesOf(p.initiator && p.initiator.stack);
  // 2026-12-02 路线第 2 项：请求头（页面脚本设的，Cookie 不在这里）与正文，给「请求」页拆字段、查是哪里写的
  const headers = p.request.headers && typeof p.request.headers === 'object' ? Object.entries(p.request.headers as Record<string, unknown>).map(([name, value]) => ({ name, value: String(value) })) : [];
  const body = postBodyOf(p.request);
  return {
    requestId: String(p.requestId), method: String(p.request.method || ''), url, type: String(p.type || 'Other'), time: typeof p.wallTime === 'number' ? Math.round(p.wallTime * 1000) : Date.now(), frames, headers,
    initiatorType: String(p.initiator?.type || ''), ...(p.documentURL ? { documentURL: String(p.documentURL) } : {}), ...(p.loaderId ? { loaderId: String(p.loaderId) } : {}),
    // 2026-12-06 spa14：服务器重定向之后浏览器跟着发的这一次（同一个 requestId，带着前一次的返回头）：发起方是 other，没有调用栈
    ...(p.redirectResponse ? { redirectFrom: { url: String(p.redirectResponse.url || ''), status: Number(p.redirectResponse.status) || 0 } } : {}),
    ...(body !== null ? { postData: body.slice(0, POST_DATA_MAX), ...(body.length > POST_DATA_MAX ? { postDataTruncated: true } : {}) } : p.request.hasPostData ? { postDataTruncated: true } : {}),
  };
}

/**
 * 请求正文。2026-12-05 ccprec：正文是二进制密文（application/x-honsan-crypto-v3）。postData 是 Chrome 转好的字符串：
 * UTF-8 读得通的按 UTF-8，读不通的按 Latin-1（每个字节一个字符）——实测与 postDataEntries 的字节一一相同。
 * 有 postDataEntries（字节的 Base64）时按字节自己转：读不通 UTF-8 的写成每个字节一个字符，保证面板拿到的二进制一个字节不差
 */
function postBodyOf(req: any): string | null {
  const entries = Array.isArray(req.postDataEntries) ? req.postDataEntries : null;
  // 太大的（上传文件之类）不转：面板只看前 32 KB，用 postData
  if (entries && entries.length > 0 && entries.every((e: any) => typeof e?.bytes === 'string') && entries.reduce((n: number, e: any) => n + e.bytes.length, 0) <= 4_000_000) {
    try {
      let bin = '';
      for (const e of entries) bin += atob(e.bytes);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return bin; }
    } catch { /* 不是 Base64：用 postData */ }
  }
  return typeof req.postData === 'string' ? req.postData : null;
}

function emit(tabId: number, msg: DebuggerPanelMessage): void {
  for (const listener of eventListeners) {
    listener(tabId, msg);
  }
}

function log(tabId: number, level: 'info' | 'warn' | 'error', message: string): void {
  emit(tabId, { type: 'debugger-event', event: { kind: 'log', level, message } });
}

/** 断开了：攒着的消息先交出去 */
function resetFeeds(tabId: number): void { for (const [k, f] of socketFeeds) if (k.startsWith(tabId + '|')) f.reset(); }

function handlePaused(tabId: number, params: any): void {
  const callFrames = params.callFrames || [];
  const reason = params.reason || 'unknown';
  
  const info: DebuggerPausedInfo = {
    reason,
    callFrames: callFrames.map((cf: any) => ({
      callFrameId: cf.callFrameId,
      functionName: cf.functionName || '(anonymous)',
      location: {
        scriptId: cf.location?.scriptId || '',
        lineNumber: cf.location?.lineNumber || 0,
        columnNumber: cf.location?.columnNumber || 0,
      },
      url: cf.url || '',
    })),
    // 2026-12-04：面板据此知道这次停在哪些插件断点上（放开正停着的断点时接着继续执行）
    hitBreakpoints: Array.isArray(params.hitBreakpoints) ? params.hitBreakpoints.map((x: unknown) => publicBp(tabId, String(params.obSid ?? ''), String(x))) : [],
    ...infoOf(childOf(tabId, String(params.obSid ?? ''))),
  };

  log(tabId, 'info', `已暂停 (${reason})`);
  emit(tabId, { type: 'debugger-event', event: { kind: 'paused', info } });
}

function metasOf(tabId: number, sid: string): Map<string, ScriptMetaInfo> {
  let m = sid ? childMeta.get(tk(tabId, sid)) : scriptMeta.get(tabId);
  if (!m) { m = new Map(); if (sid) childMeta.set(tk(tabId, sid), m); else scriptMeta.set(tabId, m); }
  return m;
}
function handleScriptParsed(tabId: number, sid: string, params: any): void {
  noteFlood(tabId, sid, params);
  noteMeta(metasOf(tabId, sid), params, enabling.has(tk(tabId, sid)));
  guardMutedStorm(tabId, sid, params.hash);
  const info: ScriptParsedInfo = {
    scriptId: params.scriptId,
    url: params.url || '',
    startLine: params.startLine || 0,
    startColumn: params.startColumn || 0,
    endLine: params.endLine || 0,
    endColumn: params.endColumn || 0,
    sourceMapURL: params.sourceMapURL,
    ...(typeof params.length === 'number' ? { length: params.length } : {}),
    // 2026-12-02 不下断点也能解码：脚本所在的执行上下文（没有暂停时在这里只读求值），原来没有转过来
    ...(typeof params.executionContextId === 'number' ? { executionContextId: params.executionContextId } : {}),
    ...(params.hash ? { hash: String(params.hash) } : {}),
    ...(params.scriptLanguage ? { scriptLanguage: String(params.scriptLanguage) } : {}),
    ...infoOf(childOf(tabId, sid)),
  };

  emit(tabId, { type: 'debugger-event', event: { kind: 'script-parsed', info } });
}
