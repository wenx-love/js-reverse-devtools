/**
 * 脚本的 source map：脚本里（或响应头里）写了地址的才去取，没写的等用户点了按钮再试「脚本地址.map」。取回来的留最近 8 份。
 * 解析、核对在 core/source-map.ts，右栏怎么显示在 mapped-view.ts
 */
import { mapUrlInCode, mapUrlOf, originalAt, sourceLabel, type OriginalPos, type SourceMapData, type SourceMapResult, type StringDiff } from '../../../core/source-map.js';
import type { Script } from './types.js';
import { inspectedTabId } from './dom.js';
import { shortUrl } from './text.js';
import { rtLog } from './log.js';
import { session } from './session.js';
import { runtimeOf } from './breakpoints.js';
import { localJob } from './local-worker.js';
import { lineStartsOfScript } from './field-origin.js';

export type MapResult = { ok: true; map: SourceMapData; url: string; diff?: StringDiff } | { ok: false; why: string };
const KEEP = 8;
/** 等一段内容最多多久。比后台等的 30 秒长一点：没有回应的原因由后台说 */
const PART_WAIT_MS = 35_000;
/** 最近用到的在后面。同一份脚本（地址、源码都一样）刷新页面以后还用得上 */
const kept: { url: string; source: string; r: Promise<MapResult>; done: MapResult | null }[] = [];
function keptOf(sc: Script): (typeof kept)[number] | undefined {
  const i = kept.findIndex((k) => k.url === sc.url && k.source === sc.source);
  if (i < 0) return undefined;
  const [k] = kept.splice(i, 1);
  kept.push(k);
  return k;
}
/** 已经取好、对得上的 */
export function mapOf(sc: Script): { map: SourceMapData; url: string; diff?: StringDiff } | null {
  const r = keptOf(sc)?.done;
  return r?.ok ? r : null;
}
const inCode = new WeakMap<Script, string | null>();
/** 脚本写着的 source map 地址：调试器报的（含响应头里写的），它说没有就是没有；调试器里还没有这个脚本的看源码里的注释 */
export function declaredMap(sc: Script): string | null {
  const d = runtimeOf(sc);
  if (d) return d.sourceMapURL || null;
  let own = inCode.get(sc);
  if (own === undefined) inCode.set(sc, own = mapUrlInCode(sc.source));
  return own;
}

/** 正在取的：编号 → 收到一段、取完 */
const waiting = new Map<number, { parts: string[]; done: (why: string | null) => void; timer: number }>();
let askId = 0;
function fetchText(sc: Script, url: string): Promise<{ text: string } | { why: string }> {
  return new Promise((resolve) => {
    const id = ++askId, parts: string[] = [];
    const done = (why: string | null): void => {
      const w = waiting.get(id);
      if (!w) return;
      clearTimeout(w.timer);
      waiting.delete(id);
      resolve(why === null ? { text: parts.join('') } : { why });
    };
    waiting.set(id, { parts, done, timer: window.setTimeout(() => done('等了 35 秒没有回应'), PART_WAIT_MS) });
    try { session.rtPort!.postMessage({ type: 'debugger-load-map', tabId: inspectedTabId, id, url, scriptId: runtimeOf(sc)?.scriptId ?? '' }); } catch { done('插件的后台没有回应'); }
  });
}
export function onMapMessage(msg: any): void {
  const id = Number(msg.id), w = waiting.get(id);
  if (!w) return;
  if (typeof msg.text === 'string') {
    w.parts.push(msg.text);
    clearTimeout(w.timer);
    w.timer = window.setTimeout(() => w.done('读到一半没有回应了'), PART_WAIT_MS);
  } else w.done(typeof msg.why === 'string' ? msg.why : null);
}

/**
 * 取这个脚本的 source map、解析、核对对不对得上。guess：没写地址的试着取「脚本地址.map」（会向网站请求一次），只在用户点了的时候给。
 * 没取成的也记着，不反复请求；没有连接的不记
 */
export function loadMap(sc: Script, guess = false): Promise<MapResult> {
  const old = keptOf(sc), told = declaredMap(sc);
  if (old && !(guess && old.done && !old.done.ok)) return old.r;
  if (!told && !guess) return Promise.resolve({ ok: false, why: '这个脚本没有写 source map' });
  if (!told && !/^https?:/i.test(sc.url)) return Promise.resolve({ ok: false, why: '这个脚本没有地址，也没有写 source map' });
  const at = mapUrlOf(told ?? guessUrl(sc.url), sc.url);
  if (!('url' in at)) return Promise.resolve({ ok: false, why: at.why });
  const inline = /^data:/i.test(at.url);
  if (!inline && (session.rtStatus !== 'connected' || !session.rtPort)) return Promise.resolve({ ok: false, why: '还没有连接，取不了 source map' });
  if (old) kept.splice(kept.indexOf(old), 1);
  const base = inline ? sc.url : at.url;
  const r = (async (): Promise<MapResult> => {
    const got = inline ? { text: at.url } : await fetchText(sc, at.url);
    if ('why' in got) return { ok: false, why: got.why };
    let p: SourceMapResult;
    try { p = await localJob({ job: 'source-map', text: got.text, base, js: sc.source }, 'map'); } catch (e: any) { p = { ok: false, why: '解析 source map 出错：' + String(e?.message ?? e) }; }
    return p.ok ? { ...p, url: base } : p;
  })();
  const entry: (typeof kept)[number] = { url: sc.url, source: sc.source, r, done: null };
  kept.push(entry);
  if (kept.length > KEEP) kept.shift();
  void r.then((x) => {
    entry.done = x;
    rtLog('info', shortUrl(sc.url) + (x.ok ? ' 有 source map：' + x.map.sources.length + ' 个原始文件' + (x.map.sources.some((s) => s.content !== null) ? '' : '（没有带源码，只知道位置）') : (told ? ' 写着的 source map 用不了：' : ' 没有找到 source map：') + x.why));
  });
  return r;
}
/** a.js?v=1 → a.js.map?v=1 */
export function guessUrl(url: string): string {
  const u = new URL(url);
  u.pathname += '.map';
  u.hash = '';
  return u.href;
}

/** 脚本原文里的 offset 在原始源码的哪里 */
export function originalOf(sc: Script, map: SourceMapData, offset: number): OriginalPos | null {
  const starts = lineStartsOfScript(sc);
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
  return originalAt(map, lo, offset - starts[lo]);
}
/** 位置对得上、字符串不一样：提醒源码可能不是这一版的 */
export function diffText(m: { map: SourceMapData; diff?: StringDiff }): string {
  const cut = (s: string): string => JSON.stringify(s.length > 24 ? s.slice(0, 24) + '…' : s);
  return m.diff ? '源码可能不是这一版的：' + sourceLabel(m.map, m.diff.src) + ' 第 ' + (m.diff.line + 1) + ' 行写的是 ' + cut(m.diff.source) + '，脚本里是 ' + cut(m.diff.code) : '';
}
/** 「src/sign.ts 第 6 行」 */
export function originText(sc: Script, map: SourceMapData, offset: number): string | null {
  const o = originalOf(sc, map, offset);
  return o && sourceLabel(map, o.src) + ' 第 ' + (o.line + 1) + ' 行';
}
/** 在一处代码位置后面接着写它在原始源码的哪里：写了 source map 的脚本才写，没取过的现在取。点了在右栏打开那个原始文件 */
export function tagOrigin(el: HTMLElement, sc: Script | undefined, offset: number): void {
  if (!sc || offset < 0 || (!declaredMap(sc) && !mapOf(sc))) return;
  void loadMap(sc).then((r) => {
    const text = r.ok ? originText(sc, r.map, offset) : null;
    if (!text) return;
    const tag = document.createElement('span');
    tag.className = 'src-origin';
    tag.textContent = '原始源码 ' + text;
    tag.title = '这一处在打包之前的源码里的位置（来自 source map），点一下打开';
    // 不拦这次点击：这一行自己会跳到那个脚本，原始源码跟着打开
    tag.addEventListener('click', () => session.mapped?.want(sc, offset));
    el.append(tag);
  });
}
