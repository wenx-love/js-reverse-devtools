/**
 * 2026-12-31 用户（mashangpa 第 9 题的请求参数 m）：m = HMAC-SHA1("9527" + 毫秒时间戳)，时间戳没有原样发出去，放在同一个请求的
 * tt 里：tt = btoa(时间戳)。重算只拿字段原样的值去试，拼不出这段消息，面板写「不确定」；记录到了那次调用时，消息里的时间戳又被说成
 * 「某个 Cookie 的前 8 个字符」。
 * 服务器要验签名，签名用到的东西多半也在请求里，只是编码过。所以字段的值解开一层编码以后的文字，也当成这次请求里的值。
 * 重算摘要（field-verdict.ts）、消息是怎么拼的（crypto-calls.ts）、管线（algorithm-ir.ts 的 field.dec）、导出（sign-export.ts）都用这一份
 */
import { base64Canonical, base64Of, hexBytes, hexOf, utf8Bytes, utf8Text } from './algo-kit.js';

/** 解开的是哪种编码 */
export type FieldDec = 'base64' | 'hex' | 'url';
const NAMES: Record<FieldDec, string> = { base64: 'Base64 ', hex: '十六进制', url: 'URL ' };
export const isFieldDec = (x: unknown): x is FieldDec => typeof x === 'string' && Object.prototype.hasOwnProperty.call(NAMES, x);
/** 接在字段名后面：「（Base64 解码后）」 */
export const decText = (d: FieldDec): string => '（' + NAMES[d] + '解码后）';

/** 已经知道是这种编码的，解开成文字；写法不对、解出来不是合法的 UTF-8 的 null */
export function openValue(value: string, dec: FieldDec): string | null {
  if (dec === 'url') { try { return decodeURIComponent(value); } catch { return null; } }
  const b = dec === 'hex' ? hexBytes(value) : base64Canonical(value);
  return b && utf8Text(b);
}
/** 解出来的至少要这么多个字符：再短的，普通的词也可能碰巧解得开。末尾补了 = 的多半就是 Base64，短的也算（btoa(1) 是 MQ==） */
const MIN_TEXT = 4;
const MAX_VALUE = 4096;
/** 看这个值像不像编码过的：解得开、解出来是文字（没有控制字符、不太短）的，给出是哪种编码和解开后的文字 */
export function openedValue(value: string): { dec: FieldDec; text: string } | null {
  if (value.length > MAX_VALUE) return null;
  // 十六进制的字符也都在 Base64 的字母表里：先按十六进制
  for (const dec of ['url', 'hex', 'base64'] as const) {
    if (dec === 'url' && !/%[0-9a-f]{2}/i.test(value)) continue;
    const text = openValue(value, dec), min = dec === 'base64' && value.endsWith('=') ? 1 : MIN_TEXT;
    if (text !== null && text !== value && text.length >= min && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ufffd]/.test(text)) return { dec, text };
  }
  return null;
}

/** 编码的写法：Base64 的 URL 写法（- _）、末尾补不补 =；十六进制大不大写 */
export interface DecStyle { url: boolean; pad: boolean; upper: boolean }
/** 照这种写法编码回去 */
export function sealValue(text: string, dec: FieldDec, s: DecStyle): string {
  if (dec === 'url') return encodeURIComponent(text);
  const b = utf8Bytes(text);
  if (dec === 'hex') return s.upper ? hexOf(b).toUpperCase() : hexOf(b);
  const std = base64Of(b), v = s.url ? std.replace(/\+/g, '-').replace(/\//g, '_') : std;
  return s.pad ? v : v.replace(/=+$/, '');
}
const STYLES: DecStyle[] = [{ url: false, pad: true, upper: false }, { url: false, pad: false, upper: true }, { url: true, pad: true, upper: false }, { url: true, pad: false, upper: true }];
/** 这几个值都是照哪种写法编码的：编回去和每一个都逐字相同；没有这样的写法 null */
export function styleOf(values: readonly string[], dec: FieldDec): DecStyle | null {
  return STYLES.find((s) => values.every((v) => { const t = openValue(v, dec); return t !== null && sealValue(t, dec, s) === v; })) ?? null;
}
