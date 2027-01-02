/**
 * 点一个字段：把来源、加密方式、位置合起来写
 */
import { mapRange } from '../../../core/pos-map.js';
import { requestLabel, matchPauseValues, type WireField } from '../../../core/semantic-names.js';
import { fieldShapes, recordedAt, type FieldWriter, type StackOffset } from '../../../core/field-writers.js';
import { canBeDigest, valueShape } from '../../../core/field-verdict.js';
import { isBinaryString, latin1Bytes, hexDump, binaryFacts } from '../../../core/binary-payload.js';
import { parseSm2Cipher } from '../../../core/sm2.js';
import { decodeOnly } from '../../../core/cipher-search.js';
import { type RelatedResult } from '../../../core/local-analysis.js';
import type { NetworkRequestInfo } from '../../debugger/types.js';
import type { Script, TraceSeed } from './types.js';
import { fmtSeconds, hostOf, shortUrl } from './text.js';
import { rtLog } from './log.js';
import { session } from './session.js';
import { bodyBlock } from './body-block.js';
import { definesGlobal, discoveredScripts, pauseTrail, scripts } from './script-store.js';
import { unlistedScripts } from './decoder-list.js';
import { pauseSnaps } from './semantic-store.js';
import { actionLink, beforeRecLine, provEvidence, provHead, provLine, provLink, whyUnsure } from './detail-lines.js';
import { type LocalOwner, localTry } from './local-worker.js';
import { fieldKey, keepWriters, knownGain, scanField, takeField } from './field-ahead.js';
import { type Prep, foundWriters, relLabel, writerRows } from './writer-rows.js';
import { type Behind, vmBehind } from './vm-behind.js';
import { restoredPosOf } from './selection.js';
import { pairsOf } from './view-spots.js';
import { decodableWithoutPause } from './runtime-script.js';
import { candHitHint, liveScriptId, plainTextOf } from './decrypt-sites.js';
import { VIEW_GAIN_TEXT, viewEvidenceCheck } from './view-workers.js';
import { ensureRestoredView, ensureRestoredViews, prefetchView, viewInFlight } from './restored-view.js';
import { callRec, recGone } from './recording-store.js';
import { localDecrypt } from './decrypt-local.js';
import { waitAnalyzed } from './script-flow.js';
import { type FieldOrigin, PROV_EXTRA_MAX, PROV_SCRIPT_MAX, definesWanted, fieldMention, frameScriptOffset, knownBeside, mayWriteField, wireFieldsOf, writersBy } from './field-origin.js';
import { requests, sameValueText, steadyField, valueChangeLines } from './requests.js';
import { adoptScript, fetchTinyScripts, listFrameScripts } from './page-scripts.js';
import { tryDecryptCands } from './function-export.js';
import { type RecordedVerdict, scriptLabel, vmOfFrame, watchesFor } from './native-calls.js';
import { codePlaceRows } from './code-links.js';
import { hookCookieLines, hookHeaderWriters, hookWriteLines } from './header-writers.js';
import { withParamOrigins } from './value-origin.js';
import { bodyRsaLines, fieldOriginLines } from './field-origin-lines.js';
import { nativeFieldLines } from './native-lines.js';
import { decodeForField, decryptCandsIn, localHitLines } from './decrypt-lines.js';
import { goneLines, startCallRecording } from './call-recording.js';
import { type FoundWriter, type RuleShown, explained, ruleOnlyLines, ruleStepsByCode, xorLeadFor, xorLeadLines } from './field-custom.js';
import { wasmLeadFor, wasmWriterLines } from './field-wasm.js';
import { envelopeLines, recordedVerdictLines, sm2VerdictLines, subtleVerdictLines } from './field-verdict-lines.js';
import { nearOf, warmVerdict } from './verdict-ahead.js';
import { encodedLines, fieldVerdictLines, quickVerdictLines, hashPlaceLines, holdsDigest, noteCipher, noteDigest, ruleDigestLines, secretLike } from './standard-verdict.js';
import { noteLater } from './analysis-store.js';
import { peersOf } from './message-store.js';
import { placeFirst } from './targets.js';
import { reproRow } from './repro-row.js';

// ── WASM 写的字段 ──
// 2026-12-07 gdtv.cn（用户：X-ITOUCHTV-Ca-Timestamp「写入位置：没找到」，要写成「WASM 导出函数 a 返回的 Map 字段」、加密方式写
// 「WASM 内部 new Date().getTime()，毫秒时间戳」，Ca-Signature 不要在 JS 里爆破摘要；「最好是所有类似的网站都能分析出来，比如另一个网站是TimeStamp，也能分析出来」）。
// 请求头是 WASM 导出函数构造好、装在 Map 里返回给 JS 的，字段名在 WASM 里是加密的，JS 脚本里没有，按名字找写入位置找不到。
// 按页面里 WASM 模块的字节和 JS 胶水（core/wasm-code.ts、core/wasm-glue.ts，只读源码，不执行）：
//   - 哪个导出函数沿直接调用会构造 Map / 对象 / Headers 并往里写键值（或直接 setRequestHeader），会不会读当前时间；
//   - 胶水里调用它的地方（JS 调用点）、所在的 webpack 模块；记录过它的调用的，JS 里是谁调的（调用栈）；
//   - 这个字段是不是它写的：字段名写在模块的数据里，或记录加密调用时导出函数返回那一刻模块内存里有这个字段的值（任一次请求的）。
//     两样都没有时只是线索：写入位置写「不确定」，不当结论
export async function showFieldProvenance(r: NetworkRequestInfo, f: WireField, out: HTMLElement): Promise<void> {
  let again: Promise<void> | null = null;
  await provenance(r, f, out, null, (origin) => { again = provenance(r, f, out, origin, () => { /* 来源已经有了，不会再晚到 */ }); });
  if (again) await again;
  await byBytecode(r, f, out);
}
type FrameAt = Parameters<typeof vmOfFrame>[0];
/** 刚写完的这一个还定不下来：第几次、查到的来源、可能经过解释器的调用栈、写它的地方、这一遍看过的翻出来的代码（里面有几处写它） */
let undecided: { seq: number; origin: FieldOrigin; frames: FrameAt[]; found: FoundWriter[]; vms: { sc: Script; writers: number }[] } | null = null;
/** 值是哪个有解释器的脚本给的（接口、字段 → 脚本）：找到过的，下次一开始就一起看 */
const behind = new Map<string, Behind[]>();
const behindKey = (r: NetworkRequestInfo, f: WireField): string => hostOf(r.url) + ' ' + requestLabel({ method: r.method, url: r.url }) + ' ' + f.where + ' ' + f.path;
/** 调用栈经过哪几个脚本里的 JSVMP 解释器（各取离发请求最近的一帧）。only：只看这些脚本 */
async function vmOnStack(frames: FrameAt[], alive: () => boolean, only: (sc: Script) => boolean = () => true): Promise<{ sc: Script; frame: number }[]> {
  const hit = new Map<Script, number>(), seen = new Set<Script>();
  for (const [i, fr] of frames.slice(0, 24).entries()) {
    const sc = frameScriptOffset(fr)?.sc;
    // 只看源码已经在手里的：向页面要的话，页面正忙就一直等下去
    if (!sc || hit.has(sc) || !only(sc) || !discoveredScripts.get(fr.scriptId)?.source) continue;
    // 一份脚本分析一次要一两秒：调用栈上最多看 4 份
    if (!seen.has(sc) && seen.size >= 4) continue;
    seen.add(sc);
    const spot = await vmOfFrame(fr, alive);
    if (!alive()) return [];
    if (spot) hit.set(sc, i);
  }
  return [...hit].map(([sc, frame]) => ({ sc, frame }));
}
/**
 * 2027-01-01 JSVMP 升级第 5 步：加密方式定不下来，这次请求的调用栈经过 JSVMP 解释器，或者值是有解释器的脚本里的函数给的（vm-behind.ts）：
 * 把字节码翻成代码，当成又一个脚本再核对一遍。
 * 原来的核对先照常做完、写出来，没有解释器的网站什么也不多做；翻过的（右栏打开过、上次点字段翻的），第一遍就一起看了
 */
async function byBytecode(r: NetworkRequestInfo, f: WireField, out: HTMLElement): Promise<void> {
  const seq = session.provSeq, live = (): boolean => seq === session.provSeq, open = undecided, pane = session.bytecode;
  if (!pane || open?.seq !== seq || !secretLike(f.value)) return;
  const line = provLine('info', '');
  let list: Behind[] = (await vmOnStack(open.frames, live, (sc) => !pane.translated(sc))).map(({ sc }) => ({ sc, why: '这次请求的调用栈经过 ' + scriptLabel(sc) + ' 里的 JSVMP 解释器' }));
  if (!live()) return;
  if (!list.length && !open.vms.length) {
    line.textContent = '正在看「' + f.path + '」的值是哪个脚本给的…';
    out.append(line);
    list = await vmBehind(f, open.found, live);
    if (!live()) return;
    line.remove();
    if (list.length) behind.set(behindKey(r, f), list);
  }
  if (!list.length) return;
  out.append(line);
  let got = false;
  for (const { sc, why } of list.slice(0, 2)) {
    const res = await pane.translate(sc, (text) => { if (live()) line.textContent = why + '，' + text + '，翻好了再核对一遍'; });
    if (!live()) return;
    if ('sc' in res) got = true;
    else line.before(provLink('info', why + '，字节码没有翻出来：' + res.why, '点一下打开右栏的「字节码还原」', () => pane.reveal(sc)));
  }
  line.remove();
  if (!got) return;
  await provenance(r, f, out, open.origin, () => { /* 来源已经有了 */ });
  // 翻出来的代码里也没有写它的地方：照实说，给个入口自己看
  const end = undecided;
  if (end && end.seq === session.provSeq && end.vms.length && end.vms.every((x) => !x.writers)) out.append(provLink('info', list[0].why + '；翻出来的代码里没有找到写「' + f.path + '」的地方，名字可能是运行时拼出来的', '点一下打开右栏的「字节码还原」', () => pane.reveal(list[0].sc)));
}
/**
 * 值的来源要向页面取的（HTML、更早的返回内容）等这么久，还没有就先往下做。页面自己的代码占着主线程时一样也取不回来
 * （2026-12-30 网易云：每次打开，网站自己的脚本占住 6 秒多），原来写入位置也跟着等
 */
const ORIGIN_WAIT_MS = 700;
/** 点开字段先按原文试一遍算不算得出来，最多等这么久，再去生成还原视图、找写入位置 */
const QUICK_FIRST_MS = 2000;
/** 写入位置列出来以后，那一遍还没做完的再等这么久 */
const QUICK_LAST_MS = 3500;
/** known：来源已经查到了；late：先往下做了，后来才查到来源（用它从头写一遍，和一开始就等到时一样） */
async function provenance(r: NetworkRequestInfo, f: WireField, out: HTMLElement, known: FieldOrigin | null, late: (origin: FieldOrigin) => void): Promise<void> {
  const seq = ++session.provSeq;
  session.actedAt = Date.now();
  takeField(r, f);
  out.replaceChildren(provLine('info', '正在找写「' + f.path + '」的位置…'));
  // 开始记录时据此盯浏览器自带的函数（这个请求里像加密的请求头、Cookie 和发请求的 open、fetch）
  if (f.where === 'query' || f.where === 'header' || f.where === 'cookie') session.watchFor = { field: f.field, watches: watchesFor(r) };
  const lines: HTMLElement[] = [];
  // ① 同一接口记录到的值
  // 2026-12-05 用户：「这里写的不好，地址就不用写了，把加密的结果显示出来；加密方式我不要推测的……我要确定的，不确定的就写着不确定，
  // 包括是魔改的算法也要确定是哪里魔改了」。开头不写接口地址，直接显示这个字段的值；加密方式在下面核对之后填进来（fieldVerdictLines）
  const label = requestLabel({ method: r.method, url: r.url });
  // 接口的名字里没有主机：两个网站（主页面和跨站 iframe）的 /api/sign 不是同一个接口
  const vals = peersOf(r).filter((x) => hostOf(x.url) === hostOf(r.url) && requestLabel({ method: x.method, url: x.url }) === label).flatMap((x) => wireFieldsOf(x).filter((g) => g.where === f.where && g.path === f.path).map((g) => g.value));
  const shapes = fieldShapes(vals);
  // 带时间戳的：与发这个请求的时间比一比（时间戳是发请求时取的，就是每次都变的那一段）
  const vs = valueShape(f.value, r.time);
  const lag = vs.stamp ? Math.round((r.time - vs.stamp.ms) / 1000) : null;
  lines.push(provHead('info', '值', vs.text + (lag === null ? '' : Math.abs(lag) <= 2 ? '，就是发这个请求的时间' : lag > 0 ? '，比发这个请求早 ' + fmtSeconds(lag) : '，比发这个请求晚 ' + fmtSeconds(-lag))));
  const valueBox = bodyBlock(f.value, { encoded: true });
  lines.push(valueBox);
  // 2026-12-07 用户（请求页四站实测）：值是「前缀 + Base64 包着的 JSON」的，把这一层拆开
  lines.push(...envelopeLines(f.value, r.time));
  const distinct = [...new Set(vals)];
  // 2026-12-06 华能电商（瑞数）：怎么变（每个请求都换 / 一次页面加载里不变、刷新后换）、各个值共有的那一段
  const same = sameValueText(r, f), change = valueChangeLines(r, f, same);
  lines.push(...change);
  if (same && !change.length) lines.push(provLine('info', same));
  // 上面已经写了怎么变：同一接口的值只有一种形状时不再列（有几种长度时下面要提醒可能有几条写入路径，照旧列出来）
  if (vals.length > 1 && (!change.length || (distinct.length > 1 && shapes.length > 1))) {
    lines.push(provLine('info', distinct.length === 1 ? '同一接口的 ' + vals.length + ' 次请求里这个值都相同' : '同一接口的 ' + vals.length + ' 次请求里有 ' + distinct.length + ' 个不同的值（' + shapes.map((s) => s.shape + ' ×' + s.count).join('；') + '），另外的：'));
    for (const v of distinct.filter((v) => v !== f.value).slice(0, 3)) lines.push(bodyBlock(v, { encoded: true }));
  }
  let verdictAt = lines.length;
  // 值先显示出来；不用找写入位置就能确定的来源（写死在脚本或页面 HTML 里、更早的返回内容给的）马上查，确定了就写在值的下面
  out.replaceChildren(...lines, provLine('info', '正在核对「' + f.path + '」的加密方式…'));
  let ahead = false, asking = '';
  const checking = known ? Promise.resolve(known) : fieldOriginLines(r, f, () => seq === session.provSeq, (text) => { asking = text; if (seq === session.provSeq && !ahead) out.replaceChildren(...lines, provLine('info', text)); });
  const first = await Promise.race([checking, new Promise<undefined>((done) => { setTimeout(() => done(undefined), ORIGIN_WAIT_MS); })]);
  if (seq !== session.provSeq || first === null) return;
  let origin: FieldOrigin = first ?? { lines: [], settled: false, looked: 0, pageDocs: 0, otherScripts: 0 };
  if (!first) {
    ahead = true;
    void checking.then((o) => { if (o?.settled && seq === session.provSeq) late(o); });
  }
  if (origin.settled) lines.push(...origin.lines);
  if (origin.final) { out.replaceChildren(...lines); return; }
  /** 本机存的规则定下的加密方式那几行（这一页的请求按规则算出的值和线上的逐字相同）；没有用规则时 null */
  let byRule: HTMLElement[] | null = null;
  let ruleShown: RuleShown | undefined;
  // 2026-12-07 七麦 analysis：「分段明文 → 循环密钥异或 → Base64」这一类认出来了：算法、明文各段、写入位置、输入都写出来，
  // 不再试标准的摘要、密文（用户：「检测到 @# 结构后直接走自定义编码规则……不要 27055 种组合乱撞」）
  if (!origin.settled) {
    const xl = await xorLeadFor(r, f);
    if (seq !== session.provSeq) return;
    if (xl) {
      // 2026-12-10 第 4 步：记录加密调用时从拼这个值的函数开始（它执行期间记页面调用的浏览器自带函数）
      if (xl.w && xl.sc) session.traceSeedsFor = { field: f.field, header: f.where === 'header', seeds: [{ sc: xl.sc, start: xl.w.at, end: xl.w.at + 1 }], scan: [xl.sc], value: f.value };
      const xv = xorLeadLines(r, f, xl);
      const writeAt = lines.length + xv.writeAt;
      lines.push(...xv.lines); out.replaceChildren(...lines);
      // 2026-12-16：记录到算出这个值的那次调用的，加密位置（连同它的调用栈）照样列在写入位置前面。2026-12-15 用户说过按规则定下来的那种
      // 「怎么没有加密位置了？改进」，这里原来也是认出来就只写写入位置
      const rec = await recordedVerdictLines(r, f, () => seq === session.provSeq, () => { /* 上面已经写出来了，不写进度 */ });
      if (seq !== session.provSeq || rec?.placeAt === undefined) return;
      // 明文是它的哪个参数、密钥从哪来，上面的框里已经写了：传给它的值不再列一遍（那里按请求里的值对，还会说时间、分隔符「对不上」），只要标题和调用栈
      const brief = xl.seen?.sample === 0 && rec.rowsAt !== undefined;
      const place = brief ? [...rec.lines.slice(rec.placeAt, Math.min(rec.placeAt + 2, rec.rowsAt!)), ...rec.lines.slice(rec.rowsAt)] : rec.lines.slice(rec.placeAt);
      lines.splice(writeAt, 0, ...place); out.replaceChildren(...lines); return;
    }
    // 2026-12-10 第 3 步：这一页合成不出、本机有规则：用规则；对不上的照实写一行，接着走原来的分析。
    // 2026-12-15 用户（截图：按本机存的规则算出了加密方式，下面什么位置都没有）：「怎么没有加密位置了？改进」——原来用规则定下来就到此为止。
    // 现在当作定下来的加密方式（写在加密位置前面），下面照常写记录到的加密位置、找写入位置，和按这一页的请求算出来时一样
    const ro = await ruleOnlyLines(r, f, () => seq === session.provSeq);
    if (seq !== session.provSeq) return;
    if (ro?.ok) { byRule = ro.lines; ruleShown = ro.shown; lines.push(...ro.lines); out.replaceChildren(...lines); }
    else if (ro) lines.push(...ro.lines);
  }
  // 记录到的加密调用里有算出这个值的：马上写出来（加密位置、能重算的连算法一起），不用等找写入位置
  let recorded: RecordedVerdict | null = null;
  let sm2Settled = false;
  if (!origin.settled) {
    recorded = await recordedVerdictLines(r, f, () => seq === session.provSeq, (text) => { if (seq === session.provSeq) out.replaceChildren(...lines, provLine('info', text)); });
    if (seq !== session.provSeq || !recorded) return;
    // 加密方式已经按规则定了（上面那几行）：记录里只要加密位置这一段（placeAt 起），记录自己核对出的加密方式不再写一遍；当作定了，后面不再核对
    if (byRule) recorded = { ...recorded, settled: true, lines: recorded.placeAt !== undefined ? recorded.lines.slice(recorded.placeAt) : [], ...(recorded.placeAt !== undefined ? { placeAt: 0 } : {}) };
    // 2026-12-05 SM2（知网登录的 pwd）：记录里没核对出来的，只看值也认得出（C1 在 SM2 曲线上）：结论写在记录到的那几行（加密位置）前面，不用等找写入位置
    const sm2c = recorded.settled ? null : parseSm2Cipher(isBinaryString(f.value) ? '' : f.value);
    if (sm2c) {
      const during = callRec.startedAt > 0 && r.time >= callRec.startedAt && (callRec.active || !callRec.stoppedAt || r.time <= callRec.stoppedAt);
      const l = await sm2VerdictLines(sm2c, null, recorded.note, during, () => seq === session.provSeq, (text) => { if (seq === session.provSeq) out.replaceChildren(...lines, provLine('info', text)); });
      if (seq !== session.provSeq || !l) return;
      lines.push(...l);
      sm2Settled = true;
    }
    const recAt = lines.length;
    lines.push(...recorded.lines);
    // 2026-12-08 用户（截图：加密位置和它的调用栈排在前面，「加密方式：UUID（第 4 版，随机生成）」排在后面）：「加密方式要写在加密位置的前面」。
    // 记录到的这几行没定下加密方式时，后面核对出来的加密方式（定了的、不确定的）插在加密位置这一段前面
    verdictAt = recorded.placeAt !== undefined ? recAt + recorded.placeAt : lines.length;
  }
  // 2026-12-14 S5：加密交给了浏览器自带的 crypto.subtle：记录到的调用在本地按 WebCrypto 重算，算出来的字节在这个值里才算定了。
  // 前面已经定了加密位置的（按写法挑出的函数拼成了这个值），加密方式插在加密位置前面；没定的，连加密位置一起写
  if (!origin.settled && recorded && !recorded.settled && !sm2Settled) {
    const sl = await subtleVerdictLines(r, f, recorded, () => seq === session.provSeq);
    if (seq !== session.provSeq || !sl) return;
    if (sl.length) {
      if (recorded.located) { lines.splice(verdictAt, 0, ...sl); verdictAt += sl.length; } else lines.push(...sl);
      recorded.settled = true;
      recorded.located = true;
    }
  }
  const settledEarly = origin.settled || !!recorded?.settled || sm2Settled;
  const headEnd = lines.length;
  out.replaceChildren(...lines, provLine('info', '正在找写「' + f.path + '」的位置…'));
  // 2026-12-04 路线第 6 项：虚拟机记录里有这个值（例如签名在 btoa 的结果里）：点一下去「虚拟机」页，从那一条往回追
  const vmHits = f.value.length >= 4 ? session.vmPanel?.countMatches(f.value) ?? 0 : 0;
  if (vmHits > 0) {
    const l = provLine('ok', '虚拟机记录里有 ' + vmHits + ' 条含这个值：点这里查看、往回追');
    l.style.cursor = 'pointer';
    l.addEventListener('click', () => session.vmPanel?.search(f.value));
    lines.push(l);
  }
  // SM2 的密文：长度跟着明文变，DER 写法里 x、y 最高位是 1 时前面还要补一个 0——长度不同是这个缘故，不是有几条写入路径
  let lenWarn: HTMLElement | null = null;
  // 2026-12-15：按规则定下加密方式、规则把这些值都逐字算出来了的：长度不同是输入长短不同，不写这句（同最后按搜到的管线去掉它）
  const ruleEx = byRule?.map((h) => explained.get(h)).find((x) => !!x);
  if (new Set(shapes.map((s) => s.shape.split(' · ')[0])).size > 1 && !(ruleEx && vals.every((x) => ruleEx.has(x.trim()))) && ![...new Set(vals)].slice(0, 20).every((x) => !isBinaryString(x) && !!parseSm2Cipher(x.trim()))) {
    lenWarn = provLine('warn', '同一字段有不止一种长度：可能有不止一条写入路径（例如签名后又被包装函数改写、重试时换了值）。每一种都要对到实际发出的请求，再决定用哪一种');
    lines.push(lenWarn);
  }
  // ② 断点时变量的值
  for (const snap of pauseSnaps) {
    const sc = scripts.find((x) => x.url === snap.url);
    for (const e of matchPauseValues(snap.id, snap.values, label, [f])) {
      const ln = sc && e.declStart >= 0 ? sc.source.slice(0, e.declStart).split('\n').length : 0;
      const how = e.match === 'exact' ? '与它相同' : e.match === 'value-in-field' ? '是它的一部分' : '包含它';
      lines.push(provLine('ok', '断点时变量 ' + e.original + '（' + shortUrl(snap.url) + (ln ? ' 第 ' + ln + ' 行声明' : '') + '）的值' + how));
    }
  }
  // 记录时停在浏览器自带的函数上记到的：参数、请求头、Cookie 是谁加的（源码里找不到写入位置的那种），Cookie 是不是服务器发的
  const nat = f.where === 'query' || f.where === 'header' || f.where === 'cookie' ? await nativeFieldLines(r, f, () => seq === session.provSeq) : null;
  if (seq !== session.provSeq) return;
  if (nat?.lines.length) { lines.push(...nat.lines); out.replaceChildren(...lines, provLine('info', '正在找写「' + f.path + '」的位置…')); }
  // ③ 写入位置：这次请求调用栈上的脚本
  // 2026-12-15（6d，猿人学 match/1）：调用栈上不在「文件」列表里的脚本——页面 HTML 里的内联脚本、eval 出来的——先加进列表（下面只在列表里的脚本里找）
  if (session.rtStatus === 'connected') {
    await listFrameScripts([...r.frames, ...(recorded?.frames ?? []), ...pauseTrail.filter((p) => p.time <= r.time).flatMap((p) => p.frames)], () => seq === session.provSeq);
    if (seq !== session.provSeq) return;
  }
  const byScript = new Map<Script, { scriptId: string; stack: StackOffset[] }>();
  r.frames.forEach((fr, i) => {
    const at = frameScriptOffset(fr);
    if (!at) return;
    const e = byScript.get(at.sc) ?? { scriptId: fr.scriptId, stack: [] };
    e.stack.push({ frame: i, offset: at.offset });
    byScript.set(at.sc, e);
  });
  // 2026-12-06 Fable 复核（nhsa 的 x-tif-signature、encData）：请求拦截器里写的字段，发请求时调用栈上没有它（拦截器早就返回了），
  // 但上面记录到的、算出这个值的那次加密调用的调用栈经过它：这几帧在各脚本里的位置（原文偏移）
  const recAt = new Map<Script, number[]>();
  for (const fr of recorded?.frames ?? []) {
    const at = frameScriptOffset(fr);
    if (!at) continue;
    const list = recAt.get(at.sc) ?? [];
    list.push(at.offset);
    recAt.set(at.sc, list);
  }
  // 发这次请求之前的暂停：调用栈上各帧在各脚本里的位置（原文偏移）
  const pausedAt = new Map<Script, number[]>();
  for (const p of pauseTrail) {
    if (p.time > r.time) continue;
    for (const fr of p.frames) {
      const at = frameScriptOffset(fr);
      if (!at) continue;
      const list = pausedAt.get(at.sc) ?? [];
      list.push(at.offset);
      pausedAt.set(at.sc, list);
    }
  }
  const prepared: Prep[] = [];
  /** 还原视图还没好，先按原文列出的写入位置（draft） */
  let early: HTMLElement[] = [], said = '';
  /** 一点开就先试出来的加密方式（quickVerdictLines）和它的「复现代码」：还在找写入位置时先显示着，核对完换成正式的 */
  let quick: HTMLElement[] = [], quickRow: HTMLElement[] = [];
  const progress = (text: string): void => { said = text; out.replaceChildren(...lines.slice(0, headEnd), ...quick, ...early, provLine('info', text), ...quickRow); };
  // 2026-12-06 chng（瑞数）的 kbfJdf1e：第一次点等了 61 秒，41.7 秒在等 2.4 MB 的 chunk-vendors 的还原视图、8.6 秒在等 eval 生成的脚本的，
  // 这两个脚本里没有这个名字，还原视图也变不出来。还没有还原视图的脚本先看要不要等：有运行时证据的（解码值、断点读到的值）等；
  // 没有的在原文上看一遍（Worker 里，core/view-gain.ts）——还原视图的静态变换能让这个字段多出写入位置、或脚本做过控制流平坦化的才等，
  // 其余的直接在原文里找。原因写在进度那一行里
  let evidence = viewEvidenceCheck();
  const needs = new Map<Script, string>();
  /** 还没有还原视图的脚本要等还原视图的原因；空字符串：不用等，在原文里找。null：用户已经点了别的字段 */
  const viewNeed = async (sc: Script): Promise<string | null> => {
    const known = needs.get(sc);
    if (known !== undefined) return known;
    let why = evidence(sc);
    if (!why) {
      let gain = knownGain(sc, f);
      if (gain === undefined) {
        progress('正在 ' + scriptLabel(sc) + ' 里找写「' + f.path + '」的位置…');
        gain = await scanField(sc, f);
        if (seq !== session.provSeq) return null;
      }
      // 在原文上没看成（解析不了、超时）：照旧等还原视图
      why = gain === undefined ? '混淆的字段名要先解码' : gain ? VIEW_GAIN_TEXT[gain] : '';
      if (gain) rtLog('info', '字段溯源：' + scriptLabel(sc) + ' 要等还原视图（' + VIEW_GAIN_TEXT[gain] + '）');
    }
    needs.set(sc, why);
    return why;
  };
  /** 这几个脚本里要等还原视图的同时开始生成（各在自己的 Worker 里），下面按原来的顺序一个个取用。false：用户已经点了别的字段 */
  const startViews = async (list: Script[]): Promise<boolean> => {
    const todo = list.filter((sc) => typeof sc.recovered !== 'string');
    ensureRestoredViews(todo.filter((sc) => !!evidence(sc)));
    for (const sc of todo) {
      const why = await viewNeed(sc);
      if (why === null) return false;
      if (why) ensureRestoredViews([sc]);
    }
    return true;
  };
  /**
   * 2026-12-06 nhsa：原文里找不到写这个字段的代码、脚本里有认出的解码函数（字段名可能是编码的）：先不下断点解码它，
   * 有了解码值，还原视图里就有这个名字（evidence 变为真，照旧等还原视图）。一个 3–4 MB 的脚本要一分钟左右，所以按调用栈的顺序一个个来，
   * 前面的脚本里已经找到写入位置就不再解码后面的。false：用户已经点了别的字段
   */
  const decodeIfHidden = async (sc: Script): Promise<boolean> => {
    if (prepared.some((p) => p.writers.some((w) => !w.undecoded))) return true;
    let gate = decodableWithoutPause(sc);
    if (!gate) return true;
    const header = f.where === 'header';
    if (header ? sc.source.toLowerCase().includes(f.field.toLowerCase()) : sc.source.includes(f.field)) {
      progress('正在 ' + scriptLabel(sc) + ' 里找写「' + f.path + '」的位置…');
      const raw = await writersIn(sc, false, sc.source);
      if (seq !== session.provSeq) return false;
      if (!raw) return true;
      // 请求头的写入要确认写进了请求头（x.headers[…]、headers:{…}、setRequestHeader…）才算已找到：
      // 同名的 this["m"] 误报、obj[Gas]["m"]（Gas 是页面全局变量，静态还认不出是 headers，toHeader 为 false）都不算，继续不下断点解码去读页面全局变量
      // 拼接用的代理函数还没解码、按写法认的：接着解码，解码后的代码看得清楚，也才对得到调用栈
      const confirmed = header ? raw.some((w) => w.toHeader) : raw.some((w) => !w.undecoded);
      if (confirmed) return true;
    }
    // 静态分析还没做完：等它（看它有没有解码函数）
    if ('analyzing' in gate) {
      progress('正在等 ' + scriptLabel(sc) + ' 的静态分析做完（原文里找不到写「' + f.field + '」的代码，要看它有没有解码函数）…');
      if (!(await waitAnalyzed(gate.analyzing, () => seq === session.provSeq))) return false;
      gate = decodableWithoutPause(sc);
      if (!gate || 'analyzing' in gate) return true;
    }
    progress('正在解码 ' + scriptLabel(sc) + ' 里的字符串（原文里找不到写「' + f.field + '」的代码，名字可能是编码的；大的脚本要一分钟左右）…');
    const got = await decodeForField(sc, gate.runtimeId);
    if (seq !== session.provSeq) return false;
    if (got) { needs.delete(sc); evidence = viewEvidenceCheck(); }
    return true;
  };
  /** 准备一个脚本（要的话等还原视图、写入位置；解析和查找在 Worker 里做）。false：用户已经点了别的字段，这一次作废 */
  const prepare = async (sc: Script, scriptId: string, rawStack: StackOffset[], offStack: boolean): Promise<boolean> => {
    if (!(await decodeIfHidden(sc))) return false;
    if (typeof sc.recovered !== 'string') {
      const why = await viewNeed(sc);
      if (why === null) return false;
      if (why) {
        const others = [...viewInFlight.keys()].filter((x) => x !== sc).length;
        progress('正在生成 ' + scriptLabel(sc) + ' 的还原视图（' + why + (others ? '；另外 ' + others + ' 个脚本的也在生成或者排着' : '') + '）…');
        try { await ensureRestoredView(sc); } catch (err: any) { rtLog('warn', '字段溯源：生成还原视图失败：' + String(err?.message ?? err)); }
        if (seq !== session.provSeq) return false;
      }
    }
    progress('正在 ' + scriptLabel(sc) + ' 里找写「' + f.path + '」的位置…');
    const p = await look(sc, scriptId, rawStack, offStack);
    if (seq !== session.provSeq) return false;
    if (p) prepared.push(p);
    return true;
  };
  /** 这份代码里写这个字段的地方（找过的直接给）；解析不了的 null */
  async function writersIn(sc: Script, restored: boolean, code: string, owner: LocalOwner = 'field'): Promise<FieldWriter[] | null> {
    const wk = fieldKey(sc, restored, code, f), had = writersBy.get(wk);
    if (had) return had;
    const got = await localTry<FieldWriter[]>({ job: 'field-writers', code, field: f.field, header: f.where === 'header', cookie: f.where === 'cookie' }, owner, '字段溯源：分析 ' + scriptLabel(sc) + ' 出错');
    if (got) keepWriters(wk, got);
    return got;
  }
  /** 看一个脚本：有还原视图的看还原后的代码，没有的看原文。解析不了的不看，给 null */
  async function look(sc: Script, scriptId: string, rawStack: StackOffset[], offStack: boolean, owner: LocalOwner = 'field'): Promise<Prep | null> {
    const pm = restoredPosOf.get(sc);
    const restored = typeof sc.recovered === 'string' && !!pm;
    const code = restored ? (sc.recovered as string) : sc.source;
    const writers = await writersIn(sc, restored, code, owner);
    if (!writers) return null;
    const toView = (o: number): number => (restored ? (mapRange(pm!, 'input-to-gen', o, o + 1, code)?.start ?? -1) : o);
    const all = (list: number[] | undefined): number[] => (list ?? []).map(toView).filter((o) => o >= 0);
    return { sc, scriptId, restored, code, stack: rawStack.map((s) => ({ frame: s.frame, offset: toView(s.offset) })).filter((s) => s.offset >= 0), paused: all(pausedAt.get(sc)), rec: all(recAt.get(sc)), writers, offStack };
  }
  const firstScripts = [...byScript].slice(0, PROV_SCRIPT_MAX);
  let concluded = false, enough = false;
  /** 先试的那一遍试出来的 */
  let tried: HTMLElement[] = [];
  const trying = settledEarly || !canBeDigest(valueShape(f.value)) ? null : (async () => {
    // 先看最像的：写了这个字段、里面有摘要字样的，大的脚本靠后（读一遍要几秒）。第一个写了这个字段的单独试，没试出来再看后面的。
    // 2027-01-02 爱奇艺的 sign：写字段的脚本只是调用，算签名的函数在另一个打包文件里，不在调用栈上；原来每加一个脚本就全部重算一遍，轮不到它
    const on = firstScripts.map(([sc]) => sc), header = f.where === 'header';
    const rank = (sc: Script): number => (mayWriteField(sc, f.field, header) ? 2 : 0) + (/md5|sha-?(1|256|512)|hmac|sm3|createHash|digest/i.test(sc.source) ? 3 : 0) + (on.includes(sc) ? 2 : 0) - (sc.source.length > 1_000_000 ? 2 : 0);
    const todo = placeFirst(scripts.filter((sc) => sc.source.length <= 3_000_000 && fieldMention(sc, f.field, header) !== null), r).map((sc, i) => ({ sc, i, k: rank(sc) })).sort((x, y) => y.k - x.k || x.i - y.i).slice(0, 7).map((x) => x.sc), list: Prep[] = [], going = (): boolean => seq === session.provSeq && !enough;
    const ready: Prep[] = [];
    let got = null as HTMLElement[] | null;
    // 没有一个脚本里看得到这个名字（混淆过，要先解码十几秒）：签名要的值可能都在请求里，用不着代码（国家医保局的 x-tif-signature = SHA-256(时间戳 + nonce + 时间戳)）
    if (!todo.length) got = await quickVerdictLines(r, f, [], going);
    let n = 0, one: Prep | null = null, allRead = false, wake = (): void => undefined, failed = (): void => undefined;
    while (n < todo.length && !one && going()) { const p = await look(todo[n++], '', [], true, 'ahead'); if (!p) continue; list.push(p); if (p.writers.length) one = p; else ready.push(p); }
    // 它多半一下子就试出来：没试出来，或者过了 450 毫秒还没结果，才去读后面的（同时读会拖慢它）
    const slow = one ? new Promise<void>((done) => { failed = done; setTimeout(done, 450); }) : null;
    void (async () => { await slow; for (const sc of todo.slice(n)) { if (!going() || got?.length) break; const p = await look(sc, '', [], true, 'field'); if (!p || !going()) continue; await nearOf(p, false, 'field'); list.push(p); ready.push(p); wake(); } })().catch(() => undefined).then(() => { allRead = true; wake(); });
    if (one && going()) got = await quickVerdictLines(r, f, [one], going);
    failed();
    // 读好一批试一批；都读完了还没有，全部合在一起再试一次（拼法在一个脚本里、盐在另一个里的）
    while (!got?.length && going()) {
      if (!ready.length && !allRead) { await new Promise<void>((done) => { wake = done; }); continue; }
      const last = allRead, batch = last ? list : ready.splice(0);
      if (batch.length > (last && one ? 1 : 0)) got = await quickVerdictLines(r, f, batch, going);
      if (last) break;
    }
    if (!got?.length || seq !== session.provSeq) return;
    tried = got;
    // 写入位置已经列出来了的：放进正在核对的那一行（见下面）
    if (concluded) return;
    quick = got; quickRow = reproRow(r, f);
    progress(said || '正在找写「' + f.path + '」的位置…');
  })();
  // 还原视图一开始生成就占着内存额度（worker-budget.ts），这一遍要排到它后面，十几秒才轮到：先给它两秒
  if (trying) await Promise.race([trying.catch((e) => rtLog('warn', '字段溯源：先试一遍时出错：' + String(e?.message ?? e))), new Promise<void>((done) => { setTimeout(done, QUICK_FIRST_MS); })]);
  if (seq !== session.provSeq) return;
  // 要等还原视图的几个脚本同时生成（各在自己的 Worker 里），下面按原来的顺序一个个取用：结果与一个个生成时相同，只是不用一个等一个
  if (!(await startViews(firstScripts.map(([sc]) => sc)))) return;
  /**
   * 不在看过的脚本里、原文（或已有的还原后代码）里像是写了这个字段的脚本。
   * 2026-12-15：还不在列表里的内联脚本、eval 出来的脚本也算（选中了才加进列表）
   */
  const candidateMentions = (): { sc: Script; escaped: boolean }[] => placeFirst([...scripts, ...(session.rtStatus === 'connected' ? unlistedScripts() : [])], r)
    .filter((sc) => !prepared.some((p) => p.sc === sc)).map((sc) => ({ sc, m: fieldMention(sc, f.field, f.where === 'header') }))
    .filter((x) => x.m !== null).map((x) => ({ sc: x.sc, escaped: x.m === 'escaped' }));
  const waitingViews = (): boolean => seq === session.provSeq && firstScripts.some(([sc]) => typeof sc.recovered !== 'string' && viewInFlight.has(sc));
  const relateOf = (list: Prep[]): Promise<RelatedResult | null> => localTry<RelatedResult>({ job: 'relate-writers', scripts: list.map((p) => ({ label: relLabel(p), url: p.sc.url, code: p.code, stack: p.stack })),
    field: f.field, header: f.where === 'header', cookie: f.where === 'cookie' }, 'field', '字段溯源：按调用栈给写入位置分类时出错');
  const live = (): boolean => seq === session.provSeq;
  /** 确认了的写入（在调用栈上的、发请求前调用过的，或记录到的那次加密调用经过的）：有的话不用再看不在调用栈上的脚本 */
  const sureIn = (list: Prep[], got: RelatedResult): boolean => got.related.some((ws, i) => ws.some((w) => w.role === 'last' || w.role === 'on-stack' || w.role === 'called-before'
    || (!!list[i] && recordedAt(w, list[i].writers, list[i].rec) === 'line')));
  // 2026-12-29 用户：「解决插件卡顿问题，保证用户体验流畅」：等还原视图要好几秒，先把和这次请求的调用栈对得上的写入位置列出来，写明还没核对完。
  // 名字混淆掉了的，原文里一处也没有，照旧只写在等什么
  const showEarly = (list: Prep[], got: RelatedResult, hint: string): void => {
    const found = foundWriters(list, got.related).filter((x) => x.rec || x.pausedIn || (x.w.role !== 'elsewhere' && x.w.role !== 'after-call'));
    early = found.length ? [provHead('info', '写入位置', '', { hint }), ...writerRows(r, f, found, list, true)] : [];
    progress(said);
  };
  /** 先按原文列一遍。sure：里面已经有确认了的 */
  const draft = async (): Promise<{ list: Prep[]; sure: boolean }> => {
    const list: Prep[] = [];
    for (const [sc, e] of firstScripts) { if (!waitingViews()) break; const p = await look(sc, e.scriptId, e.stack, false); if (p) list.push(p); }
    if (!waitingViews() || list.every((p) => !p.writers.length)) return { list, sure: false };
    const got = await relateOf(list);
    if (!waitingViews() || !got) return { list, sure: false };
    showEarly(list, got, '先按原文找到的，还原视图好了再核对一遍');
    return { list, sure: sureIn(list, got) };
  };
  if (waitingViews()) void draft().then(async ({ list, sure }) => {
    // 还在等：分析字段的 Worker 闲着，把接下来要用的先做起来——没有确认的写入时要看的、不在调用栈上的脚本（见下面的 candidates），
    // 要等还原视图的同时开始生成；不用等的，核对加密方式要的几样先备好
    const ready = list.filter((p) => !viewInFlight.has(p.sc));
    if (!sure) for (const { sc } of candidateMentions().filter((x) => scripts.includes(x.sc) && !firstScripts.some(([y]) => y === x.sc)).slice(0, PROV_EXTRA_MAX)) {
      if (!waitingViews()) return;
      const wait = typeof sc.recovered === 'string' ? '' : evidence(sc) || (knownGain(sc, f) === undefined ? await scanField(sc, f, true) : knownGain(sc, f));
      if (!waitingViews()) return;
      if (wait) { prefetchView(sc); continue; }
      const p = await look(sc, liveScriptId(sc) ?? '', [], true);
      if (p) ready.push(p);
    }
    if (waitingViews() && !settledEarly) warmVerdict(f, ready, live);
  });
  for (const [sc, e] of firstScripts) if (!(await prepare(sc, e.scriptId, e.stack, false))) return;
  // 所有脚本放在一起对：写字段的函数和调用它的函数常常不在同一个文件里（写 code 的 k 在 8551，调用它的在 4678）
  /**
   * null：用户已经点了别的字段。
   * 看过的脚本里一处写入都没有时不做：没有要分类的，也没有要靠中间那一层接上的（这个活要给每个脚本建作用域，2.4 MB 的脚本一次几秒）。
   * wantTargets：一处写入都没有也做——候选的脚本比一次看的多，要靠「调用栈上的函数调用到的模块」排先后
   */
  const relate = async (wantTargets = false): Promise<RelatedResult | null> => {
    if (!wantTargets && prepared.every((p) => p.writers.length === 0)) return { related: prepared.map(() => []), wanted: [] };
    // 写入位置由 Worker 用它自己找出来的那一批（分类要靠对象本身找回语法树里的节点），这里只给代码和调用栈
    progress('正在按这次请求的调用栈核对找到的写入位置…');
    const got = await relateOf(prepared);
    if (seq !== session.provSeq) return null;
    // 分类出错也要把找到的写入位置列出来（都按未确认），不能停在「正在找…」
    return got ?? { related: prepared.map((x) => x.writers.map((w) => ({ ...w, role: 'elsewhere' as const, frame: null }))), wanted: [] };
  };
  const candidates = (): Script[] => candidateMentions().map((x) => x.sc);
  let res: RelatedResult;
  { const got = await relate(byScript.size > 0 && prepared.every((p) => p.writers.length === 0) && candidates().length > PROV_EXTRA_MAX); if (!got) return; res = got; }
  // 调用栈上的脚本里没有确认的写入（在调用栈上的、发请求前调用过的）：写它的函数所在的脚本可能整个都不在调用栈上。
  // 先看原文里像是写了这个字段的脚本（调用栈上的函数调用到的模块所在的排前面）；还没有，再把调用到的模块所在的脚本找来接上中间那一层
  // 记录到的、算出这个值的那次加密调用经过的写入也算确认了（不用再去找不在调用栈上的脚本）
  const confirmed = (): boolean => sureIn(prepared, res);
  let extraLeft = PROV_EXTRA_MAX;
  let skipped = 0;
  if (byScript.size > 0 && !confirmed()) {
    showEarly(prepared, res, '调用栈上的脚本看过了，还在看别的脚本');
    if (!settledEarly) warmVerdict(f, prepared, live);
    // 调用栈上排在第 6 个之后、前面没看的脚本也在候选里（带着它自己的帧）
    const more = (sc: Script): Promise<boolean> => { const e = byScript.get(sc); return prepare(sc, e?.scriptId ?? liveScriptId(sc) ?? '', e?.stack ?? [], !e); };
    const rest = scripts.filter((sc) => !prepared.some((p) => p.sc === sc));
    const withField = candidateMentions();
    const rank = (sc: Script): number => (byScript.has(sc) ? 0 : res.wanted.length && definesWanted(sc, res.wanted) ? 1 : 2);
    // 2026-12-15：同一档里，只有键名写成转义字才认得出的排在原来就认得的后面（原来挑中的不被挤掉）
    const ranked = withField.map((x) => ({ sc: x.sc, r: rank(x.sc) * 2 + (x.escaped ? 1 : 0) })).sort((a, b) => a.r - b.r).map((x) => x.sc);
    skipped = Math.max(0, ranked.length - extraLeft);
    const pick = ranked.slice(0, extraLeft).map(adoptScript).filter((sc): sc is Script => !!sc);
    if (!(await startViews(pick))) return;
    for (const sc of pick) { if (!(await more(sc))) return; extraLeft--; }
    if (extraLeft < PROV_EXTRA_MAX) { const got = await relate(); if (!got) return; res = got; }
    if (!confirmed() && res.wanted.length && extraLeft > 0) {
      const bridges = rest.filter((sc) => !prepared.some((p) => p.sc === sc) && definesWanted(sc, res.wanted)).slice(0, Math.min(2, extraLeft));
      if (!(await startViews(bridges))) return;
      for (const sc of bridges) { if (!(await more(sc))) return; extraLeft--; }
      if (bridges.length) { const got = await relate(); if (!got) return; res = got; }
    }
  }
  // 2026-12-15（6d，猿人学 match/1）：调用栈上的函数在发请求之前调用的全局函数（window.reqm()、reqm()），看过的脚本里没有它的定义：
  // 定义它的脚本——列表里别的文件、页面里别的 <script>、eval 出来的——也拿来看。两段写在一个文件里时（c.html）这一处本来就找得到，
  // 页面把它们分成两段 <script>、或者 eval 出来时也要找得到。已经有确认的写入时只看像是写了这个字段的；最多再看 3 个
  if (byScript.size > 0 && session.rtStatus === 'connected') {
    let left = 3;
    for (let round = 0; round < 3 && left > 0 && res.globals?.length; round++) {
      const names = res.globals;
      const defined = (list: Script[]): Script[] => list.filter((sc) => !prepared.some((p) => p.sc === sc) && sc.source.length <= 3_000_000 && definesGlobal(sc.source, names));
      let defs = defined([...scripts, ...unlistedScripts()]);
      // 列表里和后台送来的脚本里都没有：可能在后台没取源码的小匿名脚本里（eval 出来的一个函数）
      if (!defs.length) {
        progress('正在找定义 ' + names.slice(0, 3).join('、') + ' 的脚本…');
        if (!(await fetchTinyScripts(() => seq === session.provSeq))) return;
        defs = defined(unlistedScripts());
      }
      const writes = (sc: Script): boolean => mayWriteField(sc, f.field, f.where === 'header');
      const strict = confirmed();
      const pick = defs.filter((sc) => !strict || writes(sc)).sort((a, b) => Number(writes(b)) - Number(writes(a)))
        .slice(0, Math.min(2, left)).map(adoptScript).filter((sc): sc is Script => !!sc && !prepared.some((p) => p.sc === sc));
      if (!pick.length) break;
      if (!(await startViews(pick))) return;
      for (const sc of pick) { if (!(await prepare(sc, liveScriptId(sc) ?? '', [], true))) return; left--; }
      const got = await relate();
      if (!got) return;
      res = got;
    }
  }
  if (seq !== session.provSeq) return;
  // 调用栈经过 JSVMP 解释器、字节码已经翻出来的：写它的代码也在翻出来的代码里找。浏览器记的位置只到解释器那一行，
  // 对不到是翻出来的哪一行，所以不参加上面按调用栈的分类
  const vms: { sc: Script; writers: number }[] = [], ready = (x: Script): boolean => !!session.bytecode?.translated(x);
  const passed = await vmOnStack([...r.frames, ...(recorded?.frames ?? [])], live, ready), given = (behind.get(behindKey(r, f)) ?? []).filter((x) => ready(x.sc) && !passed.some((y) => y.sc === x.sc)).map((x) => ({ sc: x.sc, frame: null }));
  for (const { sc, frame } of [...passed, ...given]) {
    const made = session.bytecode!.translated(sc)!;
    progress('正在 ' + scriptLabel(made) + ' 里找写「' + f.path + '」的位置…');
    const p = await look(made, '', [], false);
    if (!live()) return;
    vms.push({ sc, writers: p?.writers.length ?? 0 });
    if (!p) continue;
    prepared.push(p);
    res.related.push(p.writers.map((w) => ({ ...w, role: 'vm' as const, frame })));
  }
  if (!live()) return;
  // 先往下做了的：来源还没查完，先把看过的写入位置列出来；查完了，下面才写结论（查到了来源的已经从头写了，seq 变了）
  if (ahead) {
    said = asking + '（页面正忙，等它答复）';
    showEarly(prepared, res, '来源还在核对');
    if (!settledEarly) warmVerdict(f, prepared, live);
    const o = await checking;
    if (seq !== session.provSeq || !o) return;
    origin = o;
  }
  // 按记录到的调用定下来的：导出这一轮要的拼法还没有，导出时再算
  if (recorded?.settled && !origin.settled) { const hit = recorded.cipher; noteLater(r, f, () => (hit ? noteCipher(r, f, hit, prepared, () => true) : noteDigest(r, f, prepared, () => true))); }
  concluded = true;
  const verdictPending = settledEarly ? null : provLine('info', '正在核对「' + f.path + '」的加密方式…');
  // 先试出来的接着显示，到正式的写好为止
  if (verdictPending) { verdictPending.hidden = quick.length > 0; lines.splice(verdictAt, 0, ...quick, verdictPending); }
  // 2026-12-18（match/1）：加密方式已经按规则定了的，真正算摘要的那一处也写在加密方式后面、写入位置上面（见 hashPlaceLines）。值是页面、脚本里写死的不写
  const hashSlot = settledEarly && !origin.settled && !recorded?.located ? document.createElement('div') : null;
  if (hashSlot) { hashSlot.hidden = true; lines.splice(verdictAt, 0, hashSlot); }
  // 2026-12-25：只是编码的，解开的文本里套着摘要：写入位置列出来以后再核对它怎么拼的，写在解开的文本下面
  const encodedSlot = origin.encoded && holdsDigest(origin.encoded) ? provLine('info', '正在核对解开的文本里的摘要是怎么算的…') : null;
  if (encodedSlot) lines.splice(headEnd, 0, encodedSlot);
  const found = foundWriters(prepared, res.related);
  // 往里追的起点（记录加密调用时用）：这个字段的写入位置，对回原文
  {
    const seeds: TraceSeed[] = [];
    // 翻出来的代码不在页面里，下不了断点
    for (const x of found.filter((y) => !y.sc.vmOf).slice(0, 8)) {
      const pm = x.restored ? pairsOf(x.sc, x.code) : null;
      const o = !x.restored ? { start: x.w.start, end: x.w.end } : pm ? mapRange(pm, 'gen-to-input', x.w.start, x.w.end, x.sc.source) : null;
      if (o && o.start >= 0) seeds.push({ sc: x.sc, start: o.start, end: o.end });
    }
    session.traceSeedsFor = { field: f.field, header: f.where === 'header', seeds, scan: prepared.filter((x) => !x.offStack && !x.sc.vmOf).map((x) => x.sc), value: f.value };
  }
  // 调用栈上的脚本比一次找的多时照实说：只找了离发请求最近的几个；另外看了不在调用栈上的脚本也照实说
  const extra = prepared.filter((p) => p.offStack).length;
  const fromVm = prepared.filter((p) => p.sc.vmOf).length, onStack = prepared.length - extra - fromVm;
  const searched = (byScript.size <= onStack ? '在这次请求调用栈上的 ' + byScript.size + ' 个脚本'
    : '这次请求调用栈上有 ' + byScript.size + ' 个脚本，在' + (onStack === PROV_SCRIPT_MAX ? '离发请求最近的 ' + PROV_SCRIPT_MAX + ' 个' : '其中 ' + onStack + ' 个'))
    + (fromVm ? '（连同字节码翻出来的代码）' : '') + (extra ? '、另外 ' + extra + ' 个不在调用栈上的脚本' : '') + (skipped ? '（还有 ' + skipped + ' 个像是写了这个字段的脚本没看）' : '') + '里';
  // 2026-12-06 同花顺：请求头是在页面换上去的 XMLHttpRequest 方法、fetch 里设的（发请求那一刻的调用栈上没有它，名字是运行时算出来的）
  let hooked: { lines: HTMLElement[]; seeds: TraceSeed[] } | null = null;
  if (found.length === 0 && (f.where === 'header' || f.where === 'cookie') && !nat?.found && !recorded?.nameComputed && session.rtStatus === 'connected') {
    const hw = await hookHeaderWriters(() => seq === session.provSeq, progress);
    if (seq !== session.provSeq) return;
    hooked = hw?.length ? (f.where === 'cookie' ? hookCookieLines(f, hw) : hookWriteLines(f, hw)) : null;
    if (hooked?.seeds.length) {
      session.traceSeedsFor = { field: f.field, header: f.where === 'header', seeds: hooked.seeds, scan: session.traceSeedsFor?.scan ?? [], value: f.value };
      session.hookSeedsKept = { field: f.field, value: f.value, seeds: hooked.seeds };
    }
  }
  // 上面已经写了是谁加的（停在浏览器自带的函数上看到的）：源码里找不到的不再写
  // 2026-12-07 gdtv：JS 里没找到写它的代码：页面里的 WASM 导出函数构造了请求头的（确定是它写的，或只是线索）
  const wasm = found.length === 0 && !hooked ? wasmLeadFor(f) : null;
  if (hooked) lines.push(...hooked.lines);
  // 确定是 WASM 写的：浏览器自带的函数上看到的（谁调的 setRequestHeader）上面写了，这里写它是哪里来的；只是线索时，只在源码里找不到的时候写
  else if (wasm && (wasm.link || (!nat?.found && !recorded?.nameComputed))) lines.push(...wasmWriterLines(r, f, wasm));
  else if (byScript.size === 0) { if (!nat?.found) lines.push(provHead('warn', '写入位置', '找不到'), provEvidence('这次请求调用栈上的脚本都不在「文件」列表里')); }
  // 2026-12-05 用户：「这句话搜不到就不用写」——名字是运行时算出来的，上面已经写了；这里只指回上面的调用栈，不再解释搜不到
  else if (found.length === 0 && recorded?.nameComputed) lines.push(provHead('info', '写入位置', '见上面「加密位置」的调用栈'));
  else if (found.length === 0 && nat?.found) { /* 上面已经写了 */ }
  else if (found.length === 0) lines.push(provHead('warn', '写入位置', '没找到'), provEvidence(searched + '没找到写「' + f.field + '」的代码：字段名可能是运行时拼出来的、还没解码（在发请求的位置下断点，解码后再看），也可能是浏览器或别的脚本加的'
    + (callRec.tooOften.some((w) => w === (f.where === 'cookie' ? 'cookie' : f.where === 'header' ? 'set-header' : ''))
      ? '。记录时页面一直在频繁调用浏览器自带的 ' + (f.where === 'cookie' ? 'document.cookie 的写入' : 'setRequestHeader') + '，为了不拖慢页面中途就不盯了：写「' + f.field + '」的那一次可能没记到。刷新页面会重新盯，刚加载那一会儿的记得到'
      : f.where === 'query' || f.where === 'header' || f.where === 'cookie' ? '。开始记录加密调用、再刷新页面让它发一次这个请求：会停在浏览器自带的 ' + (f.where === 'query' ? 'XMLHttpRequest.open、fetch' : f.where === 'header' ? 'setRequestHeader' : 'document.cookie 的写入') + ' 上，看是哪段代码加的' : '')));
  else {
    lines.push(provHead('info', '写入位置', '', { tip: searched + '找' }));
    if (f.where === 'header' && !found.some((x) => x.w.toHeader)) {
      lines.push(provLine('warn', '没找到明确写进请求头的代码（x.headers[…]、headers: { … }、setRequestHeader…）：下面只是同名属性的写入，可能和这个请求头无关'));
    } else if (f.where === 'header' && found.length === 1) {
      lines.push(provEvidence((extra ? '找过的脚本里' : '调用栈上的脚本里') + '只有这一处把「' + f.field + '」写进请求头'));
    }
  }
  lines.push(...writerRows(r, f, found, prepared));
  out.replaceChildren(...lines);
  // 2026-12-16（match/12）：加密方式是按规则写的：写它的代码找到了，Base64 是不是浏览器自带的 btoa 做的再看一遍
  if (ruleShown) await ruleStepsByCode(ruleShown, r, f, found, prepared, () => seq === session.provSeq);
  if (ruleShown?.slot && seq === session.provSeq) {
    const at = await ruleDigestLines(r, f, ruleShown, prepared, () => seq === session.provSeq);
    if (seq !== session.provSeq) return;
    if (at?.length) ruleShown.slot.replaceWith(...at);
  }
  if (hashSlot && seq === session.provSeq) {
    const hp = await hashPlaceLines(r, f, found, prepared, () => seq === session.provSeq);
    if (seq !== session.provSeq) return;
    if (hp?.length) hashSlot.replaceWith(...hp);
  }
  if (encodedSlot) {
    const el = await encodedLines(r, f, prepared, () => seq === session.provSeq);
    if (seq !== session.provSeq) return;
    encodedSlot.replaceWith(...el);
  }
  // 写入位置已经显示出来；加密方式核对完再填到值的下面
  if (!verdictPending) return;
  // 先试的那一遍还没做完的等一等：算签名的函数在别的打包文件里的，只有它看得到。试出来了先显示着
  if (trying && !tried.length) await Promise.race([trying.catch(() => undefined), new Promise<void>((done) => { setTimeout(done, QUICK_LAST_MS); })]);
  enough = true;
  if (seq !== session.provSeq) return;
  if (tried.length && !quick.length) { quick = tried; verdictPending.before(...quick); verdictPending.hidden = true; }
  const verdict = await fieldVerdictLines(r, f, prepared, origin, recorded, () => seq === session.provSeq, (text) => { if (seq === session.provSeq) verdictPending.textContent = text; }, nat?.why ?? [], wasm, found);
  if (seq !== session.provSeq || !verdict) return;
  // 2026-12-18 用户（match/1 的 m）：真正算摘要的那一处（eval 出来的 window.f = hex_md5(…)）也标出来，接在加密方式后面、写入位置上面。
  // 记录到的调用已经在调用栈里标出加密位置的（绿色那一行）不再写
  if (!recorded?.located) {
    const hp = await hashPlaceLines(r, f, found, prepared, () => seq === session.provSeq);
    if (seq !== session.provSeq || !hp) return;
    verdict.push(...hp);
  }
  // 2026-12-16 用户（写在截图的值旁边）：「如果不变而且分析不出来是什么加密就变成绿色」：三次都没变过、加密方式没定下来的，值是绿色的。
  // 2026-12-17 用户（app-guestid，5 个请求都是这个值，圈出「加密方式：不确定」）：「不变的话就不用说加密方式不确定」：
  // 这一行、和下面怎么做才能确定的几行（开始记录、再发一次）都不显示
  const unsure = verdict.filter((x) => x.dataset.role === 'head' && x.classList.contains('warn') && /^加密方式/.test(x.textContent ?? ''));
  if (unsure.length && steadyField(r, f)) {
    valueBox.classList.add('steady');
    for (const x of verdict) if ((unsure.includes(x) && /不确定/.test(x.textContent ?? '')) || x.dataset.role === 'action' || x.dataset.role === 'before') x.style.display = 'none';
  }
  for (const x of quick) x.remove();
  // 算法也核对出来了的：上面那一行改成说是谁算的，不写两遍「加密方式」
  if (recorded?.wasm && verdict.some((x) => x.dataset.role === 'head' && /^加密方式/.test(x.textContent ?? ''))) { const l = recorded.wasm.querySelector('.req-prov-label'); if (l) l.textContent = '算它的函数：'; }
  verdictPending.replaceWith(...verdict);
  if (unsure.length) undecided = { seq, origin, frames: [...r.frames, ...(recorded?.frames ?? [])], found, vms };
  // 2026-12-14 第 5 步：搜到的管线把那句提醒里的每一个值（同一个请求里的第二个、别的站点同名接口的也算）都逐字算出来了：
  // 长度不同是输入长短不同，不是有几条写入路径（独立复核 #6：只看「全都对上」会把没搜到的值也算进去）
  const ex = verdict.map((h) => explained.get(h)).find((x) => !!x);
  if (lenWarn && ex && vals.every((x) => ex.has(x.trim()))) { lenWarn.remove(); lines.splice(lines.indexOf(lenWarn), 1); }
}
/**
 * 2026-12-05 用户：「目标地址：https://www.ccprec.com/projectSecPage/#/cqzspl 接口地址：https://www.ccprec.com/honsanCloudAct 请求体和响应是加密的 插件没有解出来」。
 * 整段请求体是密文（二进制、整段 Base64……），没有字段名可以找写入位置。点「(正文)」：
 *   ① 值（二进制的写成十六进制）；
 *   ② 记录到的加密调用里返回了这段请求体的：加密位置、传给它的值（明文），和别的加密字段一样；
 *   ③ 只是编码的：在本地解码；
 *   ④ 在本地按标准算法解（脚本里加密调用附近的字面量、加密函数闭包里的值当密钥）；
 *   ⑤ 页面里的解密函数：请求体和返回内容常用同一套加解密（ccprec 的 { encrypt: A, decrypt: k }），用它解得出明文就是这段请求体的明文
 *      （页面自己的函数算的，算法照旧写不确定）；
 *   都不行写不确定。加密位置要记录到那次加密调用才确定：给记录加密调用的入口
 */
export async function showBodyProvenance(r: NetworkRequestInfo, f: WireField, out: HTMLElement): Promise<void> {
  const seq = ++session.provSeq;
  session.actedAt = Date.now();
  takeField(r, null);
  const alive = (): boolean => seq === session.provSeq;
  const bin = isBinaryString(f.value);
  const bytes = bin ? latin1Bytes(f.value) : null;
  const lines: HTMLElement[] = [];
  lines.push(provHead('info', '值', bytes ? binaryFacts(bytes) : valueShape(f.value).text));
  lines.push(bodyBlock(bytes ? hexDump(bytes) : f.value, { encoded: true }));
  if (r.postDataTruncated) lines.push(provLine('warn', '正文超过 32 KB，这里只有前 32 KB：解出来的明文也只有前面一段，或者解不出来'));
  const progress = (text: string): void => { if (alive()) out.replaceChildren(...lines, provLine('info', text)); };
  progress('正在核对请求体…');
  // ② 记录到的加密调用里返回了这段请求体的
  const recorded = await recordedVerdictLines(r, f, alive, progress);
  if (!alive() || !recorded) return;
  const recAt = lines.length;
  lines.push(...recorded.lines);
  if (recorded.located) {
    // 2026-12-08 用户：「加密方式要写在加密位置的前面」：没定下加密方式的，「不确定」和它的说明、加密过程插在加密位置这一段前面
    if (!recorded.settled && !recorded.wasm) lines.splice(recorded.placeAt !== undefined ? recAt + recorded.placeAt : lines.length, 0, provHead('warn', '加密方式', '不确定'), ...(recorded.note ? [whyUnsure(recorded.note)] : []), ...(recorded.process ?? []));
    out.replaceChildren(...lines);
    return;
  }
  // ③ 只是编码
  if (!bin) {
    const dec = decodeOnly(f.value.trim());
    if (dec) {
      lines.push(provHead('ok', '加密方式', '没有加密，只是编码（' + dec.steps.join(' → ') + '之后就是读得通的文本）'));
      lines.push(bodyBlock(dec.text, { plain: true }));
      out.replaceChildren(...lines);
      return;
    }
  }
  // 发这次请求的调用栈上的脚本在前
  const near: Script[] = [];
  for (const fr of r.frames) { const at = frameScriptOffset(fr); if (at && !near.includes(at.sc)) near.push(at.sc); }
  if (session.activeScript && !near.includes(session.activeScript)) near.push(session.activeScript);
  const others = placeFirst(scripts.filter((s) => !near.includes(s) && s.source.length <= 3_000_000), r);
  // ④ 本地按标准算法解
  const local = await localDecrypt(f.value, [...near.slice(0, 6), ...others], new Set(), alive, progress, 'encrypt', Date.now() + 5000, knownBeside(r, f));
  if (!alive() || !local) return;
  if (local.hit && !local.hit.ivUnknown) {
    const h = local.hit;
    const place = local.site ? await codePlaceRows(local.site.u, { start: local.site.site.start, end: local.site.site.end, fn: local.site.site.fn ? local.site.site.fn.label : '顶层' }, '加密', 'field', alive) : [];
    if (!alive() || !place) return;
    const det = localHitLines(local, '', !place.length);
    if (!(await withParamOrigins(h, det, r, f.where + ' ' + f.path, alive, f))) return;
    lines.push(...det, ...place);
    if (h.text !== null) { lines.push(provHead('info', '解开后的明文', '', h.compressed ? { hint: '解密后还有一层 ' + h.compressed + ' 压缩，已经解压' } : {})); lines.push(bodyBlock(h.text, { plain: true })); }
    out.replaceChildren(...lines);
    return;
  }
  // ⑤ 页面里的解密函数
  progress('正在找页面里的解密函数（请求体和返回内容常用同一套加解密）…');
  const cands = await decryptCandsIn(near, others, 'field', alive, progress);
  if (!alive() || !cands) return;
  const got = cands.length && f.value.length <= 512 * 1024 ? await tryDecryptCands(f.value, cands, 'field', alive, progress) : { hit: null, tries: [] as string[] };
  if (!alive() || !got) return;
  if (got.hit) {
    const h = got.hit;
    lines.push(provHead('ok', '明文', '', { hint: candHitHint(h, '请求体') }));
    lines.push(bodyBlock(plainTextOf(h.plain, h.json), { plain: true }));
    // 2026-12-07 用户圈出「当密文解：……都解不开」：「这些不需要显示」。试过没试出来的这里也不显示
    lines.push(provHead('warn', '加密方式', '不确定'), whyUnsure('上面的明文是页面自己的函数算出来的，由此看不出它用的是什么算法'));
    if (local.used.length) lines.push(provEvidence('在本地按标准的 AES / SM4 / 3DES / DES / RC4 试了 ' + local.tried + ' 种组合，都解不开', { hide: true }));
  } else {
    const rsa = await bodyRsaLines(r);
    if (!alive()) return;
    lines.push(provHead('warn', '加密方式', '不确定'), ...rsa);
    lines.push(provEvidence('没解出来。' + (local.used.length ? '在本地按标准的 AES / SM4 / 3DES / DES / RC4 试了 ' + local.tried + ' 种组合（' + local.siteCount + ' 处加密调用附近的 ' + local.literals + ' 个字面量' + (local.live ? '、加密函数闭包里的 ' + local.live + ' 个值' : '') + '当密钥），都解不开' : '脚本里没找到写成 x.encrypt(…) 的加密调用，没有可以在本地试的密钥')
      + '；' + (cands.length ? '页面里的解密函数试了 ' + Math.min(cands.length, 16) + ' 个，都没解出明文：' + got.tries.slice(0, 4).join('；') : '页面里没找到解密函数（名字像 decrypt，或里面调用了 x.decrypt(…)）'), { hide: true }));
  }
  // 加密位置：记录到那次加密调用才确定。和别的字段一样：这次请求是记录期间发的还对不上，再发也一样，不叫用户再发
  const during = callRec.startedAt > 0 && r.time >= callRec.startedAt && (callRec.active || !callRec.stoppedAt || r.time <= callRec.stoppedAt);
  if (recorded.note) lines.push(whyUnsure(recorded.note));
  else if (during && recGone(r).n) lines.push(...goneLines(recGone(r), '加密的'));
  else if (during) lines.push(whyUnsure('这次请求是记录期间发的，记录着的 ' + (callRec.points + callRec.seeds) + ' 个函数一次都没有被调用：加密它的函数不在记录着的函数里（名字被压缩了，或算法是页面自己写的），再发请求也一样'));
  if (callRec.active) { if (!during) lines.push(beforeRecLine('让页面再发一次，再点新请求里的「(正文)」', '重新搜索、翻页或刷新页面都会再发；记录到的那次加密调用就是加密位置')); }
  // 2026-12-14 晚上用户：「遇到不确定的不要自动开启加密定位记录」：只给开始记录的入口
  else lines.push(actionLink('要确定它的加密位置：点这里开始记录加密调用', '在脚本里认出的加密、解密、摘要、签名函数上记录页面的调用（只读，不改页面）。开始以后让页面再发一次这个请求（重新搜索、翻页或刷新页面），再点新请求里的「(正文)」', () => { void startCallRecording(); }));
  out.replaceChildren(...lines);
}
