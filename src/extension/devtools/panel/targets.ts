/**
 * Worker、跨站 iframe 里的脚本和请求在面板上怎么算（docs/OB-Recover-功能缺口-开发流程.md 第 4 步）：
 * 标出来在哪里运行；几处都有同一个脚本时用哪一份（停着的那一处、正在看的请求发自的那一处优先）
 */
import type { NetworkRequestInfo, TargetInfo } from '../../debugger/types.js';
import { targetNo } from '../../debugger/target-ids.js';
import { placeOf, requests } from './request-store.js';
import { discoveredScripts } from './script-store.js';
import { session } from './session.js';
import type { Script } from './types.js';

export const targetWord = (t: TargetInfo | undefined): string => (!t ? '' : t.type === 'worker' ? 'Worker' : 'iframe');
export const targetTitle = (t: TargetInfo): string => '在' + (t.type === 'worker' ? ' Worker ' : '跨站 iframe ') + '里运行' + (t.url ? '：' + t.url : '');

/** 没了的子目标的脚本，编号后面都有这个记号（target-gone.ts） */
export const isGoneId = (id: unknown): boolean => /~\d+$/.test(String(id ?? ''));

/** 正在看的请求是哪里发的（主页面 0） */
export const requestTarget = (): number => (session.reqSelected ? requests.find((r) => r.requestId === session.reqSelected)?.target?.n ?? 0 : 0);
/** 正在看哪里：停着的那一处；没停着时是正在看的请求发自的那一处 */
const lookingAt = (): number => (session.rtPausedScriptId ? targetNo(session.rtPausedScriptId) : requestTarget());
/** 几份一样的脚本里用哪一份：停着的那一处的，没停着时是正在看的请求发自的那一处的；都没有就用第一份还在的 */
export function preferLive<T extends { scriptId: string }>(list: T[]): T | undefined {
  if (list.length < 2) return list[0];
  const n = lookingAt(), live = list.filter((d) => !isGoneId(d.scriptId));
  return live.find((d) => targetNo(d.scriptId) === n) ?? live[0] ?? list[list.length - 1];
}

/** 几份一样的、不能随便挑一份的（要在里面求值、下断点）：正在看的那一处只有一份时就是它，别的照原样交回去 */
export function narrowTarget<T extends { scriptId: string }>(list: T[]): T[] {
  if (list.length < 2) return list;
  const n = lookingAt(), here = list.filter((d) => targetNo(d.scriptId) === n);
  return here.length === 1 ? here : list;
}

/**
 * 右栏写哪一份脚本里取到的解码值（2026-12-29 DeepSeek 复核 R5-F1：两个 Worker 用同一个脚本、iframe 刷新过，值取到了，
 * 却因为「地址和源码相同的有几份」一个也没写进右栏）。每个值都记着是在哪一份里取的，不用猜，也不把几份的混在一起：
 * 停着的那一份；没停着时是右栏上次用的那一份，再就是最后取到值的那一份（valued 按取到的先后排）。哪一份都没有值的，用还在的一份（只做静态化简）
 */
export function pickCopy<T extends { scriptId: string }>(list: T[], valued: { scriptId: string }[], shown?: string): T | undefined {
  if (list.length < 2) return list[0];
  const has = new Set(valued.map((c) => c.scriptId)), some = list.filter((d) => has.has(d.scriptId));
  if (!some.length) return preferLive(list);
  const paused = session.rtPausedScriptId, by = (id: string | null | undefined): T | undefined => (id ? some.find((d) => d.scriptId === id) : undefined);
  if (some.length === 1) return some[0];
  let last = by(paused) ?? by(shown);
  for (let i = valued.length - 1; i >= 0 && !last; i--) last = by(valued[i].scriptId);
  return last;
}

/** 几份一样的脚本，每一处（主页面、每个 Worker、每个 iframe）只有一份 */
export const oneEach = (list: { scriptId: string }[]): boolean => new Set(list.map((d) => targetNo(d.scriptId))).size === list.length;

/**
 * 找 r 的加密、解密代码时先看哪些脚本：和它在同一处运行的在前，别处的在后（主页面也会把活交给 Worker 做，不能不看）。别的先后不变
 */
export function placeFirst(list: Script[], r: NetworkRequestInfo): Script[] {
  const copies = [...discoveredScripts.values()];
  if (!copies.some((d) => d.target)) return list;
  const place = placeOf(r), key = (sc: Script): string => sc.url + '\n' + sc.source.length;
  const here = new Set<string>(), away = new Set<string>();
  for (const d of copies) if (typeof d.source === 'string') (placeOf({ target: d.target } as NetworkRequestInfo) === place ? here : away).add(d.url + '\n' + d.source.length);
  const far = (sc: Script): boolean => away.has(key(sc)) && !here.has(key(sc));
  return [...list.filter((sc) => !far(sc)), ...list.filter(far)];
}

/** 这个脚本只在 Worker、iframe 里运行：是哪一个（主页面也有的 undefined） */
export function scriptTarget(sc: Script): TargetInfo | undefined {
  let hit: TargetInfo | undefined;
  for (const d of discoveredScripts.values()) {
    if (d.url !== sc.url || d.source !== sc.source) continue;
    if (!d.target) return undefined;
    hit = d.target;
  }
  return hit;
}
