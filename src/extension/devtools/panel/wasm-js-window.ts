/**
 * 2027-01-02 用户：「顺把WASM也升级一下」：WASM 页里点导出函数后面的「翻成 JS」。翻译在 Worker 里做（core/wasm-js.ts），
 * 翻完在沙箱里把真的模块和翻出来的 JS 各跑几组输入，返回值、整段内存都一样才说核对过；记录过这个函数的调用的，再用那几次的输入核对一遍，也写进代码当例子
 */
import { sameAsSeen, usableCalls, wasmJsCheck, wasmJsProgram, type WasmJs, type WasmSeen } from '../../../core/wasm-js.js';
import { callSandbox } from './format-worker.js';
import { showExport, takeExport } from './function-export.js';
import { localTry } from './local-worker.js';
import { errText } from './text.js';

/** 模块太大的不在沙箱里对着跑（整个模块要交过去、每组输入都要重新实例化一次） */
const CHECK_MAX = 2_000_000;

export async function showWasmJs(mod: { name: string; bytes: Uint8Array }, exportName: string, calls: readonly WasmSeen[]): Promise<void> {
  const alive = takeExport(), title = exportName + ' 翻成的 JS';
  showExport(title, [{ kind: 'info', text: '正在翻…' }], null);
  const js = await localTry<WasmJs | { no: string }>({ job: 'wasm-js', bytes: mod.bytes, name: exportName }, 'map', 'WASM：翻成 JS 出错');
  if (!alive()) return;
  if (!js || 'no' in js) { showExport(title, [{ kind: 'bad', text: js ? '翻不了：' + js.no : '翻的时候出错了，看面板日志' }], null); return; }
  const text = wasmJsProgram(js, calls), file = { name: (mod.name.replace(/\.wasm$/i, '').replace(/[^\w.-]+/g, '_') || 'wasm') + '_' + exportName.replace(/[^\w$-]+/g, '_') + '.js', text };
  const size = (js.functions > 1 ? '连同它用到的 ' + (js.functions - 1) + ' 个函数，' : '') + '存成 .js 直接用 node 运行，不用 .wasm 文件', lines: Parameters<typeof showExport>[1] = [{ kind: 'info', text: size }];
  if (js.imports.length) lines.push({ kind: 'info', text: '用到页面给的 ' + js.imports.length + ' 个函数（' + js.imports.slice(0, 3).join('、') + (js.imports.length > 3 ? '……' : '') + '），代码里先返回 0：结果不对时照页面的补上' });
  const show = (...more: Parameters<typeof showExport>[1]): void => showExport(title, [...more, ...lines], file);
  show({ kind: 'info', text: '正在和原来的模块对着跑…' });
  const said: Parameters<typeof showExport>[1] = [];
  if (mod.bytes.length > CHECK_MAX) said.push({ kind: 'info', text: '模块太大，没有和原来的对着跑' });
  else try {
    const r = await callSandbox('export-run', { code: wasmJsCheck(mod.bytes, exportName, js), later: false }) as { same: number; tried: number; failed: number; bad: string } | null;
    if (!alive()) return;
    said.push(!r ? { kind: 'bad', text: '和原来的模块对着跑时没有结果' } : r.bad ? { kind: 'bad', text: '和原来的模块不一样，别直接用。' + r.bad }
      : r.same > r.failed ? { kind: 'ok', text: '和原来的模块对着跑了 ' + r.same + ' 组输入：返回值和内存都一样' } : { kind: 'info', text: '随便给的输入都让它出错（两边一样出错），算得对不对没有核对出来：记录它的调用，再点一次' });
  } catch (e) { if (!alive()) return; said.push({ kind: 'bad', text: '没有核对成：' + errText(e) }); }
  if (usableCalls(js, calls).length) try {
    const rows = await callSandbox('export-run', { code: 'JSON.stringify((function () {\n' + wasmJsProgram(js, calls, true) + '})())' });
    if (!alive()) return;
    const s = sameAsSeen(js, calls, rows);
    if (!s.of) said.push({ kind: 'info', text: '记录到的调用返回的不是文字，比不出一样不一样' });
    else said.push(s.same === s.of ? { kind: 'ok', text: '用记录到的 ' + s.of + ' 次调用核对过：结果和页面里的一样' } : { kind: 'bad', text: '和记录到的调用不一样（' + s.same + '/' + s.of + ' 次一样）。' + s.bad });
  } catch (e) { if (!alive()) return; said.push({ kind: 'bad', text: '用记录到的调用跑的时候出错：' + errText(e) }); }
  else if (calls.length) said.push({ kind: 'info', text: '记录到的调用里，参数指向的不是完整的文字，没有拿来当例子' });
  show(...said);
}
