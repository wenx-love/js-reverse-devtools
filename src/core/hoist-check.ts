/**
 * eval("var x = 1; function f() {…}") 换成代码以后，x、f 的声明会提到函数（脚本）的开头：执行到 eval 之前就有了。
 * 前面的代码看得到这个差别的，不能展开（2026-12-26 DeepSeek 复核 F2-06）。
 * 最外层的声明还会变成 window 的属性：Object.keys(window)、for (k in window)、`x` in window 这些看得出多了一个；
 * eval 声明的变量能 delete，直接写出来的删不掉（R3-02、R3-03）。
 */
import * as t from '@babel/types';
import { constantText, type GlobalFlow } from './global-flow.js';
import { someNode } from './quick-walk.js';

/** 一段代码里出现的名字：ids 当变量用的，props 属性名，strings 整个就是一个名字的文字（"x"、`x`、"a" + "b"）；evals 有直接 eval / with */
interface Seen { ids: Set<string>; props: Set<string>; strings: Set<string>; evals: boolean }
const cache = new WeakMap<t.Node, Seen>();
function look(root: t.Node, skip: t.Node | null = null): Seen {
  const had = skip ? undefined : cache.get(root);
  if (had) return had;
  const out: Seen = { ids: new Set(), props: new Set(), strings: new Set(), evals: false };
  const visit = (n: any): void => {
    if (!n || n === skip) return;
    if (n.type === 'Identifier') { out.ids.add(n.name); return; }
    if (n.type === 'StringLiteral') { if (n.value.length < 200) out.strings.add(n.value); return; }
    if (n.type === 'TemplateLiteral' || n.type === 'BinaryExpression' || n.type === 'TaggedTemplateExpression') { const s = constantText(n); if (s !== null && s.length < 200) out.strings.add(s); }
    if (n.type === 'WithStatement' || (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'eval')) out.evals = true;
    const plainKey = ((t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) && !n.computed) ? 'property'
      : ((t.isObjectMember(n) || t.isClassProperty(n) || t.isClassMethod(n)) && !n.computed && !(t.isObjectProperty(n) && n.shorthand)) ? 'key' : null;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) {
      const c = n[k];
      if (k === plainKey) { if (t.isIdentifier(c)) out.props.add(c.name); else if (t.isStringLiteral(c)) out.props.add(c.value); continue; }
      if (Array.isArray(c)) c.forEach(visit); else visit(c);
    }
  };
  visit(root);
  if (!skip) cache.set(root, out);
  return out;
}
/** 执行这一句的时候会不会调用别的函数（函数体里的不算，那要等调用才执行） */
function calls(root: t.Node): boolean {
  let hit = false;
  const visit = (n: any): void => {
    if (!n || hit || t.isFunction(n)) return;
    if (t.isCallExpression(n) || t.isNewExpression(n) || t.isOptionalCallExpression(n) || t.isTaggedTemplateExpression(n) || t.isAwaitExpression(n) || t.isYieldExpression(n)) { hit = true; return; }
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const c = n[k]; if (Array.isArray(c)) c.forEach(visit); else visit(c); }
  };
  visit(root);
  return hit;
}

export interface HoistInput {
  vars: Set<string>;
  fns: Set<string>;
  /** 从 Program 到那个 eval 的调用 */
  parents: t.Node[];
  /** eval 所在的语句 */
  stmt: t.Node;
  /** 前面的语句都在解释器里真的执行过：没有碰过页面环境 */
  proven: boolean;
  /** 前面已经解开的 eval 语句，里面是什么代码 */
  known: Map<t.Node, t.Node>;
  /** 要展开的代码 */
  code: t.Node;
  /** 全局对象流到了哪里；最外层的才用得到 */
  flow: () => GlobalFlow;
}
/** delete x、delete window.x */
const deletes = (root: t.Node, names: string[]): boolean => someNode(root, (n) => {
  if (n.type !== 'UnaryExpression' || n.operator !== 'delete') return false;
  let x = n.argument;
  while (x.type === 'ParenthesizedExpression') x = x.expression;
  return names.includes(t.isMemberExpression(x) ? (x.computed ? constantText(x.property) : t.isIdentifier(x.property) ? x.property.name : null) ?? '' : x.name);
});
/** 展开以后执行结果会变的原因；不会变：null */
export function hoistTrouble({ vars, fns, parents, stmt, proven, known, code, flow }: HoistInput): string | null {
  const names = [...vars, ...fns];
  if (!names.length) return null;
  const holder = [...parents].reverse().find((n) => t.isFunction(n) || t.isProgram(n)) as t.Function | t.Program;
  const top = t.isProgram(holder), list: t.Statement[] = t.isProgram(holder) ? holder.body : t.isBlockStatement(holder.body) ? holder.body.body : [];
  const early = (k: string): string => '里面声明的 ' + k + ' 展开以后会提前到开头，别处的代码看得出来';
  const gone = '里面声明的 ' + names[0] + ' 后来会被 delete，直接写出来的声明删不掉';
  if (deletes(code, names) || (!top && deletes(holder, names))) return gone;
  if (!list.includes(stmt as t.Statement)) {
    if (top) return '写在条件、循环或者块里，' + early(names[0]);
    const rest = look(holder, stmt), k = names.find((x) => rest.ids.has(x));
    return k ? early(k) : rest.evals ? '同一个函数里还有别的 eval，' + early(names[0]) : null;
  }
  const at = list.indexOf(stmt as t.Statement);
  // 函数声明本身不执行，前面有调用才可能先跑到
  const before: t.Node[] = [...(top ? [] : (holder as t.Function).params), ...list.slice(0, at).filter((s) => !t.isFunctionDeclaration(s)).map((s) => known.get(s) ?? s)];
  const ran = !proven && before.some(calls), seen = before.map((n) => look(n));
  if (!proven && seen.some((s) => s.evals)) return '前面还有没解开的 eval，' + early(names[0]);
  for (const k of names) {
    const isFn = fns.has(k);
    // 真的执行过、又没有报错的最外层语句，读不到还没声明的名字；写了同名的全局变量，对 var 没有影响
    if (seen.some((s) => s.ids.has(k)) && !(proven && top && !isFn)) return early(k);
    if (top && seen.some((s) => s.strings.has(k) || (isFn && s.props.has(k)))) return early(k);
  }
  if (top) {
    const inside = (n: t.Node, s: t.Node): boolean => n.start! >= s.start! && n.end! <= s.end!;
    for (const o of flow().observers(new Set(names), fns)) {
      if (o.always) return gone;
      // 还没有执行到的、写在后面的不要紧
      if (!proven && list.some((s, i) => (t.isFunctionDeclaration(s) ? ran : i < at) && inside(o.at, s))) return '前面查过 window 上有哪些属性，' + early(names[0]);
    }
  }
  if (!ran) return null;
  const later = list.filter((s) => t.isFunctionDeclaration(s)).map((s) => look(s)), k = names.find((x) => later.some((s) => s.ids.has(x)));
  if (k) return early(k);
  // 最外层的函数是全局的：前面调用的代码（可能在别的脚本里）会提前用到新的这个
  const f = [...fns][0];
  return top && f ? '前面执行过别的代码，' + early(f) : null;
}
