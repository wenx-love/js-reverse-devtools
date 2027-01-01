/**
 * 2026-12-30 用户（邮储个人网银 pbank.psbc.com 的 queryBankNoteMes.do）：返回内容解不出来，面板只写「不确定」，没说为什么、也没说怎么办。
 * 页面每发一次请求现生成一把 SM4 密钥：用它加密请求参数（chipherData），再用服务器的 SM2 公钥加密这把密钥（chipherKey）一起发出去；服务器用同一把
 * 加密返回内容，页面解完就把密钥删掉。请求已经发完的，密钥在页面里、在脚本里都找不回来，只能在页面用它的那一刻记下来（记录加密调用）。
 *
 * 这里从请求里认出这种写法：有没有一段用公钥加密的、里面正好是一把密钥那么长的东西。
 *   SM2：C1 是曲线上的点（碰不上），明文长度就在密文长度里，是确定的；
 *   RSA：只看得出和 RSA 的密文一样长，所以还要名字像密钥，或者同一个请求里另有一段分组密文。
 * 只用来说明为什么没解出来、下一步怎么做，不用来下「加密方式」的结论
 */
import type { WireField } from './semantic-names.js';
import { valueShape } from './field-verdict.js';
import { parseSm2Cipher } from './sm2.js';

export interface KeyEnvelope { path: string; alg: 'SM2' | 'RSA'; /** SM2：里面几个字节 */ size?: number; /** RSA：和几位的密文一样长 */ bits?: number }

/** 密钥的字节数：16、24、32，或者写成十六进制（32、48、64 个字符）、Base64（24、44 个字符）再加密的 */
const KEY_SIZES = new Set([16, 24, 32, 44, 48, 64]);
const RSA_SIZES = new Set([128, 256, 384, 512]);
const KEY_NAME = /key|secret|aes|sm4|des\b/i;

export function keyEnvelope(fields: readonly Pick<WireField, 'where' | 'path' | 'field' | 'value'>[]): KeyEnvelope | null {
  const list = fields.filter((f) => f.where !== 'cookie' && f.value.length >= 128 && f.value.length <= 4096);
  for (const f of list) {
    const c = parseSm2Cipher(f.value);
    if (c && KEY_SIZES.has(c.plainLen)) return { path: f.path, alg: 'SM2', size: c.plainLen };
  }
  const sizeOf = (f: { value: string }): number => (f.value.length <= 200_000 ? valueShape(f.value).bytes?.length ?? 0 : 0);
  for (const f of list) {
    const n = sizeOf(f);
    if (!RSA_SIZES.has(n) || /sign/i.test(f.field)) continue;
    const sealed = fields.some((g) => { if (g.where === 'cookie' || g.path === f.path || g.value.length < 24) return false; const m = sizeOf(g); return m >= 16 && m % 16 === 0 && !RSA_SIZES.has(m) && !/sign|token|id$/i.test(g.field); });
    if (KEY_NAME.test(f.field) || sealed) return { path: f.path, alg: 'RSA', bits: n * 8 };
  }
  return null;
}
/** 一句话：为什么事后解不开 */
export function envelopeText(k: KeyEnvelope): string {
  return '密钥像是页面发这次请求时现生成的（请求里的 ' + k.path + (k.alg === 'SM2' ? ' 是 SM2 密文，里面正好 ' + k.size + ' 个字节' : ' 和 RSA-' + k.bits + ' 的密文一样长') + '），用完就没了';
}
