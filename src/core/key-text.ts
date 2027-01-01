/**
 * 2026-12-30 用户（五矿 ec.minmetals.com.cn 的 POST /open/homepage/public）：「是插件分析错了（误报）……它返回的是一把 RSA-1024 公钥，
 * 插件把『长得像 Base64 的公钥』误判成了『看起来加密或编码过的部分』」。返回内容里的密钥也是够长的 Base64、十六进制，只看字符分不出来。
 *
 * 这里只认结构定得死的，不按长度、名字猜：
 *   RSA：DER 的 SPKI、PKCS#1、PKCS#8（rsa-key.ts；带不带 -----BEGIN 那几行都行），或者同一个对象里分开写的模和公钥指数（n + e、modulus + exponent、JWK）；
 *   SM2、P-256：SPKI 的公钥（开头 27 个字节是固定的，后面的点在曲线上）；SM2 直接写成十六进制、Base64 的点（在曲线上，随便 64 个字节碰上的机会是 2^-256）。
 * SM2 的密文开头也是曲线上的一个点，但后面还有至少 33 个字节：长度必须正好
 */
import { base64Bytes, hexBytes, hexOf, type Bytes } from './algo-kit.js';
import { parseRsaKey, rsaPublicPem } from './rsa-key.js';
import { onSm2Curve } from './sm2.js';

export interface KeyText {
  alg: 'RSA' | 'SM2' | 'EC P-256';
  kind: 'public' | 'private';
  /** 怎么写的：SPKI、PKCS#8、PKCS#1、曲线上的点、模和指数 */
  format: string;
  bits: number;
  /** RSA 的公钥指数 */
  e?: bigint;
  /** RSA 公钥写成 PEM */
  pem?: string;
  /** 椭圆曲线的公钥：04 ‖ x ‖ y，十六进制 */
  point?: string;
}
export interface KeyField extends KeyText { path: string }

const P256 = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const onP256 = (x: bigint, y: bigint): boolean => x < P256 && y < P256 && (y * y - (x * x * x - 3n * x + P256_B)) % P256 === 0n;
/** SEQUENCE { SEQUENCE { ecPublicKey, 曲线的 OID }, BIT STRING { 00 ‖ 04 ‖ x ‖ y } } 里点前面的部分 */
const EC_SPKI: { head: string; alg: KeyText['alg']; on: (x: bigint, y: bigint) => boolean }[] = [
  { head: '3059301306072a8648ce3d020106082a811ccf5501822d034200', alg: 'SM2', on: onSm2Curve },
  { head: '3059301306072a8648ce3d020106082a8648ce3d030107034200', alg: 'EC P-256', on: onP256 },
];

/** 04 ‖ x ‖ y（raw：前面没有 04 的也算）：在曲线上的给出十六进制 */
function pointOf(b: Bytes, on: (x: bigint, y: bigint) => boolean, raw = false): string | null {
  const xy = b.length === 65 && b[0] === 0x04 ? b.subarray(1) : raw && b.length === 64 ? b : null;
  if (!xy) return null;
  const h = hexOf(xy);
  return on(BigInt('0x' + h.slice(0, 64)), BigInt('0x' + h.slice(64))) ? '04' + h : null;
}

/** 这段文字整个就是一把密钥；不是返回 null */
export function keyTextOf(text: string): KeyText | null {
  // 换行、空白：Java 的 MIME 编码器每 76 个字符换一行
  const s = text.trim().replace(/^"([\s\S]*)"$/, '$1').trim();
  if (s.length < 80 || s.length > 20_000) return null;
  const armored = /^-----BEGIN [A-Z ]*(?:PUBLIC|PRIVATE) KEY-----[\s\S]*-----END [A-Z ]+-----$/.test(s);
  const body = (armored ? s.replace(/-----[^-]+-----/g, '') : s).replace(/\\[nr]|\s/g, '');
  const der = hexBytes(body) ?? base64Bytes(body);
  if (!der) return null;
  if (der[0] === 0x30) {
    for (const c of EC_SPKI) {
      const n = c.head.length / 2;
      if (der.length !== n + 65 || hexOf(der.subarray(0, n)) !== c.head) continue;
      const point = pointOf(der.subarray(n), c.on);
      if (point) return { alg: c.alg, kind: 'public', format: 'SPKI', bits: 256, point };
    }
    const k = parseRsaKey(s);
    return k ? { alg: 'RSA', kind: k.kind, format: k.format, bits: k.bits, e: k.e, ...(k.kind === 'public' ? { pem: rsaPublicPem(k.n, k.e) } : {}) } : null;
  }
  const point = armored ? null : pointOf(der, onSm2Curve, true);
  return point ? { alg: 'SM2', kind: 'public', format: '曲线上的点', bits: 256, point } : null;
}

const EXP_NAME = /^e$|exp/i, MOD_NAME = /^n$|mod/i;
/** 常见的公钥指数：十六进制（10001、010001）、Base64（AQAB）、数字 */
function exponentOf(v: unknown): bigint | null {
  if (v === 65537 || v === 3 || v === 17) return BigInt(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^(?:0x)?0*10001$/i.test(s) || s === 'AQAB' || s === '65537') return 65537n;
  return /^(?:0x)?0*3$/i.test(s) || s === 'Aw==' || s === 'Aw' ? 3n : null;
}
/**
 * 同一个对象里分开写的模和公钥指数：给出模所在的键。模是奇数，位数是 64 的倍数、至少 512 位。
 * 只有名字和这些都对上才算：单独一个 128 字节的 Base64 也可能是密文
 */
export function splitKeyOf(o: Record<string, unknown>): { name: string; key: KeyText } | null {
  const e = Object.entries(o).filter(([k]) => EXP_NAME.test(k)).map(([, v]) => exponentOf(v)).find((x) => x !== null);
  if (!e) return null;
  for (const [name, v] of Object.entries(o)) {
    if (!MOD_NAME.test(name) || typeof v !== 'string' || v.length < 80 || v.length > 4000) continue;
    const b = hexBytes(v.trim()) ?? base64Bytes(v.trim());
    if (!b) continue;
    const n = BigInt('0x' + hexOf(b)), bits = n.toString(2).length;
    if (n % 2n === 1n && bits >= 512 && bits % 64 === 0) return { name, key: { alg: 'RSA', kind: 'public', format: '模和指数', bits, e, pem: rsaPublicPem(n, e) } };
  }
  return null;
}
