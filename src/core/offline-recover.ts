/**
 * 离线还原：只有一份脚本文件、没有页面时的还原（命令行用）。
 *
 * 2026-12-26 功能缺口第 1 步：命令行原来走 pipeline.ts 那套，只认「字符串数组写在脚本最外层」的写法，
 * 杭州列表页、3conline 的归档脚本一个解码函数都找不到。这里换成面板用的那几个模块，顺序也一样：
 *   找解码函数（decoder-discovery）→ 列出证明只指向它的调用（collectDecoderCallSites）→ 逐个做计划（planManualCapture）
 *   → 把解码代码切出来（planSandboxProgram）→ 在隔离的沙箱里算 → 验证、预检 → 还原视图（buildRestoredView）。
 *
 * 和面板的差别只在凭什么信沙箱的值。面板拿页面这次运行的值核对；这里没有页面，要同时满足：
 *   - 切出的代码不引用页面环境（planSandboxProgram 已经拒绝），Math.random 一调用就抛错；
 *   - 两个全新的实例，一个正序、一个倒序，同一个调用两次的值全部相同（解码函数没有随调用次数变的状态）；
 *   - 至少算出一个字符串：全是数字的多半是普通的小函数，不是解码函数。
 * 结果写明「没有和页面核对过」。
 */
import { discoverDecoders, type CandidateDecoder } from './decoder-discovery.js';
import { computeCapturePlan, type CdpPosition } from './capture-plan.js';
import { getScriptAst, groupKey, validateCaptures, type ValidationScript } from './capture-validation.js';
import { buildManualCapture, collectDecoderCallSites, planManualCapture, MANUAL_SEQ_BASE, type ManualPlan } from './manual-capture-convert.js';
import { buildSandboxCheck, planSandboxProgram, type SandboxProgram } from './sandbox-decode.js';
import { dryRunReplacements } from './replacement-dryrun.js';
import { buildRestoredView, type RestoredView } from './restored-view.js';
import { unpackScript, type UnpackSite } from './unpack.js';
import { generate } from './transforms/_common.js';
import { parseCode } from './parser.js';
import type { DecoderCapture, RuntimeValue } from './capture-types.js';

export interface OfflineOptions {
  /** 在隔离的沙箱里执行 buildSandboxCheck 拼出的代码，返回它给的 JSON 文本。没给就不解码，只做静态还原 */
  sandboxEval?: (code: string) => Promise<unknown>;
  /** 看不出意思的局部变量按用法改名（默认改，和面板的「可读名字」一样） */
  readableNames?: boolean;
  /**
   * 脚本里有内容读不出来的 eval 时，它可能给解码函数重新赋值。面板在断点处核对，这里核对不了，默认保留原调用。
   * true：当它不改（JSON 兼容代码里的 eval('(' + text + ')') 都是这种），照样换
   */
  trustEval?: boolean;
}

export interface OfflineDecoder {
  name: string;
  /** 函数在原文里的起点 */
  start: number;
  confidence: CandidateDecoder['confidence'];
  /** 证明只指向它、实参都定得下来的业务调用 */
  calls: number;
  /** 其中换成了值的 */
  replaced: number;
  /** 没有换（或者有一部分没换）的原因 */
  reasons: string[];
  /** 算的时候和原文不一样的地方 */
  note?: string;
}

export interface OfflineResult {
  code: string;
  /** 先解开、再接着还原的打包代码。有的话，下面的位置都是解开以后那份代码里的 */
  unpacked: UnpackSite[];
  view: RestoredView;
  /** 没有去找解码函数的原因；正常为空。和「找了，一个也没有」是两回事 */
  notSearched: string;
  decoders: OfflineDecoder[];
  calls: number;
  replaced: number;
}

const SCRIPT_ID = 'offline';

/** 沙箱交回的 JSON（buildSandboxCheck 的结果）；看不懂的给 null */
function readCheck(raw: unknown): { values: unknown[]; orderDependent: number } | null {
  if (typeof raw !== 'string') return null;
  try {
    const r = JSON.parse(raw);
    return Array.isArray(r?.values) ? { values: r.values, orderDependent: Number(r.orderDependent) || 0 } : null;
  } catch { return null; }
}

/** 同一条原因只写一次，带上个数 */
class Reasons {
  private readonly count = new Map<string, number>();
  add(why: string, n = 1): void { this.count.set(why, (this.count.get(why) ?? 0) + n); }
  list(): string[] { return [...this.count].map(([why, n]) => (n > 1 ? n + ' 个调用' : '1 个调用') + '保留原样：' + why); }
}

interface Work { cand: CandidateDecoder; entry: CdpPosition; sites: { call: CdpPosition; start: number }[] }

/** 每个候选解码函数的入口和业务调用。一个调用只归先列出的那个候选 */
function listWork(script: ValidationScript, cands: CandidateDecoder[]): Work[] {
  const ast = getScriptAst(script).ast ?? undefined;
  const seen = new Set<number>();
  const out: Work[] = [];
  for (const cand of cands) {
    let entry: CdpPosition | undefined;
    try {
      const plan = computeCapturePlan(script.source, cand.location.start, ast);
      if (plan.supported && plan.entry) entry = plan.entry;
    } catch { /* 这种写法的函数算不出入口：不当解码函数 */ }
    if (!entry) continue;
    const sites = collectDecoderCallSites(script, entry).filter((s) => !seen.has(s.start));
    for (const s of sites) seen.add(s.start);
    out.push({ cand, entry, sites: sites.map((s) => ({ call: s.call, start: s.start })) });
  }
  return out;
}

export async function recoverOffline(original: string, opts: OfflineOptions = {}): Promise<OfflineResult> {
  // 打包的先解开：里面可能还有字符串数组那种混淆，要当成脚本自己的代码来找解码函数。只能写成注释的留给还原视图
  const un = unpackScript(original), swaps = un?.splices.filter((s) => !s.note) ?? [];
  let source = '', from = 0;
  for (const s of swaps) { source += original.slice(from, s.start) + s.replaced; from = s.end; }
  source += original.slice(from);
  const script: ValidationScript = { scriptId: SCRIPT_ID, source, url: '' };
  const found = discoverDecoders(source, SCRIPT_ID, '');
  // 两三千项连加的代码，分析时会用完栈：不找解码函数，照样给出解了包的代码
  const tooDeep = !found.analyzed && /call stack/i.test(found.error ?? '');
  if (!found.analyzed && !tooDeep) throw new Error('脚本解析不了：' + (found.error ?? '未知原因'));
  const cands = (tooDeep ? [] : found.candidates).filter((c) => !!c.name && (c.confidence === 'high' || c.confidence === 'medium'));
  const decoders: OfflineDecoder[] = [];
  const captures: DecoderCapture[] = [];
  /** 沙箱里算出来的调用归哪个解码函数 */
  const captured = new Map<OfflineDecoder, DecoderCapture[]>();
  const at = (p: CdpPosition): string => p.lineNumber + ':' + p.columnNumber;

  for (const w of listWork(script, cands)) {
    const reasons = new Reasons();
    const info: OfflineDecoder = { name: w.cand.name as string, start: w.cand.location.start, confidence: w.cand.confidence, calls: 0, replaced: 0, reasons: [] };
    if (!w.sites.length) continue;
    decoders.push(info);
    const mine: DecoderCapture[] = [];
    captured.set(info, mine);
    const plans: { plan: ManualPlan; start: number }[] = [];
    for (const s of w.sites) {
      const plan = planManualCapture(script, w.entry, info.name, s.call);
      if (plan.ok) plans.push({ plan, start: s.start });
      else { info.calls++; reasons.add(plan.message); }
    }
    // 直接调用和经包装函数的调用，根名字可能不同（自替换的解码函数、同名的内层函数）：各切各的
    const byRoot = new Map<string, typeof plans>();
    for (const p of plans) {
      const root = p.plan.expression.slice(0, p.plan.expression.indexOf('('));
      const list = byRoot.get(root);
      if (list) list.push(p); else byRoot.set(root, [p]);
    }
    for (const [root, list] of byRoot) {
      const prog = planSandboxProgram(source, root, info.start);
      if (!prog.ok) { info.calls += list.length; reasons.add(prog.message, list.length); continue; }
      // 切出来的要真的是这个函数：同名的函数不止一个时，名字对得上不算数（面板在页面里核对函数文本，这里只能看位置）
      if (!prog.statements.some((s) => info.start >= s.start && info.start < s.end)) { info.calls += list.length; reasons.add('名字 ' + root + ' 在切出的代码里是另一个函数', list.length); continue; }
      // 解码代码本身里的调用（旋转数组时每一圈算出的都不同）不换，也不算业务调用
      const business = list.filter((p) => !prog.statements.some((s) => p.start >= s.start && p.start < s.end));
      info.calls += business.length;
      const usable = business.filter((p) => {
        // 顶层的 var / let 别名别的脚本能改写；这里只有这一份文件，没有别的脚本。内容读不出来的 eval 就在这份文件里，不能当它不存在
        if (!p.plan.runtimeIdentity || p.plan.runtimeIdentity.kind !== 'eval' || opts.trustEval) return true;
        reasons.add(p.plan.runtimeIdentity.reason + '，没有页面可以核对');
        return false;
      });
      if (!usable.length) continue;
      if (!opts.sandboxEval) { reasons.add('没有沙箱，算不了', usable.length); continue; }
      const flat = oneLine(prog);
      if (flat) info.note = '文件是格式化过的，而解码函数会检查自己有没有被格式化：按压成一行的写法算';
      const got = await runCheck(flat ?? prog, usable.map((p) => p.plan.expression), opts.sandboxEval);
      if (typeof got === 'string') { reasons.add(got, usable.length); continue; }
      if (got.orderDependent > 0) { reasons.add('同样的调用按不同顺序算出的值不同（' + got.orderDependent + ' 个），解码函数有内部状态', usable.length); continue; }
      if (!got.values.some((v) => typeof v === 'string')) { reasons.add('沙箱里一个字符串也没算出来', usable.length); continue; }
      usable.forEach((p, i) => {
        const v = got.values[i];
        if (typeof v !== 'string' && typeof v !== 'number') { reasons.add('沙箱里算不出这个调用的值'); return; }
        const text = p.plan.bindingFingerprint;
        const built = buildManualCapture(p.plan, { success: true, result: { type: 'string', value: text } }, { success: true, result: { type: typeof v, value: v } as RuntimeValue },
          { scriptUrl: '', seq: MANUAL_SEQ_BASE + captures.length + 1, timestamp: 0 }, p.plan.runtimeIdentity ? null : undefined);
        if (!built.ok) { reasons.add(built.message); return; }
        built.capture.manualSource = 'sandbox';
        built.capture.sandboxTrust = 'offline';
        captures.push(built.capture);
        mine.push(built.capture);
      });
    }
    info.reasons = reasons.list();
  }

  const report = validateCaptures(captures, [script]);
  const dry = await dryRunReplacements(report, [script]);
  const view = await buildRestoredView(script, dry, { readableNames: opts.readableNames !== false });
  // 换成了的，和算出来了、验证或预检却没通过的（把那两步给的原因带上；整组被拒的没有位置，按组找）
  const applied = new Set(view.runtime.applied.map((a) => at(a.position)));
  const why = new Map<string, string>();
  for (const r of [...dry.rejections, ...view.runtime.rejected]) why.set(r.position ? at(r.position) : 'group ' + r.groupId, r.reasons.map((x) => x.message).join('；'));
  for (const [d, list] of captured) {
    const reasons = new Reasons();
    for (const c of list) {
      const p = at(c.callLocation);
      if (applied.has(p)) d.replaced++;
      else reasons.add(why.get(p) ?? why.get('group ' + groupKey(c)) ?? '验证没有通过');
    }
    d.reasons.push(...reasons.list());
  }
  return { code: view.code, unpacked: un?.sites.filter((s) => s.inlined) ?? [], view, notSearched: tooDeep ? '代码里有一层套一层的长表达式，分析会用完栈' : '', decoders, calls: decoders.reduce((n, d) => n + d.calls, 0), replaced: decoders.reduce((n, d) => n + d.replaced, 0) };
}

/**
 * obfuscator.io 的防格式化：解码代码用正则检查自己的 toString() 是不是写在一行里，被格式化过就掉进越滚越大的死循环（sample-05-cx 用完内存）。
 * 拿到的文件常常是在 DevTools 里格式化以后存下来的，页面上那份能正常跑，说明原来是一行：压成一行再算。不是这种情形：null
 */
function oneLine(prog: SandboxProgram): SandboxProgram | null {
  const text = prog.program;
  if (!/(?:\\x5c|\\\\)w\+/.test(text) || !/toString/.test(text) || !/\{\s*\n\s*return\s/.test(text)) return null;
  try { return { ...prog, program: generate(parseCode(text) as any, { compact: true, comments: false }).code }; } catch { return null; }
}

async function runCheck(prog: SandboxProgram, exprs: string[], run: NonNullable<OfflineOptions['sandboxEval']>): Promise<{ values: unknown[]; orderDependent: number } | string> {
  try {
    const got = readCheck(await run(buildSandboxCheck(prog, exprs)));
    if (!got || got.values.length !== exprs.length) return '沙箱没有交回结果';
    return got;
  } catch (e: any) {
    const why = String(e?.message ?? e);
    return '沙箱里出错：' + (/__ob_sandbox_loop_limit/.test(why) ? '循环太多次（多半是反调试的死循环）' : /__ob_sandbox_random/.test(why) ? '解码时用到了随机数' : why.slice(0, 200));
  }
}
