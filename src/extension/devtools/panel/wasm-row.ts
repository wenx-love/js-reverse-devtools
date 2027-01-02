/**
 * 2027-01-02 WASM 升级：字段的值是 WASM 函数算出来的，结果的最后一行放「翻成 JS」（和「复现代码」同一个位置）：
 * 把那个函数翻成能直接用 node 运行的 JS，记录到的调用写成例子、核对一遍（窗口是 wasm-js-window.ts）
 */
import type { WireField } from '../../../core/semantic-names.js';
import type { CallRecordRow, NetworkRequestInfo } from '../../debugger/types.js';
import { session } from './session.js';

const made = new WeakMap<NetworkRequestInfo, Map<string, { call: CallRecordRow; name: string }>>();
const keyOf = (f: WireField): string => f.where + '|' + f.path;
/** 核对出来了：这个字段的值是这次调用给的 */
export function noteWasm(r: NetworkRequestInfo, f: WireField, call: CallRecordRow, name: string): void {
  const m = made.get(r) ?? new Map();
  made.set(r, m.set(keyOf(f), { call, name }));
}
export function wasmRow(r: NetworkRequestInfo, f: WireField): HTMLElement[] {
  const x = made.get(r)?.get(keyOf(f)), fr = x?.call.frames[0], panel = session.wasmPanel;
  if (!x || !fr || !panel?.bytesOf(fr.scriptId, fr.url)) return [];
  const row = document.createElement('div'), btn = document.createElement('button');
  row.className = 'req-prov-line repro-row';
  btn.className = 'btn btn-sm';
  btn.dataset.role = 'action';
  btn.textContent = '翻成 JS';
  btn.title = '把 WASM 函数 ' + x.name + '（连同它调用的函数、用到的数据）翻成能直接用 node 运行的 JS，记录到的调用写成例子。给出来以前和原来的模块对着跑一遍';
  btn.addEventListener('click', () => { panel.toJs(fr.scriptId, fr.url, x.name); });
  row.append(btn);
  return [row];
}
