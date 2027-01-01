/**
 * 没有暂停时导出、核对原文 [start, end) 这个函数，要在原文上看的几样。结果是普通数据，可以在线程之间传
 */
import type { File } from '@babel/types';
import { nestedFnRanges, pageFunctionAt, type PageFunctionRef } from './function-export.js';
import { outsideRefFor } from './response-decode.js';
import { fnRangeAt } from './decrypt-sites.js';

/** fn 原文里的这个函数（pageFunctionAt）；outside 从函数外面取到它的写法；fa 按定义位置找它要的（fnRangeAt）；nested 它里面嵌套的函数 */
export interface ExportStatic { at: [number, number]; fn: PageFunctionRef | null; outside: string | null; fa: ReturnType<typeof fnRangeAt>; nested: [number, number][] }

export function exportStatic(ast: File, code: string, start: number, end: number): ExportStatic {
  const fn = pageFunctionAt(ast, code, start, end);
  if (!fn) return { at: [start, end], fn: null, outside: null, fa: null, nested: [] };
  return { at: [start, end], fn, outside: outsideRefFor(ast, code, fn.start, fn.end), fa: fnRangeAt(ast, fn.start, fn.end), nested: nestedFnRanges(ast, fn.start, fn.end) };
}
