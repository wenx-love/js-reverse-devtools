/**
 * 断点停下时读到的值写成行尾的文字：短的（行尾那一段）、完整的（点开看）
 */
import type { RuntimeValue } from '../../debugger/capture-types.js';
import type { ManualScopeInfo } from '../../debugger/manual-capture.js';

/** 停下时读到的值：名字（或者「名字.字段」）→ 行尾显示的、点开看的、对象的句柄 */
export interface StopValues { map: Map<string, string>; full: Map<string, string>; refs: Map<string, { objectId: string; pauseId: number }> }
/** 一个变量（或者「名字.字段」）此刻的值 */
export interface ShownValue { name: string; text: string; full?: string; objectId?: string; pauseId?: number }

/** 对象字段的显示文本：字段值读的时候已转成文字，数字与布尔原样，其余按字符串加引号（过长截断） */
function fieldText(v: string): string {
  if (/^-?\d+(\.\d+)?$/.test(v) || v === 'true' || v === 'false') return v;
  return JSON.stringify(v.length > 60 ? v.slice(0, 60) + '…' : v);
}

/** 2026-12-01 用户：点行尾黄色的值可以展开。完整的值（读到时就被截断的注明） */
function fullText(v: RuntimeValue): string {
  // 2026-12-02：超过 2000 字的字符串，后台给了全文
  if (v.full) return v.full;
  if (v.type === 'string') return JSON.stringify(String(v.value ?? '')) + ((v as any).truncated ? '（读到的值被截断）' : '');
  if (v.type === 'number' || v.type === 'boolean' || v.type === 'bigint') return v.unserializable ?? String(v.value);
  if (v.type === 'undefined') return 'undefined';
  if (v.type === 'null' || v.subtype === 'null') return 'null';
  if (v.preview) return v.preview;
  return (v.description ?? v.subtype ?? v.type) + ((v as any).truncated ? '…' : '');
}

/** 行尾显示的值：字符串加引号并截短，对象显示类型描述 */
function inlineText(v: RuntimeValue): string {
  if (v.type === 'string') { const t = String(v.value ?? ''); return JSON.stringify(t.length > 40 ? t.slice(0, 40) + '…' : t); }
  if (v.type === 'number' || v.type === 'boolean' || v.type === 'bigint') return v.unserializable ?? String(v.value);
  if (v.type === 'undefined') return 'undefined';
  if (v.type === 'null' || v.subtype === 'null') return 'null';
  if (v.type === 'function') return 'ƒ';
  // 2026-12-01：数组、对象在行尾显示内容的开头（点开看全部）
  if (v.preview) return v.preview.length > 50 ? v.preview.slice(0, 50) + '…' : v.preview;
  const d = v.description ?? v.subtype ?? v.type;
  return d.length > 40 ? d.slice(0, 40) + '…' : d;
}

/** 读到的作用域（里层的在前）→ 每个名字一条；同名的里层遮住外层。全局、脚本顶层的不列 */
export function shownValues(scopes: ManualScopeInfo[], pauseId: number): ShownValue[] {
  const out: ShownValue[] = [], seen = new Set<string>();
  for (const s of scopes) {
    if (s.type === 'global' || s.type === 'script') continue;
    for (const [name, v] of Object.entries(s.variables)) {
      if (seen.has(name)) continue;
      seen.add(name);
      out.push({ name, text: inlineText(v), full: fullText(v), ...(v.objectId ? { objectId: v.objectId, pauseId } : {}) });
      // 2026-11-30 用户：`_0x37c213[_0x10c326(0x1250)]` 解出 url 后，希望行尾直接看到 _0x37c213.url 此刻的值。
      // 断点时已经只读地取了对象自己的一层字段（不调用 getter），按「名字.字段」一并交给行尾显示
      const kinds = s.objectFieldKinds?.[name];
      for (const [k, fv] of Object.entries(s.objectFields?.[name] ?? {})) out.push({ name: name + '.' + k, text: fieldText(fv), full: kinds?.[k] ? fv : JSON.stringify(fv) });
    }
  }
  return out;
}

/** 行尾要用的：按名字查短的、完整的、对象的句柄 */
export const stopValues = (list: ShownValue[]): StopValues => ({
  map: new Map(list.map((v) => [v.name, v.text])), full: new Map(list.map((v) => [v.name, v.full ?? v.text])),
  refs: new Map(list.filter((v) => v.objectId && typeof v.pauseId === 'number').map((v) => [v.name, { objectId: v.objectId!, pauseId: v.pauseId! }])),
});
