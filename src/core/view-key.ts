/**
 * 还原视图缓存键的几块（面板 restored-view.ts 的 viewCacheKey 与 Worker 里的 script-dry.ts 共用）。
 *
 * 2026-12-06 nhsa 的 app.js：不下断点解码出 63392 个值，写成 JSON 有几十 MB；原来面板每次生成还原视图前都在主线程上
 * JSON.stringify（带检查纯数据的 replacer）、TextEncoder、SHA-256 整份参数，一次 927 ms 不响应。
 * 改为：解码值的摘要由验证它们的 Worker 顺手算好（ScriptDry.key），源码的摘要同一份只算一次，主线程只拼几个短的摘要。
 */

/**
 * JSON.stringify，只收纯数据：数组里没有 undefined、数都是有限的、对象都是普通对象（Date、Map 这类先经 toJSON 变了样，
 * 只看转换后的值认不出来）。不是纯数据、或写不成 JSON（BigInt、循环引用）时 null
 */
export function plainJson(v: unknown): string | null {
  let plain = true;
  const replacer = function (this: any, k: string, val: unknown): unknown {
    const raw = this[k];
    if (raw === undefined) { if (Array.isArray(this)) plain = false; }
    else if (typeof raw === 'number' && !Number.isFinite(raw)) plain = false;
    else if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) { const p = Object.getPrototypeOf(raw); if (p !== Object.prototype && p !== null) plain = false; }
    return val;
  };
  let s: string | undefined;
  try { s = JSON.stringify(v, replacer); } catch { return null; }
  return plain ? (s ?? 'undefined') : null;
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, '0')).join('');
}
