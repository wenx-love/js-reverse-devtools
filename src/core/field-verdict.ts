/**
 * 2026-12-05 用户（请求里的加密字段，截图里是 x-pid：32 个十六进制字符，原来写着「按形状推测：MD5（或其他 128 位摘要）」）：
 * 「加密方式我不要推测的，你自己去学摘要、加密这些或者结合Skill，我要确定的，不确定的就写着不确定，
 *   包括是魔改的算法也要确定是哪里魔改了」。
 *
 * 一个字段的值是怎么来的，只有核对得出来才写「确定」：
 *   - 摘要：用这次请求里的值（各个字段、正文、路径、排好序的参数串）和写入位置附近的字面量，按常见的拼法在本地用标准实现
 *     （algo-kit.ts）重算；算出来与线上的值一个字符不差，算法和输入的拼法就都确定了。
 *   - 改过的摘要：脚本里像标准算法的常量有几个与标准不同（crypto-detect.ts 找到的）——把标准实现的这几个常量换掉，
 *     用同一个固定输入算出来的结果与页面的函数相同，才说「改的就是这几处」；不相同就说明别处也改了，照实写不确定。
 * 长度只说明「可能是什么」（32 个十六进制字符是 16 个字节，MD5 的输出是这么长，别的 128 位的值也是），不拿它当结论。
 *
 * Skill：references/crypto-patterns.md（Fixed-input validation loop；Modified standard algorithms 先核对魔数；
 * 签名常见的拼法：固定格式、排序后的参数串、JSON 正文、竖线分隔）。
 */
import {
  type Bytes, utf8Bytes, utf8Text, hexOf, hexBytes, base64Bytes, base64Canonical, base64Of, hmac, type DigestName, DIGESTS, type ConstSwap, swappedDigest,
  MD5_SHIFTS, SWAPPABLE, initOf,
} from './algo-kit.js';
import { orderText, type CryptoFinding } from './crypto-detect.js';
import { msTimestampNear } from './value-history.js';
import type { WireField } from './semantic-names.js';
import { decText, openedValue, type FieldDec } from './field-decode.js';
import { viaValue, type SignHole, type SignShape } from './sign-shapes.js';

/** 值的写法：只是事实（多少个字符、怎么编码的、解码后多少字节） */
export interface ValueShape {
  /** 整个值是一段十六进制 / Base64 时解码后的字节；UUID、JWT、分成几段的不算（不当摘要、密文去核对） */
  bytes: Bytes | null;
  enc: 'hex' | 'HEX' | 'base64' | 'base64url' | null;
  text: string;
  /** 是 JWT：头部、载荷只是 Base64 编码，算法写在头部里 */
  jwt?: JwtParts;
  /** 用分隔符拼起来、其中一段是时间戳的（易盾的 fp：…:1796571030483）：时间戳的毫秒数 */
  stamp?: { ms: number };
}
/**
 * 2026-12-06 用户转来的易盾报告：fp 是 190 个字符，面板只写「190 个字符」，没说末尾那段是时间戳。
 * 用一种分隔符分成 2 到 8 段、其中一段是 10 位（秒）或 13 位（毫秒）时间戳的：各段多长、哪一段是时间戳。
 * 时间戳要与 near（发请求的时间）相差不到一天（msTimestampNear）：10 位的账号 ID（uid:1669879400）、小数（0.1765432109）不算
 */
export function stampedParts(v: string, near: number): { sep: string; lens: number[]; index: number; ms: number; unit: '秒' | '毫秒' } | null {
  for (const sep of [':', '|', '_', ',', ';', '~', '.', '-', '#', '&']) {
    if (!v.includes(sep)) continue;
    const parts = v.split(sep);
    if (parts.length < 2 || parts.length > 8) continue;
    // 全是数字、用 . 分的是小数或版本号
    if (sep === '.' && parts.every((x) => /^\d+$/.test(x))) continue;
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!/^\d{10}$|^\d{13}$/.test(p)) continue;
      const ms = p.length === 13 ? Number(p) : Number(p) * 1000;
      if (msTimestampNear(String(ms), near) === null) continue;
      return { sep, lens: parts.map((x) => x.length), index: i, ms, unit: p.length === 13 ? '毫秒' : '秒' };
    }
  }
  return null;
}
const two = (n: number): string => String(n).padStart(2, '0');
/** 本地时间：2026-12-06 23:30:30 */
export function localTime(ms: number): string {
  const d = new Date(ms);
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds());
}
/** JWT 的三段：头部和载荷解码后的 JSON 文本、头部写的算法、被签名的那一段（头部.载荷）、签名的字节 */
export interface JwtParts { header: string; payload: string; alg: string; algName: string | null; signed: string; sig: Bytes }
const JWT_ALG: Record<string, string> = {
  HS256: 'HMAC-SHA-256', HS384: 'HMAC-SHA-384', HS512: 'HMAC-SHA-512',
  RS256: 'RSA（PKCS#1 v1.5）加 SHA-256', RS384: 'RSA（PKCS#1 v1.5）加 SHA-384', RS512: 'RSA（PKCS#1 v1.5）加 SHA-512',
  PS256: 'RSA-PSS 加 SHA-256', PS384: 'RSA-PSS 加 SHA-384', PS512: 'RSA-PSS 加 SHA-512',
  ES256: 'ECDSA（P-256）加 SHA-256', ES384: 'ECDSA（P-384）加 SHA-384', ES512: 'ECDSA（P-521）加 SHA-512', EdDSA: 'EdDSA', none: '没有签名',
};
function jwtOf(v: string): JwtParts | null {
  const m = /^(?:Bearer\s+)?(eyJ[A-Za-z0-9_-]+)\.(eyJ[A-Za-z0-9_-]+)\.([A-Za-z0-9_-]*)$/i.exec(v);
  if (!m) return null;
  const part = (x: string): string | null => { const b = base64Bytes(x); const t = b ? utf8Text(b) : null; if (t === null) return null; try { const o = JSON.parse(t); return o && typeof o === 'object' ? t : null; } catch { return null; } };
  const header = part(m[1]), payload = part(m[2]);
  if (header === null || payload === null) return null;
  const alg = String((JSON.parse(header) as { alg?: unknown }).alg ?? '');
  return { header, payload, alg, algName: JWT_ALG[alg] ?? null, signed: m[1] + '.' + m[2], sig: (m[3] ? base64Bytes(m[3]) : null) ?? new Uint8Array(0) };
}
/** JWT 用 HMAC 签名时：这些字面量里有没有哪个当密钥正好算出它的签名（有：这个 JWT 是页面自己签的，密钥就是它） */
export function jwtKeyAmong(jwt: JwtParts, salts: Atom[]): Atom | null {
  const algo = ({ HS256: 'SHA-256', HS384: 'SHA-384', HS512: 'SHA-512' } as Record<string, DigestName>)[jwt.alg];
  if (!algo || jwt.sig.length !== DIGESTS[algo].size) return null;
  const msg = utf8Bytes(jwt.signed);
  for (const a of salts) {
    if (!a.text.length || a.text.length > 512) continue;
    const keys = [utf8Bytes(a.text), ...(base64Bytes(a.text) && a.text.length >= 16 ? [base64Bytes(a.text)!] : [])];
    for (const k of keys) { const d = hmac(algo, k, msg); if (d.every((x, i) => x === jwt.sig[i])) return a; }
  }
  return null;
}
/** near：发这个请求的时间（毫秒）。给了才认分段里的时间戳 */
/** 前面带一小段字母前缀（WEB_、android-、ios）的 UUID：前缀和版本位；不是的给 null */
export function prefixedUuid(value: string): { prefix: string; version: string } | null {
  const m = /^([A-Za-z][A-Za-z0-9]{0,15}[_-]?)([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-([0-9a-fA-F])[0-9a-fA-F]{3}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/.exec(value.trim());
  return m ? { prefix: m[1], version: m[3] } : null;
}
export function valueShape(value: string, near?: number): ValueShape {
  const v = value.trim();
  // UUID 的写法：8-4-4-4-12；第三段的第一位是版本
  const uu = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-([0-9a-fA-F])[0-9a-fA-F]{3}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.exec(v);
  if (uu) return { bytes: null, enc: null, text: '36 个字符，UUID 的写法（32 个十六进制字符分成 5 段）' + (uu[1] === '4' ? '，版本位是 4：按 UUID 的规范，这一版是随机生成的' : /[1-8]/.test(uu[1]) ? '，版本位是 ' + uu[1] : '') };
  // 2026-12-07 gdtv.cn 的 x-itouchtv-device-id：「WEB_」后面接一个 UUID，共 40 个字符。字母、数字、_、- 都在 Base64 的 URL 写法里，
  // 原来按 Base64 解成了 30 个字节，写成「Base64（URL 写法）」，像是密文
  const pu = prefixedUuid(v);
  if (pu) return { bytes: null, enc: null, text: v.length + ' 个字符，「' + pu.prefix + '」后面接一个 UUID（32 个十六进制字符分成 5 段）' + (pu.version === '4' ? '，版本位是 4：按 UUID 的规范，这一版是随机生成的' : /[1-8]/.test(pu.version) ? '，版本位是 ' + pu.version : '') };
  const jwt = jwtOf(v);
  if (jwt) return { bytes: null, enc: null, text: v.length + ' 个字符，' + (/^Bearer\s/i.test(v) ? 'Bearer 后面是 ' : '') + 'JWT 的写法（三段 Base64 用 . 连着：头部、载荷、签名）', jwt };
  // 几段十六进制用 - : . 连着：不是一整段编码
  const segs = v.split(/[-:.]/);
  if (segs.length >= 3 && segs.every((x) => /^[0-9a-fA-F]{4,}$/.test(x)) && /[a-fA-F]/.test(v) && v.length - segs.length + 1 >= 24) {
    return { bytes: null, enc: null, text: v.length + ' 个字符，' + segs.length + ' 段十六进制用「' + v[segs[0].length] + '」连着（各段 ' + segs.map((x) => x.length).join('、') + ' 个字符）' };
  }
  if (/^\d+$/.test(v)) {
    // 2026-12-07 gdtv 的 X-ITOUCHTV-Ca-Timestamp：整个值就是一个时间戳（13 位毫秒、10 位秒），与 near（发请求的时间）差不到一天。原来只写「13 个字符，全是数字」
    const ms = near === undefined ? null : v.length === 13 ? Number(v) : v.length === 10 ? Number(v) * 1000 : null;
    if (ms !== null && near !== undefined && msTimestampNear(String(ms), near) !== null) return { bytes: null, enc: null, text: v.length + ' 个字符，' + (v.length === 13 ? '毫秒' : '秒级') + '时间戳（' + localTime(ms) + '）', stamp: { ms } };
    return { bytes: null, enc: null, text: v.length + ' 个字符，全是数字' };
  }
  const hx = v.length >= 8 ? hexBytes(v) : null;
  if (hx) return { bytes: hx, enc: /[A-F]/.test(v) && !/[a-f]/.test(v) ? 'HEX' : 'hex', text: v.length + ' 个字符，十六进制' + (/[A-F]/.test(v) && !/[a-f]/.test(v) ? '（大写）' : '') + '，' + hx.length + ' 个字节' };
  const b = v.length >= 12 ? base64Canonical(v) : null;
  if (b) return { bytes: b, enc: /[-_]/.test(v) ? 'base64url' : 'base64', text: v.length + ' 个字符，Base64' + (/[-_]/.test(v) ? '（URL 写法）' : '') + '，解码后 ' + b.length + ' 个字节' };
  const st = near === undefined ? null : stampedParts(v, near);
  if (st) {
    const parts = st.lens.map((n, i) => (i === st.index ? '第 ' + (i + 1) + ' 段是' + st.unit + '时间戳（' + localTime(st.ms) + '）' : '第 ' + (i + 1) + ' 段 ' + n + ' 个字符'));
    return { bytes: null, enc: null, text: v.length + ' 个字符，用「' + st.sep + '」分成 ' + st.lens.length + ' 段：' + parts.join('，'), stamp: { ms: st.ms } };
  }
  return { bytes: null, enc: null, text: v.length + ' 个字符' };
}

/** 输出是这么多字节的标准摘要（只用来决定去重算哪几种，不是结论） */
const BY_SIZE: Record<number, DigestName[]> = { 4: ['CRC32'], 16: ['MD5'], 20: ['SHA-1'], 28: ['SHA-224'], 32: ['SHA-256', 'SM3'], 48: ['SHA-384'], 64: ['SHA-512'] };
export function digestsOfSize(bytes: number): DigestName[] { return BY_SIZE[bytes] ?? []; }
/** 2026-12-25：输出同样长、少见的几种。常见的都对不上才试，另给时间，不占常见的 */
const RARE: Record<number, DigestName[]> = { 20: ['RIPEMD-160'], 32: ['SHA3-256', 'Keccak-256'], 64: ['SHA3-512', 'Keccak-512'] };
export function rareDigests(bytes: number): DigestName[] { return RARE[bytes] ?? []; }
const RARE_MS = 500;
/**
 * 2026-12-25：十六进制的值也可能是摘要里截取的一段（md5(x).substr(0, 20)、sha256(x).slice(0, 32)）。
 * 至少 8 个字节（16 个字符、64 位）才算：几十万次重算里碰巧相同的可能可以不计
 */
const MIN_CUT_BYTES = 8;
const CUT_FROM: DigestName[] = ['MD5', 'SHA-1', 'SHA-256', 'SM3', 'SHA-224', 'SHA-384', 'SHA-512'];
export const cutDigests = (bytes: number): DigestName[] => (bytes < MIN_CUT_BYTES ? [] : CUT_FROM.filter((n) => DIGESTS[n].size > bytes));
/** 这个值的长度值不值得拿摘要去重算：正好是一种摘要的长度，或者是十六进制、可能是截取的一段 */
export function canBeDigest(shape: ValueShape): boolean {
  const n = shape.bytes?.length ?? 0;
  return !!shape.enc && (!!digestsOfSize(n).length || ((shape.enc === 'hex' || shape.enc === 'HEX') && !!cutDigests(n).length));
}

/** 要重算的一种摘要：标准的，或把几个常量换掉的 */
export interface DigestKind {
  name: string;
  fn: (m: Bytes) => Bytes;
  size: number;
  /** HMAC 用的分组长度 */
  block: number;
  /** 改过的：改了哪几处（显示用） */
  changes?: string[];
  /** 2026-12-14（match/1）改过的：是哪种标准算法、换了哪几个常量（第 5 步写进管线的摘要那一步，换一页时照样能算） */
  alg?: DigestName;
  swaps?: ConstSwap[];
  /** 2026-12-25：改过的 MD5 左移位数（16 个） */
  shifts?: number[];
}
const kindOf = (n: DigestName): DigestKind => ({ name: n, fn: DIGESTS[n].fn, size: DIGESTS[n].size, block: DIGESTS[n].block });
function hmacWith(k: DigestKind, key: Bytes, msg: Bytes): Bytes {
  let kk = key.length > k.block ? k.fn(key) : key;
  if (kk.length < k.block) { const p = new Uint8Array(k.block); p.set(kk); kk = p; }
  const i = new Uint8Array(k.block + msg.length), o = new Uint8Array(k.block + k.size);
  for (let x = 0; x < k.block; x++) { i[x] = kk[x] ^ 0x36; o[x] = kk[x] ^ 0x5c; }
  i.set(msg, k.block);
  o.set(k.fn(i), k.block);
  return k.fn(o);
}

/** 和标准不一样、可以换成代码里的写法拿去算的 */
export const isChanged = (f: CryptoFinding): boolean => (f.status === 'modified' && f.modified.length > 0) || !!f.order || !!f.shifts;

const hex8 = (n: number): string => '0x' + (n >>> 0).toString(16).padStart(8, '0');
/**
 * 脚本里像标准摘要、但有常量与标准不同的：把标准实现的这些常量换成脚本里的，得到一个可以在本地算的变体。
 * 同一个函数里同一种算法的几组常量（轮常量、初始值）合成一个变体。只支持常量是参数的那几种（MD5、SHA-1、SHA-256、SM3）
 */
export function variantsFromFindings(findings: CryptoFinding[]): DigestKind[] {
  const out: DigestKind[] = [];
  const groups = new Map<string, CryptoFinding[]>();
  for (const f of findings) {
    if (!isChanged(f) || !SWAPPABLE.includes(f.algo as DigestName)) continue;
    const k = f.algo + '@' + (f.fn ? f.fn.start : -1);
    groups.set(k, [...(groups.get(k) ?? []), f]);
  }
  // 2026-12-25：轮常量和初始值写在不同的函数里、都改过的：各算各的之外，合在一起的也试
  for (const algo of SWAPPABLE) { const own = [...groups].filter(([k]) => k.startsWith(algo + '@')); if (own.length > 1) groups.set(algo + '@all', own.flatMap(([, l]) => l)); }
  for (const [k, list] of groups) {
    const algo = k.split('@')[0] as DigestName;
    const swaps: ConstSwap[] = [];
    const changes: string[] = [];
    for (const f of list) for (const m of f.modified) {
      swaps.push({ from: m.expected >>> 0, to: m.found >>> 0, ...(m.text ? { text: m.text } : {}) });
      changes.push(f.part + '里的 ' + hex8(m.expected) + ' 改成了 ' + (m.text ? m.text + '（按 32 位算是 ' + hex8(m.found) + '）' : hex8(m.found)));
    }
    // 2026-12-25：初始值换了先后的（2027-01-02 轮常量也是），按位置换成代码里的；左移位数改过的（同一个脚本里各处记的是同一份）
    for (const f of list) if (f.order) {
      (f.std ?? initOf(algo)).forEach((v, i) => { if ((v >>> 0) !== f.order![i]) swaps.push({ from: v >>> 0, to: f.order![i] }); });
      changes.push(f.part + '的先后和标准不同，' + orderText(f));
    }
    const shifts = list.find((f) => f.shifts)?.shifts;
    if (shifts) changes.push('左移的位数是 ' + shifts.join('、') + '（标准是 ' + MD5_SHIFTS.join('、') + '）');
    // 同一个标准值换成两种不同的：说不清是哪一种，不试
    if (swaps.some((x) => swaps.some((y) => x.from === y.from && x.to !== y.to))) continue;
    const fn = swappedDigest(algo, swaps, shifts);
    if (!fn || out.some((x) => x.alg === algo && JSON.stringify([x.swaps, x.shifts]) === JSON.stringify([swaps, shifts]))) continue;
    const std = DIGESTS[algo];
    out.push({ name: '改过的 ' + algo, fn, size: std.size, block: std.block, changes, alg: algo, swaps, ...(shifts ? { shifts } : {}) });
  }
  return out;
}

/** 页面的函数对固定输入算出的结果（十六进制或 Base64）与这个变体在本地算的是不是相同 */
export function variantMatches(k: DigestKind, input: string, got: string): boolean {
  const d = k.fn(utf8Bytes(input));
  const g = got.trim();
  return g.toLowerCase() === hexOf(d) || g === base64Of(d);
}

/** 重算用的一个值 */
export interface Atom {
  /** 它是什么：query 参数 ts、请求体原文、字面量 "abc"（第 12 行） */
  label: string;
  text: string;
  /** salt：脚本里的字面量（密钥、盐）；canon：由参数拼出来的串 */
  kind: 'field' | 'whole' | 'canon' | 'salt';
  /** 2026-12-10（mashangpa 第 4 题）写成管线用。field：哪个字段、在哪；canon 里「只把值连起来」的：是哪几个字段的值、按什么先后 */
  name?: string;
  where?: string;
  fields?: string[];
  order?: 'sorted' | 'given';
  /** 2026-12-24（导出签名函数，sign-export.ts）：whole、canon 是怎么从请求得到的，换一个请求照着再拼一次 */
  how?: AtomHow;
  /** 2026-12-31（mashangpa 第 9 题）field：text 是这个字段的值解开这种编码以后的文字（core/field-decode.ts） */
  dec?: FieldDec;
  /** 2027-01-02：只取了这个字段（Cookie）的值用 sep 分开的第 i 段（淘宝的 _m_h5_tk 前一半是签名用的 token） */
  cut?: { sep: string; i: number };
  /** 2027-01-02：少见的几种，只在按名字填空位（tryNamed）、和字面量配对时用，不进两两组合：别的拼法找得和以前一样快 */
  more?: true;
  /** 值在哪看到的，不写在脚本里：更早的返回内容。换一个请求可能不一样 */
  from?: 'response';
}
/**
 * list：参数拼成一串（join：'k=v&' 之间有 &，'k=v' 之间没有，'kv' 名字和值直接连，'v' 只有值；skipEmpty：去掉空值）；
 * 2027-01-02：order 'nocase' 按名字排序、不分大小写，'values' 按拼好的每一项自己排序（只拼值时就是把值排序）；
 * enc：名字和值都 encodeURIComponent 过；json：请求体里是对象、数组的也算，写成 JSON；
 * only：只要这几个字段、照这个先后（请求里有个字段专门列着哪些参与签名，有道的 pointParam=client,mysticTime,product）；
 * body、search：请求体、查询串的原文，without：去掉要算的这个字段；now：发请求那一刻的时间戳，请求里没有哪个字段看得出它；
 * 别的是整段的地址、路径、方法
 */
export type AtomHow =
  | { k: 'list'; from: 'query' | 'body' | 'both'; order: 'sorted' | 'given' | 'nocase' | 'values'; join: 'k=v&' | 'k=v' | 'kv' | 'v'; skipEmpty?: true; enc?: true; json?: true; only?: string[] }
  | { k: 'body' | 'search'; without?: true }
  | { k: 'now'; unit: 'ms' | 's' }
  | { k: 'path' | 'path+search' | 'url' | 'method' };

const SKIP_HEADERS = /^(user-agent|accept|accept-.*|content-type|content-length|referer|origin|host|connection|cache-control|pragma|sec-.*|upgrade-insecure-requests|x-requested-with|if-.*|range|dnt|priority)$/i;
const WHERE: Record<string, string> = { query: 'query 参数 ', body: '请求体字段 ', form: '表单字段 ', header: '请求头 ', cookie: 'Cookie ' };

/**
 * 这次请求里可以拿来重算的值：别的字段的值、正文原文、查询串、路径、整个地址，和由参数拼出来的串
 * （按名字排序的 k=v&k=v、去掉空值的、只拼值的、原来顺序的、k=v 之间不加 & 的；都不含这个字段自己）
 * 2026-12-06 kugou（complexsearch 的 signature）：MD5(字面量 + 参数按名字排序拼成 k=vk=v + 同一个字面量)，k=v 之间什么都不加。
 * 原来只有 k=v&k=v 和 kv 直接连，重算不出来，就写了「不确定」
 */
export function requestAtoms(fields: WireField[], req: { method: string; url: string; postData?: string }, self: WireField): Atom[] {
  const out: Atom[] = [];
  const seen = new Set<string>();
  const add = (label: string, text: string, kind: Atom['kind'], more: Partial<Atom> = {}): void => {
    if (!text || text.length > 65536 || seen.has(text) || text === self.value) return;
    seen.add(text);
    out.push({ label, text, kind, ...more });
  };
  const isSelf = (f: WireField): boolean => f.where === self.where && f.path === self.path;
  const params = fields.filter((f) => (f.where === 'query' || f.where === 'body' || f.where === 'form') && !isSelf(f) && !/[.[]/.test(f.path));
  // 由参数拼出来的串：查询串的、正文的、两处合起来的
  const sets: [string, WireField[], 'query' | 'body' | 'both'][] = [];
  const q = params.filter((f) => f.where === 'query'), b = params.filter((f) => f.where !== 'query');
  if (q.length) sets.push(['query 参数', q, 'query']);
  if (b.length) sets.push(['请求体字段', b, 'body']);
  if (q.length && b.length) sets.push(['query 参数和请求体字段', params, 'both']);
  /** k=vk=v 的几种：等整段的值（正文原文、查询串、路径、地址）都加完再加 */
  const joined: [string, string, AtomHow][] = [];
  for (const [what, list, from] of sets) {
    const how = (order: 'sorted' | 'given', join: 'k=v&' | 'k=v' | 'kv' | 'v', skipEmpty = false): { how: AtomHow } => ({ how: { k: 'list', from, order, join, ...(skipEmpty ? { skipEmpty: true as const } : {}) } });
    const sorted = [...list].sort((x, y) => (x.field < y.field ? -1 : x.field > y.field ? 1 : 0));
    const nonEmpty = sorted.filter((f) => f.value !== ''), many = nonEmpty.length > 1; // 只有一个值时「把值连起来」就是它自己，后面按字段加

    add(what + '按名字排序拼成 k=v&k=v', sorted.map((f) => f.field + '=' + f.value).join('&'), 'canon', how('sorted', 'k=v&'));
    if (nonEmpty.length !== sorted.length) add(what + '（去掉空值）按名字排序拼成 k=v&k=v', nonEmpty.map((f) => f.field + '=' + f.value).join('&'), 'canon', how('sorted', 'k=v&', true));
    add(what + '按名字排序、名字和值直接连起来', sorted.map((f) => f.field + f.value).join(''), 'canon', how('sorted', 'kv'));
    if (many) add(what + '按名字排序、只把值连起来', sorted.map((f) => f.value).join(''), 'canon', { fields: sorted.map((f) => f.path), order: 'sorted', ...how('sorted', 'v') });
    add(what + '按原来的顺序拼成 k=v&k=v', list.map((f) => f.field + '=' + f.value).join('&'), 'canon', how('given', 'k=v&'));
    if (many) add(what + '按原来的顺序、只把值连起来', list.map((f) => f.value).join(''), 'canon', { fields: list.map((f) => f.path), order: 'given', ...how('given', 'v') });
    joined.push([what + '按名字排序拼成 k=vk=v', sorted.map((f) => f.field + '=' + f.value).join(''), how('sorted', 'k=v').how]);
    if (nonEmpty.length !== sorted.length) joined.push([what + '（去掉空值）按名字排序拼成 k=vk=v', nonEmpty.map((f) => f.field + '=' + f.value).join(''), how('sorted', 'k=v', true).how]);
    joined.push([what + '按原来的顺序拼成 k=vk=v', list.map((f) => f.field + '=' + f.value).join(''), how('given', 'k=v').how]);
  }
  let u: URL | null = null;
  try { u = new URL(req.url); } catch { u = null; }
  if (req.postData) {
    add('请求体原文', req.postData, 'whole', { how: { k: 'body' } });
    // 正文是 JSON、这个字段在正文里：去掉它之后的 JSON
    if (self.where === 'body' && !/[.[]/.test(self.path)) {
      try { const o = JSON.parse(req.postData); if (o && typeof o === 'object' && !Array.isArray(o) && self.field in o) { delete o[self.field]; add('请求体（JSON）去掉 ' + self.field + ' 之后', JSON.stringify(o), 'canon', { how: { k: 'body', without: true } }); } } catch { /* 不是 JSON */ }
    }
  }
  if (u) {
    if (u.search.length > 1) {
      add('查询串原文', u.search.slice(1), 'whole', { how: { k: 'search' } });
      if (self.where === 'query') add('查询串去掉 ' + self.field + ' 之后', u.search.slice(1).split('&').filter((p) => p.split('=')[0] !== self.field).join('&'), 'canon', { how: { k: 'search', without: true } });
    }
    add('路径', u.pathname, 'whole', { how: { k: 'path' } });
    add('路径加查询串', u.pathname + u.search, 'whole', { how: { k: 'path+search' } });
    add('完整地址', req.url, 'whole', { how: { k: 'url' } });
  }
  // 排在整段的值后面、各个字段的值前面：recomputeDigest 的 HMAC、三段的拼法只用前 6 个不是字段的值（wholes），这 6 个与原来相同
  // （审查：放在拼好的参数串后面时，没有空值的请求里第 6 个原来是请求体原文或路径，MD5(请求体 + 时间戳 + 密钥) 就算不出了）
  for (const [label, text, how] of joined) add(label, text, 'canon', { how });
  // 各个字段的值：参数在前，自己加的请求头其次，Cookie 最后
  const rest = fields.filter((f) => !isSelf(f) && f.value !== '' && f.where !== 'raw-body');
  const rank = (f: WireField): number => (f.where === 'header' ? (SKIP_HEADERS.test(f.field) ? 9 : 1) : f.where === 'cookie' ? 2 : 0);
  let cookies = 0;
  const used: WireField[] = [];
  for (const f of [...rest].sort((x, y) => rank(x) - rank(y))) {
    if (rank(f) === 9 || (f.where === 'cookie' && ++cookies > 8)) continue;
    if (f.value.length > 4096) continue;
    add((WHERE[f.where] ?? '') + f.path, f.value, 'field', { name: f.path, where: f.where });
    if (f.where !== 'cookie') used.push(f);
  }
  add('请求方法', req.method.toUpperCase(), 'whole', { how: { k: 'method' } });
  // 2026-12-31（mashangpa 第 9 题）：编码过的字段解开一层以后的文字（tt = btoa(毫秒时间戳)，签名里用的是时间戳）。放在最后，前面各种拼法取前几个值时和原来一样
  for (const f of used) {
    const o = openedValue(f.value);
    if (o) add((WHERE[f.where] ?? '') + f.path + decText(o.dec), o.text, 'field', { name: f.path, where: f.where, dec: o.dec });
  }
  return out;
}

/** 名字和值的一列照这种写法拼成一串（requestAtoms、sign-export.ts 的 textOfHow 都用它，两边才一样） */
export function listText(list: readonly (readonly [string, string])[], h: Extract<AtomHow, { k: 'list' }>): string {
  let l = h.only ? h.only.flatMap((n) => list.filter((x) => x[0] === n).slice(0, 1)) : [...list];
  if (h.skipEmpty) l = l.filter((x) => x[1] !== '');
  const up = (s: string): string => s.toUpperCase();
  if (h.order === 'sorted') l = [...l].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  else if (h.order === 'nocase') l = [...l].sort((x, y) => (up(x[0]) < up(y[0]) ? -1 : up(x[0]) > up(y[0]) ? 1 : 0));
  const e = h.enc ? encodeURIComponent : (s: string): string => s;
  const items = l.map(([k, v]) => (h.join === 'v' ? e(v) : e(k) + (h.join === 'kv' ? '' : '=') + e(v)));
  return (h.order === 'values' ? items.sort() : items).join(h.join === 'k=v&' ? '&' : '');
}
const FROM_TEXT = { query: 'query 参数', body: '请求体字段', both: 'query 参数和请求体字段' } as const;
const listLabel = (h: Extract<AtomHow, { k: 'list' }>): string => (h.only ? '字段 ' + h.only.join('、') + ' ' : FROM_TEXT[h.from]) + (h.json ? '（对象、数组写成 JSON）' : '') + (h.skipEmpty ? '（去掉空值）' : '') + (h.enc ? '（名字和值 URL 编码过）' : '')
  + (h.order === 'sorted' ? '按名字排序' : h.order === 'nocase' ? '按名字排序（不分大小写）' : h.order === 'values' ? (h.join === 'v' ? '把值排序' : '按拼好的每一项排序') : '按原来的顺序')
  + (h.join === 'v' ? '、只把值连起来' : h.join === 'kv' ? '、名字和值直接连起来' : '拼成 ' + (h.join === 'k=v&' ? 'k=v&k=v' : 'k=vk=v'));
/**
 * 2027-01-02：requestAtoms 里没有的几种拼法、Cookie 里的一段。真实网站量出来的：酷狗把值排序再连、福建公共资源去掉空值再把名字和值连起来（不分大小写）、
 * B 站排序以后按 URL 编码拼、淘宝用 Cookie _m_h5_tk 里用 _ 分开的前一段。都标 more
 */
export function rareAtoms(fields: WireField[], req: { method: string; url: string; postData?: string }, self: WireField, had: readonly Atom[]): Atom[] {
  const out: Atom[] = [], seen = new Set(had.map((a) => a.text));
  const add = (a: Atom): void => { if (a.text && a.text.length <= 65_536 && a.text !== self.value && !seen.has(a.text) && out.length < 120) { seen.add(a.text); out.push({ ...a, more: true }); } };
  const mine = (f: WireField): boolean => f.where === self.where && f.path === self.path, flat = fields.filter((f) => !mine(f) && !/[.[]/.test(f.path));
  const q = flat.filter((f) => f.where === 'query').map((f): [string, string] => [f.field, f.value]), b = flat.filter((f) => f.where === 'body' || f.where === 'form').map((f): [string, string] => [f.field, f.value]);
  // 请求体里是对象、数组的：拆成了里面的字段，整个写成 JSON 的另算
  let whole: [string, string][] | null = null;
  if (req.postData && /^\s*\{/.test(req.postData)) try {
    const o = JSON.parse(req.postData) as Record<string, unknown>;
    if (Object.values(o).some((v) => v && typeof v === 'object')) whole = Object.entries(o).filter(([k]) => !(self.where === 'body' && k === self.path)).map(([k, v]) => [k, v && typeof v === 'object' ? JSON.stringify(v) : v === null || v === undefined ? '' : String(v)]);
  } catch { /* 不是 JSON */ }
  // 有个字段列着参与签名的是哪几个（pointParam=client,mysticTime,product、signHeaders……）；里面多出来的一个名字（key）不是字段，是密钥的名字
  for (const f of fields) {
    const only = /^[\w.-]+(?:[,;|][\w.-]+)+$/.test(f.value) && f.where !== 'cookie' && f.value.length <= 600 ? [...new Set(f.value.split(/[,;|]/))] : [], all = [...q, ...b], have = only.filter((n) => all.some((x) => x[0] === n));
    if (have.length < 2 || have.length < only.length - 1) continue;
    for (const order of ['given', 'sorted'] as const) for (const join of ['k=v&', 'kv', 'v', 'k=v'] as const) { const h = { k: 'list', from: b.length && q.length ? 'both' : b.length ? 'body' : 'query', order, join, only: have } satisfies AtomHow; add({ label: listLabel(h), text: listText(all, h), kind: 'canon', how: h }); }
  }
  const sets: ['query' | 'body' | 'both', [string, string][], boolean][] = [];
  if (q.length) sets.push(['query', q, false]);
  if (b.length) sets.push(['body', b, false]);
  if (q.length && b.length) sets.push(['both', [...q, ...b], false]);
  if (whole) { sets.push(['body', whole, true]); if (q.length) sets.push(['both', [...q, ...whole], true]); }
  for (const [from, list, json] of sets) for (const join of ['k=v&', 'kv', 'k=v', 'v'] as const) for (const order of ['sorted', 'nocase', 'values', 'given'] as const) for (const skipEmpty of [false, true]) for (const enc of join === 'k=v&' ? [false, true] : [false]) {
    const h = { k: 'list', from, order, join, ...(skipEmpty ? { skipEmpty: true as const } : {}), ...(enc ? { enc: true as const } : {}), ...(json ? { json: true as const } : {}) } satisfies AtomHow;
    add({ label: listLabel(h), text: listText(list, h), kind: 'canon', how: h });
  }
  // requestAtoms 不收太长的值；代码里写明了空位是哪个字段的（淘宝的 data 常常上万个字符），按名字还要用
  for (const f of flat) if (f.value.length > 4096 && f.value.length <= 65_536) add({ label: (WHERE[f.where] ?? '') + f.path, text: f.value, kind: 'field', name: f.path, where: f.where });
  // Cookie：整个的、用 _ | . 这些分开的每一段（像令牌的名字在前）
  const token = /tk|token|csrf|xsrf|sess|sid|auth/i, cookies = fields.filter((f) => f.where === 'cookie' && !mine(f) && f.value.length >= 8 && f.value.length <= 1024).sort((x, y) => Number(token.test(y.path)) - Number(token.test(x.path))).slice(0, 24);
  for (const f of cookies) {
    add({ label: 'Cookie ' + f.path, text: f.value, kind: 'field', name: f.path, where: 'cookie' });
    for (const sep of ['_', '|', '%7C', '.', ':', '-', '&']) { const parts = f.value.split(sep); if (parts.length > 1 && parts.length <= 6) parts.forEach((text, i) => { if (text.length >= 8) add({ label: 'Cookie ' + f.path + ' 用 ' + sep + ' 分开的第 ' + (i + 1) + ' 段', text, kind: 'field', name: f.path, where: 'cookie', cut: { sep, i } }); }); }
  }
  return out;
}
/**
 * 更早的返回内容里的短字符串：签名用的密钥、令牌常常是别的接口给的（有道翻译的 secretKey、B 站导航接口的 wbi_img）。
 * bodies：照先后，越晚的越靠前；地址取文件名那一段（B 站的密钥就写在图片地址里）
 */
export function earlierValues(bodies: readonly { url: string; body: string }[], self: string): Atom[] {
  const out: Atom[] = [], seen = new Set([self]);
  const at = (url: string): string => { try { return new URL(url).pathname; } catch { return url.slice(0, 60); } };
  for (const { url, body } of [...bodies].reverse()) {
    if (out.length >= 300) break;
    const text = body.trim(), m = /^[\w$.]{1,80}\(([\s\S]*)\);?$/.exec(text);
    let o: unknown;
    try { o = JSON.parse(m ? m[1] : text); } catch { continue; }
    let left = 4000;
    const walk = (v: unknown, path: string, deep: number): void => {
      if (--left < 0 || deep > 8 || out.length >= 300) return;
      if (typeof v === 'string') {
        const s = /^https?:\/\//.test(v) ? /([^/.?#]+)(?:\.\w+)?(?:[?#].*)?$/.exec(v)?.[1] ?? '' : v;
        if (s.length >= 6 && s.length <= 128 && /^[\x21-\x7e]+$/.test(s) && !seen.has(s) && /\d/.test(s) && /[A-Za-z]/.test(s)) { seen.add(s); out.push({ label: '更早的返回内容 ' + at(url) + ' 里的 ' + path + (s !== v ? '（地址里的文件名）' : ''), text: s, kind: 'salt', from: 'response', more: true }); }
        return;
      }
      if (Array.isArray(v)) { v.slice(0, 20).forEach((x, i) => walk(x, path + '[' + i + ']', deep + 1)); return; }
      if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? path + '.' + k : k, deep + 1);
    };
    walk(o, '', 0);
  }
  return out;
}

export interface DigestMatch {
  kind: DigestKind;
  /** HMAC：密钥是哪个值 */
  hmacKey?: Atom;
  /** 输入是怎么拼出来的：各段按顺序（sep 是字面写在中间的分隔符） */
  parts: (Atom | { sep: string })[];
  /** 套了两层：里面一层的摘要（十六进制）再做外面这一层；tail：里面一层的十六进制后面再接的值 */
  inner?: { kind: DigestKind; upper: boolean; tail?: Atom };
  /** 输出怎么写的 */
  output: string;
  /** 只取了摘要十六进制的一段 */
  slice?: { from: number; to: number };
}

export interface DigestSearch {
  match: DigestMatch | null;
  /** 重算了哪几种摘要（按输出的长度定的） */
  kinds: string[];
  tried: number;
  ms: number;
  timedOut: boolean;
}

const SEPS = ['', '&', '|', ':', ',', '_', '-', '.', '#', '/', '\n'];

/**
 * 盐里像密钥的在前：16～128 个字符、大小写字母和数字都有、不同的字符多；长度是密钥常见的 16、24、32、44、48、64 个字符的再往前。
 * 带空白的、只有小写字母的（普通单词）、中间夹着引号、括号、=、: 这类分隔符的（配置的一整行，里面的值另有一个片段）在后。
 * 同样像的保持原来的先后
 */
export function keyLike(salts: Atom[]): Atom[] {
  const score = (t: string): number => {
    if (/\s/.test(t) || t.length < 8 || t.length > 256) return -10;
    let s = t.length >= 16 && t.length <= 128 ? 2 : 0;
    if (/[A-Z]/.test(t)) s++;
    if (/[a-z]/.test(t)) s++;
    if (/\d/.test(t)) s++;
    if (new Set(t).size >= 10) s++;
    if (/^[a-z]+$/.test(t)) s -= 3;
    if ([16, 24, 32, 44, 48, 64].includes(t.length)) s++;
    if (/["'`,;[\]{}()<>:]|=(?!=*$)/.test(t)) s -= 2;
    return s;
  };
  return salts.map((a, i) => ({ a, i, s: score(a.text) })).sort((x, y) => y.s - x.s || x.i - y.i).map((x) => x.a);
}
const SALT_SEPS = ['', '&', '|', ':', '_'];
/** 算出签名到发出请求最多隔这么久（毫秒） */
const CLOCK_BACK_MS = 1500;

/** 只有 %s 占位、各占位之间是同一个分隔符的格式模板（如 %s-%s-%s-%s-%s-%s-%s） */
function sprintfTemplateOf(text: string): { places: number; sep: string } | null {
  if (text.length > 120 || !text.includes('%s')) return null;
  const parts = text.split('%s');
  const places = parts.length - 1;
  if (places < 2 || places > 12 || parts[0] || parts[parts.length - 1]) return null;
  const sep = parts[1];
  if (!sep || sep.length > 4 || parts.slice(1, -1).some((x) => x !== sep)) return null;
  return { places, sep };
}

/** 保序子集（按原子原来的先后，不重排）：从 items 里挑 1..maxLen 个 */
function orderedSubsets<T>(items: T[], maxLen: number): T[][] {
  const out: T[][] = [];
  const walk = (start: number, cur: T[]): void => {
    if (cur.length) out.push([...cur]);
    if (cur.length >= maxLen) return;
    for (let i = start; i < items.length; i++) { cur.push(items[i]); walk(i + 1, cur); cur.pop(); }
  };
  walk(0, []);
  return out;
}

/**
 * 用 atoms（请求里的值、参数拼出来的串、脚本里的字面量）按常见的拼法重算，找出与 value 完全相同的一种。
 * 找到了算法和输入就都是确定的；没找到只说明「不是这些值按这些拼法算的」。extra：脚本里改过常量的变体，一并试。
 * maxMs 是每一遍（常见的、少见的、截取的）各自的时间；totalMs：几遍加起来最多多少毫秒（不给就不限）；
 * clock：代码里取了当前时间时，发请求的时间（毫秒；页面停过的，减去停着的那段再给一个），见 tryClock
 */
export function recomputeDigest(value: string, atoms: Atom[], extra: DigestKind[] = [], given: { maxMs?: number; totalMs?: number; shapes?: readonly string[][]; clock?: readonly number[]; signs?: readonly SignShape[]; hot?: readonly string[]; far?: readonly string[]; steady?: boolean; /** 只按代码里读出的拼法、整段的值配密钥、夹心的试：点开字段马上要的那一遍 */ strong?: boolean } = {}): DigestSearch {
  // 2027-01-02：好几个不同的请求都带着同一个值：多半是编号、令牌，不是由这个请求算的。最像的几种拼法照试，别的少花时间，也不试截取的
  if (given.steady) given = { ...given, maxMs: Math.min(given.maxMs ?? 1500, 400) };
  const until = given.totalMs === undefined ? Infinity : Date.now() + given.totalMs, opts = { ...given, until };
  const shape = valueShape(value);
  if (!shape.bytes || !shape.enc) return { match: null, kinds: [], tried: 0, ms: 0, timedOut: false };
  const n = shape.bytes.length, hexed = shape.enc === 'hex' || shape.enc === 'HEX';
  // 输出正好这么长的；十六进制且只有 8 个字节（16 个字符）时，最常见的是 MD5 的十六进制里取的一段
  const whole: TryKind[] = [...digestsOfSize(n).map(kindOf), ...extra.filter((k) => k.size === n)].map((k) => ({ k, sliced: false }));
  if (hexed && n === 8) whole.push({ k: kindOf('MD5'), sliced: true }, ...extra.filter((k) => k.size === 16).map((k) => ({ k, sliced: true })));
  let first = digestPass(value, shape, atoms, whole, opts);
  if (given.steady || given.strong) return first;
  const rare: TryKind[] = first.match ? [] : rareDigests(n).map((x) => ({ k: kindOf(x), sliced: false }));
  const plus = (b: DigestSearch): DigestSearch => ({ match: b.match, kinds: [...first.kinds, ...b.kinds], tried: first.tried + b.tried, ms: first.ms + b.ms, timedOut: first.timedOut || b.timedOut });
  if (rare.length) first = plus(digestPass(value, shape, atoms, rare, { ...opts, brief: true, maxMs: Math.min(opts.maxMs ?? 1500, RARE_MS) }));
  if (first.match || !hexed || Date.now() > until) return first;
  // 2026-12-25：整段的都对不上，再试更长的摘要里截取的一段。另给时间，不占整段的：普通的 MD5 签名找得和以前一样快
  const had = new Set(whole.map((x) => x.k.name));
  const cut: TryKind[] = [...cutDigests(n).map(kindOf), ...(cutDigests(n).length ? extra.filter((k) => k.size > n) : [])].filter((k) => !had.has(k.name)).map((k) => ({ k, sliced: true }));
  if (!cut.length) return first;
  const maxMs = opts.maxMs ?? 1500;
  return plus(digestPass(value, shape, atoms, cut, { ...opts, brief: whole.length > 0, maxMs: whole.length ? Math.min(maxMs, 800) : maxMs }));
}
interface TryKind { k: DigestKind; sliced: boolean }
/** 用这几种摘要把各种拼法试一遍 */
function digestPass(value: string, shape: ValueShape, atoms: Atom[], kinds: TryKind[], opts: { maxMs?: number; until: number; shapes?: readonly string[][]; clock?: readonly number[]; brief?: boolean; signs?: readonly SignShape[]; hot?: readonly string[]; far?: readonly string[]; strong?: boolean }): DigestSearch {
  let t0 = Date.now();
  const began = t0;
  const maxMs = opts.maxMs ?? 1500;
  const res: DigestSearch = { match: null, kinds: [], tried: 0, ms: 0, timedOut: false };
  const done = (m: DigestMatch | null): DigestSearch => { res.match = m; res.ms = Date.now() - began; return res; };
  if (!shape.bytes || !shape.enc) return done(null);
  const want = shape.bytes, n = want.length;
  res.kinds = kinds.map((x) => x.k.name + (x.sliced ? '（取一段）' : ''));
  if (!kinds.length) return done(null);
  const output = shape.enc === 'hex' ? '十六进制（小写）' : shape.enc === 'HEX' ? '十六进制（大写）' : shape.enc === 'base64url' ? 'Base64（URL 写法）' : 'Base64';
  const wantHex = hexOf(want);
  const same = (d: Bytes): boolean => { for (let i = 0; i < n; i++) if (d[i] !== want[i]) return false; return true; };
  const enc = new Map<Atom, Bytes>();
  const B = (a: Atom): Bytes => { let b = enc.get(a); if (!b) { b = utf8Bytes(a.text); enc.set(a, b); } return b; };
  const sepB = new Map(SEPS.map((s) => [s, utf8Bytes(s)]));
  const join = (parts: (Atom | { sep: string })[]): Bytes => {
    let len = 0;
    const bs = parts.map((p) => { const b = 'sep' in p ? sepB.get(p.sep) ?? utf8Bytes(p.sep) : B(p); len += b.length; return b; });
    const o = new Uint8Array(len);
    let at = 0;
    for (const b of bs) { o.set(b, at); at += b.length; }
    return o;
  };
  let ticks = 0;
  // 一次要算好几种摘要的（截取的那一遍，里面有慢的 SHA-512）勤看钟，不然会超出给它的时间一大截
  const every = kinds.length > 3 || opts.until !== Infinity ? 15 : 255;
  const late = (): boolean => { if ((++ticks & every) === 0) { const now = Date.now(); if (now - t0 > maxMs || now > opts.until) res.timedOut = true; } return res.timedOut; };
  /** 这段输入用每一种摘要算一次（可以带 HMAC 的密钥、套两层） */
  const tryMsg = (parts: (Atom | { sep: string })[], msg: Bytes, hmacKey?: Atom): DigestMatch | null => {
    for (const { k, sliced } of kinds) {
      res.tried++;
      const d = hmacKey ? hmacWith(k, B(hmacKey), msg) : k.fn(msg);
      if (!sliced) { if (same(d)) return { kind: k, parts, output, ...(hmacKey ? { hmacKey } : {}) }; continue; }
      const at = hexOf(d).indexOf(wantHex);
      if (at >= 0) return { kind: k, parts, output, slice: { from: at, to: at + wantHex.length }, ...(hmacKey ? { hmacKey } : {}) };
    }
    return null;
  };
  const tryParts = (parts: (Atom | { sep: string })[]): DigestMatch | null => tryMsg(parts, join(parts));
  const inners: DigestKind[] = [kindOf('MD5'), kindOf('SHA-1'), kindOf('SHA-256')];
  /** 里面一层的十六进制（小写、大写）再做外面一层 */
  const tryDouble = (parts: (Atom | { sep: string })[], tail?: Atom): DigestMatch | null => {
    const msg = join(parts);
    for (const ik of inners) for (const upper of [false, true]) {
      const h = hexOf(ik.fn(msg));
      const text = utf8Bytes(upper ? h.toUpperCase() : h);
      const m = tryMsg(parts, tail ? (() => { const t = B(tail); const o = new Uint8Array(text.length + t.length); o.set(text); o.set(t, text.length); return o; })() : text);
      if (m) return { ...m, inner: { kind: ik, upper, ...(tail ? { tail } : {}) } };
    }
    return null;
  };
  const fields = atoms.filter((a) => a.kind !== 'salt' && !a.more), rare = atoms.filter((a) => a.kind !== 'salt' && a.more);
  const allSalts = atoms.filter((a) => a.kind === 'salt' && !a.more), salts = allSalts.slice(0, 240), told = atoms.filter((a) => a.from === 'response');
  // 2026-12-31：解开编码的值另外取几个，不占原来那 12 个的位置
  const values = (opened: boolean): Atom[] => fields.filter((a) => a.kind === 'field' && !!a.dec === opened && a.text.length <= 256);
  const small = [...values(false).slice(0, 12), ...values(true).slice(0, 4)];
  // 整段的值（正文原文、路径、拼好的参数串）：两段、三段的拼法里各最多用一个
  const wholes = fields.filter((a) => a.kind !== 'field' && a.text.length <= 8192).slice(0, 6);
  let m: DigestMatch | null;
  /**
   * 按行拼的签名串（API 网关的写法：请求方法、地址、时间戳……一行一个，末尾可能还有一个换行），直接取摘要或 HMAC。
   * 2026-12-07 gdtv.cn 的 X-ITOUCHTV-Ca-Signature = Base64(HMAC-SHA256(密钥, "GET\n" + 完整地址 + "\n" + 毫秒时间戳 + "\n"))，
   * 密钥是 WASM 内存里的一个串（不是请求头里的 X-ITOUCHTV-Ca-Key）。原来的拼法最多两段，三段的只用 ''、&、| 这些连，算不出。
   * 地址必有；另取一到两个短的值（时间戳在前）或请求体，排列各种先后；请求方法只放在最前。密钥：请求里的短值、像密钥的盐（最多 40 个）。
   * 最多约 840 种消息，自己限时 700 毫秒（不算进整体的超时，超了接着试后面的拼法）
   */
  const lineHead = fields.find((a) => a.label === '请求方法');
  const lineUrls = ['完整地址', '路径加查询串', '路径'].map((l) => fields.find((a) => a.label === l)).filter((a): a is Atom => !!a);
  const stamped = small.filter((a) => /^\d{10}(?:\d{3})?$/.test(a.text));
  const lineRest = [...stamped, ...small.filter((a) => !stamped.includes(a)), ...fields.filter((a) => a.label === '请求体原文' && a.text.length <= 8192)].slice(0, 5);
  const lineKeys = [...small.filter((a) => a.text.length >= 6 && a.text.length <= 128), ...keyLike(salts).slice(0, 40)];
  const tryLines = (): DigestMatch | null => {
    if (!lineUrls.length || !lineRest.length) return null;
    const deadline = Math.min(Date.now() + 700, opts.until);
    const orders: Atom[][] = [];
    for (const u of lineUrls) {
      for (const a of lineRest) orders.push([u, a], [a, u]);
      for (const a of lineRest) for (const b of lineRest) if (a !== b) orders.push([u, a, b], [a, u, b], [a, b, u]);
    }
    for (const seq of orders) for (const head of lineHead ? [true, false] : [false]) for (const tail of [true, false]) {
      const list = head ? [lineHead!, ...seq] : seq;
      const parts: (Atom | { sep: string })[] = [];
      list.forEach((a, i) => { if (i) parts.push({ sep: '\n' }); parts.push(a); });
      if (tail) parts.push({ sep: '\n' });
      const msg = join(parts);
      let hit = tryMsg(parts, msg);
      if (hit) return hit;
      for (const key of lineKeys) { if (!list.includes(key) && (hit = tryMsg(parts, msg, key))) return hit; }
      if (Date.now() > deadline) return null;
    }
    return null;
  };
  /**
   * 2026-12-25（zfcg 的 sign = MD5(SHA1(`${时间戳}_${路径}_字面量`) 的十六进制)）：照代码里读出的拼接（core/string-shapes.ts）填空位：
   * 字面量、分隔符都照代码，空位里填这次请求里的值，一层、两层都试。空位越多，拿来填的值越少。自己限时 700 毫秒，不占后面的时间
   */
  const uniq = (l: Atom[], max: number): Atom[] => [...new Set(l)].slice(0, max);
  const rest = fields.filter((a) => !stamped.includes(a) && a.text.length <= 8192), short = small.filter((a) => !stamped.includes(a));
  const main = rest.filter((a) => a.kind === 'whole' && a.how && ['path', 'body', 'search'].includes(a.how.k) && !('without' in a.how));
  const litOf = (x: string): (Atom | { sep: string })[] => (!x ? [] : x.replace(/[^\p{L}\p{N}]/gu, '').length >= 3 ? [salts.find((a) => a.text === x) ?? { label: '字面量 ' + JSON.stringify(x), text: x, kind: 'salt' }] : [{ sep: x }]);
  /** 一种拼法的空位全填上请求里的值。from：有几个空位时拿哪些值来填 */
  const filled = function* (texts: readonly string[], from: readonly Atom[][]): Generator<(Atom | { sep: string })[]> {
    const lits = texts.map(litOf), holes = texts.length - 1, list = from[holes] ?? [];
    if (!holes || !list.length) return;
    for (let i = 0, all = list.length ** holes; i < all; i++) {
      const parts = [...lits[0]];
      for (let h = 0, k = i; h < holes; h++, k = Math.floor(k / list.length)) parts.push(list[k % list.length], ...lits[h + 1]);
      yield parts;
    }
  };
  const tryShapes = (shapes: readonly string[][]): DigestMatch | null => {
    const deadline = Math.min(Date.now() + (opts.signs?.length ? 300 : 700), opts.until);
    const fill = [[], uniq([...stamped, ...rest], 60), uniq([...stamped, ...main, ...rest], 40), uniq([...stamped, ...main, ...short, ...rest], 14), uniq([...stamped, ...main, ...short], 7), uniq([...stamped, ...main, ...short], 5)];
    let k = 0;
    for (const texts of shapes) for (const parts of filled(texts, fill)) {
      const hit = tryParts(parts) ?? tryDouble(parts);
      if (hit) return hit;
      if ((k++ & 63) === 0 && Date.now() > deadline) return null;
    }
    return null;
  };
  /**
   * 2026-12-31（mashangpa 第 9 题，m = HMAC-SHA1(密钥 "xxxooo"，消息 "9527" + 毫秒时间戳)）：照代码里读出的拼接填好空位，当 HMAC 的消息；
   * 密钥是写入位置附近的字面量、请求里的短值。没读出拼法的（字符串还藏在表里），一个字面量接一个值、一个值接一个字面量也试。
   * 一个消息要配上每一个密钥，组合多：填空位的值少拿几个，两种各限时 300 毫秒，不占后面的时间。少见的、截取的那两遍（brief）只照拼法试 100 毫秒
   */
  const macKeys = [...salts.slice(0, 80), ...small.filter((a) => a.text.length >= 6 && a.text.length <= 128)];
  const tryMacs = (list: Iterable<(Atom | { sep: string })[]>): DigestMatch | null => {
    const deadline = Math.min(Date.now() + (opts.brief ? 100 : 300), opts.until);
    for (const parts of list) {
      const msg = join(parts);
      for (const key of macKeys) { const hit = parts.includes(key) && key.kind !== 'salt' ? null : tryMsg(parts, msg, key); if (hit) return hit; }
      if (Date.now() > deadline) return null;
    }
    return null;
  };
  const macShapes = function* (shapes: readonly string[][]): Generator<(Atom | { sep: string })[]> {
    const fill = [[], uniq([...stamped, ...main, ...short], 16), uniq([...stamped, ...main, ...short], 8), uniq([...stamped, ...main, ...short], 5), uniq([...stamped, ...main, ...short], 4), uniq([...stamped, ...main, ...short], 3)];
    for (const texts of shapes) yield* filled(texts, fill);
  };
  /**
   * 2026-12-31（mashangpa 第 9 题再推一步）：签名里有当前时间，请求里却没有哪个字段看得出它（时间戳加密以后才发）。代码里取了当前时间的，
   * 把发请求以前 1.5 秒里的每一毫秒（和每一秒）填进空位试：离发请求近的在前。别的空位填请求里的值，密钥是附近的字面量。自己限时 300 毫秒
   */
  const tryClock = (ats: readonly number[]): DigestMatch | null => {
    const deadline = Math.min(Date.now() + 300, opts.until), others = uniq([...main, ...short], 6), keys = macKeys.slice(0, 24);
    const plans: ((now: Atom) => (Atom | { sep: string })[])[] = [];
    for (const texts of [['', ''], ...(opts.shapes ?? [])]) {
      const lits = texts.map(litOf);
      if (texts.length === 2) plans.push((now) => [...lits[0], now, ...lits[1]]);
      else if (texts.length === 3) for (const o of others) plans.push((now) => [...lits[0], now, ...lits[1], o, ...lits[2]], (now) => [...lits[0], o, ...lits[1], now, ...lits[2]]);
      if (plans.length >= 48) break;
    }
    const nowAtom = (unit: 'ms' | 's', t: number): Atom => ({ label: unit === 'ms' ? '毫秒时间戳' : '秒级时间戳', text: String(t), kind: 'canon', how: { k: 'now', unit } });
    const seconds = new Set<number>();
    for (let back = 0; back <= CLOCK_BACK_MS; back++) for (const at of ats) {
      // 浏览器记的发请求时间和页面读的钟可能差一两毫秒：最近的几毫秒往后也试
      const times = back > 0 && back <= 5 ? [at - back, at + back] : [at - back];
      const list = times.map((t) => nowAtom('ms', t));
      for (const t of times) { const s = Math.floor(t / 1000); if (!seconds.has(s)) { seconds.add(s); list.push(nowAtom('s', s)); } }
      for (const now of list) for (const plan of plans) {
        const parts = plan(now), msg = join(parts);
        let hit = tryMsg(parts, msg);
        for (let i = 0; !hit && i < keys.length; i++) hit = tryMsg(parts, msg, keys[i]);
        if (hit) return hit;
      }
      if (Date.now() > deadline) return null;
    }
    return null;
  };
  const macLiterals = function* (from: Atom[]): Generator<(Atom | { sep: string })[]> {
    for (const a of from) for (const s of salts.slice(0, 60)) { yield [s, a]; yield [a, s]; }
  };
  /**
   * 2027-01-02：代码里读出了每个空位是什么（core/sign-shapes.ts）：按名字、字面量、「一串参数」「当前时间」去配请求里的值，配得上的几样互相组合；
   * 说不出是什么的空位、和配上了却不对的那一个，放开拿别的值试（最多两个）。密钥也一样。自己限时
   */
  const stampedAll = fields.filter((a) => a.kind === 'field' && /^1\d{9}(?:\d{3})?$/.test(a.text));
  const litAtom = (text: string): Atom => atoms.find((a) => a.kind === 'salt' && a.text === text) ?? { label: '字面量 ' + JSON.stringify(text), text, kind: 'salt' };
  const plainKey = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const hot = [...new Set(opts.hot ?? [])].map(litAtom), far = [...new Set(opts.far ?? [])].slice(0, 6000).map((text): Atom => ({ label: '字面量 ' + JSON.stringify(text), text, kind: 'salt' }));
  const tryNamed = (signs: readonly SignShape[]): DigestMatch | null => {
    const deadline = Math.min(Date.now() + (opts.brief ? 150 : 1000), opts.until), byKey = new Map<string, Atom[]>();
    for (const a of [...fields, ...rare]) if (a.kind === 'field' && a.name) for (const k of new Set([plainKey(a.name), plainKey(a.name.split('.').pop()!)])) { const l = byKey.get(k); if (l) l.push(a); else byKey.set(k, [a]); }
    const lists = [...fields, ...rare].filter((a) => a.kind === 'canon' || a.kind === 'whole'), none: Atom = { label: '空', text: '', kind: 'salt' }, missing: Atom = { label: 'undefined（页面上还没有这个值）', text: 'undefined', kind: 'salt' };
    const loose = uniq([...stampedAll, ...small, missing, ...hot, ...rare.filter((a) => a.kind === 'field'), ...told.slice(0, 120), ...keyLike(allSalts).slice(0, 120), ...allSalts.slice(0, 160), ...fields.filter((a) => a.kind === 'field' && a.text.length <= 8192), ...wholes, none], 560);
    const made = new Map<string, Atom[]>();
    /** 小函数一共只算这么久：脚本里像样的小函数可能有几十个 */
    let sums = 300;
    /** 服务器给的值经过脚本里的小函数：单个的；一样长的两个连起来的（同一个返回内容里的） */
    const derived = (via: NonNullable<SignHole['via']>): Atom[] => {
      const had = made.get(via.js);
      if (had) return had;
      const out: Atom[] = [], from = Date.now(), until = from + Math.min(sums, 200), seen = new Set<string>(), place = (a: Atom): string => a.label.split(' 里的 ')[0];
      const add = (args: string[], label: string): void => { const text = viaValue(via, args); if (text && !seen.has(text)) { seen.add(text); out.push({ label: label + ' 经过脚本里的 ' + via.name + '(…) 算出来的', text, kind: 'salt', from: 'response', more: true }); } };
      made.set(via.js, out);
      if (sums <= 0) return out;
      const end = (): Atom[] => { sums -= Date.now() - from; return out; };
      for (const a of told) for (const b of told) {
        if (Date.now() > until || out.length >= 80) return end();
        if (a === b || a.text.length !== b.text.length || place(a) !== place(b)) continue;
        add(via.n === 2 ? [a.text, b.text] : [a.text + b.text], a.label + ' 和 ' + b.label.split(' 里的 ')[1]);
      }
      if (via.n === 1) for (const a of told) { if (Date.now() > until || out.length >= 80) break; add([a.text], a.label); }
      return end();
    };
    /** wide：名字只对上一半的、「一串参数」的各种写法也算；先用窄的试一遍，快 */
    const matched = (h: SignHole, wide: boolean): Atom[] => {
      const got: Atom[] = [], keys = (h.names ?? []).map(plainKey).filter((k) => k);
      for (const k of keys) got.push(...(byKey.get(k) ?? []));
      if (wide && !got.length) for (const k of keys) if (k.length >= 3) for (const [name, l] of byKey) if (name.endsWith(k) || (name.length >= 3 && k.endsWith(name))) got.push(...l);
      // 令牌常放在 Cookie 里，名字只写 tk
      if (keys.some((k) => /token|tk$/.test(k))) for (const a of rare) if (a.where === 'cookie' && a.name && /tk|token/i.test(a.name)) got.push(a);
      // 接口地址、请求体：名字就是这么几种
      if (keys.some((k) => /^(url|uri|api|href|path|pathname|apiurl|requesturl|apipath)$/.test(k))) got.push(...['路径加查询串', '路径', '完整地址', '查询串原文'].flatMap((l) => fields.filter((a) => a.label === l)));
      if (keys.some((k) => /^(data|body|payload|postdata|params)$/.test(k))) {
        got.push(...fields.filter((a) => a.label === '请求体原文'));
        // 整个正文只有一两个字段的：说的就是它的值
        const inBody = [...fields, ...rare].filter((a) => a.kind === 'field' && !a.cut && (a.where === 'body' || a.where === 'form'));
        if (inBody.length <= 2) got.push(...inBody);
      }
      if (h.now) got.push(...stampedAll);
      for (const l of h.lits ?? []) got.push(l ? litAtom(l) : none);
      if (h.via) got.push(...derived(h.via));
      if (h.list || ((wide || !got.length) && keys.some((k) => /^(data|body|payload|params?|query|postdata)$/.test(k)))) got.push(...lists);
      return uniq(got, wide || h.via ? 90 : h.list ? 40 : 8);
    };
    let n = 0;
    const clean = (x: DigestMatch | null): DigestMatch | null => x && { ...x, parts: x.parts.filter((p) => ('sep' in p ? p.sep : p.text)) };
    const plans = signs.filter((s) => s.holes.length <= 9).map((s) => {
      const lits = s.texts.map(litOf), of = (wide: boolean) => ({ holes: s.holes.map((h) => matched(h, wide)), keys: s.key ? uniq([...matched(s.key, wide), ...(wide ? [...hot, ...keyLike(allSalts).slice(0, 40)] : hot.slice(0, 12))], 60) : [] });
      const near = of(false);
      let far: typeof near | null = null;
      return { lits, near, far: () => (far ??= of(true)) };
    });
    /** free：放开拿 from 里的值试的是哪几个空位；组合比 most 多的不试 */
    const run = (lits: (Atom | { sep: string })[][], { holes, keys }: { holes: Atom[][]; keys: Atom[] }, free: readonly number[], from: readonly Atom[], most: number): DigestMatch | null => {
      const pool = holes.map((l, k) => (free.includes(k) ? from : l)), all = pool.reduce((k, l) => k * l.length, 1);
      if (!all || all * (1 + keys.length) > most) return null;
      for (let k = 0; k < all; k++) {
        const parts = [...lits[0]];
        for (let h = 0, x = k; h < pool.length; h++) { parts.push(pool[h][x % pool[h].length], ...lits[h + 1]); x = Math.floor(x / pool[h].length); }
        const msg = join(parts);
        let hit: DigestMatch | null = null;
        for (const key of keys) if (key.text && !parts.includes(key) && (hit = tryMsg(parts, msg, key))) break;
        hit ??= tryMsg(parts, msg) ?? (all <= 300 && !keys.length ? tryDouble(parts) : null);
        if (hit) return hit;
        if ((++n & 31) === 0 && Date.now() > deadline) return null;
      }
      return null;
    };
    // 便宜的先做完：每个空位都说得出是什么 → 放开说不出的那一个 → 放开说错了的那一个 → 放宽名字。一个拼法的组合再多也不让别的等
    type Step = (p: (typeof plans)[number]) => DigestMatch | null;
    const blanks = (x: { holes: Atom[][] }): number[] => x.holes.flatMap((l, k) => (l.length ? [] : [k])), each = (x: { holes: Atom[][] }): number[] => x.holes.map((_l, k) => k);
    const one = (p: (typeof plans)[number], x: { holes: Atom[][]; keys: Atom[] }, which: number[], size: number, most: number): DigestMatch | null => { for (const k of which) { const hit = run(p.lits, x, [k], loose.slice(0, size), most); if (hit || Date.now() > deadline) return hit; } return null; };
    const steps: Step[] = [
      (p) => (blanks(p.near).length ? null : run(p.lits, p.near, [], [], 3_000)),
      (p) => (blanks(p.near).length === 1 ? one(p, p.near, blanks(p.near), 560, 12_000) : null),
      (p) => (blanks(p.near).length ? null : one(p, p.near, each(p.near), 140, 4_000)),
      // 别的空位都定了，只差一个：脚本里所有像密钥的字面量、更早返回内容里的值都试
      (p) => { const x = p.near, n = x.holes.length, rest = (k: number): number => x.holes.reduce((a, l, i) => a * (i === k ? 1 : l.length), 1); for (let k = n - 1; k >= 0; k--) { if (!rest(k) || rest(k) > 2 || x.keys.length || (n < 2 && !p.lits.some((l) => l.length))) continue; const hit = run(p.lits, x, [k], [...told, ...far], 14_000); if (hit || Date.now() > deadline) return hit; } return null; },
      (p) => (blanks(p.near).length === 2 ? run(p.lits, p.near, blanks(p.near), loose.slice(0, 60), 20_000) : null),
      (p) => (blanks(p.far()).length ? null : run(p.lits, p.far(), [], [], 40_000)),
      (p) => (blanks(p.near).length ? null : one(p, p.near, each(p.near), 560, 30_000)),
      (p) => (blanks(p.far()).length < 2 ? one(p, p.far(), blanks(p.far()).length ? blanks(p.far()) : each(p.far()), 300, 60_000) : null),
    ];
    for (const step of opts.brief ? steps.slice(0, 3) : steps) for (const p of plans) { const hit = step(p); if (hit) return clean(hit); if (Date.now() > deadline) return null; }
    return null;
  };
  /** 套两层的（财联社 MD5(SHA-1(参数排序拼好))）：消息只有几十种写法，不带盐的、带着写死在调用里的字面量的先试，很快 */
  const tryTwice = (): DigestMatch | null => {
    const from = [...fields, ...rare].filter((a) => a.kind !== 'field' && a.text.length <= 8192), deadline = Math.min(Date.now() + 250, opts.until);
    for (const a of from) { const hit = tryDouble([a]); if (hit) return hit; if (Date.now() > deadline) return null; }
    for (const a of from.slice(0, 8)) for (const s of hot.slice(0, 40)) { const hit = tryDouble([a, s]) ?? tryDouble([s, a]) ?? tryDouble([a], s); if (hit) return hit; if (Date.now() > deadline) return null; }
    return null;
  };
  /** 整段的值（路径加查询串、请求体……）当消息，密钥是写死的：只有一种拼法，字面量全试一遍 */
  const tryWhole = (): DigestMatch | null => {
    const keys = uniq([...hot, ...keyLike(allSalts), ...told], 480), from = uniq([...fields.filter((a) => a.kind === 'whole' && a.text.length <= 8192), ...fields.filter((a) => a.kind === 'canon').slice(0, 10), ...rare.filter((a) => a.kind === 'canon').slice(0, 12)], 28), deadline = Math.min(Date.now() + 500, opts.until);
    for (const key of keys) { for (const a of from) { const hit = tryMsg([a], B(a), key); if (hit) return hit; } if (Date.now() > deadline) return null; }
    return null;
  };
  /** 夹心的：时间戳 + 随机串 + 时间戳（国家医保局）；盐 + 参数 + 请求体 + 盐（酷狗）；少见的参数写法和盐配对 */
  const trySandwich = (): DigestMatch | null => {
    const deadline = Math.min(Date.now() + 500, opts.until), few = uniq([...stampedAll, ...fields.filter((a) => a.where === 'header' && a.text.length <= 64), ...small], 24);
    for (const a of few) for (const b of few) if (a !== b) for (const sep of ['', '&', '_', '|']) { const hit = tryParts(sep ? [a, { sep }, b, { sep }, a] : [a, b, a]); if (hit) return hit; }
    const body = fields.find((a) => a.label === '请求体原文'), salt = uniq([...hot, ...keyLike(allSalts), ...told.slice(0, 60), ...small.filter((a) => a.text.length <= 64)], 300), all = [...fields, ...rare].filter((a) => a.kind === 'canon'), listed = all.filter((a) => a.how?.k === 'list' && a.how.only), canon = [...listed, ...all.filter((a) => !listed.includes(a))].slice(0, 48);
    // 消息只有很少几种写法的：脚本里所有像密钥的字面量都试。写明了参与签名的是哪几个的先试
    const head = uniq([...listed.slice(0, 2), ...all.filter((a) => a.how?.k === 'list' && a.how.join === 'k=v&' && a.how.order === 'sorted' && !a.how.only && !a.how.enc).slice(0, 4)], 5), wide = Math.min(Date.now() + 400, opts.until);
    if (far.length || told.length) for (const c of head) for (const s of [...told, ...far]) { const hit = tryParts([c, { sep: '&key=' }, s]) ?? tryParts([c, s]) ?? tryParts([s, c]) ?? (body ? null : tryParts([c, { sep: '&' }, s])); if (hit) return hit; if ((s.text.length & 7) === 0 && Date.now() > wide) break; }
    // 参数串 + "&secret_key=" + 密钥：名字和密钥是分开传给公共函数的（爱奇艺的 createSign(e, "secret_key", "demo-key", true)）
    const named = hot.filter((a) => /^[A-Za-z_][\w-]{1,24}$/.test(a.text) && /key|secret|salt|token|sign|pwd|pass/i.test(a.text)).slice(0, 12);
    for (const c of canon.filter((a) => a.how?.k === 'list' && a.how.join === 'k=v&').slice(0, 12)) for (const k of named) for (const s of hot) { const hit = k === s ? null : tryParts([c, { sep: '&' }, k, { sep: '=' }, s]); if (hit) return hit; }
    for (const s of salt) {
      for (const c of canon) {
        const hit = tryParts([s, c]) ?? tryParts([c, s]) ?? tryParts([s, c, s]) ?? tryParts([c, { sep: '&' }, s]) ?? tryParts([c, { sep: '&key=' }, s]) ?? (body ? tryParts([s, c, body, s]) ?? tryParts([c, body, s]) ?? tryParts([s, c, body]) : null);
        if (hit) return hit;
      }
      if (Date.now() > deadline) return null;
    }
    return null;
  };
  // ① 单个值
  for (const a of fields) { if ((m = tryParts([a]))) return done(m); }
  if (opts.signs?.length) {
    const at = Date.now();
    if ((m = tryNamed(opts.signs))) return done(m);
    t0 += Date.now() - at;
  }
  if (!opts.brief) {
    const at = Date.now();
    if ((m = tryTwice() ?? tryWhole() ?? trySandwich())) return done(m);
    t0 += Date.now() - at;
  }
  if (opts.strong) return done(null);
  // 请求里有像时间戳的短值（10、13 位数字）时，按行拼的签名串先试：它限时，后面加盐、两段、HMAC 的组合多，放在后面可能等不到
  if (stamped.length && (m = tryLines())) return done(m);
  if (opts.shapes?.length) {
    const at = Date.now();
    if ((m = tryShapes(opts.shapes) ?? tryMacs(macShapes(opts.shapes)))) return done(m);
    t0 += Date.now() - at;
  }
  // 时间戳配字面量的最常见，先试；别的值放在 ④ 后面
  if (stamped.length && !opts.brief) {
    const at = Date.now();
    if ((m = tryMacs(macLiterals(stamped.slice(0, 3))))) return done(m);
    t0 += Date.now() - at;
  }
  // ② 值加盐：盐在前、在后、两头；常见的 &key=盐
  for (const a of fields) for (const s of salts) {
    for (const sep of SALT_SEPS) {
      if ((m = tryParts(sep ? [a, { sep }, s] : [a, s])) || (m = tryParts(sep ? [s, { sep }, a] : [s, a]))) return done(m);
    }
    if ((m = tryParts([s, a, s])) || (m = tryParts([a, { sep: '&key=' }, s])) || (m = tryParts([a, { sep: '&secret=' }, s])) || (m = tryParts([a, { sep: 'key=' }, s]))) return done(m);
    if (late()) return done(null);
  }
  // ③ 两个值
  for (const a of fields) for (const b of fields) {
    if (a === b) continue;
    for (const sep of SEPS) { if ((m = tryParts(sep ? [a, { sep }, b] : [a, b]))) return done(m); }
    if (late()) return done(null);
  }
  // ④a 2026-12-23 waimaoxia 登录接口 sign（Go WASM 的 sign(username, fingerprint, captchaKey, "", "", "")）：
  // HMAC-SHA256(密钥 = "waimaoxia.net-" + 请求字段 username + "-" + token + "-" + captcha_key + "---"，消息 = "waimaoxia")。
  // 密钥是「字面量模板 + 若干请求字段按顺序拼起来、缺的参数留空分隔符」，消息是另一个字面量。
  // WASM 数据里的常量统一作为 salt 传进来；模板（%s-%s-…）如果也在，就直接按占位符个数算尾部空参数。
  const compositeFields = small.filter((a) => a.kind === 'field' && (a.where === 'body' || a.where === 'form' || a.where === 'query') && a.text.length >= 1 && a.text.length <= 256).slice(0, 6);
  const literalSalts = salts.filter((a) => a.text.length >= 2 && a.text.length <= 128 && !a.text.includes('%') && !/[\s\x00-\x1f]/.test(a.text));
  const compositeTemplates: { places: number; sep: string }[] = [];
  for (const a of salts) {
    const tpl = sprintfTemplateOf(a.text);
    if (tpl && !compositeTemplates.some((x) => x.places === tpl.places && x.sep === tpl.sep)) compositeTemplates.push(tpl);
  }
  // 有关联的字面量对优先（Go 会把相同前缀共享：waimaoxia 与 waimaoxia.net；或域名与首段）
  const literalPairs: [Atom, Atom][] = [];
  for (const prefix of literalSalts) for (const message of literalSalts) {
    if (prefix === message || message.text.length > 64) continue;
    if (prefix.text.includes(message.text) || message.text.includes(prefix.text)) literalPairs.push([prefix, message]);
  }
  const compositeSubsets = orderedSubsets(compositeFields, Math.min(4, compositeFields.length));
  const tryCompositeHmac = (): DigestMatch | null => {
    if (!literalPairs.length || !compositeSubsets.length) return null;
    const attempt = (prefix: Atom, message: Atom, sep: string, trailing: number, fs: Atom[]): DigestMatch | null => {
      const keyText = prefix.text + sep + fs.map((f) => f.text).join(sep) + (sep ? sep.repeat(trailing) : '');
      const qsep = JSON.stringify(sep);
      const keyLabel = prefix.label + ' + ' + qsep + ' + ' + fs.map((f) => f.label).join(' + ' + qsep + ' + ') + (trailing && sep ? ' + ' + JSON.stringify(sep.repeat(trailing)) : '');
      const keyAtom: Atom = { label: keyLabel, text: keyText, kind: 'canon' };
      return tryMsg([message], B(message), keyAtom);
    };
    if (compositeTemplates.length) {
      for (const [prefix, message] of literalPairs) for (const tpl of compositeTemplates) for (const fs of compositeSubsets) {
        if (fs.length > tpl.places - 1) continue;
        const hit = attempt(prefix, message, tpl.sep, tpl.places - 1 - fs.length, fs);
        if (hit) return hit;
        if (late()) return null;
      }
      return null;
    }
    for (const [prefix, message] of literalPairs) for (const sep of ['-', '_', ':', '|', '.', '&', '']) for (const fs of compositeSubsets) {
      for (let trailing = 0; trailing <= 4; trailing++) {
        if (!sep && trailing) continue;
        const hit = attempt(prefix, message, sep, trailing, fs);
        if (hit) return hit;
        if (late()) return null;
      }
    }
    return null;
  };
  if ((m = tryCompositeHmac())) return done(m);
  // ④ HMAC：密钥是脚本里的字面量或请求里的短值
  const hmacParts = [...small, ...wholes];
  for (const key of [...salts.slice(0, 80), ...small.filter((a) => a.text.length >= 6 && a.text.length <= 128)]) {
    for (const a of fields) { if (a !== key && (m = tryMsg([a], B(a), key))) return done(m); }
    for (const a of hmacParts) for (const b of hmacParts) {
      if (a === b || a === key || b === key || (a.kind !== 'field' && b.kind !== 'field')) continue;
      for (const sep of ['', '&', '\n']) { const parts = sep ? [a, { sep }, b] : [a, b]; if ((m = tryMsg(parts, join(parts), key))) return done(m); }
    }
    if (late()) return done(null);
  }
  if (!opts.brief) {
    const at = Date.now();
    if ((m = tryMacs(macLiterals(uniq([...main, ...short], 6))) ?? (opts.clock?.length ? tryClock(opts.clock) : null))) return done(m);
    t0 += Date.now() - at;
  }
  if (!stamped.length && (m = tryLines())) return done(m);
  // ⑤ 套两层：摘要的十六进制再做一次，或后面再接盐
  for (const a of fields) {
    if ((m = tryDouble([a]))) return done(m);
    for (const s of salts.slice(0, 60)) { if ((m = tryDouble([a], s)) || (m = tryDouble([a, s])) || (m = tryDouble([s, a]))) return done(m); }
    if (late()) return done(null);
  }
  // ⑥ 三个值（只用短的字段和盐）
  const three = [...small, ...wholes, ...salts.slice(0, 24)];
  const count = (k: (a: Atom) => boolean, ...xs: Atom[]): number => xs.filter(k).length;
  for (const a of three) for (const b of three) {
    if (a === b) continue;
    for (const c of three) {
      if (c === a || c === b || count((x) => x.kind === 'salt', a, b, c) > 1 || count((x) => x.kind === 'canon' || x.kind === 'whole', a, b, c) > 1) continue;
      for (const sep of ['', '&', '|', ':', ',', '_']) { if ((m = tryParts(sep ? [a, { sep }, b, { sep }, c] : [a, b, c]))) return done(m); }
      if (late()) return done(null);
    }
  }
  return done(null);
}

const quote = (s: string): string => JSON.stringify(s.length > 80 ? s.slice(0, 80) + '…' : s);
/** 输入的写法：query 参数 ts + "&" + 字面量 "abc" */
export function formulaText(m: DigestMatch): string {
  const input = m.parts.map((p) => ('sep' in p ? quote(p.sep) : p.label)).join(' + ');
  const inner = m.inner ? m.inner.kind.name + '(' + input + ') 的十六进制（' + (m.inner.upper ? '大写' : '小写') + '）' + (m.inner.tail ? ' + ' + m.inner.tail.label : '') : input;
  const call = m.hmacKey ? 'HMAC-' + m.kind.name + '(密钥 = ' + m.hmacKey.label + '，消息 = ' + inner + ')' : m.kind.name + '(' + inner + ')';
  return call + (m.slice ? ' 的十六进制的第 ' + (m.slice.from + 1) + '～' + m.slice.to + ' 个字符' : '') + '，写成' + (/^[A-Za-z]/.test(m.output) ? ' ' : '') + m.output;
}

/**
 * 2026-12-07 用户：「把加密相关参数的放一个框里包括要加密的消息什么的」。实际送进摘要的消息（各段照顺序拼起来；套了两层时是里面一层的输入）
 * 和 HMAC 的密钥，给参数框用
 */
export function formulaInput(m: DigestMatch): { message: string; key?: string; inner?: boolean } {
  const message = m.parts.map((p) => ('sep' in p ? p.sep : p.text)).join('');
  return { message, ...(m.hmacKey ? { key: m.hmacKey.text } : {}), ...(m.inner ? { inner: true } : {}) };
}

/** 各段的值（核对时照着拼） */
export function formulaValues(m: DigestMatch): string[] {
  const out: string[] = [];
  for (const p of [...m.parts, ...(m.inner?.tail ? [m.inner.tail] : []), ...(m.hmacKey ? [m.hmacKey] : [])]) if (!('sep' in p) && p.kind !== 'salt') out.push(p.label + ' = ' + quote(p.text));
  return out;
}

/** 一个固定输入用标准实现算出的结果（给「页面的函数与标准一不一样」做对照） */
export function standardDigestHex(algo: string, input: string): string | null {
  const d = (DIGESTS as Record<string, { fn: (m: Bytes) => Bytes } | undefined>)[algo];
  return d ? hexOf(d.fn(utf8Bytes(input))) : null;
}
