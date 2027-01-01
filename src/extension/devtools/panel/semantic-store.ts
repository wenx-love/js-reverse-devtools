/**
 * 断点快照、跨加载比较、观测到的字段：给变量命名用的证据
 */
import { paneCodeText, paneStart } from '../code-reading.js';
import { firstAtLeast } from '../find-text.js';
import { lineForOffset } from '../line-map.js';
import { lineStartOffsets } from '../../../core/generator.js';
import { observedConstantFields, type FieldObservation, type ObservedField } from '../../../core/observed-fields.js';
import type { LoadStability } from '../../../core/restored-view.js';
import type { GlobalValueKind } from '../../../core/page-globals.js';
import { planSemanticNames, type ResolvedPauseValue, type WireField, type NameEvidence, type StructuralItem } from '../../../core/semantic-names.js';
import type { LoadRec, Script } from './types.js';
import { highlightMarks, rangeIn, rowsOf, textOf } from './chunk-marks.js';
import { codeRecovered, inspectedTabId, observedBox, skipDebuggerBox } from './dom.js';
import { randomId } from './text.js';
import { session } from './session.js';
import { getCacheKey } from './script-store.js';

/** 第 3 项：每个脚本（按 URL）断点时为 eval 字符串里的调用查到的值 */
export const evalEvidenceByUrl = new Map<string, any[]>();
export const MAX_SNAPS = 30;
export const MAX_WIRE = 200;
export const pauseSnaps: { url: string; id: number; values: ResolvedPauseValue[] }[] = [];
export const wireRequests: { label: string; fields: WireField[] }[] = [];
export const nameEvidenceByUrl = new Map<string, Map<string, NameEvidence>>();
/** 按代码结构推测的名字（断点所在函数里的 { K: v } 与 X.K = v），按脚本 URL、声明位置记下 */
export const structuralByUrl = new Map<string, Map<number, StructuralItem>>();
/**
 * 2026-11-30 真实站点实测（x-20261130-02）：这个脚本每次重算 4–7 秒；请求接连到达时，每条新证据都发起一次重算，
 * 新一轮会作废还没提交的上一轮，忙的页面上右栏迟迟不变（用户：「_0x1c0044 之前还原成 requestBody，怎么又没了」）。
 * 改为同一脚本同时只跑一轮：跑的过程中又有新证据，只记下「还要再算」，这一轮照常提交（右栏先更新），结束后再带上全部新证据算一轮。
 */
export const semanticBusy = new Set<Script>();
export const semanticAgain = new Set<Script>();
/**
 * 已读到值的定值（交给还原视图把读取处换成值；被截断的不换）。2026-12-01 起不只加密相关的：还原视图证明整个页面期间不变的变量
 * （script._fixedBindings，只赋值一次、在只执行一次的 IIFE 里）都算，例如 qccqcc 的 _0x2e25c3 = false、_0x33c494 = 2，
 * 换成值后 if (!false && 2 != 0) 折成 if (true)
 */
type FixedBinding = { declStart: number; source: 'code' | 'page'; input?: string };
function fixedBindingsOf(script: Script): FixedBinding[] {
  // 旧缓存里可能还是数字列表（只有声明位置）：按来源未知处理，当作来自页面
  return (((script as any)._fixedBindings ?? []) as (FixedBinding | number)[]).map((x) => (typeof x === 'number' ? { declStart: x, source: 'page' as const } : x));
}
export function fixedDeclsOf(script: Script): Set<number> {
  const out = new Set<number>();
  for (const c of ((script as any)._cryptoConstants ?? []) as { declStart: number }[]) out.add(c.declStart);
  for (const d of fixedBindingsOf(script)) out.add(d.declStart);
  return out;
}
/** 来自页面（运行时输入）的定值：要跨页面加载比较 */
export function pageFixedDeclsOf(script: Script): Set<number> {
  const out = new Set<number>();
  const src = new Map(fixedBindingsOf(script).map((b) => [b.declStart, b.source]));
  for (const d of fixedDeclsOf(script)) if (src.get(d) !== 'code') out.add(d);
  return out;
}
/**
 * 2026-12-04 用户（mashangpa 第 8 题）：「Gas 的值是 "headers"，为什么没有解出来？」页面全局变量（脚本里只有读取、没有声明，page-globals.ts）：
 * 断点时读到的值按脚本 URL、名字记下（整个页面期间保留）。同一次加载里两次读到不同的值记为 changed（撤回）；跨加载按「URL|源码长度|g:名字」比较
 */
export const globalValuesByUrl = new Map<string, Map<string, { value: string; kind: GlobalValueKind; truncated: boolean; changed: boolean; from?: 'script' }>>();
export function globalLoadKey(script: Script, name: string): string { return script.url + '|' + script.source.length + '|g:' + name; }
export function fixedGlobalsFor(script: Script): { name: string; value: string; kind: GlobalValueKind; truncated: boolean; changed: boolean; loads: LoadStability; from?: 'script' }[] {
  const m = globalValuesByUrl.get(script.url);
  if (!m || !m.size) return [];
  return [...m].map(([name, g]) => ({ name, value: g.value, kind: g.kind, truncated: g.truncated, changed: g.changed, loads: loadStatus(globalLoadKey(script, name)), ...(g.from ? { from: g.from } : {}) }));
}

// ── 跨页面加载比较定值（2026-12-01 用户：「TimeStamp 要还原算法，不能变成定值；key、iv 这种固定的可以」）──
// qccqcc 实测（scripts/p47-qcc-field-stability.ts）：key、IV、TimesTamp 都来自页面给的 qccppm，同一次加载里都不变，只看一次分不出哪些能写死。
// 来自页面的定值（value-source.ts 判断来源）：每次断点读到，按「脚本 URL|源码长度|声明位置」记下值的加盐哈希（不存值）和读到它的页面加载编号；
// 至少两次不同的加载读到同一个哈希 → stable，右栏才写成字面量；读到过不同的 → differs，不再换、声明后写明。
// 按网站存在 chrome.storage.local，「清理这个网站的缓存」一并清掉
let valueSalt: string | null = null;
export async function loadStoreKey(): Promise<string> { return 'ob_recover_loads_' + (await getCacheKey()).replace('ob_recover_scripts_', ''); }
export async function ensureLoadStore(): Promise<Record<string, LoadRec>> {
  const key = await loadStoreKey();
  if (session.loadStore && session.loadStore.key === key) return session.loadStore.recs;
  const got = await chrome.storage.local.get([key, 'ob_recover_value_salt']);
  valueSalt = typeof got.ob_recover_value_salt === 'string' ? got.ob_recover_value_salt : null;
  if (!valueSalt) { valueSalt = randomId() + randomId() + randomId() + randomId(); await chrome.storage.local.set({ ob_recover_value_salt: valueSalt }); }
  session.loadStore = { key, recs: (got[key] && typeof got[key] === 'object') ? got[key] as Record<string, LoadRec> : {} };
  return session.loadStore.recs;
}
export async function hashValue(v: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(valueSalt + '\u0000' + v));
  return Array.from(new Uint8Array(d)).slice(0, 16).map((x) => x.toString(16).padStart(2, '0')).join('');
}
export function loadKeyOf(script: Script, declStart: number): string { return script.url + '|' + script.source.length + '|' + declStart; }
export function loadStatus(key: string): LoadStability {
  const r = session.loadStore?.recs[key];
  if (!r) return 'unconfirmed';
  if (r.differs) return 'differs';
  return r.loads.length >= 2 ? 'stable' : 'unconfirmed';
}
export function semanticPlanFor(url: string) {
  const m = nameEvidenceByUrl.get(url);
  const st = structuralByUrl.get(url);
  if ((!m || m.size === 0) && (!st || st.size === 0)) return [];
  return planSemanticNames(m ? [...m.values()] : [], st ? [...st.values()] : []);
}
/** 断点处的变量值（manual-panel 已对到原文声明）：留作对照，并与已经发出的请求比一遍；返回新增的证据条数 */
/**
 * 对象字段的累计观测（observed-fields.ts）：按脚本 URL，跨多次暂停；页面刷新或清理缓存时清空。
 * 同一个字段在至少 2 次不同的暂停里读到同一个值（且从没读到别的值）时，右栏把读取换成常量（2026-11-30 用户：baseURL 这种定值自己定义一下）
 */
export const fieldObsByUrl = new Map<string, Map<string, FieldObservation>>();
export const observedKeyByUrl = new Map<string, string>();
export function observedFieldsFor(url: string): ObservedField[] {
  if (!observedFieldsOn()) return [];
  const acc = fieldObsByUrl.get(url);
  return acc ? observedConstantFields(acc) : [];
}
/** 用户关掉过反调试提示：这个面板里不再自动弹出 */
export let antidebugBannerClosed = false;
/** 2026-12-30 用户：停收脚本通知的提示也要能关。这种网页每次刷新都会再停收，关过就不再弹出（日志里照样写） */
export let scriptFloodClosed = false;
export function wireAntidebugClose(): void {
  document.getElementById('antidebug-banner-close')?.addEventListener('click', () => { const b = document.getElementById('antidebug-banner'); if (b) b.hidden = true; antidebugBannerClosed = true; });
  document.getElementById('script-flood-close')?.addEventListener('click', () => { const b = document.getElementById('script-flood'); if (b) b.hidden = true; scriptFloodClosed = true; });
}
/** 2026-12-01 设置「自动跳过页面里的 debugger 语句」（无限 debugger；默认打开）：连接时、切换时告诉后台 */
export const SKIP_DEBUGGER_KEY = 'ob_recover_skip_debugger';
export function sendSkipDebuggerSetting(): void {
  if (!session.rtPort) return;
  try { session.rtPort.postMessage({ type: 'debugger-set-skip-statements', tabId: inspectedTabId, enabled: skipDebuggerBox ? skipDebuggerBox.checked : true }); } catch { /* 端口已断开 */ }
}
/** 设置「断点读到的字段值直接替换」（2026-11-30，默认打开）；切换后重算当前脚本的还原视图 */
export const OBSERVED_KEY = 'ob_recover_observed_fields';
export function observedFieldsOn(): boolean { return observedBox ? observedBox.checked : true; }
// ── T 行：右栏里来自沙箱预解码的值用虚线标出（CSS Custom Highlight，不改 DOM） ──
/** 右栏里的沙箱值：按行排，第 k 个从 lines[k] 这一行起找 texts[k]（值的写法）。同一份代码、同一批记录只排一次 */
let sandbox: { code: string; version: number; lines: Float64Array; texts: string[] } | null = null;
/**
 * 一个值在它对应的那一行、或下面两行里第一次写着它的那一行上标（一行里有几处都标）。
 * 2026-12-30：只标看得见附近的块。原来 6 万处一次全找、全标，nhsa 断点停一次为它占 0.3 秒
 */
const sandboxMarks = highlightMarks('ob-sandbox', (pre, chunk) => {
  const rows = rowsOf(chunk), out: AbstractRange[] = [];
  if (pre !== codeRecovered || !sandbox || !rows.length || sandbox.code !== paneCodeText(pre)) return out;
  const first = Number(rows[0].dataset.ln), end = first + rows.length, seen = new Set<string>();
  const { code, lines, texts } = sandbox, cells = new Map<number, ReturnType<typeof textOf>>();
  for (let k = firstAtLeast(lines, first - 2); k < lines.length && lines[k] < end; k++) {
    const text = texts[k];
    for (let l = lines[k]; l < lines[k] + 3; l++) {
      if (!code.slice(paneStart(pre, l), paneStart(pre, l + 1) - 1).includes(text)) continue;
      if (l >= first && l < end && !seen.has(l + ' ' + text)) {
        seen.add(l + ' ' + text);
        let cell = cells.get(l);
        if (!cell) { cell = textOf(rows[l - first].cells[1]); cells.set(l, cell); }
        for (let i = cell.text.indexOf(text); i >= 0; i = cell.text.indexOf(text, i + text.length)) { const r = rangeIn(cell.nodes, i, i + text.length); if (r) out.push(r); }
      }
      break;
    }
  }
  return out;
});
export function markSandboxValues(script: Script): void {
  const origins: unknown = (script as any)._recoveredOrigins, code = paneCodeText(codeRecovered), values = session.manualPanel?.values;
  const version = Math.max(0, ...(values?.scripts() ?? []).filter((s) => s.url === script.url).map((s) => s.version));
  if (sandbox && sandbox.code === code && sandbox.version === version) return;
  sandbox = null;
  sandboxMarks.clear();
  if (code === null || !Array.isArray(origins)) return;
  const starts = lineStartOffsets(script.source), found: { line: number; text: string }[] = [];
  values?.sandboxIn(script.url, (l, col, v) => {
    const off = (starts[l] ?? -1) + col, line = off < 0 ? -1 : lineForOffset(origins, off);
    if (line >= 0) found.push({ line, text: typeof v === 'string' ? JSON.stringify(v) : String(v) });
  });
  if (!found.length) return;
  found.sort((a, b) => a.line - b.line);
  sandbox = { code, version, lines: Float64Array.from(found, (f) => f.line), texts: found.map((f) => f.text) };
  sandboxMarks.again(codeRecovered);
}
