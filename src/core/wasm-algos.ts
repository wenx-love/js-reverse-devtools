/**
 * 2027-01-02 用户：「顺把WASM也升级一下」。原来 WASM 页只列导出、导入的名字；导出叫 a、b、c 的模块（混淆过的、Rust / Go 编的），看不出哪个在算签名、用的什么算法。
 *
 * 算法写进 WASM 以后名字没有了，常量还在：MD5 的 64 个加数、SHA-256 的 K 表、AES / SM4 的 S 盒、Base64 的字母表……
 *   - 代码里直接写着的（i32.const、i64.const，编译器把 x + K 改成 x - (-K) 的也认）；
 *   - 放在数据段里当表的：记下写到内存的哪个地址，再看哪些函数用到这段地址（常量或 load 的偏移）。
 * 用到它的函数顺着直接调用往上，就知道每个导出函数里会用到哪些算法。只读字节，不实例化、不执行。
 * 都是标准的常量：认出来的是「用到了这种算法的常量」，输入是什么、有没有再改一步，要记录调用核对
 */
import { scanModule, type WasmScan } from './wasm-code.js';

export interface WasmAlgo {
  name: string;
  /** 在哪认出来的，写给人看的 */
  detail: string;
  /** 直接用到它的函数（函数下标） */
  funcs: number[];
  /** 常量改过（S 盒有几处不同、字母表换过） */
  changed?: true;
}
export interface WasmAlgos {
  algos: WasmAlgo[];
  /** 导出函数的名字 → 顺着直接调用会用到的算法 */
  byExport: Map<string, string[]>;
  /** 导出函数的名字 → 顺着间接调用（函数表里类型一样的函数）可能用到的，byExport 里有的不再写 */
  maybe: Map<string, string[]>;
}

/** 2^32 * |sin(i + 1)|：MD5 的 64 个加数 */
const MD5_T = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
const primes = (n: number): number[] => { const out: number[] = []; for (let x = 2; out.length < n; x++) if (out.every((p) => x % p)) out.push(x); return out; };
/** 前 n 个质数的立方根的小数部分，取 bits 位（SHA-256、SHA-512 的 K 表），用整数算，不丢精度 */
function cubeRoots(n: number, bits: number): bigint[] {
  return primes(n).map((p) => {
    const want = BigInt(p) << BigInt(3 * bits);
    let lo = 0n, hi = 1n << BigInt(bits + 4);
    while (lo < hi) { const m = (lo + hi + 1n) >> 1n; if (m * m * m <= want) lo = m; else hi = m - 1n; }
    return lo & ((1n << BigInt(bits)) - 1n);
  });
}
const SHA256_K = cubeRoots(64, 32).map(Number), SHA512_K = cubeRoots(80, 64);
const KECCAK_RC = [0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n];

/** AES 的 S 盒：按定义算，不抄表 */
function aesBox(): Uint8Array {
  const s = new Uint8Array(256);
  let p = 1, q = 1;
  do {
    p = (p ^ (p << 1) ^ (p & 0x80 ? 0x11b : 0)) & 0xff;
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09;
    const r = (k: number): number => ((q << k) | (q >> (8 - k))) & 0xff;
    s[p] = q ^ r(1) ^ r(2) ^ r(3) ^ r(4) ^ 0x63;
  } while (p !== 1);
  s[0] = 0x63;
  return s;
}
const SM4_BOX = Uint8Array.from(('d690e9fecce13db716b614c228fb2c052b679a762abe04c3aa441326498606999c4250f491ef987a33540b43edcfac62e4b31ca9c908e89580df94fa758f3fa64707a7fcf37317ba83593c19e6854fa8'
  + '686b81b27164da8bf8eb0f4b70569d351e240e5e6358d1a225227c3b01217887d40046579fd327524c3602e7a0c4c89eeabf8ad240c738b5a3f7f2cef96115a1e0ae5da49b341a55ad933230f58cb1e31df6e22e8266ca60c02923ab0d534e6fd5db3745defd8e2f03ff6a726d6c5b51'
  + '8d1baf92bbddbc7f11d95c411f105ad80ac13188a5cd7bbd2d74d012b8e5b4b08969974a0c96777e65b9f109c56ec68418f07dec3adc4d2079ee5f3ed7cb3948').match(/../g)!.map((x) => parseInt(x, 16)));
const inverse = (s: Uint8Array): Uint8Array => { const o = new Uint8Array(256); s.forEach((v, i) => { o[v] = i; }); return o; };

const le32 = (l: readonly number[]): number[] => l.flatMap((x) => [x & 255, (x >>> 8) & 255, (x >>> 16) & 255, x >>> 24]);
const le64 = (l: readonly bigint[]): number[] => l.flatMap((x) => Array.from({ length: 8 }, (_, i) => Number((x >> BigInt(8 * i)) & 255n)));
const text = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));
const hex = (s: string): number[] => s.match(/../g)!.map((x) => parseInt(x, 16));
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 数据段里的表：find 是认它的开头 */
interface Table { name: string; what: string; find: number[] }
function tables(): Table[] {
  const aes = [...aesBox()], sm4 = [...SM4_BOX], first = (l: number[], n = 16): number[] => l.slice(0, n);
  return [
    { name: 'AES', what: 'S 盒', find: first(aes) },
    { name: 'AES', what: '逆 S 盒（解密用）', find: first([...inverse(aesBox())]) },
    { name: 'AES', what: '加密用的查找表（Te）', find: le32([0xc66363a5, 0xf87c7c84, 0xee777799]) },
    { name: 'AES', what: '加密用的查找表（Te）', find: le32([0xa56363c6, 0x847c7cf8, 0x997777ee]) },
    { name: 'AES', what: '解密用的查找表（Td）', find: le32([0x51f4a750, 0x7e416553, 0x1a17a4c3]) },
    { name: 'AES', what: '解密用的查找表（Td）', find: le32([0x50a7f451, 0x5365417e, 0xc3a4171a]) },
    { name: 'SM4', what: 'S 盒', find: first(sm4) },
    { name: 'SM4', what: '轮密钥常量（CK）', find: le32([0x00070e15, 0x1c232a31, 0x383f464d]) },
    { name: 'DES', what: 'S 盒', find: [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7] },
    { name: 'DES', what: 'S 盒', find: le32([14, 4, 13, 1, 2, 15, 11, 8]) },
    { name: 'DES', what: 'S 盒和置换合在一起的表', find: le32([0x01010400, 0x00000000, 0x00010000, 0x01010404]) },
    { name: 'DES', what: '初始置换表', find: [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36] },
    { name: 'Blowfish', what: 'P 表', find: le32([0x243f6a88, 0x85a308d3, 0x13198a2e]) },
    { name: 'MD5', what: '64 个加数的表', find: le32(MD5_T.slice(0, 4)) },
    { name: 'SHA-256', what: 'K 表', find: le32(SHA256_K.slice(0, 4)) },
    { name: 'SHA-512', what: 'K 表', find: le64(SHA512_K.slice(0, 2)) },
    { name: 'SHA-3 / Keccak', what: '轮常量表', find: le64(KECCAK_RC.slice(0, 3)) },
    { name: 'CRC32', what: '查找表', find: le32([0x77073096, 0xee0e612c, 0x990951ba]) },
    { name: 'Base64', what: '字母表', find: text(B64) },
    { name: 'Base64', what: '解码表', find: [62, 255, 255, 255, 63, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61] },
    { name: 'ChaCha20 / Salsa20', what: '常量 "expand 32-byte k"', find: text('expand 32-byte k') },
    { name: 'SM2', what: '曲线参数', find: hex('28e9fa9e9d9f5e344d5a9e4b') },
    { name: 'SM2', what: '曲线参数', find: text('28E9FA9E9D9F5E34') },
    { name: 'SM2', what: '曲线参数', find: hex('32c4ae2c1f1981195f990446') },
    { name: 'SM2', what: '曲线参数', find: text('32C4AE2C1F198119') },
    { name: 'secp256k1', what: '曲线参数', find: hex('79be667ef9dcbbac55a06295') },
    { name: 'P-256', what: '曲线参数', find: hex('6b17d1f2e12c4247f8bce6e5') },
    { name: 'RSA', what: '公钥', find: text('-----BEGIN PUBLIC KEY') },
    { name: 'RSA', what: '公钥', find: text('MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ') },
    { name: 'RSA', what: '公钥', find: text('MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA') },
    { name: 'zlib 压缩', what: '版本字样', find: text('deflate 1.') },
    { name: 'zlib 解压', what: '版本字样', find: text('inflate 1.') },
  ];
}
/** 代码里直接写着的常量：同一个函数里至少有 need 个不同的才算 */
const IN_CODE: { name: string; list: readonly number[]; need: number }[] = [
  { name: 'MD5', list: MD5_T, need: 12 },
  { name: 'SHA-1', list: [0x5a827999, 0x6ed9eba1, 0x8f1bbcdc, 0xca62c1d6], need: 3 },
  { name: 'SHA-256', list: SHA256_K, need: 12 },
  { name: 'SM3', list: [0x79cc4519, 0x7a879d8a], need: 2 },
  { name: 'SM3', list: [0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600], need: 3 },
  { name: 'SM4', list: [0xa3b1bac6, 0x56aa3350, 0x677d9197, 0xb27022dc], need: 3 },
  { name: 'ChaCha20 / Salsa20', list: [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574], need: 3 },
  { name: 'MurmurHash3', list: [0xcc9e2d51, 0x1b873593, 0x85ebca6b, 0xc2b2ae35], need: 3 },
  { name: 'xxHash', list: [0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f, 0x165667b1], need: 3 },
  { name: 'FNV', list: [0x811c9dc5, 0x01000193], need: 2 },
  { name: 'CRC32', list: [0xedb88320], need: 1 },
  { name: 'TEA / XXTEA', list: [0x9e3779b9, 0xc6ef3720], need: 2 },
  { name: '随机数 MT19937', list: [0x9908b0df, 0x6c078965, 0x9d2c5680, 0xefc60000], need: 2 },
];
const IN_CODE64: { name: string; list: readonly bigint[]; need: number }[] = [
  { name: 'SHA-512', list: SHA512_K, need: 12 },
  { name: 'SHA-3 / Keccak', list: KECCAK_RC.filter((x) => x > 0xffffn), need: 6 },
  { name: 'xxHash', list: [0x9e3779b185ebca87n, 0xc2b2ae3d27d4eb4fn, 0x165667b19e3779f9n], need: 2 },
  { name: 'FNV', list: [0xcbf29ce484222325n, 0x100000001b3n], need: 2 },
];
const DIGESTS = new Set(['MD5', 'SHA-1', 'SHA-256', 'SHA-512', 'SM3', 'SHA-3 / Keccak']);
const at16 = (n: number): string => '0x' + n.toString(16);

/** 数据段里开头对得上 pats 的各处（按首字节分组，一遍走完） */
function findTables(b: Uint8Array, data: WasmScan['data'], pats: readonly Table[]): { t: Table; at: number; address: number | null }[] {
  const by: (Table[] | undefined)[] = [], out: { t: Table; at: number; address: number | null }[] = [];
  for (const t of pats) (by[t.find[0]] ??= []).push(t);
  for (const d of data) for (let i = d.start; i < d.end; i++) {
    for (const t of by[b[i]] ?? []) {
      if (i + t.find.length > d.end) continue;
      let k = 1;
      while (k < t.find.length && b[i + k] === t.find[k]) k++;
      if (k === t.find.length && out.length < 64) out.push({ t, at: i, address: d.address === null ? null : d.address + (i - d.start) });
    }
  }
  return out;
}
/** 256 个字节正好是 0～255 各一个的窗口（自己改过的 S 盒）；照先后的（0、1、2……）不算 */
function permutations(b: Uint8Array, data: WasmScan['data']): { at: number; address: number | null }[] {
  const out: { at: number; address: number | null }[] = [];
  for (const d of data) {
    const n = new Uint16Array(256);
    let kinds = 0;
    for (let i = d.start; i < d.end; i++) {
      if (n[b[i]]++ === 0) kinds++;
      if (i - 256 >= d.start && --n[b[i - 256]] === 0) kinds--;
      const at = i - 255;
      if (kinds === 256 && at >= d.start && out.length < 8) {
        let steps = 0;
        for (let k = 1; k < 256; k++) if (b[at + k] === ((b[at + k - 1] + 1) & 255)) steps++;
        if (steps < 128 && !out.some((x) => at - x.at < 256)) out.push({ at, address: d.address === null ? null : d.address + (at - d.start) });
      }
    }
  }
  return out;
}
/** 64 个互不相同的可见字符连在一起、前后不再是可见字符（换过顺序的 Base64 字母表） */
function alphabets(b: Uint8Array, data: WasmScan['data']): { at: number; address: number | null; text: string }[] {
  const out: { at: number; address: number | null; text: string }[] = [];
  for (const d of data) {
    let from = d.start;
    for (let i = d.start; i <= d.end; i++) {
      if (i < d.end && b[i] > 0x20 && b[i] < 0x7f) continue;
      // 64 个字符，或者后面多一个补位用的 =
      const n = i - from;
      if (n === 64 || n === 65) {
        const s = String.fromCharCode(...b.subarray(from, from + 64));
        if (new Set(s).size === 64 && /[A-Z]{1}/.test(s) && /[a-z]/.test(s) && /\d/.test(s) && !s.startsWith(B64) && (s.match(/[A-Za-z0-9]/g)?.length ?? 0) >= 60) out.push({ at: from, address: d.address === null ? null : d.address + (from - d.start), text: s });
      }
      from = i + 1;
    }
  }
  return out.slice(0, 4);
}

const diff = (a: Uint8Array, at: number, s: Uint8Array): number => { let n = 0; for (let i = 0; i < 256; i++) if (a[at + i] !== s[i]) n++; return n; };

export function wasmAlgos(bytes: Uint8Array): WasmAlgos {
  const m = scanModule(bytes), algos: WasmAlgo[] = [];
  const add = (name: string, detail: string, funcs: Iterable<number>, changed = false): void => {
    const had = algos.find((a) => a.name === name && !!a.changed === changed);
    if (!had) { algos.push({ name, detail, funcs: [...new Set(funcs)], ...(changed ? { changed: true as const } : {}) }); return; }
    if (!had.detail.includes(detail) && had.detail.length < 160) had.detail += '；' + detail;
    for (const f of funcs) if (!had.funcs.includes(f)) had.funcs.push(f);
  };
  /** 用到内存里这张表的函数：代码里写着它开头的地址（常量、load 的偏移）。表中间的地址不算：模块小的时候地址也就几千，和普通的数分不开 */
  const users = (address: number | null): number[] => (address === null || address < 64 ? [] : m.bodies.flatMap((f, i) => (f.consts.has(address) || f.offsets.has(address) ? [m.imported + i] : [])));
  const place = (x: { at: number; address: number | null }): string => (x.address === null ? '数据段里' : '内存地址 ' + at16(x.address));
  for (const x of findTables(bytes, m.data, tables())) add(x.t.name, x.t.what + '（' + place(x) + '）', users(x.address));
  const aes = aesBox(), known = [aes, inverse(aes), SM4_BOX, inverse(SM4_BOX)];
  for (const p of permutations(bytes, m.data)) {
    if (known.some((k) => diff(bytes, p.at, k) === 0)) continue;
    const a = diff(bytes, p.at, aes), s = diff(bytes, p.at, SM4_BOX), who = a <= 128 ? 'AES' : s <= 128 ? 'SM4' : '';
    add(who ? '改过 S 盒的 ' + who : '自定义的 S 盒', (who ? 'S 盒有 ' + Math.min(a, s) + ' 个字节和标准的不同' : '256 个字节各出现一次的表') + '（' + place(p) + '）', users(p.address), true);
  }
  for (const x of alphabets(bytes, m.data)) add('换过字母表的 Base64', '字母表 ' + x.text + '（' + place(x) + '）', users(x.address), true);
  m.bodies.forEach((f, i) => {
    const has = (k: number): boolean => f.consts.has(k >>> 0) || f.consts.has(-k >>> 0);
    for (const c of IN_CODE) { const n = c.list.filter(has).length; if (n >= c.need) add(c.name, c.list.length > 4 ? '代码里有它的 ' + n + ' 个常量' : '代码里有它的常量 ' + c.list.filter(has).map(at16).join('、'), [m.imported + i]); }
    for (const c of IN_CODE64) { const n = c.list.filter((k) => f.consts64.has(k) || f.consts64.has(BigInt.asUintN(64, -k))).length; if (n >= c.need) add(c.name, '代码里有它的 ' + n + ' 个常量', [m.imported + i]); }
  });
  // HMAC：密钥的每个字节和 0x36、0x5c 异或。同一个函数里两个数都紧挨着异或（一次一个、四个、八个、十六个字节），模块里还有摘要算法才算；
  // 有的实现直接写 0x36 ^ 0x5c = 0x6a，把前一次的结果翻过来
  if (algos.some((a) => DIGESTS.has(a.name))) {
    const has = (f: WasmScan['bodies'][number], k: number): boolean => f.xors.has(k) || f.xors.has((k * 0x01010101) >>> 0);
    const pads = m.bodies.flatMap((f, i) => ((has(f, 0x36) && (has(f, 0x5c) || has(f, 0x6a))) || (has(f, 0x5c) && has(f, 0x6a)) || (f.consts.has(0x36363636) && f.consts.has(0x5c5c5c5c)) || (f.consts64.has(0x3636363636363636n) && f.consts64.has(0x5c5c5c5c5c5c5c5cn)) ? [m.imported + i] : []));
    if (pads.length) add('HMAC', '密钥和 0x36、0x5c 异或', pads);
  }
  // 顺着直接调用：每个导出函数会用到哪些
  const byExport = new Map<string, string[]>(), maybe = new Map<string, string[]>();
  const reach = (from: number, loose: boolean): string[] => {
    const seen = new Set<number>([from]), todo = [from];
    while (todo.length) {
      const f = m.bodies[todo.pop()! - m.imported];
      for (const c of f ? [...f.calls, ...(loose ? f.maybe : [])] : []) if (!seen.has(c)) { seen.add(c); todo.push(c); }
    }
    return algos.filter((a) => a.funcs.some((f) => seen.has(f))).map((a) => a.name);
  };
  for (const e of m.exports) {
    const sure = reach(e.index, false), more = reach(e.index, true).filter((x) => !sure.includes(x));
    if (sure.length) byExport.set(e.name, sure);
    if (more.length) maybe.set(e.name, more);
  }
  return { algos, byExport, maybe };
}
