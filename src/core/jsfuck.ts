/**
 * 只用 [ ] ( ) ! + 六个字符写的代码（JSFuck）：不建语法树，边读边算。
 * 一个字符要写几十到几千个记号，几 KB 的代码就是几 MB，Babel 解析会用完栈或者内存（2026-12-26 功能缺口第 2 步）。
 */
import type { Interp } from './mini-interpreter.js';
import { bail, Obj, type Value } from './mini-values.js';
import * as t from '@babel/types';

/** 整份代码只有这六个字符（和空白、分号），而且真的在用它们拼东西 */
export const isJsfuck = (source: string): boolean => /^[\s;]*[[(!+][[\]()!+\s]*[\s;]*$/.test(source) && source.length >= 20 && /\[\]/.test(source);

/** 算出最外面要执行的那段文字（抛 HandOver）；只是拼出一个字符串、没有执行的，返回那个值 */
export function runJsfuck(source: string, m: Interp): Value {
  let i = 0, end = source.length;
  while (end > 0 && /[\s;]/.test(source[end - 1])) end--;
  const skip = (): void => { for (;;) { const c = source.charCodeAt(i); if (c === 32 || c === 10 || c === 13 || c === 9 || (c === 59 && i === 0)) i++; else return; } };
  let depth = 0;

  const sum = (): Value => {
    if (++depth > 400) bail('limit', '嵌套太深');
    let v = unary();
    for (skip(); source[i] === '+' && i < end; skip()) { i++; v = m.binary('+', v, unary()); }
    depth--;
    return v;
  };
  const unary = (): Value => {
    // !、+ 从里往外作用：先收起来
    const ops: string[] = [];
    for (skip(); source[i] === '+' || source[i] === '!'; skip()) {
      if (source[i] === '+' && source[i + 1] === '+') bail('other', '用到了 ++');
      ops.push(source[i++]);
    }
    let v = postfix(ops.length === 0 && depth === 1);
    for (let k = ops.length - 1; k >= 0; k--) v = ops[k] === '!' ? !m.truthy(v) : m.num(v);
    return v;
  };
  const expect = (c: string): void => { skip(); if (source[i] !== c) bail('other', '第 ' + (i + 1) + ' 个字符处不是 JSFuck 的写法'); i++; };
  const postfix = (outer: boolean): Value => {
    const from = i;
    let self: Value, v: Value;
    if (source[i] === '(') { i++; v = sum(); expect(')'); } else if (source[i] === '[') { i++; skip(); if (source[i] === ']') v = m.array([]); else v = m.array([sum()]); expect(']'); } else return bail('other', '第 ' + (i + 1) + ' 个字符处不是 JSFuck 的写法');
    for (skip(); i < end; skip()) {
      if (source[i] === '[') { i++; const k = m.str(sum()); expect(']'); self = v; v = m.get(v, k); } else if (source[i] === '(') {
        i++;
        skip();
        const args = source[i] === ')' ? [] : [sum()];
        expect(')');
        if (!(v instanceof Obj && v.callable)) return m.fail('TypeError', 'not a function');
        // 从头到尾就是这一个调用：它执行的就是藏起来的代码
        const alone = outer && i >= end && !source.slice(0, from).trim();
        v = m.dispatch(v, self, args, t.identifier('jsfuck'), m.root, alone);
        self = undefined;
      } else break;
    }
    return v;
  };
  const v = sum();
  skip();
  if (i < end) bail('other', '第 ' + (i + 1) + ' 个字符处不是 JSFuck 的写法');
  return v;
}
