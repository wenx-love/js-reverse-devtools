/**
 * 脚本缓存：关掉 DevTools 再打开，网页没刷新的话，收过的脚本、还原后的代码都还在
 */
import { packNumbers, unpackNumbers } from '../../../core/pos-map.js';
import { changeCount, packChanges, unpackChanges } from '../../../core/panel-view.js';
import type { Script } from './types.js';
import { inspectedTabId } from './dom.js';
import { session } from './session.js';
import { getCacheKey, scripts } from './script-store.js';
import { restoredPosOf } from './selection.js';

/**
 * 2026-11-30 nhsa：每次选脚本、重算都把 3.4 MB 源码、4 MB 还原结果和 14 万条转换记录写进 chrome.storage（主线程序列化，
 * 而且超过 10 MB 的默认上限）。大脚本只存源码，还原结果与转换记录不存（重新打开时点「还原」或下一次断点重新生成）；同一秒内多次只写一次
 */
const CACHE_MAX_RECOVERED_CHARS = 1_000_000;
const CACHE_MAX_TRANSFORMS = 5000;
/**
 * 还原后的代码每一行（lines）、每一处（at）来自原文哪里，压成文字和代码一起存。
 * 2027-01-01 用户（猿人学 match/1 的「写入位置」）：「点这个栈插件没有自动跳到那行，其它的栈都能显示」：关掉 DevTools 再打开，右栏的代码是从这里拿回来的，
 * 原来只存了代码。看到已经有代码就不再生成，没有这张表又找不到是第几行，点写入位置、调用栈都不动，断点行也标不出来。
 * 不能改成重新生成：断点停下时读到的解码值已经没了，混淆的脚本会比存着的这一版差
 */
interface Places { lines: string; at: string }
const packed = new WeakMap<Int32Array, Places>();
function placesOf(sc: Script): Places | null {
  const at = restoredPosOf.get(sc), lines: unknown = (sc as any)._recoveredOrigins;
  if (!at || !Array.isArray(lines)) return null;
  let p = packed.get(at);
  if (!p) packed.set(at, p = { lines: packNumbers(lines, 1), at: packNumbers(at, 2) });
  return p;
}

let saveTimer: number | null = null;
export function saveScriptsToCache(): Promise<void> {
  if (saveTimer !== null) return Promise.resolve();
  return new Promise((resolve) => {
    saveTimer = window.setTimeout(() => { saveTimer = null; saveNow().catch(() => { /* 存不下不影响使用 */ }).finally(resolve); }, 1000);
  });
}
async function saveNow(): Promise<void> {
  const epoch = session.pageLoadId;
  const key = await getCacheKey();
  if (epoch !== session.pageLoadId || !session.documentIdentity) return;
  const list = scripts.filter((s) => !!s.url), active = session.activeScript;
  const data = list.map((s) => {
    const small = (s.recovered ?? '').length <= CACHE_MAX_RECOVERED_CHARS && changeCount(s.transforms) <= CACHE_MAX_TRANSFORMS, places = small && typeof s.recovered === 'string' ? placesOf(s) : null;
    return {
      url: s.url, source: s.source, size: s.size, ...(s.label ? { label: s.label } : {}), ...(s.startLine || s.startColumn ? { startLine: s.startLine, startColumn: s.startColumn } : {}),
      stats: small ? s.stats || null : null,
      ...(places ? { recovered: s.recovered, places, transforms: s.transforms ? unpackChanges(s.transforms) : null } : {}),
    };
  });
  const put = (items: object[]): Promise<void> => chrome.storage.local.set({
    [key]: { scripts: items, timeOrigin: session.documentIdentity!.timeOrigin, tabId: inspectedTabId, lastSelectedUrl: active?.url || null, selected: active ? list.indexOf(active) : -1, ts: Date.now() },
  });
  // 放不下的：只留脚本，还原后的代码到时重新生成
  try { await put(data); } catch { await put(data.map(({ recovered: _r, places: _p, transforms: _t, ...rest }) => rest)); }
}

/** 存着的一个脚本。had：存过还原后的代码，但没有那张表（以前的版本存的），不算还原过，要用的时候重新生成 */
export function scriptFromCache(item: any): { script: Script; had: boolean } {
  const script: Script = {
    url: item.url, source: item.source, size: item.size || item.source?.length || 0, stats: item.stats || undefined,
    ...(typeof item.label === 'string' ? { label: item.label } : {}), ...(item.startLine || item.startColumn ? { startLine: Number(item.startLine) || 0, startColumn: Number(item.startColumn) || 0 } : {}),
  };
  if (typeof item.recovered !== 'string') return { script, had: false };
  const lines = unpackNumbers(item.places?.lines, 1), at = unpackNumbers(item.places?.at, 2);
  if (!lines || !at || lines.length !== item.recovered.split('\n').length) return { script, had: true };
  script.recovered = item.recovered;
  script.transforms = Array.isArray(item.transforms) ? packChanges(item.transforms) : undefined;
  (script as any)._recoveredOrigins = lines;
  const pairs = Int32Array.from(at);
  restoredPosOf.set(script, pairs);
  packed.set(pairs, item.places);
  return { script, had: false };
}
