/**
 * 同一个线程里各处共用的语法树：同一份源码只解析一次，最近用过的留几份。
 *
 * 2026-12-29 实测（89 万字符的脚本，断点停下时面板卡 1.6 秒）：面板、验证、沙箱规划各有一份缓存，同一个脚本在同一个线程里解析两三遍；
 * 其中两份按脚本编号记，刷新页面后编号变了，一样的源码又从头解析。现在按内容认。
 *
 * 语法树连同 Babel 走过一遍后留在上面的路径、作用域，约是源码的 200 倍：留着的加起来不超过 KEEP_CHARS 个字符的源码，刚用的那一份总是留着
 * （DevTools 面板和它的 Worker 合用 4 GB，见 worker-budget.ts）。
 * 返回的语法树是共用的，只读：要改的自己另解析一份
 */
import type { File } from '@babel/types';
import { parseCode } from './parser.js';

export interface ScriptTree {
  source: string;
  /** 解析不了时为 null，原因在 error 里 */
  ast: File | null;
  error?: string;
}

const KEEP = 16;
const KEEP_CHARS = 5_000_000;
/** 最近用过的在前 */
const trees: ScriptTree[] = [];

export function scriptTree(source: string): ScriptTree {
  const i = trees.findIndex((x) => x.source === source);
  if (i >= 0) {
    const hit = trees[i];
    // 2026-12-06 nhsa：内容相同、但不是同一个字符串（Worker 里每条消息收到的是新复制的一份源码）时，上面的比较每次都从头比到尾
    // （3.4 MB 一次约 2 毫秒，验证 6 万个解码值就是 117 秒）。记下这一份：同一条消息里后面的比较只看是不是同一个字符串
    hit.source = source;
    if (i > 0) { trees.splice(i, 1); trees.unshift(hit); }
    return hit;
  }
  const tree: ScriptTree = { source, ast: null };
  try {
    tree.ast = parseCode(source);
  } catch (e: any) {
    tree.error = e && e.message ? e.message : String(e);
  }
  trees.unshift(tree);
  let chars = 0;
  for (const x of trees) chars += x.source.length;
  while (trees.length > 1 && (trees.length > KEEP || chars > KEEP_CHARS)) chars -= trees.pop()!.source.length;
  return tree;
}
