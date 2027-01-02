/**
 * 2027-01-01 用户：「响应解密这里，响应哪些不需要解密的哪些要解密的还分不清，也升级一下」。
 *
 * 原来只看字符：够长、全是 Base64 或十六进制的字符，就写「看起来加密或编码过的部分」，接着找密钥、逐个试解密，最后写「不确定」。
 * 2027-01-02 拿 90 个网站的 889 个返回内容量过（scripts/p65-*.ts）：标出来的 169 个里，真是密文的只有三十来个，其余是编号、MD5、追踪号、
 * 令牌、签名、图片、protobuf、几个词拼成的名字。这里把每一段分清是什么，只有密文才去解。
 *
 * 只用看得见的事实，按先后：解码后读不读得通、是不是认得的文件格式、是不是几个词或几段编号拼的、字节有没有规律（密文没有）、
 * 字段名、解码后多少个字节、占整个返回内容多少、一个列表里是不是每项都有一个。看不出来的写「分不清」，不硬说。
 * 阈值是用那些真实的返回内容定的；test/response-kind.test.ts 里留着一份，改了要照样分得对
 */
import { base64Bytes, hexBytes, type Bytes } from './algo-kit.js';
import { knownBinaryFormat } from './binary-payload.js';
import { decodeOnly } from './cipher-search.js';
import { randomWords } from './request-secrets.js';
import type { EncodedField, PayloadInfo } from './response-decode.js';

/** cipher 密文，要解；unsure 分不清；其余都不用解 */
export type PartKind = 'cipher' | 'unsure' | 'encoded' | 'packed' | 'media' | 'sign' | 'token' | 'digest' | 'id' | 'text';
export interface PayloadPart { path: string; value: string; kind: PartKind; /** 为什么这么说，写在面板上 */ why: string }
/** need：这个返回内容要不要解密 */
export interface PayloadVerdict { need: 'yes' | 'unsure' | 'no'; parts: PayloadPart[] }

const WHOLE = '(正文)';

// ── 字节 ──
/** 写成十六进制或 Base64 的值解开；hex：是十六进制写的 */
function bytesOf(value: string): { b: Bytes; hex: boolean } | null {
  const v = value.trim(), h = v.length % 2 === 0 ? hexBytes(v) : null;
  if (h) return { b: h, hex: true };
  const b = base64Bytes(v);
  return b && { b, hex: false };
}
/**
 * 分组加密的 ECB 模式：明文里一样的 16（8）个字节，加密以后还是一样的一块。长一点的列表几乎都有重复的块，别的模式没有。
 * 返回去掉重复以后剩下的字节（国家医保局、水官查、咪咕的返回内容都是这样：不去掉的话，各个值出现的次数很不匀，像是有规律）
 */
export function ecbBlocks(b: Bytes): { size: 16 | 8; same: number; rest: Bytes } | null {
  for (const size of [16, 8] as const) {
    if (b.length % size || b.length < size * 3) continue;
    const seen = new Set<string>(), keep: number[] = [];
    let same = 0;
    for (let i = 0; i < b.length; i += size) { const k = String.fromCharCode(...b.subarray(i, i + size)); if (seen.has(k)) same++; else { seen.add(k); keep.push(i); } }
    if (!same) continue;
    const rest = new Uint8Array(keep.length * size);
    keep.forEach((at, i) => rest.set(b.subarray(at, at + size), i * size));
    // 重复的普通文字也会剩下几块：全是可见字符的不是密文
    if (looksRandom(rest) && !rest.every((x) => x >= 0x20 && x < 0x7f)) return { size, same, rest };
  }
  return null;
}
/**
 * 字节看着没有规律：密文（和压缩过的数据）是这样，协议、文字、带很多 0 的不是。
 * n 个随机字节里有多少种不同的值是算得出来的，少得太多的就有规律；长的再看各个值出现的次数匀不匀
 */
export function looksRandom(b: Bytes): boolean {
  const n = b.length, count = new Uint32Array(256);
  for (const x of b) count[x]++;
  let kinds = 0, chi = 0;
  for (const c of count) { if (c) kinds++; chi += (c - n / 256) ** 2; }
  const q = (255 / 256) ** n, q2 = (254 / 256) ** n, sd = Math.sqrt(Math.max(0.5, 256 * q * (1 - q) + 256 * 255 * (q2 - q * q)));
  if (kinds < 256 * (1 - q) - 4.5 * sd) return false;
  return n < 1024 || chi / (n / 256) < 420;
}
/** 整段能当 protobuf 读完（一个字段接一个字段，正好到结尾），里面有读得通的字或者再套一层 */
export function protobufLike(b: Bytes, depth = 0): boolean {
  let i = 0, fields = 0, solid = false;
  const varint = (): number | null => { let v = 0; for (let k = 0; k < 10; k++) { if (i >= b.length) return null; const x = b[i++]; if (k < 5) v += (x & 127) * 2 ** (7 * k); if (x < 128) return v; } return null; };
  while (i < b.length) {
    const tag = varint();
    if (tag === null || tag >>> 3 === 0 || tag / 8 > 30000) return false;
    const type = tag & 7;
    if (type === 0) { if (varint() === null) return false; }
    else if (type === 1) i += 8;
    else if (type === 5) i += 4;
    else if (type === 2) {
      const n = varint();
      if (n === null || i + n > b.length) return false;
      const part = b.subarray(i, i + n);
      i += n;
      if (n >= 4 && (part.every((x) => x >= 0x20 && x < 0x7f) || (depth < 4 && protobufLike(part, depth + 1)))) solid = true;
    } else return false;
    if (i > b.length) return false;
    fields++;
  }
  return fields > 0 && solid;
}

// ── 名字 ──
/** 最后一段名字拆成小写的词：encryptUserId → encrypt user id，list[3].h5_md5 → h5 md5 */
export function nameWords(path: string): string[] {
  const last = path.replace(/(\[\d+\])+$/, '').split('.').pop() ?? '';
  return last.replace(/\[\d+\]/g, '').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/[^A-Za-z\d\u4e00-\u9fff]+/).filter((x) => x).map((x) => x.toLowerCase());
}
const set = (s: string): Set<string> => new Set(s.split(' '));
const DIGEST = set('md5 sha sha1 sha256 sha512 sm3 hash etag digest checksum crc crc32 integrity');
const SIGN = set('sign signature sig signed hmac');
const TOKEN = set('token tokens ticket jwt session sessionid csrf xsrf auth authorization credential credentials cursor nonce state challenge captcha gt tk cookie passport secret key appkey iv salt dfp dfid certify next offset anchor voucher fingerprint buvid');
const ID = set('id ids uuid guid uid uin no sn code index bucket version trace spm scm track tracking pvid abtest assignment policy name uri url path file filename info reason');
const ENC = set('enc encrypt encrypted encryption encode encoded cipher ciphertext crypt crypto aes des rsa sm2 sm4 密文 加密');
const BOX = set('data result results content body payload response resp ret info detail details rows list records items d r text value values message msg obj object biz bizdata out output str string json config conf params param');
/** 名字说它是什么；说不出来的 null */
function kindByName(words: string[]): 'sign' | 'token' | 'digest' | 'id' | 'enc' | null {
  const last = words[words.length - 1] ?? '', all = words.join('');
  const isId = last === 'id' || last === 'ids' || /(?:[a-z]{2,}|^[a-z])id$/.test(last) && !/(?:valid|grid|paid|void|bid)$/.test(last) || ID.has(last);
  // encryptUserId：加过密的编号，原样带着用，不用解
  if (isId && !BOX.has(last)) return 'id';
  if (words.some((w) => ENC.has(w)) || /enc(?:rypt(?:ed)?)?(?:data|str|text|body|content|result)|(?:data|str|text|body|content|result)enc(?:rypt(?:ed)?)?$/.test(all)) return 'enc';
  if (SIGN.has(last) || /^sign(?:ature)?(?:data|value|str|info)$/.test(all)) return 'sign';
  if (DIGEST.has(last) || /(?:md5|sha1|sha256|hash)$/.test(last)) return 'digest';
  if (TOKEN.has(last) || /(?:token|ticket|secret|session|cookie)$/.test(last)) return 'token';
  return null;
}

/** 几段编号、时间、序号拼成的（2176998321-2176998321-A-0-1，8F4B196B-8EE4-…-027010200）：随机的 Base64 里 - _ 隔开的每一段都像乱码 */
function joinedPieces(v: string): boolean {
  const parts = v.split(/[-_]/);
  if (parts.length < 3) return false;
  const plain = parts.filter((x) => /^\d+$/.test(x) || /^[0-9a-f]{4,}$/i.test(x) || /^[a-z]{3,}$|^[A-Z][a-z]{2,}$|^[A-Z]{1,6}$/.test(x)).reduce((n, x) => n + x.length + 1, 0);
  return plain >= v.length * 0.7;
}
const percent = (x: number): string => (x >= 0.995 ? '几乎是全部' : x < 0.01 ? '不到 1%' : '占 ' + Math.round(x * 100) + '%');

/** share：这一段占返回内容多少；group：同一个列表里同名的合起来占多少；count：同名的有几个 */
interface Around { share: number; group: number; count: number; /** 返回里写着 "encrypt": 1 这类标记，或者带着 iv */ marked: boolean; /** 里面还有别的密文 */ sealed?: boolean }
export function judgePart(e: EncodedField, c: Around): { kind: PartKind; why: string } {
  const v = e.value.trim(), whole = e.path === WHOLE, got = bytesOf(v), words = nameWords(e.path), name = whole ? null : kindByName(words);
  const plain = decodeOnly(v);
  if (plain) return { kind: 'encoded', why: plain.steps.join(' → ') + '之后就是读得通的文本' };
  if (!got) return { kind: 'text', why: '不是十六进制，也不是完整的 Base64' };
  const { b, hex } = got, n = b.length, fmt = knownBinaryFormat(b), size = (hex ? '十六进制' : 'Base64') + '，解码后 ' + n.toLocaleString('en-US') + ' 个字节';
  if (fmt) return { kind: 'media', why: '解码后是 ' + fmt };
  if (!hex && !randomWords(v)) return { kind: 'text', why: '几个词拼成的，不是编码' };
  if (!hex && joinedPieces(v)) return { kind: 'id', why: '几段编号拼成的' };
  if (n >= 24 && protobufLike(b)) return { kind: 'packed', why: 'protobuf 一类的格式，不是密文' };
  const box = whole || BOX.has(words[words.length - 1] ?? ''), enc = name === 'enc' || c.marked, part = c.count > 1 ? c.count + ' 个合起来' + percent(c.group) : '在返回内容里' + percent(c.share);
  // 列表里每项都有的一个字段（打开详情要用的编号）不是返回的主要内容；一串密文直接排成列表的才是
  const main = whole || (box && c.group >= 0.25) || (c.group >= 0.5 && (c.count === 1 || e.path.endsWith(']')));
  const ecb = ecbBlocks(b);
  if (ecb && (main || enc || n >= 256)) return { kind: 'cipher', why: size + '，' + ecb.same.toLocaleString('en-US') + ' 个 ' + ecb.size + ' 字节的块和别的一样：分组加密、ECB 模式的样子' };
  if (n >= 40 && !ecb && !looksRandom(b)) {
    // 返回的主要内容解开以后读不通、又有规律：页面自己写的编码（异或、移位）也是这样，还是要解
    if (main || enc) return { kind: 'unsure', why: size + '，读不通，字节又有规律：可能是页面自己写的编码（异或、移位一类）' };
    return { kind: 'packed', why: size + '，里面有规律，不是密文' };
  }
  // 名字说得清的：签名、令牌、摘要、编号
  if (words[words.length - 1] === 'iv' && n <= 16) return { kind: 'token', why: '同一份返回里的密文用的 IV' };
  // RSA 的长度、名字是密钥、里面还有别的密文：用公钥加密过的密钥，要先解它（剑鱼标讯的 secretKey）
  if (/key$/.test(words.join('')) && [64, 128, 256, 384, 512].includes(n) && c.sealed) return { kind: 'cipher', why: size + '，多半是加密过的密钥' };
  if (name === 'sign' && n <= 1024) return { kind: 'sign', why: '签名，给页面核对用的' };
  if (name === 'token' && n <= 4096 && !(c.marked && n > 64 && c.share > 0.5)) return { kind: 'token', why: '令牌、密钥这一类，页面拿到以后原样用' };
  if (name === 'digest' && n <= 64) return { kind: 'digest', why: '摘要' };
  if (name === 'id' && n <= 256) return { kind: 'id', why: '编号' };
  if (n <= 32) {
    if (name === 'enc' || (c.marked && box)) return { kind: 'cipher', why: size + (name === 'enc' ? '，名字也说是加密的' : '') };
    // 16、20、32 个字节：MD5、UUID、SHA 也正好这么长
    if (hex || !box || c.share < 0.3) return { kind: 'digest', why: n + ' 个字节，和编号、摘要一样长' };
    return { kind: 'unsure', why: size + '，太短：可能是密文，也可能是令牌' };
  }
  if (enc && (box || name === 'enc')) return { kind: 'cipher', why: size + '，没有规律，' + (name === 'enc' ? '名字也说是加密的' : '返回里写着是加密的') };
  if (main) return { kind: 'cipher', why: size + '，没有规律，' + (whole ? '整个返回内容就是它' : part) };
  if (c.count > 1 && !e.path.endsWith(']') && n <= 512) return { kind: 'id', why: '列表里每项一个，' + n + ' 个字节：多半是编号，原样带着用' };
  if (n <= 128) return { kind: 'token', why: n + ' 个字节，' + part + '：多半是编号、令牌' };
  if (n >= 256 && n % 8 === 0) return { kind: 'cipher', why: size + '（' + (n % 16 ? 8 : 16) + ' 的整数倍），没有规律' };
  return { kind: 'unsure', why: size + '，没有规律，' + part };
}

const MARK = /"(?:is_?)?(?:enc|encrypt|encrypted|encryption|encryptflag|encrypttype|antiencrypt|need_?decrypt)"\s*:\s*(?:true|1|"1"|"true"|"y"|"yes"|"aes[^"]*"|"sm4[^"]*")/i;
/**
 * 每一段是什么，这个返回内容要不要解密。encoded：classifyPayload 挑出来的（字符像编码的）；text：返回内容
 * carried：后面的请求原样带着这个值的，说是哪里（面板给）：那就是拿来用的，不用解
 */
export function judgePayload(encoded: readonly EncodedField[], text: string, carried?: (value: string) => string | null): PayloadVerdict {
  const total = Math.max(1, text.trim().length), same = (p: string): string => p.replace(/\[\d+\]/g, '[]'), groups = new Map<string, { n: number; chars: number }>();
  for (const e of encoded) { const g = groups.get(same(e.path)) ?? { n: 0, chars: 0 }; g.n++; g.chars += e.value.length; groups.set(same(e.path), g); }
  const marked = MARK.test(text.length > 20_000 ? text.slice(0, 10_000) + text.slice(-10_000) : text) || encoded.some((e) => nameWords(e.path).join('') === 'iv');
  const around = (e: EncodedField, sealed = false): Around => { const g = groups.get(same(e.path))!; return { share: e.value.length / total, group: g.chars / total, count: g.n, marked, sealed }; };
  let parts = encoded.map((e): PayloadPart => ({ path: e.path, value: e.value, ...judgePart(e, around(e)) }));
  const main = parts.find((p) => p.kind === 'cipher');
  // 有了密文再看一遍：里面的密钥多半也是加密过的
  if (main) parts = encoded.map((e, i): PayloadPart => (parts[i].kind === 'cipher' ? parts[i] : { path: e.path, value: e.value, ...judgePart(e, around(e, true)) }));
  if (carried) parts = parts.map((p) => { const at = p.kind === 'cipher' || p.kind === 'unsure' ? carried(p.value) : null; return at ? { ...p, kind: 'token' as const, why: '后面的请求原样带着它（' + at + '），不用解' } : p; });
  return { need: parts.some((p) => p.kind === 'cipher') ? 'yes' : parts.some((p) => p.kind === 'unsure') ? 'unsure' : 'no', parts };
}

/** 最长的一段读得通的字母、数字有几个（协议里的函数名、字段名） */
function readableRuns(b: Bytes): number {
  let best = 0, run = 0;
  for (const x of b) { run = (x >= 0x61 && x <= 0x7a) || (x >= 0x41 && x <= 0x5a) || (x >= 0x30 && x <= 0x39) || x === 0x5f || x === 0x2e ? run + 1 : 0; if (run > best) best = run; }
  return best;
}
/** 分类和每一段的判断一起（Worker 里一次做完） */
export type JudgedPayload = PayloadVerdict & { info: PayloadInfo };
/** 二进制的返回内容（每个字节一个值）：有规律的是协议、文件，不是密文。开头可以有一段读得通的标记（HS_CRYPT_V3），看后面的 */
export function judgeBinary(b: Bytes): { kind: 'cipher' | 'unsure' | 'packed'; why: string } {
  let head = 0;
  while (head < b.length && head < 40 && b[head] >= 0x20 && b[head] < 0x7f) head++;
  const rest = b.subarray(head >= 4 ? Math.min(b.length, head + 8) : 0);
  if (protobufLike(b)) return { kind: 'packed', why: 'protobuf 一类的格式，不是密文' };
  const ecb = ecbBlocks(rest);
  if (ecb) return { kind: 'cipher', why: ecb.same.toLocaleString('en-US') + ' 个 ' + ecb.size + ' 字节的块和别的一样：分组加密、ECB 模式的样子' };
  if (rest.length >= 40 && !looksRandom(rest)) return readableRuns(b) >= 6 ? { kind: 'packed', why: '里面有读得通的字（协议、文件一类），不是密文' } : { kind: 'unsure', why: '读不通，字节又有规律：可能是页面自己写的编码，也可能是没见过的格式' };
  return { kind: 'cipher', why: '没有规律，像密文' };
}

/** 不用解的那些一类一句：编号、摘要：traceId、list[].id；令牌：data.token。同一个列表里的只写一次 */
export function plainSummary(parts: readonly PayloadPart[]): string[] {
  const WORD: [PartKind[], string][] = [[['token'], '令牌'], [['sign'], '签名'], [['id', 'digest'], '编号、摘要'], [['encoded'], '只是编码'], [['packed'], '二进制数据'], [['media'], '文件']];
  return WORD.flatMap(([kinds, word]) => {
    const names = [...new Set(parts.filter((p) => kinds.includes(p.kind)).map((p) => p.path.replace(/\[\d+\]/g, '[]')))];
    return names.length ? [word + '：' + names.slice(0, 5).join('、') + (names.length > 5 ? ' 等 ' + names.length + ' 个' : '')] : [];
  });
}
