/**
 * source map：打包、压缩工具留下的「压缩后的位置 → 原始源码的位置」。这里只有纯计算：解析、两个方向的查找、和脚本对不对得上。
 * 取文件在 debugger/resource-load.ts，显示在 panel/source-map.ts。位置都从 0 数，相对脚本自己的开头（内联脚本不算它前面的 HTML）
 */
import { lineStartOffsets } from './generator.js';

export interface SourceFile { url: string; content: string | null; /** 打包工具标着是第三方的代码 */ ignored: boolean }
/** seg：每 6 个数一段，按压缩后的行、列排好：行、列、第几个文件（-1：这一段不对应源码）、原始的行、列、第几个名字（-1：没有） */
export interface SourceMapData { sources: SourceFile[]; names: string[]; seg: Int32Array }
/** 脚本里的一个字符串，和源码里同一处的不一样 */
export interface StringDiff { code: string; source: string; src: number; line: number }
export interface OriginalPos { src: number; line: number; column: number; name: string | null }
export type SourceMapResult = { ok: true; map: SourceMapData; /** 源码可能不是这一版的（stringDiff） */ diff?: StringDiff } | { ok: false; why: string };

const W = 6, MAX_INT = 0x7fffffff;
const DIGIT = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) DIGIT['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.charCodeAt(i)] = i;

class Segments {
  buf = new Int32Array(W * 1024);
  n = 0;
  add(line: number, col: number, src: number, sLine: number, sCol: number, name: number): void {
    if (this.n + W > this.buf.length) { const b = new Int32Array(this.buf.length * 2); b.set(this.buf); this.buf = b; }
    const b = this.buf, n = this.n;
    b[n] = line; b[n + 1] = col; b[n + 2] = src; b[n + 3] = sLine; b[n + 4] = sCol; b[n + 5] = name;
    this.n += W;
  }
  /** 从 from 起的每一行按列排好（写法允许一行里的列不按先后） */
  sortFrom(from: number): void {
    const b = this.buf;
    let sorted = true;
    for (let i = from + W; i < this.n && sorted; i += W) if (b[i] === b[i - W] && b[i + 1] < b[i - W + 1]) sorted = false;
    if (sorted) return;
    const order = Array.from({ length: (this.n - from) / W }, (_, k) => from + k * W).sort((x, y) => b[x] - b[y] || b[x + 1] - b[y + 1] || x - y);
    const copy = b.slice(from, this.n);
    order.forEach((at, k) => b.set(copy.subarray(at - from, at - from + W), from + k * W));
  }
}

/**
 * 解析。text：map 文件的内容；base：map 的地址（data: 的、不知道的给脚本的地址），源码的相对地址按它补全。
 * 分段的（sections，几个打包结果接在一起）合成一份
 */
export function parseSourceMap(text: string, base: string): SourceMapResult {
  const body = /^\)\]\}/.test(text) ? text.slice(text.indexOf('\n') + 1 || text.length) : text.replace(/^\uFEFF/, '');
  if (/^\s*</.test(body)) return { ok: false, why: '取回来的是一个网页，不是 source map' };
  let json: any;
  try { json = JSON.parse(body); } catch { return { ok: false, why: '取回来的内容不是 source map（不是 JSON）' }; }
  if (!json || typeof json !== 'object') return { ok: false, why: '取回来的内容不是 source map' };
  const out: SourceMapData = { sources: [], names: [], seg: new Int32Array(0) };
  const segs = new Segments();
  try {
    if (Array.isArray(json.sections)) readSections(json, base, out, segs);
    else readMap(json, base, out, segs, 0, 0, MAX_INT, MAX_INT);
  } catch (e) { return { ok: false, why: e instanceof MapError ? e.message : 'source map 的写法读不出来' }; }
  if (!segs.n || !out.sources.length) return { ok: false, why: 'source map 是空的：没有写哪一段对应哪个源码文件' };
  out.seg = segs.buf.slice(0, segs.n);
  return { ok: true, map: out };
}
class MapError extends Error {}

function readSections(json: any, base: string, out: SourceMapData, segs: Segments): void {
  const list = json.sections.map((s: any) => ({ line: Number(s?.offset?.line), col: Number(s?.offset?.column), map: s?.map }));
  list.forEach((s: any, i: number) => {
    const prev = list[i - 1], next = list[i + 1];
    if (!Number.isInteger(s.line) || !Number.isInteger(s.col) || s.line < 0 || s.col < 0 || s.line > MAX_INT || s.col > MAX_INT) throw new MapError('source map 分段的位置读不出来');
    if (prev && (s.line < prev.line || (s.line === prev.line && s.col < prev.col))) throw new MapError('source map 分段的先后不对');
    if (!s.map || typeof s.map !== 'object' || Array.isArray(s.map.sections)) throw new MapError('source map 有一段写在别的文件里，没有取');
    // 上一段最后写到的地方，不能一直算到这一段里来
    if (i) segs.add(s.line, s.col, -1, 0, 0, -1);
    readMap(s.map, base, out, segs, s.line, s.col, next ? next.line : MAX_INT, next ? next.col : MAX_INT);
  });
}

function readMap(json: any, base: string, out: SourceMapData, segs: Segments, atLine: number, atCol: number, endLine: number, endCol: number): void {
  if (Number(json.version) !== 3) throw new MapError(json.version === undefined ? '取回来的内容不是 source map（没有写版本）' : 'source map 是第 ' + String(json.version).slice(0, 8) + ' 版的，只认第 3 版');
  if (typeof json.mappings !== 'string' || !Array.isArray(json.sources)) throw new MapError('source map 缺了 mappings 或 sources');
  const src0 = out.sources.length, name0 = out.names.length, from = segs.n;
  const root = typeof json.sourceRoot === 'string' && json.sourceRoot ? json.sourceRoot.replace(/\/*$/, '/') : '';
  const ignored = new Set<number>([json.ignoreList, json.x_google_ignoreList].flatMap((x) => (Array.isArray(x) ? x : [])));
  json.sources.forEach((s: unknown, i: number) => {
    const c = json.sourcesContent?.[i];
    out.sources.push({ url: typeof s === 'string' ? fullUrl(root + s, base) : '', content: typeof c === 'string' ? c : null, ignored: ignored.has(i) });
  });
  for (const n of Array.isArray(json.names) ? json.names : []) out.names.push(String(n));
  const nSrc = out.sources.length - src0, nNames = out.names.length - name0;

  const m: string = json.mappings, end = m.length, f = [0, 0, 0, 0, 0];
  let line = atLine, col = atCol, src = 0, sLine = 0, sCol = 0, name = 0;
  for (let i = 0; i < end;) {
    const ch = m.charCodeAt(i);
    if (ch === 59) { line++; col = 0; i++; continue; }
    if (ch === 44) { i++; continue; }
    let n = 0;
    while (i < end) {
      const c0 = m.charCodeAt(i);
      if (c0 === 59 || c0 === 44) break;
      let v = 0, shift = 0, d = 0;
      do {
        d = i < end ? DIGIT[m.charCodeAt(i)] ?? -1 : -1;
        if (d < 0 || shift > 30) throw new MapError('source map 的 mappings 第 ' + (i + 1) + ' 个字符读不出来');
        v += (d & 31) * 2 ** shift;
        shift += 5; i++;
      } while (d & 32);
      if (n === 5) throw new MapError('source map 的 mappings 第 ' + i + ' 个字符处多了一个数');
      f[n++] = v % 2 ? -Math.floor(v / 2) : v / 2;
    }
    if (n !== 1 && n !== 4 && n !== 5) throw new MapError('source map 的 mappings 第 ' + i + ' 个字符处少了数');
    col += f[0];
    if (n > 1) { src += f[1]; sLine += f[2]; sCol += f[3]; }
    if (n > 4) name += f[4];
    if (col < 0 || src < 0 || sLine < 0 || sCol < 0 || name < 0 || col > MAX_INT || sLine > MAX_INT || sCol > MAX_INT || (n > 1 && src >= nSrc) || (n > 4 && name >= nNames)) throw new MapError('source map 的 mappings 第 ' + i + ' 个字符处写的位置不存在');
    if (line > endLine || (line === endLine && col >= endCol)) continue;
    segs.add(line, col, n > 1 ? src0 + src : -1, n > 1 ? sLine : 0, n > 1 ? sCol : 0, n > 4 ? name0 + name : -1);
  }
  segs.sortFrom(from);
}
function fullUrl(url: string, base: string): string {
  if (/^[a-z][\w+.-]*:/i.test(url)) return url;
  try { return new URL(url, base).href; } catch { return url; }
}

/** 压缩后的一处对应原始源码的哪里。这一行在它前面没有写位置、或者写着不对应源码的给 null */
export function originalAt(map: SourceMapData, line: number, column: number): OriginalPos | null {
  const s = map.seg;
  let lo = 0, hi = s.length / W;
  while (lo < hi) {
    const mid = (lo + hi) >> 1, k = mid * W;
    if (s[k] < line || (s[k] === line && s[k + 1] <= column)) lo = mid + 1; else hi = mid;
  }
  const k = (lo - 1) * W;
  if (k < 0 || s[k] !== line || s[k + 2] < 0) return null;
  return { src: s[k + 2], line: s[k + 3], column: s[k + 4], name: s[k + 5] < 0 ? null : map.names[s[k + 5]] };
}

/** 同上；正好没有写（打包工具自己加的代码）时取它后面最近的一处，后面没有就取前面最近的 */
export function originalNear(map: SourceMapData, line: number, column: number): OriginalPos | null {
  const hit = originalAt(map, line, column);
  if (hit) return hit;
  const s = map.seg;
  let before = -1;
  for (let k = 0; k < s.length; k += W) {
    if (s[k + 2] < 0) continue;
    const after = s[k] > line || (s[k] === line && s[k + 1] > column);
    if (after || k + W >= s.length) { before = after || before < 0 ? k : before; break; }
    before = k;
  }
  return before < 0 ? null : { src: s[before + 2], line: s[before + 3], column: s[before + 4], name: null };
}

const bySource = new WeakMap<SourceMapData, Map<number, Int32Array>>();
/** 原始源码的一处在压缩后的哪里：同一行里不晚于它的最后一处，没有就是这一行的第一处。这一行没有留下代码的给 null */
export function generatedAt(map: SourceMapData, src: number, line: number, column = 0): { line: number; column: number } | null {
  const s = map.seg;
  let files = bySource.get(map);
  if (!files) bySource.set(map, files = new Map());
  let order = files.get(src);
  if (!order) {
    let n = 0;
    for (let k = 2; k < s.length; k += W) if (s[k] === src) n++;
    order = new Int32Array(n);
    n = 0;
    for (let k = 0; k < s.length; k += W) if (s[k + 2] === src) order[n++] = k;
    order.sort((x, y) => s[x + 3] - s[y + 3] || s[x + 4] - s[y + 4] || x - y);
    files.set(src, order);
  }
  let lo = 0, hi = order.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (s[order[mid] + 3] < line) lo = mid + 1; else hi = mid; }
  let best = -1;
  for (let i = lo; i < order.length && s[order[i] + 3] === line; i++) {
    // 同一处写了几遍的（内联到几个地方）取第一遍
    if (best < 0 || (s[order[i] + 4] <= column && s[order[i] + 4] > s[best + 4])) best = order[i];
    if (s[order[i] + 4] > column) break;
  }
  return best < 0 ? null : { line: s[best], column: s[best + 1] };
}

const isWord = (c: number): boolean => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c > 127;
/** 连着几处一起看；里面有几处落在词中间算对不上 */
const RUN = 8, RUN_BAD = 3;
/**
 * map 和脚本对不对得上：对不上的给原因，对得上的给 null。看两样：写的位置脚本里有没有；是不是落在一个词的中间（工具只在一个词的开头写位置）。
 * 2026-12-29 拿 334 对真的 map 量过：对的，连着 8 处里最多 1 处落在词中间；前面多了几个字符、中间插了一句的，插进去的地方往后马上就有好几处。
 * 不能看「两边的词一样不一样」：改过名的正确 map 只有 0～4% 一样。整体只错开一个字符的、改完长度不变的认不出（后一种见 stringDiff）
 */
export function mismatch(map: SourceMapData, code: string): string | null {
  const s = map.seg, starts = lineStartOffsets(code), total = s.length / W;
  let outside = 0, inRun = 0, badAt = -1, seen = 0;
  // 最近 8 处哪几处落在词中间（一处一位）
  let run = 0;
  for (let k = 0; k < s.length; k += W) {
    const line = s[k], col = s[k + 1], p = line < starts.length ? starts[line] + col : Infinity;
    if (p > (line + 1 < starts.length ? starts[line + 1] : code.length)) { outside++; continue; }
    if (s[k + 2] < 0 || p >= code.length) continue;
    const bad = col > 0 && isWord(code.charCodeAt(p)) && isWord(code.charCodeAt(p - 1)) && !eachChar(s, k);
    if (seen++ >= RUN && run & (1 << (RUN - 1))) inRun--;
    run = ((run << 1) | (bad ? 1 : 0)) & ((1 << RUN) - 1);
    if (bad) { inRun++; if (inRun >= RUN_BAD && badAt < 0) badAt = k; }
  }
  if (outside > total / 100) return 'source map 和这个脚本对不上（有 ' + outside + ' 处写的位置在脚本外面），多半是别的版本的';
  if (badAt >= 0) return 'source map 和这个脚本对不上（第 ' + (s[badAt] + 1) + ' 行第 ' + (s[badAt + 1] + 1) + ' 列附近，写的位置落在一个词的中间），多半是别的版本的，或者脚本后来又改过';
  return null;
}
/** p 处的一个普通字符串（单、双引号，里面没有转义）的内容 */
function plainString(code: string, p: number): string | null {
  const q = code[p];
  if (q !== '"' && q !== "'") return null;
  for (let i = p + 1, end = Math.min(code.length, p + 400); i < end; i++) {
    if (code[i] === q) return code.slice(p + 1, i);
    if (code[i] === '\\' || code[i] === '\n') return null;
  }
  return null;
}
/**
 * 位置都对得上，字符串却不一样的第一处（源码改了一个字、长度没变，打出来的脚本位置一样）。只能提醒，不能当成对不上：打包时替换版本号也会这样。
 * 拼接、折叠过的不算：两边的内容在对面别处找得到
 */
export function stringDiff(map: SourceMapData, code: string): StringDiff | null {
  const s = map.seg, starts = lineStartOffsets(code), lines = map.sources.map((f) => (f.content === null ? null : lineStartOffsets(f.content)));
  for (let k = 0, tried = 0; k < s.length && tried < 200; k += W) {
    const at = s[k] < starts.length ? starts[s[k]] + s[k + 1] : -1, from = s[k + 2] < 0 ? null : lines[s[k + 2]];
    if (at < 0 || !from || s[k + 3] >= from.length) continue;
    const here = plainString(code, at);
    if (here === null) continue;
    const text = map.sources[s[k + 2]].content!, there = plainString(text, from[s[k + 3]] + s[k + 4]);
    if (there === null || there === here) continue;
    tried++;
    if (here.length < 2 || there.length < 2 || code.includes(there) || text.includes(here)) continue;
    return { code: here, source: there, src: s[k + 2], line: s[k + 3] };
  }
  return null;
}
/** 有的工具每个字符都写位置：和前一段（或后一段）在两边都正好差一个字符 */
function eachChar(s: Int32Array, k: number): boolean {
  const next = (a: number, b: number): boolean => a >= 0 && b < s.length && s[a] === s[b] && s[a + 1] + 1 === s[b + 1] && s[a + 2] === s[b + 2] && s[a + 3] === s[b + 3] && s[a + 4] + 1 === s[b + 4];
  return next(k - W, k);
}

/** 给人看的文件名：webpack://名字/./src/a.ts?1a2b → src/a.ts；网址去掉主机和参数。没有名字的写第几个 */
export function sourceLabel(map: SourceMapData, src: number): string {
  const url = map.sources[src]?.url ?? '';
  if (!url) return '第 ' + (src + 1) + ' 个文件（没有写名字）';
  const m = /^webpack:\/\/[^/]*\/(.*)$/.exec(url);
  const path = m ? m[1] : url.replace(/^(?:https?|file):\/\/[^/]*\//i, '');
  const bare = path.replace(/^(?:\.{0,2}\/)+/, '');
  return (/^[^?]*\.\w+\?[0-9a-z]*$/i.test(bare) ? bare.replace(/\?.*$/, '') : bare) || url;
}
/** 第三方代码、打包工具自己生成的代码（列表里排在后面） */
export const isVendorSource = (f: SourceFile): boolean => f.ignored || /node_modules|(?:^|\/)(?:webpack\/|\(webpack\)|vite\/)|[\0]/.test(f.url);

/** 源码里的注释 //# sourceMappingURL=…（最后一个算数）。地址后面这一行还有别的字、紧跟着引号的不是（字符串里写着的），V8 也这样认 */
export function mapUrlInCode(code: string): string | null {
  const at = code.lastIndexOf('sourceMappingURL=');
  if (at < 0 || !/(?:\/\/|\/\*)[#@][ \t]$/.test(code.slice(Math.max(0, at - 4), at))) return null;
  return /^([^\s'"`*]+)[ \t]*(?:[\r\n\u2028\u2029]|\*\/|$)/.exec(code.slice(at + 17))?.[1] ?? null;
}
/** 脚本里（或响应头里）写的地址补全成完整的；不能取的给原因。data: 的原样给回 */
export function mapUrlOf(written: string, scriptUrl: string): { url: string } | { why: string } {
  if (/^data:/i.test(written)) return { url: written };
  let u: URL;
  try { u = new URL(written, scriptUrl); } catch { return { why: '写的 source map 地址读不出来：' + written.slice(0, 80) }; }
  return u.protocol === 'http:' || u.protocol === 'https:' ? { url: u.href } : { why: 'source map 不在网站上（' + u.protocol + '），没有取' };
}
/** data: 地址里的内容 */
export function dataUrlText(url: string): string | null {
  const m = /^data:([^,]*),/i.exec(url);
  if (!m) return null;
  const body = url.slice(m[0].length);
  try {
    if (!/;\s*base64\s*$/i.test(m[1])) return decodeURIComponent(body);
    const bin = atob(decodeURIComponent(body)), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch { return null; }
}
