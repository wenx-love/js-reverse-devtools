/**
 * 2027-01-01 用户（猿人学 match/1 的 m）：「自定义算法这里能不能美化一下，顺便在最后放一个复现代码的按钮（位置和“导出这一轮”的地方一样，就是在最后）」。
 * 核对过算法的字段，结果的最后一行是这个按钮：写成能直接运行的脚本（core/pipeline-repro.ts），在沙箱里用抓到的请求把整份脚本跑一遍，再放进窗口
 */
import { runPipeline, type IrSample } from '../../../core/algorithm-ir.js';
import { pipelineRepro, reproCheck, reproPassed, signerRepro, type Repro, type ReproAbout, type ReproCase, type ReproLib } from '../../../core/pipeline-repro.js';
import type { WireField } from '../../../core/semantic-names.js';
import type { NetworkRequestInfo } from '../../debugger/types.js';
import { signerFor } from './analysis-export.js';
import { signKey, signNotes, type SignNote } from './analysis-store.js';
import { callSandbox } from './format-worker.js';
import { showExport, takeExport } from './function-export.js';
import { npmValue } from './live-export.js';
import { rtLog } from './log.js';
import { riverAdded, WHERE_LABEL } from './requests.js';
import { errText, hostOf } from './text.js';

/** 这个字段的结果最后放的一行；没有核对过的算法时什么也不放 */
export function reproRow(r: NetworkRequestInfo, f: WireField): HTMLElement[] {
  const n = signNotes.get(signKey(r, f));
  // 记下来的是同一个接口最近点过的那一次：点开的这一次没有定下来的，不拿别的那次的算法给它
  if (!n || n.r !== r || !(n.pipe || n.recipe)) return [];
  const row = document.createElement('div'), btn = document.createElement('button');
  row.className = 'req-prov-line repro-row';
  btn.className = 'btn btn-sm';
  btn.dataset.role = 'action';
  btn.textContent = '复现代码';
  btn.title = '把上面的算法写成一份能直接用 node 运行的脚本：一步一行，抓到的请求写在后面当例子。给出来以前先在本地用这些请求核对一遍，不发请求';
  btn.addEventListener('click', () => { void showRepro(n); });
  row.append(btn);
  return [row];
}

const libNames = (libs: readonly ReproLib[]): string[] => [...new Set(libs.map((x) => (x === 'crypto-js' ? x : 'sm-crypto')))];
/** 在沙箱里把整份脚本跑一遍；对得上返回空字符串，不然是原因 */
async function check(made: Repro, values: string[]): Promise<string> {
  try {
    const libs: Partial<Record<ReproLib, string>> = {};
    for (const x of made.libs) libs[x] = x === 'crypto-js' ? await npmValue(x) : await npmValue('sm-crypto', x);
    const rows: unknown = await callSandbox('export-run', { code: reproCheck(made.code, libs) });
    return reproPassed(rows, values) ? '' : '写成脚本以后算出的和页面的不一样';
  } catch (e) { return '脚本在沙箱里没有跑成：' + errText(e); }
}
async function showRepro(n: SignNote): Promise<void> {
  const { r, f } = n, alive = takeExport(), title = '复现 ' + f.field;
  const about: ReproAbout = { field: f.field, where: WHERE_LABEL[f.where], request: r.method.toUpperCase() + ' ' + r.url.split(/[?#]/)[0] };
  const file = (m: Repro): { name: string; text: string } => ({ name: '复现_' + (f.field.replace(/[^\w-]+/g, '_') || '字段') + '.js', text: m.code });
  const good = (m: Repro, count: number): void => showExport(title, [
    { kind: 'ok', text: '用抓到的 ' + count + ' 个请求核对过：这份代码算出的 ' + f.field + ' 和页面的逐字相同' },
    { kind: 'info', text: m.libs.length ? '存成 .js，先 npm install ' + libNames(m.libs).join(' ') + '，再用 node 运行' : '存成 .js 直接用 node 运行，不用装别的库' },
  ], file(m));
  let why = '';
  if (n.pipe) {
    const { root, samples, clocks } = n.pipe, mine = f.value.trim();
    const all = [...samples.filter((s) => s.value === mine), ...samples.filter((s) => s.value !== mine)].flatMap((sample: IrSample): ReproCase[] => {
      const now = clocks.get(sample.value.trim()) ?? sample.time, got = runPipeline(root, sample, { clock: now });
      return 'error' in got || (root.op === 'urlencode' ? got.trace.get(root.of) : got.value) !== sample.value ? [] : [{ sample, now }];
    });
    const made = pipelineRepro(root, all, about), whole = pipelineRepro(root, all, about, all.length);
    if ('code' in made && 'code' in whole) {
      showExport(title, [{ kind: 'info', text: '正在用抓到的 ' + all.length + ' 个请求核对这份代码…' }], file(made));
      why = await check(whole, all.map((c) => c.sample.value));
      if (!alive()) return;
      if (!why) { good(made, all.length); return; }
      rtLog('warn', '复现代码：' + f.field + ' 一步一步写的脚本没有通过核对：' + why);
    } else why = 'no' in made ? made.no : '';
  }
  // 一步一步写不成的（重算找到的拼法、有特别写法的）：用「导出这一轮」给采集器写的那种函数
  showExport(title, [{ kind: 'info', text: '正在用抓到的请求核对…' }], null);
  const added = [...riverAdded(r, hostOf(r.url))].filter(([name, where]) => name !== f.field && where.includes(WHERE_LABEL.query)).map(([name]) => name);
  for (const skip of added.length ? [[], added] : [[]]) {
    try {
      const got = await signerFor(n, r, skip, [], undefined, true);
      if (!alive()) return;
      if ('no' in got) { why = got.no; continue; }
      const made = signerRepro(got.signer, about), bad = await check(made, got.signer.tests.map((t) => String(t.expect[f.field])));
      if (!alive()) return;
      if (!bad) { good(made, got.signer.verified.samples); return; }
      why = bad;
    } catch (e) { why = errText(e); }
  }
  if (alive()) showExport(title, [{ kind: 'bad', text: '没能写成复现代码：' + (why || '不知道哪里出错了') }], null);
}
