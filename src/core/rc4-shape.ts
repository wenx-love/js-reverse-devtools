/**
 * 2027-01-01 JSVMP 升级第 5 步：认 RC4。它没有特征常量，按写法找、再用固定的密钥和明文核对：
 * 函数里有「异或上 S[(S[i] + S[j]) % 256]」的，在自己的机器（vm-machine.ts）里执行一遍，结果和标准的一样就是 RC4；不一样的是改过的，说明改了哪里。
 * 只用在从字节码翻出来的代码上：obfuscator.io 解码字符串的函数也是 RC4，普通脚本里认出来没有用。
 */
import * as t from '@babel/types';
import type { File } from '@babel/types';
import { rc4 } from './algo-kit.js';
import { Unit } from './vm-code.js';
import { Machine, Ref, State, type V } from './vm-machine.js';
import { walk } from './quick-walk.js';

export interface Rc4Found { start: number; name: string; standard: boolean; text: string }

const KEY = 'Key-2027', TEXT = 'Attack at dawn, plaintext 0123456789';
const mod256 = (n: t.Node | null | undefined): t.Expression | null => (t.isBinaryExpression(n) && ((n.operator === '%' && t.isNumericLiteral(n.right, { value: 256 })) || (n.operator === '&' && t.isNumericLiteral(n.right, { value: 255 }))) ? (n.left as t.Expression) : null);
/** S[x] 里的 S 是同一个变量 */
const cell = (n: t.Node | null | undefined): string | null => (t.isMemberExpression(n) && n.computed && t.isIdentifier(n.object) ? n.object.name : null);

/** 这个函数里（不进里面的函数）有没有密钥流那一步：… ^ S[(S[i] + S[j]) % 256]。给出 S 的名字 */
function streamTable(fn: t.Function): string | null {
  let hit: string | null = null;
  const go = (n: any): void => {
    if (!n || hit || typeof n.type !== 'string' || (t.isFunction(n) && n !== fn)) return;
    if (t.isBinaryExpression(n, { operator: '^' })) for (const s of [n.left, n.right]) {
      const S = cell(s), sum = S ? mod256((s as t.MemberExpression).property) : null;
      if (S && t.isBinaryExpression(sum, { operator: '+' }) && cell(sum.left) === S && cell(sum.right) === S) hit = S;
    }
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
  };
  go(fn.body);
  return hit;
}
/** 和标准的不同在哪：S 盒怎么排的、打乱时 j 怎么算的 */
function differences(fn: t.Function, S: string): string[] {
  const out: string[] = [];
  const flat = (n: t.Node): t.Node[] => (t.isBinaryExpression(n, { operator: '+' }) ? [...flat(n.left as t.Node), ...flat(n.right)] : [n]);
  const go = (n: any): void => {
    if (!n || typeof n.type !== 'string' || (t.isFunction(n) && n !== fn)) return;
    if (t.isAssignmentExpression(n, { operator: '=' })) {
      if (cell(n.left) === S && t.isIdentifier(n.right) && !t.isIdentifier((n.left as t.MemberExpression).property)) out.push('S 盒不是从 0 排到 255 的');
      if (cell(n.left) === S && !cell(n.right) && !t.isIdentifier(n.right) && t.isIdentifier((n.left as t.MemberExpression).property)) out.push('S 盒的初始值不是 0 到 255');
      // j = (j + S[i] + 密钥[i % 长度]) % 256
      const sum = mod256(n.right), terms = sum ? flat(sum) : [];
      if (sum && t.isIdentifier(n.left) && terms.length >= 2) {
        const keyed = terms.some((x) => /charCodeAt|%/.test(JSON.stringify(x, (k, v) => (k === 'loc' ? undefined : v)))), own = terms.filter((x) => t.isIdentifier(x, { name: (n.left as t.Identifier).name })).length, cells = terms.filter((x) => cell(x) === S).length;
        if (keyed && (terms.length !== 3 || own !== 1 || cells !== 1)) out.push('打乱 S 盒时 j 的算法多了别的项');
      }
    }
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
  };
  go(fn.body);
  return [...new Set(out)];
}

/** 函数给这几个参数算出什么；用到了外面的东西、算不下去的 null */
function runPure(unit: Unit, fn: t.Function, args: string[]): string | null {
  try {
    const m = new Machine(unit, { fuel: 400_000 }), st = new State(), code = unit.codeOf(fn), h = m.blank('fn');
    h.code = code;
    h.env = code.layout.up ? m.outerEnv(code.layout.up) : 0;
    const f = m.alloc(st, h), got = m.call(st, f, undefined, args as V[], null);
    void got;
    for (;;) { const s = m.run(st); if (s.k === 'loop') continue; if (s.k !== 'ret') return null; if (typeof s.v === 'string') return s.v; if (!(s.v instanceof Ref)) return null; const r = m.h(st, s.v); return r.cls === 'arr' ? String.fromCharCode(...m.itemsOf(r).map(Number)) : null; }
  } catch { return null; }
}

export function rc4In(ast: File): Rc4Found[] {
  const out: Rc4Found[] = [], fns: { fn: t.Function; S: string; name: string }[] = [];
  walk(ast, (n: any) => {
    const named = (fn: any, name: string): void => { if (t.isFunction(fn)) { const S = streamTable(fn); if (S && !fns.some((x) => x.fn === fn)) fns.push({ fn, S, name }); } };
    if (t.isFunctionDeclaration(n)) named(n, n.id?.name ?? '');
    else if (t.isVariableDeclarator(n) && t.isIdentifier(n.id)) named(n.init, n.id.name);
    else if (t.isAssignmentExpression(n)) named(n.right, t.isIdentifier(n.left) ? n.left.name : t.isMemberExpression(n.left) && t.isIdentifier(n.left.property) ? n.left.property.name : '');
    else if (t.isObjectProperty(n)) named(n.value, t.isIdentifier(n.key) ? n.key.name : t.isStringLiteral(n.key) ? n.key.value : '');
    else if (t.isFunctionExpression(n) || t.isArrowFunctionExpression(n)) named(n, '');
  });
  if (!fns.length) return out;
  const unit = new Unit(ast), want = (k: string, x: string): string => String.fromCharCode(...rc4(Uint8Array.from(k, (c) => c.charCodeAt(0)), Uint8Array.from(x, (c) => c.charCodeAt(0))));
  for (const { fn, S, name } of fns) {
    if (fn.start == null) continue;
    const a = runPure(unit, fn, [KEY, TEXT]), b = a === want(KEY, TEXT) ? a : runPure(unit, fn, [TEXT, KEY]), same = a === want(KEY, TEXT) || b === want(KEY, TEXT), diff = same ? [] : differences(fn, S);
    if (same) out.push({ start: fn.start, name, standard: true, text: 'RC4（标准的：用固定的密钥和明文核对过，' + (a === want(KEY, TEXT) ? '第 1 个参数是密钥' : '第 2 个参数是密钥') + '）' });
    else out.push({ start: fn.start, name, standard: false, text: '像 RC4' + (a !== null || b !== null ? '，但改过：用固定的密钥和明文算出来和标准的不同' : '，没能核对和标准的是不是一样') + (diff.length ? '；' + diff.join('、') : '') });
  }
  return out;
}
