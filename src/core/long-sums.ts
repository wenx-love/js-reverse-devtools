/**
 * 几千项的 a + b + c + …：Babel 的解析、遍历、生成都是一层套一层地递归，5000～8000 项就把栈用完（AAEncode、JJEncode 的每个字符要好几项）。
 *
 * 2026-12-26 功能缺口第 2 步。先按词法把这种长串改写成一次调用 __ob_sum__(a, b, c, …)，参数是平的，解析不递归；
 * mini-interpreter.ts 认得这个名字，照样从左往右一项项相加。只给解包用，不给还原视图：改写过的代码不会出现在右栏。
 * 同一层里混着减号的不动（加减的先后不能变）；看不准的写法（模板字符串）整份放弃。
 */
import { SUM } from './mini-interpreter.js';

export interface FlatSums {
  code: string;
  /** 改写后的位置 → 原文位置 */
  toOriginal(pos: number): number;
}

const ID = /[\p{ID_Start}$_\\][\p{ID_Continue}$\u200c\u200d\\]*/uy;
const NUMBER = /(?:0[xX][\da-fA-F]+|0[oO][0-7]+|0[bB][01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)n?/y;
const SPACE = /(?:[\s\ufeff]+|\/\/[^\n\r\u2028\u2029]*|\/\*[^]*?\*\/)+/y;
const STRING = /"(?:[^"\\\n\r]|\\[^])*"|'(?:[^'\\\n\r]|\\[^])*'/y;
const REGEX = /\/(?:[^/\\[\n\r]|\\.|\[(?:[^\]\\\n\r]|\\.)*\])+\/[a-z]*/y;
const PUNCT = /=>|\.\.\.|>>>=|<<=|>>=|>>>|\*\*=|&&=|\|\|=|\?\?=|===|!==|\?\.(?!\d)|\+\+|--|&&|\|\||\?\?|[-+*/%&|^<>=!]=|\*\*|<<|>>|[-+*/%&|^<>=!~?:;,.(){}[\]]/y;
/** 后面跟的是操作数的关键字；其中一元的（typeof x + y）仍在同一项里 */
const UNARY_WORDS = new Set(['typeof', 'void', 'delete', 'new']);
const BREAK_WORDS = new Set(['return', 'throw', 'case', 'else', 'do', 'in', 'of', 'instanceof', 'var', 'let', 'const', 'yield', 'await', 'default', 'extends']);
const SAME_LEVEL = new Set(['*', '/', '%', '**', '.', '?.', '!', '~', '++', '--']);

interface Chain { start: number; pluses: number[]; plain: boolean }

/** 有长串时返回改写过的代码；没有、或者看不准：null。min：一串至少多少项 */
export function flattenLongSums(source: string, min = 300): FlatSums | null {
  /** 每一层括号一条正在数的串 */
  const stack: Chain[] = [{ start: -1, pluses: [], plain: true }];
  const edits: { at: number; insert: string; drop: number }[] = [];
  /** 上一个记号能不能当操作数的结尾，它在哪结束 */
  let ended = false, end = 0;
  const close = (): void => {
    const c = stack[stack.length - 1];
    if (c.plain && c.start >= 0 && c.pluses.length >= min) {
      edits.push({ at: c.start, insert: SUM + '(', drop: 0 });
      for (const p of c.pluses) edits.push({ at: p, insert: ',', drop: 1 });
      edits.push({ at: end, insert: ')', drop: 0 });
    }
    stack[stack.length - 1] = { start: -1, pluses: [], plain: true };
  };
  const begin = (at: number): void => { const c = stack[stack.length - 1]; if (c.start < 0) c.start = at; };
  const take = (re: RegExp, at: number): string | null => { re.lastIndex = at; return re.exec(source)?.[0] ?? null; };

  for (let i = 0; i < source.length;) {
    const space = take(SPACE, i);
    if (space) { i += space.length; continue; }
    const c = source[i];
    let word: string | null = null;
    if (c === '`') return null;
    if (c === '"' || c === "'") word = take(STRING, i);
    else if (/[\d.]/.test(c) && /^\.?\d/.test(source.slice(i, i + 2))) word = take(NUMBER, i);
    else if (c === '/' && !ended) word = take(REGEX, i);
    if (word) { if (ended) close(); begin(i); i += word.length; ended = true; end = i; continue; }
    const id = take(ID, i);
    if (id) {
      if (BREAK_WORDS.has(id)) { close(); ended = false; i += id.length; end = i; continue; }
      // 上一个记号已经是操作数的结尾，又来一个：换行分开的两句，或者 if (x) y
      if (ended && source[end - 1] !== '.') close();
      begin(i);
      i += id.length;
      ended = !UNARY_WORDS.has(id);
      end = i;
      continue;
    }
    const p = take(PUNCT, i);
    if (!p) return null;
    const top = stack[stack.length - 1];
    if (p === '(' || p === '[' || p === '{') {
      if (p === '{' && ended) close();
      begin(i);
      stack.push({ start: -1, pluses: [], plain: true });
      ended = false;
    } else if (p === ')' || p === ']' || p === '}') {
      if (stack.length < 2) return null;
      close();
      stack.pop();
      ended = true;
    } else if ((p === '++' || p === '--') && ended) { /* 后缀：还是操作数的结尾 */
    } else if (p === '+' && ended) { top.pluses.push(i); ended = false;
    } else if (p === '-' && ended) { top.plain = false; ended = false;
    } else if (p === '+' || p === '-' || SAME_LEVEL.has(p)) { begin(i); ended = false;
    } else { close(); ended = false; }
    i += p.length;
    end = i;
  }
  if (stack.length !== 1) return null;
  close();
  if (!edits.length) return null;
  // 同一处先插右括号、再插左括号（一串正好接着另一串时）
  const order = edits.map((e, i) => ({ ...e, i })).sort((a, b) => a.at - b.at || Number(b.insert === ')') - Number(a.insert === ')') || a.i - b.i);
  let code = '', at = 0;
  /** 每处改动之后：改写后的位置、原文位置 */
  const marks: [number, number][] = [[0, 0]];
  for (const e of order) {
    code += source.slice(at, e.at) + e.insert;
    at = e.at + e.drop;
    marks.push([code.length, at]);
  }
  code += source.slice(at);
  return {
    code,
    toOriginal(pos) {
      let lo = 0, hi = marks.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (marks[mid][0] <= pos) lo = mid; else hi = mid - 1; }
      const [to, from] = marks[lo], next = marks[lo + 1];
      // 落在插进去的文字里：算到那一处
      return next ? Math.min(from + pos - to, next[1]) : from + pos - to;
    },
  };
}
