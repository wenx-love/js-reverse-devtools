/**
 * 2027-01-01 JSVMP 升级第 5 步：字段的值是页面上别的脚本里的函数给的、那个脚本里有 JSVMP 解释器（京东的 h5st：页面调用 psign._$sdnmd(param)，
 * 拿到结果再发请求）。请求发出时它早就返回了，调用栈上看不到，按调用栈找不到字节码。
 * 做法：从写这个字段的那一句往回看，值是外面的哪个函数给的（core/value-call.ts 的 outsideCalls），再看哪个脚本里有这个名字、有没有解释器。
 * 名字哪个脚本的源码里都没有的，多半是字节码里定义的（小红书的 window.mnsv2）：看有解释器的脚本。
 */
import type { OutsideCall } from '../../../core/value-call.js';
import type { WireField } from '../../../core/semantic-names.js';
import type { Script } from './types.js';
import { unlistedScripts } from './decoder-list.js';
import { liveScriptId } from './decrypt-sites.js';
import { localTry } from './local-worker.js';
import { interpretersOf, scriptLabel } from './native-calls.js';
import { adoptScript } from './page-scripts.js';
import { scripts } from './script-store.js';
import type { FoundWriter } from './field-custom.js';

/** why：为什么看这个脚本，一句话 */
export interface Behind { sc: Script; why: string }

const MAX_WRITERS = 3, MAX_SCRIPTS = 5;
/** 源码里有很长的字符串、数组：字节码多半在里面 */
const LONG = /["'`][^"'`\s]{1500,}["'`]|\[(?:\s*-?(?:0x)?[\da-fA-F]+\s*,){120,}/;
const has = (code: string, name: string): boolean => { for (let i = code.indexOf(name); i >= 0; i = code.indexOf(name, i + 1)) if (!/[\w$]/.test(code[i - 1] ?? '') && !/[\w$]/.test(code[i + name.length] ?? '')) return true; return false; };

export async function vmBehind(f: WireField, found: FoundWriter[], alive: () => boolean): Promise<Behind[]> {
  const from = found.filter((x) => !x.sc.vmOf).slice(0, MAX_WRITERS), calls: { c: OutsideCall; sc: Script }[] = [];
  for (const x of from) {
    const got = await localTry<OutsideCall[]>({ job: 'value-outside', code: x.code, spots: [{ start: x.w.start, end: x.w.end }], field: f.field }, 'field', '看「' + f.path + '」的值是谁给的出错');
    if (!alive()) return [];
    for (const c of got ?? []) if (!calls.some((y) => y.c.names.join() === c.names.join())) calls.push({ c, sc: x.sc });
  }
  const pool = [...scripts, ...unlistedScripts()].filter((sc) => !sc.vmOf && !!sc.source);
  const vms = async (sc: Script): Promise<boolean> => !!(await interpretersOf(liveScriptId(sc) ?? sc.url, sc.source, sc.url, alive))?.length;
  const take = (sc: Script): Script | null => (scripts.includes(sc) ? sc : adoptScript(sc));
  // 知道是谁的方法的排前面
  for (const { c, sc: here } of calls.sort((a, b) => Number(b.c.known) - Number(a.c.known)).slice(0, 4)) {
    // 只有一个普通的方法名：哪个脚本里都可能有，不拿它去找
    const names = c.known ? c.names : c.names.filter((x) => x.length > 5 || /[_$\d]/.test(x));
    if (!names.length) continue;
    const text = '「' + f.path + '」的值来自 ' + (c.text.length > 70 ? c.text.slice(0, 68) + '…' : c.text), last = names[names.length - 1];
    const mention = pool.map((sc) => ({ sc, n: names.filter((x) => has(sc.source, x)).length })).filter((x) => x.n > 0 && (x.sc !== here)).sort((a, b) => b.n - a.n || b.sc.source.length - a.sc.source.length);
    for (const { sc } of [...mention.slice(0, MAX_SCRIPTS), { sc: here }]) {
      const yes = await vms(sc);
      if (!alive()) return [];
      const at = yes ? take(sc) : null;
      if (at) return [{ sc: at, why: text + '，' + last + ' 在 ' + scriptLabel(at) + ' 里，那里有 JSVMP 解释器' }];
    }
    if (mention.length || !c.known) continue;
    const out: Behind[] = [];
    for (const sc of pool.filter((x) => x.source.length > 4_000 && LONG.test(x.source)).sort((a, b) => b.source.length - a.source.length).slice(0, MAX_SCRIPTS)) {
      const yes = await vms(sc);
      if (!alive()) return [];
      const at = yes ? take(sc) : null;
      if (at) out.push({ sc: at, why: text + '，页面脚本的源码里找不到 ' + last + '，多半是字节码里定义的；' + scriptLabel(at) + ' 里有 JSVMP 解释器' });
      if (out.length >= 2) break;
    }
    if (out.length) return out;
  }
  return [];
}
