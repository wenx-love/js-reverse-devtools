/**
 * 2027-01-01 用户（猿人学 match/1 的 m，「自定义算法」那一块）：「顺便在最后放一个复现代码的按钮」。
 * 面板核对过的管线（algorithm-ir.ts）写成能直接运行的 Node 脚本：一步一行，和面板上的第 1、2、3… 步一一对应；抓到的请求写在后面，运行就看得到对不对。
 * 写法照用户自己的复现.js（见 repro-code.ts）：标准算法用 crypto-js、sm-crypto 的 require；改过的、库里没有的把源码带上（sign-runtime.ts），放在文件最后。
 * 写出来的不直接信：面板在沙箱里把这份脚本原样跑一遍（reproCheck），每个请求都逐字相同才说核对过。
 * 纯函数，不碰浏览器
 */
import { asciiSteps, cipherLabel, hex32, stepText, stepsOf, unsureOf, type IrNode, type IrSample } from './algorithm-ir.js';
import { hexBytes, type DigestName } from './algo-kit.js';
import { wholeFormula } from './digest-pipeline.js';
import { oneLine } from './repro-code.js';
import type { Signer } from './sign-export.js';
import { CIPHER_FN, DIGEST_FN, runtimeFor } from './sign-runtime.js';

/** 抓到的一个请求：管线要用的输入、页面取到的时间（核对时用的时钟）和它的值 */
export interface ReproCase { sample: IrSample; now: number }
/** field：字段名；where：它在哪（地址参数、请求头……）；request：哪个请求（GET https://…/api） */
export interface ReproAbout { field: string; where: string; request: string }
/** 要 npm install 的库；sm-crypto 按用到的那一半分开写，沙箱里只装用到的 */
export type ReproLib = 'crypto-js' | 'sm3' | 'sm4';
export interface Repro { code: string; libs: ReproLib[] }

const lit = (s: string): string => JSON.stringify(s).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const isName = (s: string): boolean => /^[A-Za-z_$][\w$]*$/.test(s) && s !== '__proto__';
const key = (s: string): string => (isName(s) ? s : lit(s));

/** 源码里的名字都以 ob 开头（放进别人的环境里不撞名）；给人看的脚本换成看得懂的。test/pipeline-repro.test.ts 核对过和源码里的局部名字都不重 */
export const READABLE: Record<string, string> = {
  obUtf8: 'utf8Bytes', obUtf16: 'utf16leBytes', obLatin1: 'latin1Bytes', obHex: 'toHex', obB64: 'toBase64', obTable: 'changeAlphabet', obUnhex: 'fromHex', obUnb64: 'fromBase64', obText: 'utf8Text',
  obXor: 'xorWithKey', obPad: 'padBlocks', obWords: 'wordsToBytes', obSwap: 'swapConstants', obRol: 'rotateLeft', obMd5: 'md5', obMd5s: 'md5Shifted', obSha1: 'sha1', obSha256: 'sha256', obSha224: 'sha224',
  obSha512: 'sha512', obSha384: 'sha384', obSm3: 'sm3Bytes', obCrc32: 'crc32', obKeccak: 'keccak', obSha3b256: 'sha3_256', obSha3b512: 'sha3_512', obKeccak256: 'keccak256', obKeccak512: 'keccak512',
  obList: 'toPairs', obQuery: 'pairsOfUrl', obPut: 'putPair', obSort: 'sortByName', obJoin: 'joinPairs', obVal: 'valueOfPair', obEnc: 'encodePairs', obRand: 'randomText', obMix: 'joinFields', obMore: 'toPairsWithJson', obRaw: 'rawPairs', obObject: 'fromPairs',
  obRmd160: 'ripemd160', obHmac: 'hmac', obAes: 'aes', obAesBox: 'aesWithSbox', obDes: 'des', ob3des: 'tripleDes', obSm4: 'sm4Block', obSeal: 'encryptBlocks', obFill: 'addPadding', obOpen: 'decryptBlocks', obUnpad: 'removePadding',
  obRc4: 'rc4', obEvp: 'keyFromPassword', obRsa: 'rsaEncrypt',
};
const readable = (code: string): string => code.replace(/\bob[A-Z0-9]\w*/g, (x) => READABLE[x] ?? x);

/** crypto-js 里这个摘要叫什么；没有的（SM3、CRC32、SHA-3）不写。CryptoJS.SHA3 算的是 Keccak */
const CJS: Partial<Record<DigestName, string>> = { MD5: 'MD5', 'SHA-1': 'SHA1', 'SHA-224': 'SHA224', 'SHA-256': 'SHA256', 'SHA-384': 'SHA384', 'SHA-512': 'SHA512', 'RIPEMD-160': 'RIPEMD160', 'Keccak-512': 'SHA3', 'Keccak-256': 'SHA3' };
const CJS_PAD = { PKCS7: 'Pkcs7', 'ANSI X.923': 'AnsiX923', Zero: 'ZeroPadding', None: 'NoPadding' } as const;
const BY_NAME = '(a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)';

/** 一步的结果是什么：文字（密文也算，每个字符一个字节）、一个列表、CryptoJS 的字节（WordArray）、十六进制写着的字节 */
type Kind = 'text' | 'list' | 'words' | 'hex';
type Use = 'path' | 'query' | 'body' | 'now';
const USES: Use[] = ['path', 'query', 'body', 'now'];
class No extends Error {}

class Writer {
  readonly libs = new Set<ReproLib>();
  readonly used = new Set<Use>();
  readonly runtime = new Set<string>();
  readonly helpers = new Map<string, string>();
  readonly consts: string[] = [];
  private readonly named = new Map<string, string>();
  private readonly kind = new Map<IrNode, Kind>();
  /** 参数写成对象（{ page: "1" }）会丢东西：重名的、名字是整数的（对象会换先后）。这时写成 [名字, 值] 的列表 */
  readonly pairs: boolean;
  constructor(private readonly no: Map<IrNode, number>, private readonly cases: readonly ReproCase[]) {
    const bad = (l: { name: string }[]): boolean => new Set(l.map((x) => x.name)).size < l.length || l.some((x) => /^(0|[1-9]\d*)$/.test(x.name) || x.name === '__proto__');
    this.pairs = cases.some((c) => bad(c.sample.query) || bad(c.sample.body));
  }
  /** 放在最上面的常量；一样的只写一个 */
  private constant(name: string, value: string, note = ''): string {
    const had = this.named.get(name + value);
    if (had) return had;
    let n = name;
    for (let i = 2; [...this.named.values()].includes(n); i++) n = name + i;
    this.named.set(name + value, n);
    this.consts.push((note ? '// ' + note + '\n' : '') + 'const ' + n + ' = ' + value + ';');
    return n;
  }
  private run(fn: string, ...args: string[]): string { this.runtime.add(fn); return READABLE[fn] + '(' + args.join(', ') + ')'; }
  private use(u: Use): string { this.used.add(u); return u; }
  private name(n: IrNode): string { return 's' + this.no.get(n); }
  /** 前面一步的结果当文字用 */
  private text(n: IrNode): string {
    const v = this.name(n);
    switch (this.kind.get(n)) {
      case 'list': return v + ".join('')";
      case 'words': return v + '.toString(CryptoJS.enc.Latin1)';
      case 'hex': return 'Buffer.from(' + v + ", 'hex').toString('latin1')";
      default: return v;
    }
  }
  /** 地址参数、请求体字段的列表；by：要的是值，还是 [名字, 值] */
  private list(from: 'query' | 'query+body', by: 'values' | 'entries'): string {
    const one = (u: Use): string => { this.use(u); return this.pairs ? (by === 'values' ? u + '.map((x) => x[1])' : u) : 'Object.' + by + '(' + u + ')'; };
    return from === 'query' ? one('query') : '[...' + one('query') + ', ...' + one('body') + ']';
  }
  private field(name: string): string {
    const at = (c: ReproCase, l: 'query' | 'body'): boolean => c.sample[l].some((x) => x.name === name);
    const of = (u: 'query' | 'body'): string => {
      this.use(u);
      if (!this.pairs) return u + (isName(name) ? '.' + name : '[' + lit(name) + ']');
      this.helpers.set('valueOf', "// [名字, 值] 的列表里这个名字的值\nfunction valueOf(list, name) {\n    const hit = list.find((x) => x[0] === name);\n    return hit && hit[1];\n}");
      return 'valueOf(' + u + ', ' + lit(name) + ')';
    };
    return this.cases.every((c) => at(c, 'query')) ? of('query') : this.cases.every((c) => !at(c, 'query')) ? of('body') : '(' + of('query') + ' ?? ' + of('body') + ')';
  }
  /** 密钥、IV：都是可见字符的写成文字，别的写十六进制 */
  private words(hex: string): string {
    const t = String.fromCharCode(...(hexBytes(hex) ?? []));
    return /^[\x20-\x7e]+$/.test(t) ? 'CryptoJS.enc.Utf8.parse(' + lit(t) + ')' : 'CryptoJS.enc.Hex.parse(' + lit(hex) + ')';
  }
  private base64(n: Extract<IrNode, { op: 'base64' }>): string {
    const k = this.kind.get(n.of), v = this.name(n.of);
    let js: string;
    if (!n.utf8 && k === 'words') js = v + '.toString(CryptoJS.enc.Base64)';
    else if (!n.utf8 && k === 'hex') js = 'Buffer.from(' + v + ", 'hex').toString('base64')";
    else if (n.by === 'btoa' && !n.table) js = 'btoa(' + (n.utf8 ? 'unescape(encodeURIComponent(' + this.text(n.of) + '))' : this.text(n.of)) + ')';
    else js = 'Buffer.from(' + this.text(n.of) + (n.utf8 ? ", 'utf8'" : ", 'latin1'") + ").toString('base64')";
    if (n.table) js = this.run('obTable', js, this.constant('ALPHABET', lit(n.table), '脚本里换过的 Base64 字母表'));
    return js + (n.url ? ".replace(/\\+/g, '-').replace(/\\//g, '_')" : '') + (n.pad ? '' : ".replace(/=+$/, '')");
  }
  private digest(n: Extract<IrNode, { op: 'digest' }>): string {
    const t = this.text(n.of), cjs = CJS[n.alg], changed = !!n.swap?.length || !!n.shifts, hmac = n.hmac !== undefined ? this.constant('KEY', lit(n.hmac), 'HMAC 的密钥') : '';
    if (!changed && cjs && !(hmac && n.alg === 'Keccak-256')) {
      this.libs.add('crypto-js');
      const msg = n.enc === 'utf16le' ? 'CryptoJS.enc.Utf16LE.parse(' + t + ')' : t;
      const call = hmac ? 'CryptoJS.Hmac' + cjs + '(' + msg + ', ' + hmac + ')' : 'CryptoJS.' + cjs + '(' + msg + (n.alg === 'Keccak-256' ? ', { outputLength: 256 }' : '') + ')';
      return call + (n.out === 'base64' ? '.toString(CryptoJS.enc.Base64)' : '.toString()' + (n.out === 'HEX' ? '.toUpperCase()' : ''));
    }
    if (!changed && n.alg === 'SM3' && !n.enc) {
      this.libs.add('sm3');
      const call = 'sm3(' + t + (hmac ? ', { key: Buffer.from(' + hmac + ", 'utf8').toString('hex') }" : '') + ')';
      return n.out === 'base64' ? 'Buffer.from(' + call + ", 'hex').toString('base64')" : call + (n.out === 'HEX' ? '.toUpperCase()' : '');
    }
    const bytes = this.run(n.enc === 'utf16le' ? 'obUtf16' : 'obUtf8', t), { fn, block } = DIGEST_FN[n.alg];
    let out: string;
    if (hmac) { this.runtime.add(fn); out = this.run('obHmac', READABLE[fn], String(block), this.run('obUtf8', hmac), bytes); }
    else {
      const swap = n.swap?.length ? this.constant('CHANGED', '{\n' + n.swap.map((x) => '    ' + hex32(x.from) + ': ' + hex32(x.to) + ',' + (x.text ? ' // 脚本里写的是 ' + oneLine(x.text) + '，按 32 位算就是它' : '')).join('\n') + '\n}', '改过的常量：标准 ' + n.alg + ' 里的 → 脚本里的') : '';
      out = n.shifts ? this.run('obMd5s', bytes, swap || 'null', this.constant('SHIFTS', '[' + n.shifts.join(', ') + ']', '每一步左移的位数（每轮 4 个），和标准 MD5 的不同')) : this.run(fn, bytes, ...(swap ? [swap] : []));
    }
    return n.out === 'base64' ? this.run('obB64', out, 'false', 'true') : this.run('obHex', out, ...(n.out === 'HEX' ? ['true'] : []));
  }
  private cipher(n: Extract<IrNode, { op: 'cipher' }>): { js: string; kind: Kind } {
    const t = this.text(n.of), iv = n.iv;
    if (n.alg !== 'SM4' && !n.sbox) {
      this.libs.add('crypto-js');
      const o = [...(iv !== undefined ? ['iv: ' + this.constant('IV', this.words(iv))] : []), 'mode: CryptoJS.mode.' + n.mode, 'padding: CryptoJS.pad.' + CJS_PAD[n.padding]];
      return { js: 'CryptoJS.' + (n.alg === '3DES' ? 'TripleDES' : n.alg) + '.encrypt(' + t + ', ' + this.constant('KEY', this.words(n.key), cipherLabel(n) + ' 的密钥') + ', { ' + o.join(', ') + ' }).ciphertext', kind: 'words' };
    }
    if (n.alg === 'SM4' && (n.mode === 'ECB' || n.mode === 'CBC') && (n.padding === 'PKCS7' || n.padding === 'None')) {
      this.libs.add('sm4');
      const o = [...(n.mode === 'CBC' ? ["mode: 'cbc'", 'iv: ' + this.constant('IV', lit(iv ?? ''))] : []), ...(n.padding === 'None' ? ["padding: 'none'"] : [])];
      return { js: 'sm4.encrypt(' + t + ', ' + this.constant('KEY', lit(n.key), 'SM4 的密钥（十六进制）') + (o.length ? ', { ' + o.join(', ') + ' }' : '') + ')', kind: 'hex' };
    }
    const k = this.constant('KEY', this.run('obUnhex', lit(n.key)), cipherLabel(n) + ' 的密钥');
    const block = n.sbox ? this.run('obAesBox', k, this.constant('SBOX', this.run('obUnhex', lit(n.sbox)), '脚本里改过的 S 盒')) : this.run(CIPHER_FN[n.alg], k);
    const filled = this.run('obFill', this.run('obUtf8', t), n.alg === 'AES' || n.alg === 'SM4' ? '16' : '8', lit(n.padding));
    return { js: this.run('obSeal', block, lit(n.mode), filled, ...(iv !== undefined ? [this.constant('IV', this.run('obUnhex', lit(iv)))] : [])), kind: 'text' };
  }
  private time(n: Extract<IrNode, { op: 'time' }>): string {
    let t = this.use('now');
    if (n.minus) t += n.minus < 0 ? ' + ' + -n.minus : ' - ' + n.minus;
    if (n.runtime) t += ' - ' + this.constant('OFFSET', String(n.runtime), '页面运行时算的时间偏移（毫秒）：这次打开页面里各次都一样，重新打开可能会变');
    if (n.unit === 'ms' && !n.whole) return 'String(' + t + ')';
    const sec = 'Math.floor(' + (t === 'now' ? t : '(' + t + ')') + ' / 1000)';
    return 'String(' + sec + (n.unit === 's' ? '' : ' * 1000') + ')';
  }
  private part(n: IrNode): { js: string; kind?: Kind } {
    switch (n.op) {
      case 'path': { const p = this.use('path'); return { js: n.drop > 0 ? "'/' + " + p + ".split('/').slice(" + (1 + n.drop) + ").join('/')" : p }; }
      case 'params': return { js: this.list(n.from, 'values') + (n.order === 'sorted' ? '.sort()' : ''), kind: 'list' };
      case 'pairs': {
        const eq = lit(n.eq);
        if (n.order === 'sorted' && n.from === 'query' && !this.pairs) return { js: 'Object.keys(' + this.use('query') + ').sort().map((k) => k + ' + eq + ' + query[k])', kind: 'list' };
        const all = this.list(n.from, 'entries');
        return { js: (n.order === 'sorted' ? (this.pairs && n.from === 'query' ? '[...' + all + ']' : all) + '.sort(' + BY_NAME + ')' : all) + '.map(([k, v]) => k + ' + eq + ' + v)', kind: 'list' };
      }
      case 'field': {
        const v = 'String(' + this.field(n.name) + ')';
        return { js: n.dec === 'url' ? 'decodeURIComponent(' + v + ')' : n.dec ? 'Buffer.from(' + v + ', ' + lit(n.dec) + ").toString('utf8')" : v };
      }
      case 'time': return { js: this.time(n) };
      case 'const': return { js: lit(n.value) };
      case 'join': return { js: this.kind.get(n.of) === 'list' ? this.name(n.of) + '.join(' + lit(n.sep) + ')' : this.text(n.of) };
      case 'base64': return { js: this.base64(n) };
      case 'concat': { const p = n.parts.map((x) => this.text(x)); return { js: !p.length ? "''" : n.sep && p.length > 1 ? '[' + p.join(', ') + '].join(' + lit(n.sep) + ')' : p.join(' + ') }; }
      case 'xor': return { js: this.run('obXor', this.text(n.of), this.constant('XOR_KEY', lit(n.key), '循环异或的密钥'), String(n.shift)) };
      case 'urlencode': return { js: 'encodeURIComponent(' + this.text(n.of) + ')' };
      case 'slice': return { js: this.text(n.of) + '.slice(' + n.from + ', ' + n.to + ')' };
      case 'hex': {
        const k = this.kind.get(n.of), v = this.name(n.of);
        const js = !n.utf8 && k === 'words' ? v + '.toString()' : !n.utf8 && k === 'hex' ? v : 'Buffer.from(' + this.text(n.of) + (n.utf8 ? ", 'utf8'" : ", 'latin1'") + ").toString('hex')";
        return { js: js + (n.upper ? '.toUpperCase()' : '') };
      }
      case 'digest': return { js: this.digest(n) };
      case 'cipher': return this.cipher(n);
      case 'unknown': throw new No('有认不出的一段：' + n.what);
    }
  }
  step(n: IrNode): string {
    const { js, kind = 'text' } = this.part(n);
    this.kind.set(n, kind);
    return 'const ' + this.name(n) + ' = ' + js + ';';
  }
  /** 最后返回的：文字 */
  result(n: IrNode): string { return this.text(n); }
}

/** m → getM，x-tif-signature → getXTifSignature；写不成名字的叫 getValue */
export function getterName(field: string): string {
  const name = 'get' + field.split(/[^A-Za-z0-9]+/).filter((x) => x).map((x) => x[0].toUpperCase() + x.slice(1)).join('');
  return name.length > 3 && name.length <= 40 ? name : 'getValue';
}
const NOTES: Record<Use, string> = { path: 'path：接口路径', query: 'query：地址里别的参数', body: 'body：请求体里的字段', now: 'now：页面取时间的那一刻（毫秒）' };
const head = (a: ReproAbout): string => '// ' + oneLine(a.where + ' ' + a.field) + ' 怎么算出来的（' + oneLine(a.request) + '）';
/** 抓到的请求逐个算一遍，和页面的比；args：一个请求（x）怎么传给函数 */
function shown(field: string, rows: string[], call: string): string[] {
  return ['// 抓到的' + (rows.length > 1 ? ' ' + rows.length + ' 个' : '') + '请求，value 是页面算出的 ' + oneLine(field), 'const seen = [', ...rows.map((x) => '    ' + x + ','), '];', 'for (const x of seen) {', '    const got = ' + call + ';',
    "    console.log(got === x.value ? '✓ 和页面的一样' : '✗ 页面的是 ' + x.value, got);", '}'];
}

/**
 * 管线写成脚本。cases：拿来核对的请求（都是逐字对上的）；show：写进脚本里的最多几个。
 * 有认不出的一段、没有请求的 { no }
 */
export function pipelineRepro(root: IrNode, cases: readonly ReproCase[], about: ReproAbout, show = 3): Repro | { no: string } {
  if (!cases.length) return { no: '没有可以拿来核对的请求' };
  const steps = stepsOf(root), no = new Map<IrNode, number>(steps.map((n, i) => [n, i + 1])), w = new Writer(no, cases);
  const at = new Map(cases.map((c) => [c.sample, c.now])), ascii = asciiSteps(root, cases.map((c) => c.sample), (s) => at.get(s));
  const body: string[] = [], enc = root.op === 'urlencode' ? root : null, last = enc ? enc.of : root;
  try {
    for (const n of steps) {
      if (n === enc) continue;
      body.push('    // 第 ' + no.get(n) + ' 步：' + oneLine(stepText(n, no, ascii, true)), '    ' + w.step(n));
    }
  } catch (e) {
    if (e instanceof No) return { no: e.message };
    throw e;
  }
  body.push('    return ' + w.result(last) + ';');
  const fn = getterName(about.field), uses = USES.filter((u) => w.used.has(u)), formula = wholeFormula(root);
  const pair = (l: { name: string; value: string }[]): string => (w.pairs ? '[' + l.map((x) => '[' + lit(x.name) + ', ' + lit(x.value) + ']').join(', ') + ']' : l.length ? '{ ' + l.map((x) => key(x.name) + ': ' + lit(x.value)).join(', ') + ' }' : '{}');
  const given = (c: ReproCase, u: Use): string => (u === 'path' ? lit(c.sample.path) : u === 'now' ? String(c.now) : pair(c.sample[u]));
  const rows = cases.slice(0, show).map((c) => '{ ' + [...uses.map((u) => u + ': ' + given(c, u)), 'value: ' + lit(c.sample.value)].join(', ') + ' }');
  const call = (from: string, now: string): string => fn + '(' + uses.map((u) => (u === 'now' ? now : from + '.' + u)).join(', ') + ')';
  const unsure = unsureOf(root), need = [...w.runtime], sm = [...w.libs].filter((x) => x !== 'crypto-js');
  const L = [head(about), ...(formula ? ['// ' + oneLine(about.field + ' = ' + formula)] : []), ...unsure.map((u) => '// 抓到的这几个请求里分不出：' + oneLine(u)), ''];
  if (w.libs.has('crypto-js')) L.push("const CryptoJS = require('crypto-js');");
  if (sm.length) L.push('const { ' + sm.join(', ') + " } = require('sm-crypto');");
  if (w.libs.size) L.push('');
  if (w.consts.length) L.push(...w.consts, '');
  L.push('', ...(uses.length ? ['// ' + uses.map((u) => NOTES[u]).join('；')] : []), 'function ' + fn + '(' + uses.join(', ') + ') {', ...body, '}');
  if (enc) L.push('// 第 ' + no.get(enc) + ' 步：放进地址里时还要 URL 编码一次（encodeURIComponent；requests、axios 的 params 会自己编码）');
  L.push('', '', ...shown(about.field, rows, call('x', 'x.now')));
  if (w.used.has('now')) L.push('', '// 现在算一个' + (uses.length > 1 ? '（别的输入照第 1 个请求）' : ''), 'console.log(' + lit('现在的 ' + about.field + '：') + ', ' + call('seen[0]', 'Date.now()') + ');');
  if (w.helpers.size || need.length) L.push('', '', '// ── 下面是上面用到的函数 ──', ...[...w.helpers.values()], ...(need.length ? [readable(runtimeFor(need))] : []));
  return { code: L.join('\n') + '\n', libs: [...w.libs] };
}

/**
 * 签名函数里带着的辅助函数（缩进两格、自己不用外面的变量，见 sign-export.ts 的 draftOf）拿出来放到文件最后：真正要看的就剩中间那几行。
 * 拿出来以后整份脚本照样要在沙箱里核对过
 */
function hoist(js: string): { main: string; helpers: string } {
  const main: string[] = [], helpers: string[] = [];
  let inside = false;
  for (const line of js.split('\n')) {
    if (inside || /^  function \w+\(/.test(line)) { helpers.push(line.slice(2)); inside = inside ? line !== '  }' : !line.endsWith('}'); } else main.push(line);
  }
  return { main: main.join('\n'), helpers: helpers.join('\n') };
}
/** 导出这一轮用的签名函数（sign-export.ts）写成脚本：管线写不成的、只在一个请求上重算出来的用它 */
export function signerRepro(s: Pick<Signer, 'js' | 'tests' | 'unsure'>, about: ReproAbout): Repro {
  const rows = s.tests.map((t) => '{ url: ' + lit(t.url) + ', method: ' + lit(t.method) + ', params: ' + JSON.stringify(t.params) + ', time: ' + lit(t.time) + ', value: ' + JSON.stringify(t.expect[about.field]) + ' }');
  const fn = getterName(about.field), { main, helpers } = hoist(readable(s.js)), made = [...new Set(s.tests.flatMap((t) => Object.keys(t.expect)))].filter((n) => n !== about.field);
  const L = [head(about), ...s.unsure.map((u) => '// 注意：' + oneLine(u)), '', '', '// params：别的参数' + (made.length ? '（' + oneLine(made.join('、')) + ' 不用给，和 ' + oneLine(about.field) + ' 一起算出来）' : '') + '；time：发请求的时间（毫秒）',
    'const ' + fn + ' = ' + main + ';', '', '', ...shown(about.field, rows, fn + '(x.url, new URL(x.url).pathname, x.params, x.time, ' + "''" + ', x.method)[' + lit(about.field) + ']'),
    ...(helpers ? ['', '', '// ── 下面是上面用到的函数 ──', helpers] : [])];
  return { code: L.join('\n') + '\n', libs: [] };
}

/** 沙箱里没有的 Buffer：只做脚本里用到的几种转法 */
const BUFFER = 'var Buffer = (function () {\n' + runtimeFor(['obUtf8', 'obLatin1', 'obUnhex', 'obUnb64', 'obHex', 'obB64', 'obText']) + String.raw`
return { from: function (s, enc) {
  var b = enc === 'hex' ? obUnhex(s) : enc === 'base64' ? obUnb64(s) : enc === 'latin1' ? obLatin1(s) : obUtf8(s);
  return { toString: function (e) {
    if (e === 'hex') return obHex(b);
    if (e === 'base64') return obB64(b, false, true);
    if (e === 'latin1') { var o = ''; for (var i = 0; i < b.length; i++) o += String.fromCharCode(b[i]); return o; }
    return obText(b);
  } };
} };
})();`;
/**
 * 沙箱里把脚本原样跑一遍的程序（export-run）：console.log 的每一行收下来。libs：用到的库在沙箱里怎么写（live-export.ts 的 npmValue）
 */
export function reproCheck(code: string, libs: Partial<Record<ReproLib, string>>): string {
  const sm = (['sm3', 'sm4'] as const).filter((x) => libs[x]).map((x) => x + ': ' + libs[x]);
  return '(function () {\nvar __out = [];\nvar console = { log: function () { __out.push([].slice.call(arguments)); } };\n' + BUFFER
    + '\nfunction require(name) {\nif (name === "crypto-js") return ' + (libs['crypto-js'] ?? 'null') + ';\nif (name === "sm-crypto") return { ' + sm.join(', ') + ' };\nthrow new Error("没有 " + name);\n}\n'
    + '(function () {\n' + code + '\n})();\nreturn JSON.stringify(__out);\n})()';
}
/** 跑出来的前几行（一行一个请求）都和页面的逐字相同 */
export const reproPassed = (rows: unknown, values: readonly string[]): boolean => Array.isArray(rows) && values.length > 0 && values.every((v, i) => Array.isArray(rows[i]) && rows[i][1] === v);
