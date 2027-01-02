/**
 * 按标准算法本地重算，写加密方式的结论
 */
import { type WireField } from '../../../core/semantic-names.js';
import { type FieldWriter } from '../../../core/field-writers.js';
import { type CryptoFinding, isAltered, orderText } from '../../../core/crypto-detect.js';
import type { ValueCall } from '../../../core/value-call.js';
import { valueShape, canBeDigest, isChanged, digestsOfSize, requestAtoms, variantsFromFindings, variantMatches, jwtKeyAmong, keyLike, rareAtoms, type Atom, type DigestKind } from '../../../core/field-verdict.js';
import type { CharArithConst, CharArithMatch } from '../../../core/char-arith.js';
import { detectCustomJsonEnvelope } from '../../../core/custom-envelope.js';
import { groupAlgorithmDetails } from '../algorithm-card.js';
import { readsTarget, type HashCallSite } from '../../../core/hash-place.js';
import { hexOf } from '../../../core/algo-kit.js';
import { cipherNo, cipherSpecOf } from '../../../core/cipher-pipeline.js';
import { keyMaterial, type CipherHit, type KeyMaterial } from '../../../core/cipher-search.js';
import type { DigestResult, LocalJob, NearLiterals } from '../../../core/local-analysis.js';
import type { NetworkRequestInfo } from '../../debugger/types.js';
import type { Script } from './types.js';
import { hostOf, shortUrl } from './text.js';
import { session } from './session.js';
import { bodyBlock } from './body-block.js';
import { pageLine, scripts } from './script-store.js';
import { unlistedScripts } from './decoder-list.js';
import { fixedGlobalsFor } from './semantic-store.js';
import { type ParamRow, actionLink, beforeRecLine, paramBox, provEvidence, provHead, provLine, provLink, whyUnsure } from './detail-lines.js';
import { type LocalOwner, dropLocalJobs, localTry } from './local-worker.js';
import { type LocalDecrypt, codeKey, liveScriptId, siteJobs } from './decrypt-sites.js';
import { cryptoVectorsFor } from './restored-view.js';
import { callRec, cryptoCalls, recGone, wasmMemTokens } from './recording-store.js';
import { tagOrigin } from './source-maps.js';
import { localDecrypt, pumpSites } from './decrypt-local.js';
import { wasmDataSaltsFor } from './script-flow.js';
import { type FieldOrigin, bodyPlainAtoms, bodyRsaNote, charArithLines, cryptoBy, cryptoOf, customEnvelopeLines, digestVectorsOf, knownBeside, lineStartsOfScript, wireFieldsOf } from './field-origin.js';
import { charArithSamples, recomputeHint, recomputeStep, requests, sameThroughLoad } from './requests.js';
import { type RecordedVerdict, scriptLabel, stackFrames } from './native-calls.js';
import { callFrameRow, codePlaceRows, codeRow, codeSpot, placeInView } from './code-links.js';
import { secretWritten, withParamOrigins } from './value-origin.js';
import { cookieTwinLines, earlierBodies, envelopeScriptsFor, uuidVerdictLines } from './field-origin-lines.js';
import { localHitLines } from './decrypt-lines.js';
import { goneLines, startCallRecording } from './call-recording.js';
import { noteRecipe, signKey, signNotes } from './analysis-store.js';
import { type FoundWriter, type RuleShown, btoaInCode, cipherPipe, digestPipe, encodedPipe, fieldSamples, leadWith, ruleDigestCall, searchLeadFor, searchLeadLines, writerScripts } from './field-custom.js';
import { type WasmLead, wasmModuleMatcher } from './field-wasm.js';
import { plainId } from '../../debugger/target-ids.js';
import { placeFirst } from './targets.js';
import { askLooked, digestLibs, digestMarks, nearOf } from './verdict-ahead.js';
import { orderNear } from '../../../core/near-order.js';

type Prepared = { sc: Script; restored: boolean; code: string; writers: FieldWriter[] };
type SaltSpot = { sc: Script; code: string; at: number; restored: boolean };
/**
 * 这几个脚本里写入位置和摘要调用附近的字面量，和它们跟别的值拼在一起的样子（2026-12-25 zfcg 的 sign：重算摘要时照着填），先试的在前（core/near-order.ts）。
 * dated：那里的代码用到了 Date；null：用户已经点了别的字段
 */
async function nearLiterals(prepared: Prepared[], value: string, alive: () => boolean, owner: LocalOwner = 'field'): Promise<{ salts: Atom[]; shapes: string[][]; saltAt: Map<string, SaltSpot>; dated: boolean; code: Pick<Extract<LocalJob, { job: 'digest' }>, 'signs' | 'hot' | 'far'> } | null> {
  const list = prepared.slice(0, 8), got: (NearLiterals | null)[] = [], saltAt = new Map<string, SaltSpot>();
  for (const p of list) { got.push(await nearOf(p, false, owner)); if (!alive()) return null; }
  const { salts, shapes } = orderNear(list.map((p, i) => ({ writer: p.writers.length > 0, salts: (got[i]?.salts ?? []).flatMap((x) => (typeof x.text === 'string' && x.text !== value ? [{ text: x.text, from: x.from, at: x.at }] : [])), shapes: got[i]?.shapes ?? [] })), { salts: 400, shapes: 160 });
  const keep = (text: string, at: number | undefined, group: number): void => { const p = list[group]; if (at !== undefined && !saltAt.has(text)) saltAt.set(text, { sc: p.sc, code: p.code, at, restored: p.restored }); };
  for (const { item, group } of salts) keep(item.text, item.at, group);
  for (const { item, group } of shapes) for (const text of item.texts) if (text) keep(text, item.at, group);
  // 2027-01-02：像在算签名的调用、每个空位是什么（core/sign-shapes.ts）；几个脚本的合在一起，越像的越前
  const signs = got.flatMap((x) => x?.signs?.shapes ?? []).sort((a, b) => b.score - a.score).slice(0, 80), hot = [...new Set(got.flatMap((x) => x?.signs?.hot ?? []))].slice(0, 120), far = [...new Set(got.flatMap((x) => x?.signs?.far ?? []))].filter((x) => x !== value).slice(0, 6000);
  const code = { ...(signs.length ? { signs } : {}), ...(hot.length ? { hot } : {}), ...(far.length ? { far } : {}) };
  return { salts: salts.map(({ item }) => ({ label: item.from, text: item.text, kind: 'salt' })), shapes: shapes.map(({ item }) => item.texts), saltAt, dated: got.some((x) => x?.clock), code };
}
/** 代码里取了当前时间的，重算时也拿发请求以前的时间戳试（field-verdict.ts 的 tryClock）：发请求的时间；发请求以前页面停过的，减去停着的那段再给一个 */
const clockOf = (r: NetworkRequestInfo, used: boolean): { clock?: number[] } => (used && r.time > 0 ? { clock: [r.time, ...(r.held ? [r.time - r.held] : [])] } : {});
/**
 * 这次请求里拿来重算的值。2026-12-08 birdreport：正文是加密的、记录到了加密它的调用时，它的明文也算（排在整段的值最前，三段的拼法里用得上）。
 * 2027-01-02：少见的几种参数写法、Cookie 里的一段也算（rareAtoms）；没记到 Cookie 的请求（跨站的、信息没到的）用同一个主机离得最近的那个请求的
 */
function atomsOf(r: NetworkRequestInfo, f: WireField): Atom[] {
  const fields = wireFieldsOf(r), req = { method: r.method, url: r.url, ...(r.postData !== undefined ? { postData: r.postData } : {}) }, base = requestAtoms(fields, req, f);
  let near = fields;
  if (!r.cookies?.length) {
    const host = hostOf(r.url), x = requests.filter((y) => y.cookies?.length && hostOf(y.url) === host).sort((a, b) => Math.abs(a.time - r.time) - Math.abs(b.time - r.time))[0];
    if (x) near = [...fields, ...x.cookies!.map((c): WireField => ({ where: 'cookie', path: c.name, field: c.name, value: c.value }))];
  }
  return [...bodyPlainAtoms(r, f), ...base, ...rareAtoms(near, req, f, base)];
}

/**
 * 2026-12-25 用户（zfcg 的 sign 点过，导出件里没有签名函数）：加密方式已经对着记录到的调用定了，面板上不再重算；
 * 导出这一轮要知道输入是怎么由请求拼成的，导出时在这里只重算摘要、记下拼法，不写任何显示
 */
export async function noteDigest(r: NetworkRequestInfo, f: WireField, prepared: Prepared[], alive: () => boolean): Promise<void> {
  if (!canBeDigest(valueShape(f.value))) return;
  const near = await nearLiterals(prepared, f.value, alive);
  if (!near) return;
  const { salts, shapes, dated, code } = near;
  const atoms = atomsOf(r, f);
  const findings = [...cryptoBy.values()].map((c) => c.findings).filter((x) => x.length);
  const m = (await localTry<DigestResult>({ job: 'digest', value: f.value, atoms: [...atoms, ...salts], findings, maxMs: 3000, ...(shapes.length ? { shapes } : {}), ...clockOf(r, dated), ...code, bodies: earlierBodies(r) }, 'field', '加密方式核对：重算摘要出错'))?.match;
  if (!m || !alive()) return;
  if (m.recipe) noteRecipe(r, f, m.recipe);
  if (m.std) await digestPipe(r, f, m.std, m.parts ?? [], prepared, alive);
}

/**
 * 拿来搜明文怎么拼的几样：写入位置和摘要调用附近的字面量、整数，和脚本里改过的常量（留在 cryptoBy 里）。用户已经点了别的字段：null
 */
async function nearConsts(f: WireField, prepared: Prepared[], alive: () => boolean): Promise<{ salts: Atom[]; consts: string[]; changed: CryptoFinding[] } | null> {
  const near = await nearLiterals(prepared, f.value, alive), nums: string[] = [];
  if (!near) return null;
  const { salts } = near;
  for (const p of prepared.slice(0, 8)) {
    const got = (await nearOf(p))?.nums;
    if (!alive()) return null;
    for (const x of got ?? []) if (nums.length < 128 && !nums.includes(x)) nums.push(x);
    await cryptoOf(p.sc, p.restored, p.code);
    if (!alive()) return null;
  }
  return { salts, consts: [...salts.map((x) => x.text), ...nums], changed: [...cryptoBy.values()].flatMap((c) => c.findings).filter(isChanged) };
}
/** 至少要这么多个值不同的请求都逐字对上，才写进导出的函数（同 field-custom.ts 的 analyzed） */
const CIPHER_SAMPLES = 3;
/**
 * 2026-12-26（第 1 步留下的第 2 条）：加密方式是对着记录到的调用定下来的分组加密（记录到的参数解开了它，或浏览器自带的 crypto.subtle）：
 * 面板上照旧不多写；导出这一轮时在这里补成管线——每个请求都用这把密钥解开，明文用请求里的值解释，再加密回去逐字比。
 * 记录到的密钥、IV 是运行时的值：脚本里写着（原样，或由写入位置附近的字面量算得出）才当成固定的。返回没补成的原因
 */
export async function noteCipher(r: NetworkRequestInfo, f: WireField, hit: CipherHit, prepared: Prepared[], alive: () => boolean): Promise<string | void> {
  const near = await nearConsts(f, prepared, alive);
  if (!near) return;
  const made = new Set(keyMaterial(near.salts.map((x) => ({ from: x.label, text: x.text, near: true }))).map((m) => hexOf(m.bytes)));
  const seen = (m: KeyMaterial): KeyMaterial => ({ ...m, inScript: true }), fixed = (m: KeyMaterial): KeyMaterial => (made.has(hexOf(m.bytes)) || secretWritten(m) ? seen(m) : m);
  const known: CipherHit = { ...hit, key: fixed(hit.key), iv: hit.iv && fixed(hit.iv) };
  if (!cipherSpecOf(known)) {
    if (!cipherSpecOf({ ...hit, key: seen(hit.key), iv: hit.iv && seen(hit.iv) })) return cipherNo(hit);
    return (cipherSpecOf({ ...known, key: seen(hit.key) }) ? '密钥' : '加密用的 IV ') + '不是脚本里写着的，每次打开页面可能都换';
  }
  const smp = fieldSamples(r, f);
  if (smp.length < CIPHER_SAMPLES) return '要 ' + CIPHER_SAMPLES + ' 个以上带它、值又不同的请求才核对得准，现在只有 ' + smp.length + ' 个：翻页、换条件，让页面多发几个，再导出';
  await cipherPipe(r, f, known, smp, near.consts, writerScripts(prepared), near.changed);
  if (!signNotes.has(signKey(r, f))) return '算法和密钥核对上了，没认出明文是怎么由这次请求的参数拼成的';
}

/** 解开的文本里有没有像摘要的一段（十六进制、Base64，长度是摘要的） */
export const holdsDigest = (text: string): boolean => (text.match(/[A-Za-z0-9+/_-]{16,}={0,2}/g) ?? []).some((x) => canBeDigest(valueShape(x)));
/**
 * 2026-12-25：只是编码的值，解开的文本里套着摘要的：摘要的输入、盐用写入位置附近的字面量和这一页的几个请求核对，写成管线。写不成的返回空的
 */
export async function encodedLines(r: NetworkRequestInfo, f: WireField, prepared: Prepared[], alive: () => boolean): Promise<HTMLElement[]> {
  const smp = fieldSamples(r, f);
  if (smp.length < 2) return [];
  const near = await nearConsts(f, prepared, alive);
  if (!near) return [];
  const lines = await encodedPipe(r, f, smp, near.consts, writerScripts(prepared), near.changed);
  return alive() ? lines : [];
}

/** 像是算出来的值（摘要、密文、编码过的一段）：页码、开关这些不为它去翻字节码，也不列算法 */
export const secretLike = (v: string): boolean => (valueShape(v).bytes?.length ?? 0) >= 8 || v.length >= 16;
/**
 * 2027-01-01 JSVMP 升级第 5 步：算法定不下来、写它的代码在字节码里：沿翻出来的代码看它是调用谁算出来的、那些函数里认出了哪些算法。
 * 都是从代码里看出来的事实，不说「它就是某某算法」；没用到的不列（同一份脚本里标准的 RC4 是给别的字段用的）。返回 null：用户已经点了别的字段
 */
async function vmOrigin(prepared: Prepared[], f: WireField, alive: () => boolean): Promise<HTMLElement[] | null> {
  const out: HTMLElement[] = [];
  if (!secretLike(f.value)) return out;
  for (const p of prepared) {
    if (!p.sc.vmOf || !p.writers.length) continue;
    const starts = [...new Set(p.writers.flatMap((w) => (w.valueAt ? [w.valueAt.start] : [])))], src = { sc: p.sc, code: p.code, restored: false }, notes = session.bytecode?.notes(p.sc) ?? [];
    const calls = starts.length ? await localTry<ValueCall[]>({ job: 'value-call', code: p.code, starts }, 'field', '加密方式核对：看 ' + scriptLabel(p.sc) + ' 里是谁算的出错') : [];
    if (!alive()) return null;
    // 几处写入多半是同一个函数算的：只写一次
    const one = new Map<number, ValueCall>();
    for (const c of calls ?? []) if (!one.has(c.steps[0].fn.start)) one.set(c.steps[0].fn.start, c);
    const brief = (x: string): string => (x.length > 90 ? x.slice(0, 88) + '…' : x), rowOf = (at: number, tag: string, where: string): HTMLElement => {
      const end = p.code.indexOf('\n', at), row = codeRow(src, at, (end < 0 ? p.code.length : end), brief(tag), where, false);
      // 行尾的说明上面已经写了
      const code = row.querySelector('.req-writer-code');
      if (code) code.textContent = (code.textContent ?? '').replace(/ \/\/ 识别：.*$/, '');
      if (tag.length > 90) row.title = tag;
      return row;
    };
    for (const c of one.values()) {
      out.push(provHead('info', '算它的函数', '', { hint: '点一行在代码里定位', tip: '沿从字节码翻出来的代码看的：写它的地方用的是哪个函数的结果，那个函数返回的又是谁算的' }));
      c.steps.forEach((s, i) => { out.push(rowOf(s.fn.start, (i ? '返回的是 ' : '') + s.text, s.fn.name || '(匿名函数)')); });
      for (const s of c.given) out.push(rowOf(s.fn.start, '其中 ' + s.name + ' = ' + s.text, s.fn.name || '(匿名函数)'));
      const used = notes.filter((x) => c.uses.some(([from, to]) => x.at >= from && x.at < to));
      if (used.length) out.push(provHead('info', '它们用到的算法', '', { tip: '上面几个函数和它们用到的代码里，认得出的加密算法。怎么组合起来的，看代码' }), ...used.slice(0, 16).map((x) => rowOf(x.at, x.label, x.fn || '(匿名函数)')));
    }
    // 看不出是谁算的：认出的都列出来，用没用到要看代码
    if (!one.size && notes.length) out.push(provHead('info', '字节码里认出的算法', '', { hint: '点一行在代码里定位', tip: '从 ' + scriptLabel(p.sc.vmOf) + ' 的字节码翻出来的代码里认得出的加密算法。「' + f.path + '」用了其中哪几种，要看写它的代码' }), ...notes.slice(0, 16).map((x) => rowOf(x.at, x.label, x.fn || '(匿名函数)')));
  }
  return out;
}

type DigestHit = NonNullable<DigestResult['match']>;
/** 摘要重算对上了：算法、这个值怎么来的、消息和密钥、写死的字在哪。用户已经点了别的字段：null */
async function digestMatchLines(r: NetworkRequestInfo, f: WireField, m: DigestHit, prepared: Prepared[], saltAt: Map<string, SaltSpot>, alive: () => boolean): Promise<HTMLElement[] | null> {
  const out: HTMLElement[] = [];
  if (m.recipe) noteRecipe(r, f, m.recipe);
  out.push(provHead('ok', '加密方式', (m.hmac ? 'HMAC-' : '') + m.kindName + (m.changes ? '（不是标准的：常量改过，改的地方见下面）' : '（标准的）')));
  // 2026-12-10 用户（mashangpa 第 4 题）：标准摘要写成管线，公式、输入照管线写（代码里摘要调用的各段优先）；写不成的照原来的写法
  const dp = m.std ? await digestPipe(r, f, m.std, m.parts ?? [], prepared, alive) : null;
  if (!alive()) return null;
  const detailAt = out.length;
  out.push(provLine(m.changes ? 'info arith-equation' : 'info', '这个值 = ' + (dp?.formula ?? m.text)));
  // 2026-12-07 用户（截图：AES 的密钥框）：「其它的加密能不能也像AES这样，清楚一点，把加密相关参数的放一个框里包括要加密的消息什么的」。
  // 实际送进摘要的消息、HMAC 的密钥、WASM 内存里取到的盐放进一个框；各段的值、字面量写在哪照旧写在框下面
  const memOf = (t: string): string => { const w = wasmMemTokens.get(t); return w ? ' · ' + w.fn + ' 返回时在模块的内存里，脚本里没有' : ''; };
  const boxRows: ParamRow[] = [];
  if (m.message !== undefined) boxRows.push({ k: m.inner ? '里层的输入' : '消息', v: m.message, m: m.message.length + ' 个字符' });
  if (m.key !== undefined) boxRows.push({ k: '密钥', v: m.key, m: m.key.length + ' 个字符' + (m.atoms.find((a) => a.text === m.key) ? ' · ' + m.atoms.find((a) => a.text === m.key)!.label : '') + memOf(m.key) });
  for (const t of new Set(m.atoms.filter((a) => a.kind === 'salt' && a.text !== m.key && wasmMemTokens.has(a.text)).map((a) => a.text))) boxRows.push({ k: '盐', v: t, m: t.length + ' 个字符' + memOf(t) });
  if (boxRows.length) out.push(paramBox(boxRows));
  if (dp) out.push(...dp.inputs);
  else for (const x of m.values) out.push(provLine('info', '其中 ' + x));
  // 同一个字面量在前后各用一次（盐 + … + 盐）：写在哪只写一次（管线的输入里已经写了位置的不再写）
  const placed = new Set<string>(dp?.placed ?? []);
  for (const a of m.atoms) {
    const at = a.kind === 'salt' && !placed.has(a.text) && !/^[&?,;|]?[\w.-]*=$/.test(a.text) ? saltAt.get(a.text) : undefined;
    if (!at) continue;
    placed.add(a.text);
    out.push(literalLine(a.label, at));
  }
  for (const c of m.changes ?? []) out.push(provLine('warn', '与标准 ' + m.kindName.replace('改过的 ', '') + ' 不同的地方：' + c + '（别的都与标准相同：只换这几个常量就算出了线上的值）'));
  if (m.changes) groupAlgorithmDetails(out, detailAt, '自定义摘要');
  if (dp) out.push(...dp.pipe);
  out.push(provEvidence('依据：用这次请求里的值在本地' + (m.changes ? '按改过的常量' : '按标准实现') + '重算，结果与这个值一个字符不差'));
  return out;
}
/** 点开字段时先试的那一遍算出来的：后面核对到这一步直接用 */
const quickKept = new Map<string, { dg: DigestResult; saltAt: Map<string, SaltSpot> }>();
const quickKey = (r: NetworkRequestInfo, f: WireField): string => [r.requestId, f.where, f.path, f.value].join('|');
/**
 * 2027-01-02：真实网站上点开一个签名字段，常常先花十几秒生成还原视图、找写入位置，最后才重算，而重算只要几百毫秒。
 * 这里一点开就按原文读代码里是怎么拼的、用这次请求里的值试最像的几种；逐字相同才算，所以可以先写出来，写入位置接着找。没算出来：null，照旧往下走
 */
export async function quickVerdictLines(r: NetworkRequestInfo, f: WireField, prepared: Prepared[], alive: () => boolean): Promise<HTMLElement[] | null> {
  const near = await nearLiterals(prepared, f.value, alive, 'ahead');
  if (!near) return null;
  const dg = await localTry<DigestResult>({ job: 'digest', value: f.value, atoms: [...atomsOf(r, f), ...near.salts], findings: [], maxMs: 400, ...clockOf(r, near.dated), ...near.code, bodies: earlierBodies(r), strong: true }, 'ahead', '加密方式核对：重算摘要出错');
  if (!alive() || !dg?.match) return null;
  if (quickKept.size >= 24) quickKept.delete(quickKept.keys().next().value as string);
  quickKept.set(quickKey(r, f), { dg, saltAt: near.saltAt });
  return digestMatchLines(r, f, dg.match, prepared, near.saltAt, alive);
}
/**
 * 来源没能直接确定的：用请求里的值在本地重算摘要、当密文在本地解；都核对不出来就写「不确定」和查过什么（origin 是 fieldOriginLines 的结果）
 */
export async function fieldVerdictLines(r: NetworkRequestInfo, f: WireField, prepared: { sc: Script; restored: boolean; code: string; writers: FieldWriter[] }[], origin: FieldOrigin, recorded: RecordedVerdict | null, alive: () => boolean, progress: (text: string) => void, why: HTMLElement[] = [], wasm: WasmLead | null = null, found: FoundWriter[] = []): Promise<HTMLElement[] | null> {
  const out: HTMLElement[] = [...origin.lines];
  const v = f.value;
  const shape = valueShape(v);
  const fields = wireFieldsOf(r);
  // UUID（在④之前）：写进去的值是认得出的 UUID 生成函数给的、线上的值都符合它生成的格式——随机的，不用重算、不用解
  const uuid = await uuidVerdictLines(r, f, prepared, alive, progress);
  if (!alive() || uuid === null) return null;
  if (uuid.length) return [...out, ...uuid];
  // 与一个 Cookie 是同一个值、那个 Cookie 认得出是怎么来的（随机生成的 UUID、再取了摘要的）：结论照搬，写明是同一个值
  const twin = await cookieTwinLines(r, f, alive, progress);
  if (!alive() || twin === null) return null;
  if (twin.length) return [...out, ...twin];
  // 2026-12-07 gdtv 的 X-ITOUCHTV-Ca-Timestamp：整个值就是发这个请求那一刻的时间戳：没有加密；是 WASM 导出函数写的、它会读当前时间的，写明怎么读的
  // 值是这个时间戳的 Base64（如 btoa(new Date().getTime())）：解码后是 10/13 位数字且与请求时间相差不到 3 秒，也直接判定
  const st = wholeStamp(v, r.time) ?? wholeStampB64(v, r.time);
  if (st) return [...out, ...stampVerdictLines(st, r.time, wasm)];
  // 2026-12-07 gdtv 的 X-ITOUCHTV-Ca-Signature（用户：「不要在 Ca-Signature 上爆破标准摘要（275514 次）和标准密码（3310 种组合）」）：
  // JS 里没有写它的代码、页面里的 WASM 导出函数构造了请求头的，不在 JS 里重算、试解密。记录加密调用时记下了模块内存里的串的，
  // 只拿这些串当密钥、盐重算摘要和 HMAC（gdtv 的 HMAC 密钥就在那里），别的照旧不试
  const wasmOnly = !!wasm && !prepared.some((p) => p.writers.length);
  const mineMod = wasmOnly ? wasmModuleMatcher(wasm!.mod) : null;
  const memToks = mineMod ? [...wasmMemTokens.values()].filter((x) => mineMod(x.url)).length : 0;
  if (wasmOnly && !memToks) return [...out, ...wasmSignLines(r, f, wasm!, null)];
  // 自定义字母表的 Base64 JSON 封套（如 x-s / x-s-common）：先看外层能不能解成 JSON，以及核心字段是不是来自字节码虚拟机
  if (!wasmOnly) {
    const env = detectCustomJsonEnvelope(v, envelopeScriptsFor(prepared));
    if (!alive()) return null;
    if (env) return [...out, ...customEnvelopeLines(env)];
  }
  // ④ 摘要：用这次请求里的值、写入位置和摘要调用附近的字面量，在本地按标准实现重算
  progress('正在核对「' + f.path + '」的加密方式：用请求里的值在本地重算…');
  await new Promise<void>((res) => setTimeout(res, 0));
  if (!alive()) return null;
  const atoms = atomsOf(r, f);
  // 值像密文的，第 ⑤ 步多半要找脚本里加密的调用：重算摘要的时候就在另一个 Worker 里先找着（localDecrypt 取用）
  const cipherList = (): Script[] => [...prepared.map((p) => p.sc), ...placeFirst(scripts.filter((sc) => !prepared.some((p) => p.sc === sc) && sc.source.length <= 3_000_000), r)];
  let verifying = true;
  if (!wasmOnly && shape.bytes && shape.bytes.length >= 8) void pumpSites(siteJobs(cipherList(), 'encrypt'), 'encrypt', 'scan', () => verifying && alive(), true);
  /** 写入位置附近的整数字面量（第 5 步的搜索用） */
  const numLits: string[] = [];
  const variantsOf = new Map<Script, DigestKind[]>();
  const findingsOf = new Map<Script, CryptoFinding[]>();
  const allFindings: CryptoFinding[][] = [];
  const modified: { sc: Script; f: CryptoFinding }[] = [];
  const addFindings = (sc: Script, fs: CryptoFinding[]): void => {
    findingsOf.set(sc, fs);
    variantsOf.set(sc, variantsFromFindings(fs));
    if (fs.length) allFindings.push(fs);
    for (const x of fs) if (isChanged(x)) modified.push({ sc, f: x });
  };
  if (!wasmOnly) askLooked(prepared);
  // shapes：代码里字面量和别的值怎么拼在一起的；saltAt：字面量写在哪里（按它的文字记：重算在 Worker 里做，回来的是副本，不是这里的对象）
  const near = await nearLiterals(wasmOnly ? [] : prepared, v, alive);
  if (!near) return null;
  const { salts, shapes, saltAt, dated, code } = near;
  for (const p of wasmOnly ? [] : prepared.slice(0, 8)) {
    // 2026-12-14（match/1）：写入位置附近的整数字面量（和只由数字算成的式子）：只交给第 5 步的搜索认「减去 / 加上的数」，不当盐
    const nums = (await nearOf(p))?.nums;
    if (!alive()) return null;
    for (const x of nums ?? []) if (numLits.length < 128 && !numLits.includes(x)) numLits.push(x);
    const cr = await cryptoOf(p.sc, p.restored, p.code);
    if (!alive()) return null;
    if (cr) addFindings(p.sc, cr.findings);
  }
  const libs = wasmOnly ? [] : digestLibs(prepared);
  for (const sc of libs) {
    if (!cryptoBy.has(codeKey(sc, false, sc.source))) progress('正在核对「' + f.path + '」的加密方式：看 ' + scriptLabel(sc) + ' 里摘要算法的常量…');
    const cr = await cryptoOf(sc, false, sc.source);
    if (!alive()) return null;
    if (cr) addFindings(sc, cr.findings);
  }
  // 2026-12-07 gdtv.cn：记录加密调用时 WASM 导出函数返回那一刻内存里的片段，最像密钥的 60 个放在最前（脚本里的字面量照旧在后面）
  const wasmSalts: Atom[] = keyLike([...wasmMemTokens].filter(([t]) => t !== v).map(([t, x]) => ({ label: x.fn + ' 返回时内存里的串', text: t, kind: 'salt' as const }))).slice(0, 60);
  // 2026-12-23 waimaoxia：Go WASM 的 HMAC 前缀/消息/格式模板在模块数据段里，不一定要先「记录调用」才能拿到；直接只读模块字节提取出来当盐
  const wasmDataSalts = wasmDataSaltsFor(v);
  salts.unshift(...wasmSalts, ...wasmDataSalts);
  if (shape.jwt) {
    verifying = false;
    const key = jwtKeyAmong(shape.jwt, salts);
    const at = key ? saltAt.get(key.text) : undefined;
    if (key) {
      out.push(provHead('ok', '加密方式', shape.jwt.algName + '，JWT 是页面自己签的（密钥 = ' + key.label + '，消息 = 头部.载荷）'));
      if (at) out.push(literalLine(key.label, at));
      out.push(provEvidence('依据：在本地重算出的签名与它的第三段一个字节不差'));
      return out;
    }
    out.push(provHead('warn', '加密方式（签名的密钥）', '不确定'));
    out.push(whyUnsure(/^HS/.test(shape.jwt.alg) ? '写入位置和摘要调用附近的 ' + salts.length + ' 个字面量当密钥都算不出这个签名：密钥不在脚本里（通常在服务器上，JWT 是服务器签发的）' : '头部写的是 ' + (shape.jwt.alg || '（没写）') + '，签名用的是私钥，页面里不会有'));
    return out;
  }
  // 2026-12-17 用户：「找找让用户等待的地方哪里可以变快」。第 ⑤½ 步搜算法步骤（下面的 searchLeadFor）要两三秒，和重算摘要、试密钥互不相干：
  // 在另一个 Worker 里同时开始；前面两步已经核对出来的就不要它的结果，停掉
  const smp = wasmOnly ? [] : fieldSamples(r, f);
  const leading = smp.length >= 2 ? searchLeadFor(f, smp, [...salts.map((x) => x.text), ...numLits], { findings: modified.map((x) => x.f) }, 'ahead') : null;
  // 前面就有了结果、不等它的时候，它出的错没有人接
  leading?.catch(() => undefined);
  const kept = quickKept.get(quickKey(r, f));
  // 盐写在别的脚本里的（算签名的函数在另一个打包文件里）：那一处也找得到
  for (const [text, at] of kept?.saltAt ?? []) if (!saltAt.has(text)) saltAt.set(text, at);
  const dg = kept?.dg ?? await localTry<DigestResult>({ job: 'digest', value: v, atoms: [...atoms, ...salts], findings: allFindings, maxMs: code.signs ? 900 : 1500, ...(shapes.length ? { shapes } : {}), ...clockOf(r, dated), ...code, ...(wasmOnly ? {} : { bodies: earlierBodies(r) }), ...(sameThroughLoad(r, f) ? { steady: true } : {}) }, 'field', '加密方式核对：重算摘要出错');
  if (!alive()) return null;
  if (dg && dg.match) {
    verifying = false;
    dropLocalJobs('ahead');
    const l = await digestMatchLines(r, f, dg.match, prepared, saltAt, alive);
    if (!l) return null;
    out.push(...l);
    return out;
  }
  // 逐字符算术变换（core/char-arith.ts）：标准摘要核对不出来、常见密文也没试之前先看这一种。
  // 密钥 / 常量候选 = 页面全局变量（断点读到的值，如 sms = "oooooo"）+ 写入位置和调用附近的脚本字面量。
  if (!wasmOnly) {
    const arithConsts: CharArithConst[] = [];
    const seenAC = new Set<string>();
    const addAC = (text: string, label?: string): void => {
      if (!text || text.length > 128 || seenAC.has(text) || arithConsts.length >= 400) return;
      seenAC.add(text);
      arithConsts.push({ text, ...(label ? { label } : {}) });
    };
    for (const p of prepared.slice(0, 8)) for (const g of fixedGlobalsFor(p.sc)) if ((g.kind === 'string' || g.kind === 'number') && !g.truncated && !g.changed) addAC(g.value, '页面全局变量 ' + g.name);
    for (const a of salts) addAC(a.text, a.label);
    for (const n of numLits) addAC(n, '写入位置附近的数字常量');
    const arithSamples = charArithSamples(r, f);
    const arith = arithSamples.length ? await localTry<CharArithMatch>({ job: 'char-arith', samples: arithSamples, consts: arithConsts }, 'field', '加密方式核对：看是不是逐字符的变换出错') : null;
    if (!alive()) return null;
    if (arith) {
      verifying = false;
      dropLocalJobs('ahead');
      out.push(...charArithLines(arith));
      return out;
    }
  }
  if (wasmOnly) return [...out, ...wasmSignLines(r, f, wasm!, { tokens: salts.length, tried: dg?.tried ?? 0 })];
  // ⑤ 密文：脚本里加密调用附近的字面量、它闭包里的值当密钥，在本地按标准算法解开
  let cipher: LocalDecrypt | null = null;
  if (shape.bytes && shape.bytes.length >= 8) {
    cipher = await localDecrypt(v, cipherList(), new Set(), alive, progress, 'encrypt', Date.now() + 5000, knownBeside(r, f));
    verifying = false;
    if (!alive() || !cipher) return null;
    if (cipher.hit) {
      dropLocalJobs('ahead');
      const h = cipher.hit;
      const place = cipher.site ? await codePlaceRows(cipher.site.u, { start: cipher.site.site.start, end: cipher.site.site.end, fn: cipher.site.site.fn ? cipher.site.site.fn.label : '顶层' }, '加密', 'field', alive) : [];
      if (!place) return null;
      const det = localHitLines(cipher, '', !place.length);
      if (!(await withParamOrigins(h, det, r, f.where + ' ' + f.path, alive, f))) return null;
      out.push(...det, ...place);
      if (h.text !== null) { out.push(provHead('info', '解开后的明文', '', h.compressed ? { hint: '解密后还有一层 ' + h.compressed + ' 压缩，已经解压' } : {})); out.push(bodyBlock(h.text, { plain: true })); }
      // 2026-12-25 加密识别升级第 1.4 步：明文怎么由请求里的值拼成的，写成管线，用各个请求核对
      if (smp.length >= 2) progress('正在用这一页带「' + f.path + '」的 ' + smp.length + ' 个请求核对明文是怎么拼的…');
      out.push(...await cipherPipe(r, f, h, smp, [...salts.map((x) => x.text), ...numLits], writerScripts(prepared), modified.map((x) => x.f)));
      if (!alive()) return null;
      return out;
    }
  }
  // 2026-12-14 未知自定义算法第 5 步（用户「做」）：标准的摘要、密文都核对不出来：用这一页带这个字段的几次请求搜一条能执行的管线
  // （core/pipeline-search.ts，在 Worker 里，有时间上限；常量、密钥、减去的数只从写入位置和摘要调用附近的字面量里认）。
  // 3 个以上请求全都逐字对上的：写成加密方式，有这一页分不出的地方也不写不确定（2026-12-15 用户：「能分析出来就不要写不确定」）；不到 3 个请求的：照旧写不确定，
  // 步骤和规则照写，下面照旧给记录加密调用的入口；有认不出的一段的：面板不写，只进证据包和简报
  if (smp.length >= 2) progress('正在核对「' + f.path + '」的加密方式：用这一页带它的 ' + smp.length + ' 个请求搜算法的步骤…');
  // 2026-12-14（match/1）：认出的、常量改过的摘要也交给搜索（摘要那一步按改过的常量试）
  let sl = await leading;
  if (!alive()) return null;
  // 2026-12-16 用户（match/12）：管线是从值里搜出来的，看不出 Base64 是谁转的；写它的代码里就是 btoa(…) 的标出来
  if (sl && !sl.verdict.unknown && sl.verdict.exact === sl.verdict.n) {
    const seen = await btoaInCode(sl, f, found, prepared, alive);
    if (!alive()) return null;
    if (seen) sl = leadWith(sl, seen);
  }
  const sw = sl && !sl.verdict.unknown && sl.verdict.exact === sl.verdict.n ? searchLeadLines(r, f, sl, writerScripts(prepared)) : null;
  if (sw?.settled) return [...out, ...sw.lines];
  // 记录到了是哪个 WASM 函数算的（上面写着函数、参数，最后有「翻成 JS」）：不写不确定，也不用再记录
  if (recorded?.wasm) return [...out, ...(sw?.lines ?? [])];
  // ⑥ 都核对不出来：写不确定；why：看得出原因的（在 JSVMP 解释器里算的），和下面的原因一样不显示（见 whyUnsure）
  const reasons = why.map(whyUnsure);
  if (sw) out.push(...sw.lines, ...reasons);
  else {
    out.push(provHead('warn', '加密方式', '不确定'), ...reasons);
  }
  const origins = await vmOrigin(prepared, f, alive);
  if (!origins) return null;
  out.push(...origins);
  // 2026-12-08 用户（birdreport 的 sign）：请求体是 RSA 公钥密文、没有明文时写明核对不了的原因
  const rsaNote = await bodyRsaNote(r, f);
  if (!alive()) return null;
  if (rsaNote) out.push(whyUnsure(rsaNote));
  // 记录加密调用：没记录过的给一个入口；记录过的写对的结果
  // 2026-12-05 用户：「已经触发3次了，还是不确定，这句话是不是得改一下，就不要说再发一次请求了吧」。
  // 这次请求是记录期间发的还对不上：再发也一样，照实写记录到了什么、差在哪；只有开始记录之前发的请求才说再发一次
  const during = callRec.startedAt > 0 && r.time >= callRec.startedAt && (callRec.active || !callRec.stoppedAt || r.time <= callRec.stoppedAt);
  // 看得出是在 JSVMP 解释器里算的（why）：不再写「记录到的调用里没有这个值、从写入位置往里追」（盯着浏览器自带的函数已经看到是解释器设的）
  if (recorded?.note && !why.length) out.push(whyUnsure(recorded.note));
  if (recorded?.process?.length) out.push(...recorded.process);
  // 只盯着浏览器自带的函数（没有记录着的加密函数）、或已经写了 JSVMP 的原因：不写「记录着的函数一次都没有被调用」
  const gone = during ? recGone(r) : null;
  if (recorded?.note || why.length || (during && callRec.points + callRec.seeds === 0)) { /* 已写，或没有可说的 */ } else if (gone?.n) {
    // 2026-12-15（6d，bilibili）：记录着的函数所在的脚本这个页面没有加载（刷新后加载的是另一版），它们这次根本不会被调用：不说「算它的函数不在记录着的函数里」
    out.push(...goneLines(gone, '算的'));
  } else if (during) {
    out.push(whyUnsure('这次请求是记录期间发的，记录着的 ' + (callRec.points + callRec.seeds) + ' 个函数一次都没有被调用：算它的函数不在记录着的函数里（名字被压缩了，或算法是页面自己写的），再发请求也一样。'
      + (callRec.seeds ? '已经在从写「' + callRec.seedField + '」的函数往里追，它们这次也没有被调用：这次请求走的不是找到的那个写入位置'
        : '停止记录后点「再记录」，会从这个字段的写入位置所在的函数往里追（要先在下面找到它的写入位置）')));
  }
  const again = recomputeHint(r, f);
  // 正在记录：开始记录之前发的请求只写下一步怎么做。记录期间发的不写，上面的记录状态条里有
  if (callRec.active) { if (!during) out.push(beforeRecLine(recomputeStep(r, f), again)); }
  // 2026-12-14 晚上用户：「改一下：遇到不确定的不要自动开启加密定位记录」（收回当天下午的「点到不确定的字段自动开始记录，最多3次」）：
  // 写出不确定时只给开始记录的入口，不自己开始
  else {
    out.push(actionLink('要确定它的加密位置和算法：点这里开始记录加密调用', '在脚本里认出的摘要、HMAC、加密、签名函数上记录页面的调用（只读，不改页面）。开始以后' + again, () => { void startCallRecording(); }));
  }
  // 2026-12-05 用户（截图圈出「查过的（没有一样能确定…）：」和「不是写死的常量（…里都没有这个值）…」）：「这些也不要」。
  // 没搜到、没找到的不写；值的形状上面「值」那一行已经写了，这里只在长度会让人误以为是某种摘要时才提醒
  if (shape.bytes && digestsOfSize(shape.bytes.length).length) {
    out.push(whyUnsure('值是 ' + shape.text + '。摘要、随机数和密文都可能是这个长度，只凭长度定不了算法'));
  }
  if (dg && dg.kinds.length) {
    // 2026-12-06 kugou：原来破折号后面只写「输入里有请求之外的东西……或者算法不是标准的」。那次是标准 MD5，输入全是请求里的值和脚本里的字面量，
    // 只是拼法（k=v 之间不加 &）没试过。算不出时三种都可能，照实都写
    out.push(provEvidence('重算摘要：用这次请求里的 ' + atoms.length + ' 个值' + (salts.length ? '、写入位置和摘要调用附近的 ' + salts.length + ' 个字面量' : '') + '，按 ' + dg.kinds.join('、')
      + '（连同 HMAC、套两层）的常见拼法在本地算了 ' + dg.tried + ' 次，没有一次算出这个值' + (dg.timedOut ? '（组合太多，没试完）' : '') + '——可能是拼法不在试过的这些里，也可能输入里有请求之外的东西（密钥、设备信息、别的接口给的值、随机数），或者算法不是标准的', { hide: true }));
  }
  // 2026-12-07 用户圈出「当密文解：……都解不开」：「这些不需要显示」。和上面的「重算摘要」一样是试过没试出来的，都不显示
  if (cipher) {
    out.push(provEvidence(cipher.used.length ? '当密文解：' + cipher.used.length + ' 个脚本里的 ' + cipher.siteCount + ' 处加密调用附近的 ' + cipher.literals + ' 个字面量' + (cipher.live ? '、加密函数闭包里读到的 ' + cipher.live + ' 个值' : '')
      + '当密钥，按标准的 AES / SM4 / 3DES / DES / RC4 试了 ' + cipher.tried + ' 种组合，都解不开' + (shape.bytes && shape.bytes.length <= 32 ? '（密文只有 ' + shape.bytes.length + ' 个字节：这么多组合里碰巧解出几个可见字符的不算，要填充和明文加起来的证据足够才算）' : '') : '当密文解：脚本里没找到写成 x.encrypt(…) 的加密调用，没有可以试的密钥', { hide: true }));
  }
  // 脚本里的摘要函数用固定输入核对过的结果；常量改过的，换掉常量后在本地算，看与页面的结果是不是相同
  const checked = [...new Set([...modified.map((x) => x.sc), ...prepared.map((x) => x.sc), ...libs])].slice(0, 8);
  // 2026-12-06 用户转来的易盾报告：fp 下面列了 DATracker（统计脚本）里的 sha1、hexMD5「与标准相同」，写这个字段的代码不在那个脚本里，
  // 与这个字段无关。与标准相同的只在写入位置所在的脚本里说；别的脚本只说改过的（与标准不同的）
  const own = new Set(prepared.filter((x) => x.writers.length).map((x) => x.sc));
  // 摘要在单独的库里（sign 写在 app.js、md5 在 md5.min.js）：写入位置所在的脚本里按名字调用了它的，也说（9d 复核）
  const calledByWriter = (name: string): boolean => prepared.some((x) => x.writers.length > 0 && new RegExp('(^|[^\\w$.])' + name.replace(/[$]/g, '\\$') + '\\s*\\(').test(x.code));
  for (const sc of checked) {
    progress('正在核对「' + f.path + '」的加密方式：' + scriptLabel(sc) + ' 里的摘要函数用固定输入核对（只读）…');
    const vectors = await digestVectorsOf(sc);
    if (!alive()) return null;
    for (const cv of vectors) {
      if (cv.result === 'failed' || (cv.result === 'standard' && !own.has(sc) && !calledByWriter(cv.label))) continue;
      const mine = (variantsOf.get(sc) ?? []).filter((k) => k.name === '改过的 ' + cv.algo);
      const hit = cv.result === 'different' && cv.got ? mine.find((k) => variantMatches(k, 'abc', cv.got!)) : undefined;
      const known = (findingsOf.get(sc) ?? []).some((x) => x.algo === cv.algo);
      const say = cv.result === 'standard' ? whyUnsure : (t: string): HTMLElement => provLine('warn', t);
      out.push(say(scriptLabel(sc) + ' 里的 ' + cv.label + ' 在页面里用固定输入 "abc" 核对过：'
        + (cv.result === 'standard' ? '与标准 ' + cv.algo + ' 相同（这个字段是不是它算的，要在写入位置下断点看）'
          : '结果是 ' + (cv.got ?? '') + '，与标准 ' + cv.algo + ' 不同。' + (hit ? '改的地方是：' + hit.changes!.join('；') + '——把标准实现的这几个常量换掉，本地算出的结果与页面的相同，别处没改'
            : mine.length ? '脚本里与标准不同的常量（' + mine.flatMap((k) => k.changes ?? []).slice(0, 4).join('；') + '）换进标准实现后，本地算出的结果与页面的仍然不同：别处也改了，改了哪里不确定'
              : known ? '脚本里认出的 ' + cv.algo + ' 常量都与标准相同，改的不是这些常量（移位、轮函数、填充或输出的写法），改了哪里不确定'
                : '脚本里没认出它的常量表（可能是运行时算出来的），改了哪里不确定'))));
    }
  }
  const h8 = (n: number): string => '0x' + (n >>> 0).toString(16).padStart(8, '0');
  const odd = new Set<string>();
  for (const { sc, f: x } of modified) {
    if (odd.size >= 4) break;
    if (cryptoVectorsFor(sc).some((cv) => cv.algo === x.algo && cv.result !== 'failed')) continue;
    const like = scriptLabel(sc) + ' 里像 ' + x.algo + ' 的';
    // 左移位数记在这个脚本的每一处 MD5 上，只写一次
    if (x.modified.length) odd.add(like + x.part + '有 ' + x.modified.length + ' 个与标准不同：' + x.modified.slice(0, 3).map((m) => h8(m.expected) + ' 写成了 ' + h8(m.found)).join('、'));
    if (x.order) odd.add(like + x.part + '先后与标准不同：' + orderText(x) + (x.loose ? '，可能只是倒着写、倒着存' : ''));
    if (x.shifts) odd.add(like + '左移位数与标准不同：' + x.shifts.join('、'));
  }
  for (const text of odd) out.push(provLine('warn', text + '（没能在页面里用固定输入核对：改的是不是只有这几处不确定）'));
  return out;
}
/** 按本机存的规则写的标准摘要、HMAC：代码里写在哪（摘要调用、送进去的各段、密钥），和重算出来时写的一样。null：用户已经点了别的字段 */
export async function ruleDigestLines(r: NetworkRequestInfo, f: WireField, shown: RuleShown, prepared: Prepared[], alive: () => boolean): Promise<HTMLElement[] | null> {
  const got = await ruleDigestCall(shown.p, r, f, prepared, alive);
  if (!got) return null;
  const rest = [...new Set(got.text)].filter((x) => !got.placed.includes(x));
  if (!rest.length) return got.lines;
  const near = await nearLiterals(prepared, f.value.trim(), alive);
  if (!near) return null;
  return [...got.lines, ...rest.flatMap((x) => { const at = near.saltAt.get(x); return at ? [literalLine('字面量 ' + JSON.stringify(x), at)] : []; })];
}
/** 一个字面量写在哪，能点 */
function literalLine(label: string, at: SaltSpot): HTMLElement {
  const spot = codeSpot(at.sc, at.code, at.at, at.restored);
  return spot.follow(provLink('info', label + ' 写在 ' + spot.text + '（点这里定位）', '在代码里定位这个字面量', spot.jump));
}
type WholeStamp = { ms: number; unit: '毫秒' | '秒级'; base64?: boolean };
/** 整个值就是发请求那一刻的时间戳（13 位毫秒、10 位秒；与发这个请求的时间相差不到 3 秒） */
function wholeStamp(v: string, at: number): WholeStamp | null {
  const t = v.trim();
  const ms = /^1\d{12}$/.test(t) ? Number(t) : /^1\d{9}$/.test(t) ? Number(t) * 1000 : null;
  return ms !== null && at > 0 && Math.abs(at - ms) <= 3000 ? { ms, unit: t.length === 13 ? '毫秒' : '秒级' } : null;
}
/**
 * 值的 Base64 解码结果就是发请求那一刻的时间戳（10 位秒、13 位毫秒；与发这个请求的时间相差不到 3 秒）：
 * 如请求头 t = btoa(new Date().getTime())，不用等 3 个请求样本才确认（只认标准 Base64、解码后全是 ASCII 数字）
 */
export function wholeStampB64(v: string, at: number): WholeStamp | null {
  const t = v.trim();
  if (t.length < 12 || t.length > 32 || t.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return null;
  let s: string;
  try { s = atob(t); } catch { return null; }
  if (!/^(1\d{12}|1\d{9})$/.test(s)) return null;
  const ms = s.length === 13 ? Number(s) : Number(s) * 1000;
  return at > 0 && Math.abs(at - ms) <= 3000 ? { ms, unit: s.length === 13 ? '毫秒' : '秒级', base64: true } : null;
}
/** 时间戳的加密方式（算法）和输入。写它的是 WASM 导出函数、沿直接调用会读当前时间的：写明在 WASM 里怎么读的 */
export function stampVerdictLines(st: WholeStamp, at: number, w: WasmLead | null): HTMLElement[] {
  const unit = st.unit + '时间戳';
  if (w?.link && w.b.clock) {
    return [
      provHead('ok', '加密方式', 'WASM 内部 ' + w.b.clock + '，' + unit + (st.base64 ? '的 Base64' : '')),
      provLine('info', '输入：调用导出函数 ' + w.b.exportName + ' 那一刻的当前时间（经导入 ' + (w.b.clock === 'Date.now()' ? 'Date.now()' : 'new Date()、getTime()') + ' 取的）' + (st.base64 ? '，转成 Base64' : '') + '，没有加密'),
      provEvidence('依据：' + (st.base64 ? 'Base64 解码后是 ' + unit + '，' : '') + '值与发这个请求的时间相差 ' + Math.abs(at - st.ms) + ' 毫秒；' + w.b.exportName + ' 沿直接调用会调用胶水里做 ' + w.b.clock + ' 的导入；' + w.link),
    ];
  }
  if (st.base64) {
    return [
      provHead('ok', '加密方式', '没有加密：' + unit + '的 Base64（就是发这个请求的时间）'),
      provLine('info', '输入：发这个请求时的当前时间，转成 Base64'),
      provEvidence('依据：Base64 解码后是 ' + (st.unit === '毫秒' ? '13' : '10') + ' 位' + unit + '，与发这个请求的时间相差 ' + Math.abs(at - st.ms) + ' 毫秒'),
    ];
  }
  return [provHead('ok', '加密方式', '没有加密：' + unit + '，就是发这个请求的时间'), provLine('info', '输入：发这个请求时的当前时间'),
    provEvidence('依据：值与发这个请求的时间相差 ' + Math.abs(at - st.ms) + ' 毫秒')];
}
/** WASM 写的签名一类的字段：不在 JS 里爆破。tried：拿记录到的模块内存里的串重算过的（没算出来） */
function wasmSignLines(r: NetworkRequestInfo, f: WireField, w: WasmLead, tried: { tokens: number; tried: number } | null): HTMLElement[] {
  const out: HTMLElement[] = [];
  const caller = w.calls[0]?.fn;
  if (w.link) {
    out.push(provHead('warn', '加密方式', '签名在 WASM 内部，无法从 JS 静态还原'));
    out.push(provLine('info', '输入：传给导出函数 ' + w.b.exportName + ' 的参数' + (caller?.label ? '（JS 调用点 ' + caller.label + ' 的 ' + caller.params + ' 个参数）' : '') + '；在 WASM 里怎么拼、用什么算法：不确定'));
  } else {
    out.push(provHead('warn', '加密方式', '不确定', { tip: 'JS 脚本里没有写这个字段的代码；页面里 WASM 模块的导出函数 ' + w.b.exportName + (w.b.container === 'setRequestHeader' ? ' 会直接调用 setRequestHeader' : ' 会构造 ' + w.b.container + ' 返回给 JS') + '，多半是在 WASM 里算的，所以没有在 JS 里重算摘要、试解密' }));
  }
  if (tried) out.push(provEvidence('重算：用 ' + w.b.exportName + ' 返回时模块内存里的 ' + tried.tokens + ' 个串当密钥、盐，按标准摘要和 HMAC 的常见拼法算了 ' + tried.tried + ' 次，没有算出这个值', { hide: true }));
  else if (!w.link) { /* 「开始记录」写在下面的写入位置里 */ }
  else if (callRec.active) out.push(provLine('info', '正在记录加密调用：' + recomputeHint(r, f)));
  else out.push(actionLink('要看 WASM 里用的密钥和拼出来的串：点这里开始记录加密调用，然后' + recomputeHint(r, f) + '（记下 ' + w.b.exportName + ' 返回时模块内存里的串，拿来按 HMAC、标准摘要重算）', '在脚本里认出的加密函数和 WASM 导出函数上记录页面的调用（只读，不改页面）', () => { void startCallRecording(); }));
  return out;
}
/** 摘要算法的十六进制输出有几个字符 */
const DIGEST_HEX_LEN: Record<string, number[]> = { MD5: [32], 'SHA-1': [40], 'RIPEMD-160': [40], 'SHA-224': [56], 'SHA-256': [64], SM3: [64], 'SHA-384': [96], 'SHA-512': [128], 'Keccak / SHA-3': [64, 128] };
/**
 * 2026-12-18 用户（猿人学 match/1：「插件不但要标出 request() 里 obj.m = ... 的拼接位置，还要沿 window.match1 追到 oo0O0 eval 出来的自定义 MD5 hex_md5/core_md5，
 * 把它标成真正的哈希/加密位置」）。这个值里有摘要的十六进制输出（MD5 的 32 个字符……），脚本里有含这种摘要常量的函数：
 * 从那个函数按调用关系往外，找到页面把消息交给摘要库的那一处（core/hash-place.ts），写成「哈希计算位置」：调用的那一行、含常量的函数，都能点。
 * 结果写进全局名字（window.f）、拼这个字段的函数里读了它的，写明是它拼进去的。改过常量的摘要找不到那一处时写「未定位」；标准的找不到不写（CryptoJS 这类库按调用关系找不到）
 */
export async function hashPlaceLines(r: NetworkRequestInfo, f: WireField, found: FoundWriter[], prepared: { sc: Script; restored: boolean; code: string; writers: FieldWriter[] }[], alive: () => boolean): Promise<HTMLElement[] | null> {
  const runs = new Set((f.value.match(/[0-9a-f]{32,}|[0-9A-F]{32,}/g) ?? []).map((x) => x.length));
  if (![...runs].some((n) => Object.values(DIGEST_HEX_LEN).flat().includes(n))) return [];
  // 和加密方式核对时看的同一批：写入位置所在的脚本，原文里有摘要常量的脚本（只差几个字面量的 eval 出来的只看最新的一份）
  // 不在列表里的（最新的在前）排在列表前面：每次请求重新 eval 一份的，列表里可能已经有旧的一份，只差几个字面量的只写最新的那一份
  const pool = [...prepared.map((p) => p.sc), ...(session.rtStatus === 'connected' ? unlistedScripts(true) : []), ...scripts];
  // 只差几个字面量的几份里留脚本编号最大的（最新 eval 的）
  const idOf = (sc: Script): number => Number(plainId(sc.scriptId ?? liveScriptId(sc))) || 0;
  const newest = new Map<string, Script>();
  const lit = (src: string): string => src.replace(/(['"])(?:\\.|(?!\1)[^\\\n])*\1/g, '""').replace(/\d+/g, '0');
  const libs = pool.filter((sc, i) => pool.indexOf(sc) === i && sc.source.length <= 3_000_000 && digestMarks(sc).has)
    .filter((sc, _i, all) => { if (sc.url) return true; const k = lit(sc.source); if (!newest.has(k)) for (const x of all) if (!x.url && lit(x.source) === k && (!newest.has(k) || idOf(x) > idOf(newest.get(k)!))) newest.set(k, x); return newest.get(k) === sc; })
    .sort((a, b) => Number(digestMarks(b).odd) - Number(digestMarks(a).odd)).slice(0, 8);
  const hits: { sc: Script; fd: CryptoFinding; sites: HashCallSite[] }[] = [];
  for (const sc of libs) {
    const cr = await cryptoOf(sc, false, sc.source);
    if (!alive()) return null;
    const fds = (cr?.findings ?? []).filter((x) => x.fn && x.status !== 'partial' && (DIGEST_HEX_LEN[x.algo] ?? []).some((n) => runs.has(n)));
    // 同一个函数既有标准的一组又有改过的一组（match/1 的 core_md5）：按改过的算
    const byFn = new Map<number, CryptoFinding>();
    for (const x of fds) { const had = byFn.get(x.fn!.start); if (!had || (!isAltered(had) && isAltered(x))) byFn.set(x.fn!.start, x); }
    for (const fd of byFn.values()) {
      const sites = await localTry<HashCallSite[]>({ job: 'hash-calls', code: sc.source, offset: fd.fn!.body ?? fd.fn!.start + 1 }, 'field', '哈希计算位置：分析 ' + shortUrl(sc.url) + ' 出错');
      if (!alive()) return null;
      hits.push({ sc, fd, sites: sites ?? [] });
    }
  }
  // 混淆器插的假分支里抄了别处的常量、调用：右栏里已经删掉的不列（2026-12-25 mashangpa 第 10 题，HMAC 的那个函数被说成「含 SHA-256 常量」）。
  // 这个脚本里一处都对不到右栏的（没有还原视图、位置表里没有这类节点）照原来的列
  const inView = <T>(list: T[], at: (x: T) => [Script, number]): T[] => { const got = list.filter((x) => placeInView(...at(x))); return got.length ? list.filter((x) => got.includes(x) || !got.some((y) => at(y)[0] === at(x)[0])) : list; };
  for (const h of hits) h.sites = inView(h.sites, (s) => [h.sc, s.start]);
  const located = inView(hits.filter((h) => h.sites.length), (h) => [h.sc, h.fd.anchor]);
  // 记录加密调用记到了这次请求之前、返回值就是值里这一段摘要的调用（每次重新 eval 的那一份里的也记得到，见 call-recorder.ts 的 evalSites）：连调用栈一起写
  const lens = Object.values(DIGEST_HEX_LEN).flat();
  const rec = cryptoCalls.filter((c) => c.time <= r.time + 300 && typeof c.ret?.s === 'string' && lens.includes(c.ret.s.length) && runs.has(c.ret.s.length) && f.value.includes(c.ret.s))
    .sort((a, b) => Number(a.kind === 'core') - Number(b.kind === 'core') || b.time - a.time)[0];
  const recLines = (): HTMLElement[] => {
    if (!rec) return [];
    const name = rec.frames[0]?.functionName || rec.label.replace(/（.*$/, '');
    const arg = rec.args.find((a) => a.frame === 0 && typeof a.s === 'string')?.s;
    const call = name + '(' + (arg === undefined ? '…' : JSON.stringify(arg.length > 40 ? arg.slice(0, 40) + '…' : arg)) + ')';
    return [provLine('ok', '记录到的调用：' + call + ' 返回的 ' + rec.ret!.s!.length + ' 个字符就是值里的这一段'),
      ...stackFrames(rec.frames, 5).map(({ fr, i, no }) => callFrameRow(fr, i === 0 ? '这里算的摘要' : '再往上 #' + no, i === 0))];
  };
  if (!located.length) return rec ? [provHead('info', '哈希计算位置', ''), ...recLines()] : hits.some((h) => isAltered(h.fd)) ? [provHead('warn', '真正哈希位置未定位', '')] : [];
  // 改过常量的排前面；最多写 2 个摘要函数
  located.sort((a, b) => Number(isAltered(b.fd)) - Number(isAltered(a.fd)));
  const out: HTMLElement[] = [provHead('info', '哈希计算位置', '')];
  const row = (tagText: string, sc: Script, at: number, line: number, where: string, code: string): HTMLElement => {
    const el = document.createElement('div');
    el.className = 'req-writer role-last';
    const tag = document.createElement('span');
    tag.className = 'req-tag';
    tag.textContent = tagText;
    const loc = document.createElement('span');
    loc.className = 'req-loc';
    const col = at - (lineStartsOfScript(sc)[line - 1] ?? 0), v = placeInView(sc, at);
    const spot = v ? codeSpot(sc, v.view, v.at, true) : codeSpot(sc, sc.source, at, false);
    loc.textContent = v ? spot.text + ' · ' + where : scriptLabel(sc) + ' 第 ' + pageLine(sc, line) + ' 行' + (col >= 200 ? '第 ' + (col + 1) + ' 列' : '') + ' · ' + where;
    const c = document.createElement('code');
    c.className = 'req-writer-code';
    c.textContent = v ? v.code : code;
    el.append(tag, loc, c);
    el.title = '在源代码里定位这一行';
    el.addEventListener('click', spot.jump);
    spot.follow(loc);
    tagOrigin(el, sc, at);
    return el;
  };
  for (const h of located.slice(0, 2)) {
    const algo = isAltered(h.fd) ? '改过常量的 ' + h.fd.algo : h.fd.algo;
    for (const s of h.sites) {
      // 结果写进的地方（window.f）在拼这个字段的函数里读到了
      const user = s.target ? found.find((x) => { const p = prepared.find((q) => q.sc === x.sc); return !!p && !!x.w.fn && readsTarget(p.code.slice(x.w.fn.start, x.w.fn.end), s.target!); }) : undefined;
      const v = placeInView(h.sc, s.start);
      const tagText = '这里调用 ' + (v?.name ?? s.callee) + '（' + algo + '）' + (s.target ? '，结果放进 ' + (v?.target ?? s.target) : '') + (user ? '，' + (user.w.fn?.name || '(匿名函数)') + ' 拼「' + f.field + '」时用到它' : '');
      out.push(row(tagText, h.sc, s.start, s.line, s.fn ?? '顶层', s.text));
    }
    const fn = h.fd.fn!, fv = placeInView(h.sc, fn.start);
    const head = h.sc.source.slice(fn.start, Math.min(fn.end, fn.start + 120)).replace(/\s+/g, ' ');
    out.push(row(isAltered(h.fd) ? '改过的常量在这个函数里（' + (h.fd.modified.length ? h.fd.modified.length + ' 个和标准不同' : h.fd.order ? '先后和标准不同' : '左移的位数和标准不同') + '）' : '含 ' + h.fd.algo + ' 常量的函数', h.sc, fn.start, h.sc.source.slice(0, fn.start).split('\n').length, (fn.name && fv?.name) || fn.name || '(匿名函数)', head + (fn.end - fn.start > 120 ? '…' : '')));
  }
  out.push(...recLines());
  return out;
}
