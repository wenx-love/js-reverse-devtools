/**
 * 一个脚本取得的解码值，验证、预检到能换进右栏为止（capture-validation.ts + replacement-dryrun.ts），结果只留用得到的，按列存。
 *
 * 两步都只看一个脚本自己的值：一个脚本单独做，和几个脚本一起做的结果相同。2026-12-30：原来每停一次断点，
 * 所有脚本的值（nhsa 6.3 万个）都重新验证一遍，几万份候选和分组传回面板；现在值有变化的脚本才重新做，候选只传位置和写法
 */
import { validateCaptures, type ValidationScript, type ValidationStatus } from './capture-validation.js';
import { dryRunReplacements, type DryRunResult, type ReplacementCandidate } from './replacement-dryrun.js';
import { computeScriptHash } from './hash-utils.js';
import { lineStartOffsets } from './generator.js';
import { literalTextOf, replacementOf } from './replacement-safety.js';
import { packSpans, unpackSpans, type PackedSpans } from './packed-spans.js';
import { runtimeValue, everyCapture, type LiteralValue, type ScriptValues } from './value-batch.js';
import { sha256Hex } from './view-key.js';

/** 换进这一版源码的值。hash：源码的 SHA-256 */
export interface VerifiedSpans { hash: string; spans: PackedSpans }

export interface ScriptDry extends VerifiedSpans {
  scriptId: string;
  /** hash 和 spans 的摘要：相同的，还原视图也相同（面板按它留着生成过的视图） */
  key: string;
  /** 没有放行的有几条；各个原因出现了几次 */
  rejected: number;
  reasons: Record<string, number>;
  /** 验收、排查用 */
  groups: number;
  byStatus: Record<ValidationStatus, number>;
  samples: string[];
}

/** script：取得这些值的脚本；已经不在页面里了：null（全部按过期的记录处理） */
export async function dryRunScript(script: ValidationScript | null, values: ScriptValues): Promise<ScriptDry> {
  const scripts = script ? [script] : [], captures = everyCapture(values);
  const report = validateCaptures(captures, scripts), { candidates, rejections } = await dryRunReplacements(report, scripts);
  const reasons: Record<string, number> = {}, samples: string[] = [];
  for (const r of rejections) for (const x of r.reasons) { reasons[x.code] = (reasons[x.code] ?? 0) + 1; if (samples.length < 8) samples.push(x.code + '：' + x.message); }
  // 预检放行的，位置列表都是完整的；不是的替换引擎也不收
  const spans = packSpans(candidates.filter((c) => c.callLocationsTruncated === false).map((c) => ({ start: c.start, end: c.end, text: c.replacement })));
  const hash = script ? await computeScriptHash(script.source) : '';
  return {
    scriptId: script?.scriptId ?? captures[0]?.scriptId ?? '', hash, spans, key: await sha256Hex(hash + '|' + spans.at.join() + '|' + spans.text),
    rejected: rejections.length, reasons, groups: report.summary.groups, byStatus: report.summary.byStatus, samples,
  };
}

/** 替换引擎要的候选（verified-replacer.ts）：位置、调用原文从源码里取——源码变了的，hash 对不上，它一个也不换 */
export function dryResultOf({ hash, spans }: VerifiedSpans, script: ValidationScript): DryRunResult {
  const starts = lineStartOffsets(script.source), candidates: ReplacementCandidate[] = [];
  let line = 0;
  for (const { start, end, text } of unpackSpans(spans)) {
    while (line + 1 < starts.length && starts[line + 1] <= start) line++;
    const value = JSON.parse(text) as LiteralValue as ReplacementCandidate['value'], rep = replacementOf(runtimeValue(value));
    if ('error' in rep || literalTextOf(value) !== text) throw new Error('不是字面量的写法：' + text.slice(0, 80));
    candidates.push({
      groupId: '', functionName: '', scriptId: script.scriptId, scriptUrl: script.url ?? '', scriptHash: hash, position: { lineNumber: line, columnNumber: start - starts[line] }, start, end,
      callText: script.source.slice(start, end), before: 'CallExpression', after: rep.type, replacement: text, value, parentType: '', observations: 1, notes: [], textKeyConflicts: [], callLocationsTruncated: false,
    });
  }
  return { candidates, rejections: [], summary: { candidates: candidates.length, rejections: 0, byReason: {} } };
}
