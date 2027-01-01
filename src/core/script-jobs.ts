/**
 * 要走一个脚本的语法树、又只交回普通数据的活。manual-panel.ts 把它们交给 Worker 做，Worker 用不了时在面板里直接调，是同一个函数、同一份结果。
 *
 * 2026-12-29 用户：「解决插件卡顿问题，保证用户体验流畅」。实测 89 万字符的脚本：断点第一次停下时，面板主线程解析它两遍、建两遍作用域，
 * 找调用点、做替换计划、看走了哪个分支也都在那里做，连着 0.9 秒和 1.6 秒什么都点不动，以后每停一次再占 0.3 秒。现在主线程只管读值和显示。
 *
 * 每个活的第一个参数是脚本，语法树从 script-tree.ts 拿（按内容认：同一个脚本的几个活、刷新页面以后的，都用解析过的那一份）；
 * 其余参数和结果都要能在线程之间传（没有函数、没有语法树里的路径）
 */
import type { File } from '@babel/types';
import { computeCapturePlan, type CdpPosition } from './capture-plan.js';
import type { ValidationScript } from './capture-validation.js';
import { scriptTree } from './script-tree.js';
import { packPlans, siteTable, type PlanPack, type SiteTable } from './call-sites.js';
import { unpackSpans, type PackedSpans } from './packed-spans.js';
import { collectDecoderCallSites, functionAtOffset, objectLiteralRangesForPause, pausePlace, planManualCapture, type PausePlace } from './manual-capture-convert.js';
import { cacheEvidenceRecipeFor, cacheReadPlanFor } from './cache-read.js';
import { initialArrayHashes, planSandboxFromPage, planSandboxProgram } from './sandbox-decode.js';
import { listEvalDecoderCalls } from './eval-annotate.js';
import { pausedFunctionRange, resolvePauseBindings, structuralNamesAt, type PauseValue, type ResolvedPauseValue, type StructuralItem } from './semantic-names.js';
import { heldDecoderResults } from './held-results.js';
import { routeReport } from './branch-route.js';
import { freeGlobalReads } from './page-globals.js';
import { exportStatic } from './export-static.js';
import { nestedFnRanges } from './function-export.js';
import { callAt, callMoment, callNodeAt, callSite, planCallEval, planSelectionEval, wholePiece, type FrameAt, type SelectionRequest } from './selection-eval.js';
import { keptIn, planFinish } from './call-finish.js';

type S = ValidationScript;

function treeOf(s: S): File {
  const { ast, error } = scriptTree(s.source);
  if (!ast) throw new Error('脚本源码解析失败：' + error);
  return ast;
}

/** 找过的调用点跟着语法树留着：刷新页面后停在同一个脚本里不用再找 */
const sitesBy = new WeakMap<File, Map<number, SiteTable>>();
function sitesOf(s: S, owner: number): SiteTable {
  const ast = treeOf(s);
  let m = sitesBy.get(ast);
  if (!m) { m = new Map(); sitesBy.set(ast, m); }
  let t = m.get(owner);
  if (!t) {
    // 入口算不出来（不支持、出错）就没有调用点
    let entry: CdpPosition | null = null;
    try { const p = computeCapturePlan(s.source, owner, ast); entry = p.supported && p.entry ? p.entry : null; } catch { entry = null; }
    t = siteTable(entry, entry ? collectDecoderCallSites(s, entry) : []);
    m.set(owner, t);
  }
  return t;
}

const JOBS = {
  /** 断点停在哪个函数里；shown：行尾显示值的范围（semantic-names.ts 的 pausedFunctionRange）。位置都相对这段源码 */
  paused: (s: S, pos: CdpPosition): PausePlace & { shown: ReturnType<typeof pausedFunctionRange> } => ({ ...pausePlace(s, pos), shown: pausedFunctionRange(treeOf(s), pos) }),
  /** 断点所在函数用到的、声明在它外面的对象字面量 */
  objects: (s: S, pos: CdpPosition) => objectLiteralRangesForPause(s, pos),
  /** 断点处的变量各是原文的哪个声明；按代码结构推测的名字 */
  bindings(s: S, pos: CdpPosition, values: PauseValue[]): { resolved: ResolvedPauseValue[]; structural: StructuralItem[] } {
    const ast = treeOf(s);
    let structural: StructuralItem[] = [];
    try { structural = structuralNamesAt(ast, pos); } catch { structural = []; }
    return { resolved: resolvePauseBindings(ast, pos, values), structural };
  },
  /** 解码结果已经存在哪些看得见的变量里。calls：要找的调用（起点、终点依次排） */
  held(s: S, pos: CdpPosition, values: PauseValue[], calls: Int32Array) {
    const m = new Map<number, number>();
    for (let i = 0; i < calls.length; i += 2) m.set(calls[i], calls[i + 1]);
    return heldDecoderResults(treeOf(s), pos, values, m);
  },
  /** 断点之前走了哪些分支。texts：条件的还原写法 */
  route: (s: S, pos: CdpPosition, texts: [string, string][]) => routeReport(treeOf(s), s.source, pos, new Map(texts)),
  /** 解码函数（源码里从 owner 开始的）的入口和全部调用点 */
  sites: (s: S, owner: number): SiteTable => sitesOf(s, owner),
  /** 这几处调用（行、列依次排）的替换计划 */
  plans(s: S, entry: CdpPosition, name: string, at: Int32Array): PlanPack {
    const out = [];
    for (let i = 0; i < at.length; i += 2) out.push(planManualCapture(s, entry, name, { lineNumber: at[i], columnNumber: at[i + 1] }));
    return packPlans(out);
  },
  /** 解码函数的缓存怎么读；没有可证明的缓存 null */
  cacheRule: (s: S, entry: CdpPosition) => cacheReadPlanFor(s, entry),
  cacheEvidence: (s: S, entry: CdpPosition) => cacheEvidenceRecipeFor(s, entry),
  /** eval 字符串里的解码调用 */
  evalCalls: (s: S) => listEvalDecoderCalls(treeOf(s)),
  /** 切出解码函数和它依赖的代码 */
  sandbox: (s: S, rootName: string, at?: number) => planSandboxProgram(s.source, rootName, at),
  sandboxFromPage: (s: S, rootName: string, at?: number) => planSandboxFromPage(s.source, rootName, at),
  initialHashes: (s: S, stateExpr: string) => initialArrayHashes(s.source, stateExpr),
  /** 只读取、没有声明的全局名字 */
  globalNames: (s: S) => freeGlobalReads(treeOf(s)),
  /** 函数头里包含 offset 的是哪个函数（页面里一个函数对象的定义位置对应这里的哪个） */
  functionAt: (s: S, offset: number) => functionAtOffset(s, offset),
  exportStatic: (s: S, start: number, end: number) => exportStatic(treeOf(s), s.source, start, end),
  /** 函数 [start, end] 里面最外层的那些函数 */
  nested: (s: S, start: number, end: number) => nestedFnRanges(treeOf(s), start, end),
  // 左栏、右栏里选中的（selection-eval.ts、call-finish.ts）
  wholePiece: (s: S, req: SelectionRequest) => wholePiece(treeOf(s), s.source, req),
  /** whole：只选中了一部分的先补成整个（悬停、选中的）；req 是补好的 */
  selection(s: S, req: SelectionRequest, frames: FrameAt[], decoded: PackedSpans, whole: boolean) {
    const tree = treeOf(s);
    if (whole) req = wholePiece(tree, s.source, req);
    return { req, plan: planSelectionEval(tree, s.source, req, frames, unpackSpans(decoded)) };
  },
  call: (s: S, req: SelectionRequest, frames: FrameAt[], decoded: PackedSpans) => planCallEval(treeOf(s), s.source, req, frames, unpackSpans(decoded)),
  callAt: (s: S, req: SelectionRequest, decoded: PackedSpans) => callAt(treeOf(s), s.source, req, unpackSpans(decoded)),
  callNode: (s: S, start: number, end: number) => callNodeAt(treeOf(s), start, end),
  callMoment: (s: S, start: number, end: number, offset: number | null) => callMoment(treeOf(s), s.source, start, end, offset),
  callSite: (s: S, start: number, end: number) => callSite(treeOf(s), start, end),
  keptIn: (s: S, start: number, end: number, decoded: PackedSpans) => keptIn(treeOf(s), s.source, { start, end }, unpackSpans(decoded)),
  finish: (s: S, call: { start: number; end: number; given?: number[] }, decoded: PackedSpans) => planFinish(treeOf(s), s.source, call, unpackSpans(decoded)),
};

type Jobs = typeof JOBS;
export type ScriptJobName = keyof Jobs;
export type ScriptJobArgs<K extends ScriptJobName> = Parameters<Jobs[K]> extends [S, ...infer R] ? R : never;
export type ScriptJobResult<K extends ScriptJobName> = ReturnType<Jobs[K]>;
/** 交给 Worker 的消息；回来的是 value，或者这个活自己抛的错（换到主线程上再做一遍也一样，不用再试） */
export interface ScriptJobRequest<K extends ScriptJobName = ScriptJobName> { op: 'script'; name: K; script: S; args: ScriptJobArgs<K> }
export type ScriptJobReply<K extends ScriptJobName> = { value: ScriptJobResult<K> } | { error: string };

export function runScriptJob<K extends ScriptJobName>(name: K, script: S, args: ScriptJobArgs<K>): ScriptJobResult<K> {
  return (JOBS[name] as (...a: unknown[]) => ScriptJobResult<K>)(script, ...args);
}
export function answerScriptJob<K extends ScriptJobName>(req: ScriptJobRequest<K>): ScriptJobReply<K> {
  try { return { value: runScriptJob(req.name, req.script, req.args) }; } catch (e: any) { return { error: e && e.message ? String(e.message) : String(e) }; }
}
