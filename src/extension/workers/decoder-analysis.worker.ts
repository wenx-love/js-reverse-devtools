/**
 * Phase 4.7 面板性能修复 — Decoder Discovery Worker
 *
 * 只做一件事：在 Worker 线程里调用**同一个** discoverDecoders。
 * 不重写识别规则、不裁剪源码、不改变返回结构：本文件不含任何分析逻辑。
 *
 * 输入：{ id, source, scriptId, scriptUrl }
 * 输出：{ id, ok: true, result: DiscoveryResult }
 *       { id, ok: false, error: string }          // Worker 内部异常（非分析失败）
 *
 * 注意：discoverDecoders 自己用 analyzed:false + error 表达「分析失败」，
 * 那是合法结果，按 ok:true 原样回传，不做任何包装或降级。
 *
 * 2026-12-05 qcc（刷新页面时面板主线程收分析结果一次卡 0.3～0.8 秒）：回传的是 discoveryForPanel 的结果——
 * 候选不变，每个候选的调用位置只带前 5 处（原来的个数在 callSitesTotal），函数表只带个数。
 *
 * 2026-12-04（用户：「刚分析完的话滚动代码、调整宽度等会卡」）：带 op 的请求做别的重活，同样只是调用同一个函数、原样回传结果（普通数据）。
 * 没有 op 的请求与原来完全一样。
 *
 *   { id, op: 'script', name, script, args }  → { value } 或 { error }（core/script-jobs.ts）
 * 解码、断点停下时要走语法树的活（切出沙箱程序、找调用点、做替换计划、看走了哪个分支……）。原来在面板主线程上算：3.4 MB 的脚本不下断点解码前
 * 连续占 5 秒，断点停下时每次再占 0.3～1.6 秒（2026-12-29）。由 manual-panel 自己开的一个 Worker 实例处理，不占分析任务的队列
 *
 * 2026-12-05（用户：点加密字段后「正在生成…的还原视图」能不能快一点）：
 *   { id, op: 'restore-view', params }  → buildRestoredViewFromParams(params)，与沙箱页的 restore-view 是同一个入口
 * 面板一次要好几个脚本的还原视图时开几个实例同时算（panel.ts 的 restoreViewInPool）。
 *
 * 2026-12-05（用户：「读取返回内容的时候是点不了另一个请求的，而且滚动也卡」）：
 *   { id, op: 'local-analysis', params }  → runLocalJob(params)：返回内容本地解密、加密字段核对里重的纯计算
 * （解析脚本找加密 / 解密的调用、在本地试密钥、重算摘要），由 panel.ts 自己开的一个实例处理（localJob）。
 *
 * 2026-12-06 nhsa（点加密字段时自动不下断点解码调用栈上的脚本）：
 *   { id, op: 'validate-dry', script, values }  → dryRunScript(script, values)：验证、预检一个脚本取得的解码值（应用解码值、生成还原视图之前）
 * 原来也在面板主线程上解析、遍历整个脚本（nhsa 的 app.js 3 秒，是一整段不响应）
 *
 * 2027-01-01（右栏的「字节码还原」，panel/vm-bytecode.ts）：
 *   { id, op: 'decompile-vm', params: { source, items, spans } }  → decompileVms(source, 读到的值, 解码值)；中间发 { id, step } 说做到哪里；翻出来的代码里认出的加密算法写在行尾。items 是后台从网页读来的文字，在这里解开：
 * 大的有几百万个值，也传不过线程（里面有类的实例）
 */
import { discoverDecoders, discoveryForPanel, type DiscoveryResult } from '../../core/decoder-discovery.js';
import { answerScriptJob, type ScriptJobRequest } from '../../core/script-jobs.js';
import { dryRunScript } from '../../core/script-dry.js';
import { buildRestoredViewFromParams } from '../../core/restored-view.js';
import { packView } from '../../core/panel-view.js';
import { paneFacts } from '../devtools/pane-facts.js';
import { runLocalJob, type LocalJob } from '../../core/local-analysis.js';
import { decompileVms, type VmDecompileResult } from '../../core/vm-decompile.js';
import { needName } from '../../core/vm-given.js';
import { decodeVmRead, type VmReadRaw } from '../../core/vm-read-page.js';
import { noteCrypto } from '../../core/vm-notes.js';
import { knownFrom } from '../../core/known-calls.js';
import type { PackedSpans } from '../../core/packed-spans.js';

interface AnalysisRequest {
  id: number;
  source: string;
  scriptId?: string;
  scriptUrl?: string;
  op?: 'script' | 'restore-view' | 'local-analysis' | 'validate-dry' | 'decompile-vm';
  params?: unknown;
}

interface AnalysisResponse {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: string;
}

self.onmessage = (ev: MessageEvent<AnalysisRequest>) => {
  const req = ev.data;
  const id = req?.id;
  if (typeof id !== 'number') return;

  try {
    if (req.op === 'script') {
      (self as any).postMessage({ id, ok: true, result: answerScriptJob(req as unknown as ScriptJobRequest) } as AnalysisResponse);
      return;
    }
    if (req.op === 'local-analysis') {
      (self as any).postMessage({ id, ok: true, result: runLocalJob(req.params as LocalJob) } as AnalysisResponse);
      return;
    }
    if (req.op === 'restore-view') {
      buildRestoredViewFromParams(req.params).then(
        (view) => { (self as any).postMessage({ id, ok: true, result: { ...packView(view), facts: paneFacts(view.code) } } as AnalysisResponse); },
        (err: any) => { (self as any).postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) } as AnalysisResponse); },
      );
      return;
    }
    if (req.op === 'decompile-vm') {
      const { source, items, spans } = req.params as { source: string; items: VmReadRaw['items'] | null; spans?: PackedSpans | null };
      const read = Object.entries(items ? decodeVmRead({ ok: true, pausedMs: 0, items }).values : {});
      // 做到哪里告诉面板，最多一秒十次
      let told = 0;
      const onStep = (text: string, done: number, all: number): void => { const now = Date.now(); if (now - told < 100 && done < all) return; told = now; (self as any).postMessage({ id, step: { text, done, all } }); };
      // 代码写好了先给出去，核对接着做：核对完代码不变，只有每个函数的状态变
      let noted: ReturnType<typeof noteCrypto> | null = null;
      const opts = { onStep, ...(spans ? { strings: knownFrom(spans) } : {}), onCode: (x: VmDecompileResult): void => { noted = noteCrypto(x.code); (self as any).postMessage({ id, draft: { ...x, code: noted.code, crypto: noted.notes, facts: paneFacts(noted.code) } }); } };
      const r = decompileVms(source, items ? Object.fromEntries(read.filter(([, x]) => x.error === undefined).map(([k, x]) => [k, x.value])) : undefined, opts);
      noted ??= r.code ? noteCrypto(r.code) : { code: '', notes: [] };
      // 太大、太深没有抄完的：翻出来的少一截，说清楚
      const cut = read.filter(([, x]) => x.cut !== undefined).map(([k, x]) => '从网页读的 ' + needName(k) + ' 太大，没有读全：' + x.cut + ' 起没有');
      (self as any).postMessage({ id, ok: true, result: { ...r, code: noted.code, crypto: noted.notes, notes: [...r.notes, ...cut], facts: paneFacts(noted.code) } } as AnalysisResponse);
      return;
    }
    if (req.op === 'validate-dry') {
      const r = req as any;
      dryRunScript(r.script, r.values).then(
        (dry) => { (self as any).postMessage({ id, ok: true, result: dry } as AnalysisResponse); },
        (err: any) => { (self as any).postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) } as AnalysisResponse); },
      );
      return;
    }
    // 与面板此前完全相同的调用：同一函数、同一参数顺序、同一源码；交回去的只是面板用得到的部分（见 discoveryForPanel）
    const result: DiscoveryResult = discoveryForPanel(discoverDecoders(req.source, req.scriptId, req.scriptUrl));
    const msg: AnalysisResponse = { id, ok: true, result };
    (self as any).postMessage(msg);
  } catch (err: any) {
    const msg: AnalysisResponse = { id, ok: false, error: err && err.message ? err.message : String(err) };
    (self as any).postMessage(msg);
  }
};
