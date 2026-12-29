/**
 * 命令行：还原一份本地的脚本文件，不用浏览器。
 *   npm run cli -- <输入.js> [输出.js] [--keep-names] [--trust-eval]
 *
 * 用的是面板「还原后代码」那一套（src/core/offline-recover.ts）。解码在单独的进程、空的沙箱里做（scripts/lib/node-sandbox.ts），
 * 文件里的代码拿不到 Node 的东西。没有页面可以核对：两遍算出的值相同才换，引用页面环境的解码函数保留原样并写明原因。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { recoverOffline } from '../src/core/offline-recover.js';
import { runInNodeSandbox } from './lib/node-sandbox.js';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('-')));
const [inputPath, outputPath] = args.filter((a) => !a.startsWith('-'));
const known = ['--keep-names', '--trust-eval', '--help'];
const unknown = [...flags].filter((f) => !known.includes(f));

if (!inputPath || unknown.length || flags.has('--help')) {
  if (unknown.length) console.error('不认识的选项：' + unknown.join(' '));
  console.error('用法：npm run cli -- <输入.js> [输出.js] [--keep-names] [--trust-eval]\n'
    + '  --keep-names  不改看不出意思的变量名\n'
    + '  --trust-eval  脚本里有内容读不出来的 eval 时，当它不会改写解码函数');
  process.exit(flags.has('--help') && !unknown.length ? 0 : 1);
}
if (!existsSync(resolve(inputPath))) { console.error('找不到文件：' + inputPath); process.exit(1); }

const code = readFileSync(resolve(inputPath), 'utf-8');
const out = outputPath || (/\.[cm]?js$/i.test(inputPath) ? inputPath.replace(/(\.[cm]?js)$/i, '.recovered$1') : inputPath + '.recovered.js');

async function main(): Promise<void> {
  console.log(`正在还原 ${inputPath}（${code.length} 个字符）`);
  const t0 = performance.now();
  const r = await recoverOffline(code, { sandboxEval: (c) => runInNodeSandbox(c), readableNames: !flags.has('--keep-names'), trustEval: flags.has('--trust-eval') });
  writeFileSync(resolve(out), r.code, 'utf-8');

  for (const u of r.unpacked) console.log(`\n解包：${u.kind}，${u.layers} 层，解出 ${u.code.length} 个字符${u.setup ? `，前面只给它做准备的 ${u.setup} 句去掉了` : ''}`);
  for (const u of r.view.changes.filter((c) => c.rule === 'unpacked')) console.log(`\n${u.replaced.slice(0, u.replaced.indexOf('）：') + 1)}`);
  if (r.view.unpackRejections.length) console.log('\n没有解开的打包代码：\n' + r.view.unpackRejections.map((x) => `  第 ${x.line} 行：${x.reason}`).join('\n'));
  if (r.view.plainReason) console.log('\n没有化简：' + r.view.plainReason);
  if (r.unpacked.length) console.log('下面的行号都是解开以后那份代码里的');
  console.log(r.notSearched ? '\n没有找解码函数：' + r.notSearched : `\n解码函数：${r.decoders.length} 个`);
  for (const d of r.decoders) {
    console.log(`  ${d.name}：${d.calls} 个调用，换成值 ${d.replaced} 个`);
    if (d.note) console.log('    ' + d.note);
    for (const why of d.reasons.slice(0, 5)) console.log('    ' + why);
    if (d.reasons.length > 5) console.log(`    另外 ${d.reasons.length - 5} 种原因没有列出`);
  }
  if (r.replaced) console.log('  这些值在隔离的沙箱里算出来，没有和页面核对过');
  const stat = r.view.changes.filter((c) => c.kind === 'static').length;
  console.log(`其他还原：${stat} 处`);
  console.log(`用时 ${((performance.now() - t0) / 1000).toFixed(2)} 秒\n输出：${out}`);

  // 进制、布尔这种每处都有的不列，先看解出来的
  const shown = r.view.changes.filter((c) => c.rule !== 'hex-number' && c.rule !== 'boolean-literal').slice(0, 20);
  if (shown.length) {
    const cut = (s: string): string => { const x = s.replace(/\s+/g, ' '); return x.length > 80 ? x.slice(0, 77) + '…' : x; };
    console.log(`\n前 ${shown.length} 处（共 ${r.view.changes.length} 处）：`);
    for (const c of shown) console.log(`  ${c.line > 0 ? c.line + ':' + c.column : '—'}  ${cut(c.original)}  →  ${cut(c.replaced)}`);
  }
}

main().catch((e) => { console.error('没有还原成功：' + (e?.message ?? e)); process.exit(1); });
