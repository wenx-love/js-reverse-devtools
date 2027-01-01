/**
 * 2027-01-01 JSVMP 升级：找字节码解释器，推出它的每条指令做什么。
 *
 * 先按样子挑地方（大的 switch、一长串和数字比较的 if / 三元、十几个函数组成的表），再从循环头开始用符号值执行一圈：
 * 变量都当成不知道的，条件算不出来就两边都走，每走到头一次就是一条指令。走的是解释器自己的代码，所以分发怎么写、取指经几层函数、
 * 操作数怎么打包、分支里夹着不会执行的循环，都不用另外写规则。
 *
 * 认定是虚拟机要同时满足：分叉的依据是「按指针从一串数里取出来的数」，指针在这一圈里往前走；
 * 推得出的指令里有足够多是栈或寄存器操作；有跳转（指针改成别处）。见 verdict。
 */
import * as t from '@babel/types';
import { Unit, Unsupported, type Code, type Layout } from './vm-code.js';
import { Fail, Machine, Ref, Res, State, isPrim, type H, type Prim, type Stop, type V } from './vm-machine.js';
import { Outer, edits, type Group } from './vm-outer.js';
import { parseCode } from './parser.js';

/** 一条路走到头 */
export interface Leaf {
  st: State;
  /** 选中之后执行的那一段源码（case、if 的一边、表里的函数） */
  node: t.Node | null;
  /** loop：回到分发的地方；ret / throw：解释器返回、抛出；out：出了循环；deep：条件太多，没走完 */
  end: 'loop' | 'ret' | 'throw' | 'deep' | 'fail';
  v: V;
  why: string;
  /** 依次判断过的条件。loop：是哪个循环要不要再转一圈；pick：处理代码自己的 switch，c 等于 of 里的 v（null 是都不等于）。处理代码里按操作数再分的 switch（不是选操作码的）也写成一个个条件 */
  conds: { c: Res; yes: boolean; loop?: t.Node; pick?: { v: Prim | null; of: Prim[] } }[];
  /** 选中的是哪个操作码：按哪个值分、分到了哪 */
  picks: { on: Res; v: Prim | null }[];
  /** 步数、条数用完了，这条路没有走：这个操作码做什么就说不准 */
  cut?: boolean;
  /** 选定操作码时的那份状态：换一个样本数再走一遍用（见 Probe.again） */
  root?: unknown;
}

/**
 * 分发的地方：循环头，或没有循环的函数（递归分发、被别处的循环调用）。
 * 分发单独写在一个函数里，操作码由参数传进来（execute(op)），或者循环要看它返回什么（while (step())）的，从调用它的那个循环开始走：
 * fn、loop 是那个循环，via 是从循环走到 at 要经过的函数
 */
export interface Site {
  fn: t.Function | t.Program; loop: t.Node | null; at: t.Node; kind: 'switch' | 'tree' | 'table';
  via?: t.Node[];
  /** 这样走推不出来时，换着试的走法 */
  alt?: Site[];
}

/**
 * 工作量按步数算，不按时间算（2027-01-01：按时间算，电脑一忙，同一份脚本就少认几条指令，甚至整个认不出来）。
 * 一步是执行机的一条小指令。实测：真实网站的解释器推一遍 900～2.9 万步；混淆得厉害的（字符串解码、代理函数、数字拆成算式）常见十几万，
 * 最多的一个 130 万；算外层变量的初值（解开字符串、字节码）最多 30 万步
 */
export const STEPS = {
  /** 一个分发的地方；其中找「按哪个值分发」那一段（实测最多 92 步） */
  site: 1_000_000, selector: 2_000,
  /** 函数表的假候选多（混淆器的代理对象、模块表）：合起来另有上限 */
  tables: 2_000_000,
  /** 算一个外层变量的初值；整份脚本合起来 */
  init: 1_000_000, inits: 4_000_000,
  /** 整份脚本里老规则没认出来的那些合起来 */
  all: 4_000_000,
};
export const CUT = { steps: '要走的路太多，没有走完（步数用完）', paths: '岔路太多，没有走完', long: '这一条要走的步数太多，没有走完' };

const FNS = (n: any): n is t.Function => t.isFunction(n);

// ── 按样子挑 ──

const isNum = (n: any): boolean => t.isNumericLiteral(n) || (t.isUnaryExpression(n) && n.operator === '-' && t.isNumericLiteral(n.argument));
/** case 后面写的：数字（0x10 ^ 0x14 这种几个数字算出来的也是）；常量的名字（Op.ADD、ADD） */
function labelKind(n: any, depth = 0): 'num' | 'name' | null {
  if (!n || depth > 8) return null;
  if (n.type === 'NumericLiteral') return 'num';
  if (n.type === 'UnaryExpression' && (n.operator === '-' || n.operator === '+' || n.operator === '~')) return labelKind(n.argument, depth + 1) === 'num' ? 'num' : null;
  if (n.type === 'BinaryExpression') return labelKind(n.left, depth + 1) === 'num' && labelKind(n.right, depth + 1) === 'num' ? 'num' : null;
  if (n.type === 'Identifier') return n.name === 'undefined' ? null : 'name';
  return n.type === 'MemberExpression' && (!n.computed || n.property.type === 'StringLiteral') ? 'name' : null;
}
/** case 后面写的是多少：数字、字符串，或者几个数字算出来的 */
function labelValue(n: any): Prim | undefined {
  if (n.type === 'UnaryExpression' || n.type === 'BinaryExpression') {
    const a = labelValue(n.argument ?? n.left), b = n.type === 'BinaryExpression' ? labelValue(n.right) : 0;
    if (typeof a !== 'number' || typeof b !== 'number') return undefined;
    switch (n.type === 'UnaryExpression' ? 'u' + n.operator : n.operator) { case 'u-': return -a; case 'u+': return a; case 'u~': return ~a; case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b; case '%': return a % b; case '^': return a ^ b; case '&': return a & b; case '|': return a | b; case '<<': return a << b; case '>>': return a >> b; case '>>>': return a >>> b; default: return undefined; }
  }
  return n.value;
}
/** 条件里拿来比较的数字（f(0x3b, x) 这种包了一层函数的也算） */
function numbersIn(test: any, depth = 0): number {
  if (!test || depth > 3) return 0;
  if (isNum(test)) return 1;
  // 压缩过的：if (op = code[pc++], op < 10)
  if (t.isSequenceExpression(test)) return numbersIn(test.expressions[test.expressions.length - 1], depth);
  if (t.isBinaryExpression(test)) return Math.min(1, numbersIn(test.left, depth + 1) + numbersIn(test.right, depth + 1));
  if (t.isCallExpression(test)) return test.arguments.some((a) => labelKind(a) === 'num') ? 1 : 0;
  if (t.isUnaryExpression(test)) return numbersIn(test.argument, depth + 1);
  if (t.isLogicalExpression(test)) return Math.max(numbersIn(test.left, depth + 1), numbersIn(test.right, depth + 1));
  return 0;
}
/** 一棵按数字比较分叉的树有几片叶子 */
function treeLeaves(n: any, seen: Set<t.Node>, depth = 0): number {
  if (!n || depth > 400) return 0;
  if (t.isBlockStatement(n)) { let s = 0; for (const x of n.body) s += treeLeaves(x, seen, depth + 1); return s; }
  if (t.isExpressionStatement(n)) return treeLeaves(n.expression, seen, depth);
  if (t.isReturnStatement(n)) return treeLeaves(n.argument, seen, depth);
  if (t.isSequenceExpression(n)) { let s = 0; for (const x of n.expressions) s += treeLeaves(x, seen, depth + 1); return s; }
  if (t.isIfStatement(n) || t.isConditionalExpression(n)) { if (!numbersIn(n.test)) return 0; seen.add(n); return Math.max(1, treeLeaves(n.consequent, seen, depth + 1)) + Math.max(n.alternate ? 1 : 0, treeLeaves(n.alternate, seen, depth + 1)); }
  if (t.isLogicalExpression(n) && n.operator !== '??') {
    // a === 1 && f() || a === 2 && g()
    if (numbersIn(n.left) && !t.isLogicalExpression(n.left)) { seen.add(n); return 1 + treeLeaves(n.right, seen, depth + 1); }
    const l = treeLeaves(n.left, seen, depth + 1), r = treeLeaves(n.right, seen, depth + 1);
    if (l + r) seen.add(n);
    return l + r;
  }
  return 0;
}

/**
 * 找分发的地方时顺便记下的，推的时候用：改成员的地方（X.y = …、X[i]++、delete X.y、X.push(…)）；
 * 把变量传给立即执行的函数、Object.assign 的地方；用 substr 一类的方法切过的名字
 */
const noted = new WeakMap<t.Node, { edits: t.Node[]; passed: t.Node[]; cuts: Set<string> }>();
const MUTATE = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);
/** 按位置从字符串、字节里取一段的方法 */
const READS = new Set(['charCodeAt', 'codePointAt', 'charAt', 'at', 'substr', 'substring', 'slice', 'getUint8', 'getInt8', 'getUint16', 'getInt16', 'getUint32', 'getInt32']);
/**
 * 内容不知道的字符串上用的几个方法，写成一格格取：parseInt(C.substr(p, 2), 16) 就是两格拼成一个数。
 * 用两个位置的差算长度：位置不知道，差是知道的
 */
const TEXT: Record<string, string> = Object.assign(Object.create(null), {
  substr: 'function (a, n) { var r = "", i = 0; for (; i < n; i++) r += this[a + i]; return r; }',
  substring: 'function (a, b) { var r = "", i = 0, n = b - a; for (; i < n; i++) r += this[a + i]; return r; }',
  slice: 'function (a, b) { var r = "", i = 0, n = b - a; for (; i < n; i++) r += this[a + i]; return r; }',
});
/** 一处调用：在哪个函数、哪个循环里，语法树上一级是什么；shift：f.call(this, …) 前面多出来的参数 */
interface Call { fn: any; loop: t.Node | null; n: any; up: any; shift: number }

/** 挑出像分发的地方。整份脚本只走一遍，大多数脚本到这里就没有候选了 */
export function sites(ast: t.File): Site[] {
  const out: Site[] = [], changed: t.Node[] = [], passed: t.Node[] = [], cuts = new Set<string>();
  noted.set(ast, { edits: changed, passed, cuts });
  /** case 写的是常量名字的（case Op.ADD）：普通代码里很多，取指的样子要看得出来才要 */
  const named = new Set<Site>();
  /** 每处调用：名字、所在函数、所在循环、调用、上一级、多出来的参数（六个一组） */
  const calls: any[] = [];
  const inTree = new Set<t.Node>();
  /** 有十几个函数的表：名字（变量名、属性名） */
  const tables = new Set<string>();
  const filled = new Map<string, number>();
  /** 在循环里调用过的、自己调用自己的函数名：没有循环的分发函数要在里面 */
  const inLoop = new Set<string>();
  const pend: { fn: t.Function | t.Program; loop: t.Node | null; n: any; name: string }[] = [];
  const nameOf = (n: any): string | null => (!n ? null : n.type === 'Identifier' ? n.name : n.type === 'MemberExpression' ? (!n.computed ? n.property.name ?? null : n.property.type === 'StringLiteral' ? n.property.value : null) : null);
  const isF = (n: any): boolean => !!n && (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression');
  const fnCount = (n: any): number => {
    if (!n) return 0;
    let k = 0;
    if (n.type === 'ArrayExpression') { if (n.elements.length >= 10) for (const e of n.elements) if (isF(e) || e?.type === 'Identifier') k++; } else if (n.type === 'ObjectExpression') { if (n.properties.length >= 10) for (const p of n.properties) if (p.type === 'ObjectMethod' || (p.type === 'ObjectProperty' && (isF(p.value) || p.value.type === 'Identifier'))) k++; }
    return k;
  };
  /** 下标像是取出来的操作码：不是写死的、也不是拿写死的参数算的（混淆器的字符串解码 f(0x1a)） */
  const fetched = (k: any): boolean => !isLit(k) && !(k.type === 'CallExpression' && k.arguments.length > 0 && k.arguments.every(isLit));
  const isLit = (n: any): boolean => n.type === 'StringLiteral' || n.type === 'NumericLiteral' || (n.type === 'UnaryExpression' && isLit(n.argument));
  const fnName = (fn: any, holder: any): string | null => fn.id?.name ?? (fn.type === 'ClassMethod' || fn.type === 'ObjectMethod' ? nameOf(fn.key) : holder ? (holder.type === 'VariableDeclarator' ? nameOf(holder.id) : holder.type === 'AssignmentExpression' ? nameOf(holder.left) : holder.type === 'ObjectProperty' ? nameOf(holder.key) : null) : null);
  const names = new Map<t.Node, string | null>();
  const tree = (n: any, fn: t.Function | t.Program, loop: t.Node | null): void => { const seen = new Set<t.Node>(); const k = treeLeaves(n, seen); for (const x of seen) inTree.add(x); if (k >= 12) out.push({ fn, loop, at: n, kind: 'tree' }); };
  const visit = (n: any, fn: any, loop: t.Node | null, up: any): void => {
    switch (n.type) {
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': case 'ObjectMethod': case 'ClassMethod': case 'ClassPrivateMethod': names.set(n, fnName(n, up)); fn = n; loop = null; break;
      case 'WhileStatement': case 'DoWhileStatement': case 'ForStatement': loop = n; break;
      case 'SwitchStatement': {
        let k = 0, w = 0;
        for (const c of n.cases) { const q = labelKind(c.test); if (q === 'num') k++; else if (q === 'name') w++; }
        // 两层分发：外面一层 case 不多，里面还有 switch
        if (k >= 2 && k < 10) for (const c of n.cases) for (const x of c.consequent) { const q = x.type === 'BlockStatement' ? x.body[0] : x; if (q?.type === 'SwitchStatement') for (const y of q.cases) if (labelKind(y.test) === 'num') k++; }
        if (k >= 10) out.push({ fn, loop, at: n, kind: 'switch' });
        else if (k + w >= 10) { const x: Site = { fn, loop, at: n, kind: 'switch' }; named.add(x); out.push(x); }
        break;
      }
      case 'IfStatement': case 'ConditionalExpression': if (!inTree.has(n) && numbersIn(n.test)) tree(n, fn, loop); break;
      case 'LogicalExpression': if (!inTree.has(n) && up?.type !== 'LogicalExpression' && (numbersIn(n.left) || n.left.type === 'LogicalExpression')) tree(n, fn, loop); break;
      case 'BlockStatement': case 'SequenceExpression': {
        // 一排平铺的：a === 1 && f(), a === 2 && g()；if (a === 1) …; if (a === 2) …
        const list: any[] = n.type === 'BlockStatement' ? n.body : n.expressions;
        if (list.length >= 12 && !inTree.has(n)) { const seen = new Set<t.Node>(); let k = 0; for (const x of list) if (treeLeaves(x, seen)) k++; if (k >= 12) { for (const x of seen) inTree.add(x); out.push({ fn, loop, at: n, kind: 'tree' }); } }
        break;
      }
      case 'VariableDeclarator': if (n.init) { if (n.id.type === 'Identifier' && fnCount(n.init) >= 10) tables.add(n.id.name); if (n.init.type === 'MemberExpression' && n.init.computed && fetched(n.init.property)) { const k = nameOf(n.init.object); if (k) pend.push({ fn, loop, n: n.init, name: k }); } } break;
      case 'ObjectProperty': case 'ClassProperty': if (n.value && fnCount(n.value) >= 10) { const k = nameOf(n.key); if (k) tables.add(k); } break;
      case 'AssignmentExpression': {
        const r = n.right, l = n.left;
        if (l.type === 'MemberExpression') changed.push(n);
        if (fnCount(r) >= 10) { const k = nameOf(l); if (k) tables.add(k); }
        if (l.type === 'MemberExpression' && l.computed && isF(r)) { const k = nameOf(l.object); if (k) filled.set(k, (filled.get(k) ?? 0) + 1); }
        if (r.type === 'MemberExpression' && r.computed && fetched(r.property)) { const k = nameOf(r.object); if (k) pend.push({ fn, loop, n: r, name: k }); }
        break;
      }
      case 'UpdateExpression': if (n.argument.type === 'MemberExpression') changed.push(n); break;
      case 'UnaryExpression': if (n.operator === 'delete' && n.argument.type === 'MemberExpression') changed.push(n); break;
      case 'CallExpression': {
        const c = n.callee;
        const name = nameOf(c);
        if (name && (loop || names.get(fn) === name)) inLoop.add(name);
        if (name && name !== 'call' && name !== 'apply' && !MUTATE.has(name)) calls.push(name, fn, loop, n, up, 0);
        if (n.arguments.length && (isF(c) || (c.type === 'MemberExpression' && (isF(c.object) || c.object.name === 'Object')))) passed.push(n);
        if (c.type === 'MemberExpression') {
          if (name && MUTATE.has(name)) changed.push(n);
          if (name && TEXT[name] && n.arguments.length && !isLit(n.arguments[0])) { const k = nameOf(c.object); if (k) cuts.add(k); }
          if (name === 'call' || name === 'apply') { const k = nameOf(c.object); if (k) calls.push(k, fn, loop, n, up, 1); }
          // Object.assign(H, { 十几个函数 })
          if (name === 'assign' && n.arguments.length > 1 && fnCount(n.arguments[1]) >= 10) { const k = nameOf(n.arguments[0]); if (k) tables.add(k); }
          const m = c.computed ? (fetched(c.property) ? c : null) : (name === 'call' || name === 'apply') && c.object.type === 'MemberExpression' && c.object.computed && fetched(c.object.property) ? c.object : null;
          const k = m ? nameOf(m.object) : null;
          if (k) pend.push({ fn, loop, n: m, name: k });
          if (name === 'push' && n.arguments.length && isF(n.arguments[0])) { const k2 = nameOf(c.object); if (k2) filled.set(k2, (filled.get(k2) ?? 0) + n.arguments.length); }
        }
        break;
      }
      default:
    }
    const keys = KEYS[n.type];
    if (!keys) return;
    for (let i = 0; i < keys.length; i++) { const v = n[keys[i]]; if (!v) continue; if (Array.isArray(v)) { for (let j = 0; j < v.length; j++) if (v[j]) visit(v[j], fn, loop, n); } else visit(v, fn, loop, n); }
  };
  visit(ast.program, ast.program, null, null);
  for (const [k, c] of filled) if (c >= 10) tables.add(k);
  // ── 分发单独写在一个函数里的：从调用它的循环开始走 ──
  const some = <T>(f: () => T): (() => T) => { let v: T | undefined; return () => (v ??= f()); };
  const fnsOf = some(() => { const m = new Map<string, any[]>(); for (const [x, k] of names) if (k) { const l = m.get(k); if (l) l.push(x); else m.set(k, [x]); } return m; });
  const callsOf = some(() => { const m = new Map<string, Call[]>(); for (let i = 0; i < calls.length; i += 6) { const c: Call = { fn: calls[i + 1], loop: calls[i + 2], n: calls[i + 3], up: calls[i + 4], shift: calls[i + 5] }, l = m.get(calls[i]); if (l) l.push(c); else m.set(calls[i], [c]); } return m; });
  /** 函数自己（不算里面的函数）一级级往下走 */
  const inside = (root: any, f: (n: any) => void): void => { const st: any[] = [root]; while (st.length) { const n = st.pop(); if (n !== root && FNS(n)) continue; f(n); for (const k of KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) { for (const e of v) if (e) st.push(e); } else if (v) st.push(v); } } };
  /** 一个函数里各个变量赋的是什么 */
  const given = new Map<any, Map<string, any[]>>();
  const assigned = (fn: any): Map<string, any[]> => {
    let m = given.get(fn);
    if (m) return m;
    given.set(fn, m = new Map());
    const put = (p: any, v: any): void => { if (!p || !v) return; for (const k of p.type === 'Identifier' ? [p.name] : p.type === 'ArrayPattern' || p.type === 'ObjectPattern' ? Object.keys(t.getBindingIdentifiers(p)) : []) { const l = m!.get(k); if (l) l.push(v); else m!.set(k, [v]); } };
    inside(fn, (n) => { if (n.type === 'VariableDeclarator') put(n.id, n.init); else if (n.type === 'AssignmentExpression') put(n.left, n.right); });
    return m;
  };
  /** 函数里有没有按位置取一格的读法 */
  const reading = new Map<any, boolean>();
  const reads = (fn: any): boolean => { let r = reading.get(fn); if (r === undefined) { r = false; reading.set(fn, r); inside(fn, (n) => { if ((n.type === 'MemberExpression' && n.computed && !isLit(n.property)) || (n.type === 'CallExpression' && READS.has(nameOf(n.callee) ?? ''))) r = true; }); reading.set(fn, r); } return r; };
  /** 这个式子的值是不是按位置取出来的：C[p++]、s.charCodeAt(i)、next()；变量看它在 fn 里赋的是什么 */
  const fetches = (e: any, fn: any, depth = 0): boolean => {
    let hit = false;
    inside(e, (n) => {
      if (hit || depth > 3) return;
      if (n.type === 'MemberExpression') hit = n.computed && !isLit(n.property);
      else if (n.type === 'CallExpression') { const k = nameOf(n.callee); hit = !!k && (READS.has(k) || (fnsOf().get(k) ?? []).slice(0, 6).some(reads)); } else if (n.type === 'Identifier') hit = (assigned(fn).get(n.name) ?? []).some((v) => v !== e && fetches(v, fn, depth + 1));
    });
    return hit;
  };
  /** 按哪个值分发 */
  const keyOf = (x: Site): any => { let n: any = x.at; if (x.kind === 'switch') return n.discriminant; if (x.kind === 'table') return n.property; for (;;) { if (n.type === 'BlockStatement') n = n.body.find((y: any) => treeLeaves(y, new Set())) ?? n.body[0]; else if (n.type === 'SequenceExpression') n = n.expressions.find((y: any) => treeLeaves(y, new Set())) ?? n.expressions[0]; else if (n.type === 'ExpressionStatement') n = n.expression; else if (n.type === 'LogicalExpression') n = n.left; else return n.type === 'IfStatement' || n.type === 'ConditionalExpression' ? n.test : n; } };
  /** 用到了 fn 的第几个参数（经过一两个变量的也算） */
  const paramsIn = (e: any, fn: any, depth = 0): Set<number> => {
    const r = new Set<number>();
    inside(e, (n) => { if (n.type !== 'Identifier') return; const i = fn.params.findIndex((p: any) => p.type === 'Identifier' && p.name === n.name); if (i >= 0) r.add(i); else if (depth < 2) for (const v of assigned(fn).get(n.name) ?? []) if (v !== e) for (const k of paramsIn(v, fn, depth + 1)) r.add(k); });
    return r;
  };
  /** 往上找调用它的循环，中间最多再隔两个函数（run → tick → execute）。first：直接调用它的那一处，操作码从那里传进来 */
  const climb = (x: Site): { site: Site; first: Call; used: boolean }[] => {
    const got: { site: Site; first: Call; used: boolean }[] = [], seen = new Set<any>([x.fn]);
    let round: { fn: any; via: t.Node[]; first: Call | null }[] = [{ fn: x.fn, via: [x.fn], first: null }];
    for (let k = 0; k < 3 && round.length; k++) {
      const next: typeof round = [];
      for (const q of round) {
        const name = names.get(q.fn), list = name ? callsOf().get(name) ?? [] : [];
        // 到处都在调用的名字（get、next），不是分发
        if (list.length > 60) continue;
        for (const c of list) {
          if (c.fn === q.fn) continue;
          const first = q.first ?? c;
          if (c.loop) { if (got.length < 4 && !got.some((y) => y.site.loop === c.loop)) got.push({ site: { fn: c.fn, loop: c.loop, at: x.at, kind: x.kind, via: q.via }, first, used: c.up?.type !== 'ExpressionStatement' && c.up?.type !== 'SequenceExpression' }); } else if (FNS(c.fn) && !seen.has(c.fn)) { seen.add(c.fn); next.push({ fn: c.fn, via: [...q.via, c.fn], first }); }
        }
      }
      round = next;
    }
    return got;
  };
  /** 没有循环的：自己取指的先照原来那样走（从函数开头走到返回）；操作码是传进来的，只能从调用它的循环走 */
  const settle = (x: Site): Site | null => {
    const key = keyOf(x), own = fetches(key, x.fn), direct = inLoop.has(names.get(x.fn) ?? ''), ps = own ? null : paramsIn(key, x.fn);
    const up = climb(x).filter((u) => FNS(u.site.fn) && (own ? u.used || !direct : (ps!.size ? [...ps!].some((i) => { const a = u.first.n.arguments[i + u.first.shift]; return !!a && fetches(a, u.first.fn); }) : fetches(key, u.site.fn)))).map((u) => u.site);
    const list = own || (!up.length && !named.has(x)) ? [...(direct ? [x] : []), ...up] : up;
    return list.length ? { ...list[0], ...(list.length > 1 ? { alt: list.slice(1) } : {}) } : null;
  };

  // 同一个循环里的几处（两层分发里面的几个 switch）：只留第一处，包着它的、在它后面的都算
  const one = new Map<t.Node, Site>();
  for (const x of out) { if (named.has(x)) continue; const k = x.loop ?? x.fn, o = one.get(k); if (!o) one.set(k, x); else if (x.at.start != null && o.at.start != null && x.at.start < o.at.start && x.at.end! >= o.at.end!) one.set(k, x); }
  for (const p of pend) if (tables.has(p.name) && !one.has(p.loop ?? p.fn)) one.set(p.loop ?? p.fn, { fn: p.fn, loop: p.loop, at: p.n, kind: 'table' });
  // case 写常量名字的：同一个循环里没有别的才算，免得占了真的那个的位置
  for (const x of named) { const k = x.loop ?? x.fn; if (!one.has(k) && FNS(x.fn) && (!x.loop || fetches(keyOf(x), x.fn))) one.set(k, x); }
  const list: Site[] = [], taken = new Map<t.Node, Site>();
  for (const x of one.values()) {
    if (!FNS(x.fn)) continue;
    const y = x.loop ? x : settle(x);
    if (!y || (y !== x && y.loop && one.has(y.loop))) continue;
    // 两个分发函数在同一个循环里调用的：先看前一个，推不出来再看后一个
    const o = y.loop ? taken.get(y.loop) : undefined;
    if (o) { o.alt = [...(o.alt ?? []), y, ...(y.alt ?? [])]; continue; }
    if (y.loop) taken.set(y.loop, y);
    list.push(y);
  }
  return list;
}
/**
 * 已经认出了解释器，同一份脚本里读同一份字节码（names：存字节码的变量）的别的循环：分支再少也算。
 * 每个函数自带一个解释器的，短函数只用到几条指令
 */
export function smallSites(ast: t.File, names: Set<string>, have: Set<t.Node>): Site[] {
  const out = new Map<t.Node, Site>();
  const reads = (n: any): boolean => { if (!n || typeof n.type !== 'string' || FNS(n)) return false; if (n.type === 'MemberExpression' && n.computed && n.object.type === 'Identifier' && names.has(n.object.name)) return true; for (const k of KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v) ? v.some(reads) : v && reads(v)) return true; } return false; };
  const visit = (n: any, fn: any, loop: t.Node | null): void => {
    if (FNS(n)) { fn = n; loop = null; } else if (t.isWhileStatement(n) || t.isDoWhileStatement(n) || t.isForStatement(n)) loop = n;
    else if (loop && FNS(fn) && !have.has(loop) && !out.has(loop)) {
      if (t.isSwitchStatement(n) && n.cases.some((c) => isNum(c.test)) && reads(loop)) out.set(loop, { fn, loop, at: n, kind: 'switch' });
      else if ((t.isIfStatement(n) || t.isConditionalExpression(n)) && numbersIn(n.test) && reads(loop)) out.set(loop, { fn, loop, at: n, kind: 'tree' });
      else if (t.isLogicalExpression(n) && numbersIn(n.left) && reads(loop)) out.set(loop, { fn, loop, at: n, kind: 'tree' });
    }
    for (const k of KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) { for (const e of v) if (e) visit(e, fn, loop); } else if (v) visit(v, fn, loop); }
  };
  visit(ast.program, ast.program, null);
  return [...out.values()];
}
const KEYS = t.VISITOR_KEYS as Record<string, string[] | undefined>;

/** 一条指令最多看几条岔路。实测：真实网站的解释器最多 69 条（小红书的调用指令） */
const PER_OP = 256;
/** 一个解释器一共最多看几条路 */
const MAX_LEAVES = 8000;
/**
 * 走了这么多步还没走完，停下来问要不要接着走；到四倍、十倍再各问一次。实测：真实网站的解释器整个走完最多 2.9 万步（小红书），
 * 混淆得厉害的（字符串解码、代理函数）一条指令就要一两千步，整个要十几万步
 */
export const PAUSE = 10_000;
/** 换一个样本数再走一遍，最多走几步 */
const RERUN = 100_000;

// ── 从分发的地方执行一圈 ──

/** 还没有走的一条路：make 时才复制状态 */
interface Job { make: () => State; conds: Leaf['conds']; /** 里面有几个是判断真假的（switch 不算） */ asked: number; picks: Leaf['picks']; /** 最近一个 switch 选的，不管是不是选操作码的 */ last: Leaf['picks'][number] | null; turns: Map<number, number>; node: t.Node | null; root: Job | null }

/** 一个变量（cell）存在哪：外层变量表的哪一格，或者哪个 cell 的哪个成员 */
type Loc = { env: number; slot: number } | { of: Res; key: string };

/** 一份脚本：外层变量、函数表只推一次，各个分发的地方共用 */
export class Session {
  readonly unit: Unit;
  readonly outer: Outer;
  readonly m: Machine;
  readonly locs = new Map<number, Loc>();
  readonly fns = new Map<t.Node, Ref>();
  /** 变量的写法（重名的带 $2）→ 是哪一格 */
  readonly roots = new Map<string, { layout: Layout; slot: number }>();
  /** 写死的表、函数、长字符串存在哪个变量里（写法，查 roots） */
  readonly held = new Map<number, string>();
  readonly heldText = new Map<string, string>();
  /** 一张表的变量名 */
  tableName(r: Res): string | null { const ref = r.a[0]; return (ref instanceof Ref ? this.held.get(ref.id) : this.heldText.get(this.m.tableText(r) ?? '')) ?? null; }
  private readonly taken = new Set<string>(['this']);
  /** 写死的长字符串，当成不知道的用的（要用 substr 一段段切）：写法 → 长度 */
  readonly lengths = new Map<string, number>();
  private readonly noted: { edits: t.Node[]; passed: t.Node[]; cuts: Set<string> };
  constructor(ast: t.File, readonly sites: Site[]) {
    this.unit = new Unit(ast);
    this.outer = new Outer(this.unit);
    this.noted = noted.get(ast) ?? { edits: [], passed: [], cuts: new Set() };
    if (noted.has(ast)) edits.set(this.unit, [...this.noted.edits, ...this.noted.passed]);
    for (const x of sites) for (const y of [x, ...(x.alt ?? [])]) this.outer.dispatch.add(y.loop ?? y.fn);
    this.m = new Machine(this.unit, { sym: true, outer: (l, k) => ({ v: this.variable(l, k) }) });
  }
  /** 还能用多少步算初值 */
  private left = STEPS.inits;
  private deep = 0;
  /** 算初值另外计步数：解开一大段字节码用的步数，不占推指令的 */
  apart<T>(f: () => T): T {
    if (this.deep) return f();
    const m = this.m, had = m.fuel, give = m.fuel = Math.max(0, Math.min(STEPS.init, this.left));
    this.deep++;
    try { return f(); } finally { this.deep--; this.left -= give - Math.max(0, m.fuel); m.fuel = had; }
  }
  /** 外层变量、解释器自己的变量的初值：函数、写死的数据用真的，别的当成不知道的 */
  variable(layout: Layout, slot: number): V {
    const got = this.apart(() => this.outer.value(this.m, layout, slot));
    if (got && this.keep(got.v, () => this.still(layout, slot)) && !this.sliced(got.v, layout.names[slot])) {
      if (got.v instanceof Ref) { if (!this.held.has(got.v.id)) this.held.set(got.v.id, this.pathOf(layout, slot)); } else if (typeof got.v === 'string' && got.v.length > 64 && !this.heldText.has(got.v)) this.heldText.set(got.v, this.pathOf(layout, slot));
      return got.v;
    }
    const path = this.pathOf(layout, slot);
    if (got && typeof got.v === 'string') this.lengths.set(path, got.v.length);
    const c = this.m.cell(path);
    this.locs.set(c.id, { env: this.m.outerEnv(layout), slot });
    return c;
  }
  /** 变量的写法：重名的后面带 $2、$3 */
  private pathOf(layout: Layout, slot: number): string {
    const name = layout.names[slot];
    let path = name, k = 1;
    while (this.taken.has(path)) path = name + '$' + ++k;
    this.taken.add(path);
    this.roots.set(path, { layout, slot });
    return path;
  }
  // ── 哪些地方会改 ──
  private index: { roots: Map<string, t.Node[]>; fields: Map<string, number>; within: Map<string, number> } | null = null;
  /** 改成员的地方按名字整理：roots 是最前面的变量名，fields 是改的那个属性（this.sp = …），within 是改它里面的东西（this.regs[i] = …） */
  private written(): NonNullable<Session['index']> {
    if (this.index) return this.index;
    const x = this.index = { roots: new Map<string, t.Node[]>(), fields: new Map<string, number>(), within: new Map<string, number>() };
    const keyOf = (n: any): string | null => (!n.computed ? n.property.name ?? null : n.property.type === 'StringLiteral' || n.property.type === 'NumericLiteral' ? String(n.property.value) : null);
    const up = (m: Map<string, number>, k: string | null): void => { if (k !== null) m.set(k, (m.get(k) ?? 0) + 1); };
    for (const e of this.noted.edits as any[]) {
      let n = e.type === 'AssignmentExpression' ? e.left : e.type === 'CallExpression' ? e.callee : e.argument;
      // X.push(…)：改的是 X 里面的东西
      if (e.type !== 'CallExpression') up(x.fields, keyOf(n));
      for (n = n.object; n?.type === 'MemberExpression'; n = n.object) up(x.within, keyOf(n));
      if (n?.type === 'Identifier') { const l = x.roots.get(n.name); if (l) l.push(e); else x.roots.set(n.name, [e]); }
    }
    return x;
  }
  /** 这个变量里的东西，定好初值以后不再改（里面的函数、分发的循环里都没有改它的） */
  private still(layout: Layout, slot: number): boolean {
    const name = layout.names[slot], at = layout.at[slot], scope = this.unit.scopeOf(at), home = t.isProgram(at) || FNS(at) ? at : this.unit.enclosingFunction(at);
    return !(this.written().roots.get(name) ?? []).some((e) => {
      const r = this.unit.resolve(this.unit.scopeAround(e), name);
      if (!r || r.scope !== scope) return false;
      if (this.unit.enclosingFunction(e) !== home) return true;
      for (let p: t.Node | null = e; p && p !== at; p = this.unit.parentOf(p)) if (this.outer.dispatch.has(p)) return true;
      return false;
    });
  }
  /** 这个名字的属性，整份脚本只在一个地方赋值（构造函数里）；里面的东西也没有别处改 */
  settled(name: string, v: V): boolean {
    const x = this.written();
    if (isPrim(v)) return (x.fields.get(name) ?? 0) <= 1;
    const h = v instanceof Ref ? this.m.h(new State(), v) : null;
    return !h || h.cls === 'fn' || !this.plain(h) || ((x.fields.get(name) ?? 0) <= 1 && !x.within.has(name));
  }
  /** 里面全是数字、字符串的数组、对象 */
  private plain(h: H): boolean { return h.cls === 'arr' ? !!h.data || this.m.itemsOf(h).every(isPrim) : h.cls === 'obj' && !h.acc && [...(h.props?.values() ?? [])].every(isPrim); }
  /** 写死的长字符串，代码里用 substr(位置, 2) 这样切着读的：当成不知道的变量，一格格取 */
  private sliced(v: V, name: string): boolean { return typeof v === 'string' && v.length > 32 && this.noted.cuts.has(name); }
  /** 这个值在解释的过程中不会变：函数、处理函数表、写死的数据。still：里面全是数的数组、对象，问一下后面还改不改 */
  keep(v: V, still: (() => boolean) | null = null): boolean {
    if (isPrim(v)) return v !== undefined && v !== null;
    if (!(v instanceof Ref)) return false;
    const st = new State(), h = this.m.h(st, v);
    if (h.cls === 'fn' || h.cls === 'nat' || h.cls === 'bound' || h.cls === 'glob') return true;
    const fn = (x: V): boolean => x instanceof Ref && ['fn', 'nat', 'bound'].includes(this.m.h(st, x).cls);
    if (h.cls === 'arr') { const n = this.m.lengthOf(h); if (!n) return false; if (h.data) return !still || still(); const it = this.m.itemsOf(h).filter((x) => x !== undefined); return it.length > 0 && (it.every(isPrim) ? n >= 4 && (!still || still()) : it.filter(fn).length * 2 >= it.length); }
    if (h.cls === 'obj') {
      const vs = [...(h.props?.values() ?? [])];
      if (vs.length > 0 && vs.some(fn)) return vs.every((x) => fn(x) || typeof x === 'string');
      // 常量表 { ADD: 1, SUB: 2 }：后面不再改的才算
      return vs.length >= 4 && !h.acc && vs.every(isPrim) && !!still && still();
    }
    if (h.cls === 'map') return !!h.map?.length && h.map.every(([, x]) => fn(x));
    return false;
  }
  private readonly texts = new Map<string, V | null>();
  /**
   * 内容不知道的字符串 C 上的 C.substr(p, 2)、C.slice(p, p += 2)：切几格写得出来的才算。
   * slice 数组也有：结果拿去 parseInt、接在字符串后面的才当字符串
   */
  slicer(st: State, name: string): V | null {
    const code = TEXT[name];
    if (!code) return null;
    const f = st.top, get = f.code.ins[f.ip - 1]?.n, call: any = get ? this.unit.parentOf(get) : null;
    if (!call || call.type !== 'CallExpression' || call.callee !== get) return null;
    const n: any = call.arguments[1], few = (x: any): boolean => x?.type === 'NumericLiteral' && x.value >= 1 && x.value <= 16;
    if (!(name === 'substr' ? few(n) : n?.type === 'AssignmentExpression' && n.operator === '+=' ? few(n.right) : n?.type === 'BinaryExpression' && n.operator === '+' && (few(n.right) || few(n.left)))) return null;
    if (name === 'slice') { const up: any = this.unit.parentOf(call), to = up?.type === 'CallExpression' && up.arguments[0] === call && up.callee.type === 'Identifier' ? up.callee.name : ''; if (!(to === 'parseInt' || to === 'Number' || to === 'parseFloat' || (up?.type === 'UnaryExpression' && up.operator === '+') || (up?.type === 'BinaryExpression' && up.operator === '+' && up.left.type === 'StringLiteral'))) return null; }
    let v = this.texts.get(name);
    if (v === undefined) {
      const fn = ((parseCode('(' + code + ')') as unknown as t.File).program.body[0] as t.ExpressionStatement).expression as t.FunctionExpression;
      this.unit.adopt(fn, this.unit.ast.program);
      this.texts.set(name, v = this.m.newBase(Object.assign(this.m.blank('fn'), { code: this.unit.codeOf(fn), env: 0 })));
    }
    return v;
  }
  closure(f: t.Function): V {
    const was = this.fns.get(f);
    if (was) return was;
    const code = this.unit.codeOf(f);
    const h = Object.assign(this.m.blank('fn'), { code, env: this.m.outerEnv(code.layout.up!) });
    const r = this.m.newBase(h);
    this.fns.set(f, r);
    return r;
  }
}

export class Probe {
  readonly m: Machine;
  readonly unit: Unit;
  readonly code: Code;
  /** 循环头在小指令里的位置；没有循环的函数是 -1 */
  readonly ip: number;
  readonly start: State;
  constructor(readonly ses: Session, readonly site: Site, steps = STEPS.site) {
    const m = this.m = ses.m, unit = this.unit = ses.unit, fn = site.fn, via = new Set(site.via ?? []);
    if (t.isProgram(fn)) throw new Fail('分发循环在脚本最外层');
    m.fuel = steps;
    m.isWord = null; m.pcCell = null;
    m.again = site.loop ? null : fn;
    // 别的解释器、解释器自己：不往里走；这一个从循环走到分发要经过的函数除外
    m.opaque = new Set(ses.sites.filter((x) => x.kind !== 'table').flatMap((x) => [x.fn, ...(x.via ?? [])]).filter((x) => !via.has(x)));
    this.code = unit.codeOf(fn);
    this.ip = -1;
    if (site.loop) for (const [ip, n] of this.code.loops) if (n === site.loop) this.ip = ip;
    if (site.loop && this.ip < 0) throw new Fail('找不到循环头');
    const layout = site.loop ? this.layoutAt(site.loop) : this.code.layout;
    const st = this.start = new State();
    const f = m.frame(this.code, m.outerEnv(layout), m.cell('this'), undefined, undefined);
    // 从循环开始走的：arguments 是什么不知道，不是没有
    if (site.loop) { f.ip = this.ip + 1; f.args = m.cell('arguments'); }
    else { const a = m.array(st, fn.params.map((p, i) => m.cell(t.isIdentifier(p) ? p.name : 'arg' + i))); m.w(st, a).isArgs = true; f.args = a; m.settle(st); }
    st.frames.push(f);
    const group = this.groupFor(fn), made = new Map<string, V | null>();
    m.method = (s, c, name) => {
      if (group && c.x === 'this') { if (!made.has(name)) made.set(name, this.member(group, name)); const v = made.get(name) ?? null; if (v !== null) return v; }
      return ses.slicer(s, name);
    };
    this.hooks = { method: m.method, opaque: m.opaque, again: m.again };
  }
  private readonly hooks: Pick<Machine, 'method' | 'opaque' | 'again'>;
  /** 后来又推过别的解释器以后，还照推这一个时的样子用机器（写说明是用到时才写的）。word、pc：哪些是字节码里的数，指针是哪个 */
  within<T>(word: Machine['isWord'], pc: Res | null, f: () => T): T {
    const m = this.m, was = { method: m.method, opaque: m.opaque, again: m.again, isWord: m.isWord, pcCell: m.pcCell, fuel: m.fuel };
    Object.assign(m, this.hooks, { isWord: word, pcCell: pc });
    try { return f(); } finally { Object.assign(m, was); }
  }
  /** 一个选择值是不是选操作码的（两层分发有两个）；别的 switch 是处理代码自己的，写成条件。modelOf 认出字节码以后给 */
  chooses: ((on: Res) => boolean) | null = null;
  /** 这个操作码再走一遍：循环几次、切几个由操作数定的，样本数换成 n */
  again(leaf: Leaf, n: number): Leaf[] {
    const j = leaf.root as Job | undefined, m = this.m, pin = m.pin;
    if (!j) return [];
    m.fuel = RERUN;
    m.pin = (st, v) => pin.call(m, st, v, n);
    try { return this.leaves(null, 0, { ...j, turns: new Map() }); } finally { m.pin = pin; }
  }
  private layoutAt(loop: t.Node): Layout { return (t.isFor(loop) ? this.unit.scopeOf(loop) : this.unit.scopeAround(loop)).layout; }
  /** this 是哪一组方法的：箭头函数、里面的函数用的是外面方法的 this */
  private groupFor(fn: t.Function | t.Program): Group | null {
    for (let f: t.Node | null = fn; f && !t.isProgram(f); f = this.unit.parentOf(f)) if (FNS(f)) { const g = this.ses.outer.groupOf(f); if (g) return g; if (!t.isArrowFunctionExpression(f)) return null; }
    return null;
  }
  private member(group: Group, name: string): V | null {
    const f = group.methods.get(name);
    if (f) return this.ses.closure(f);
    // 挂在原型上的（X.prototype.ops = {}; X.prototype.ops[3] = function…）
    if (group.owner) {
      const st = new State(), k = this.ses.apart(() => this.m.outerValue(group.owner!.layout, group.owner!.slot));
      const p = k instanceof Ref ? this.m.h(st, k).props?.get('prototype') : undefined;
      const v = p instanceof Ref ? this.m.h(st, p).props?.get(name) : undefined;
      if (v !== undefined && this.ses.keep(v)) return v;
    }
    const init = this.ses.outer.fieldInit(group, name);
    if (!init || !group.ctor) return null;
    try {
      const v = this.ses.apart(() => this.m.evalBase(this.unit.snippet(init, this.unit.scopeAround(init)), this.m.outerEnv(this.unit.scopeOf(group.ctor!).layout), this.m.cell('this')));
      // 构造函数里给的初值：写在别处的处理函数会改它的（this.sp++、vm.sp--），不能当成一直是这个数
      return this.ses.keep(v, () => this.ses.settled(name, v)) && this.ses.settled(name, v) ? v : null;
    } catch (e) { if (e instanceof Fail || e instanceof Unsupported) return null; throw e; }
  }
  /** cell 现在的值 */
  now(st: State, c: Res): V {
    const l = this.ses.locs.get(c.id);
    if (l && 'env' in l) { const h = this.m.h(st, l.env); return l.slot in h.list! ? h.list![l.slot] : c; }
    const m = /^(.*)(?:\.([^.[\]]+)|\[([^[\]]+)\])$/.exec(c.x as string);
    if (!m) return c;
    const up = this.m.cell(m[1]);
    const h = this.m.ext(st, up), k = m[2] ?? m[3];
    if (k === 'length') return h.len === undefined ? c : h.len;
    return h.props!.has(k) ? h.props!.get(k)! : c;
  }

  /**
   * 这条路上改过的变量。处理代码自己的临时变量不算：没有哪条路是先读后写的（没有建过 cell），
   * 也不在外层、没有被里面的函数用到
   */
  changes(st: State): { c: Res; v: V; /** 只有处理代码自己用：没有哪条指令用到它原来的值时，是临时变量 */ own: boolean }[] {
    const out: { c: Res; v: V; own: boolean }[] = [];
    for (const [id, h] of st.heap) {
      if (h.cls === 'env' && h.kind === 'outer') {
        const base = this.m.base.get(id)!;
        for (const k of Object.keys(h.list!)) {
          const slot = Number(k);
          // 底层没有的：没有先读过，是处理代码自己的临时变量；外层的、被里面的函数用到的除外
          const own = h.layout === this.code.layout && !this.usedInside(h.layout, slot);
          if (!(slot in base.list!)) { if (own) continue; base.list![slot] = this.ses.variable(h.layout!, slot); }
          const c = base.list![slot];
          if (c instanceof Res && h.list![slot] !== c) out.push({ c, v: h.list![slot], own });
        }
      } else if (h.cls === 'ext') {
        // 状态对象的成员、按固定下标用的格子（this.pc、d[7]）
        const last = new Map<Prim, V>();
        for (const [k, v] of h.map ?? []) if (isPrim(k)) last.set(k, v);
        for (const [k, v] of last) { const c = this.m.cell((h.self as Res).x + (typeof k === 'string' && !/^\d+$/.test(k) ? '.' + k : '[' + String(k) + ']')); if (v !== c) out.push({ c, v, own: false }); }
        if (h.nat === 'w' || h.len !== undefined) { const c = this.m.cell((h.self as Res).x + '.length'); if (h.len !== undefined && h.len !== c) out.push({ c, v: h.len, own: false }); }
      }
    }
    return out;
  }

  /** 走到过的处理代码：一条指令一个函数的，这些函数不算别的指令造出来的 */
  private readonly nodes = new Set<t.Node>();
  private ears: Map<string, t.Node[]> | null = null;
  /**
   * 当成临时变量不算的改动，别的指令造的函数会读它（一条存 v，另一条压入 function () { return v; }）：不是临时变量。
   * 处理代码自己写的回调（a.forEach(function (x) { b.push(x); })）不算
   */
  heard(c: Res, node: t.Node | null): boolean { const l = this.ses.locs.get(c.id); return !!l && 'env' in l && this.hears(this.m.base.get(l.env)!.layout!, l.slot, node); }
  /** 同上，还没有当成变量认过的（没有哪条路先读后写） */
  unread(st: State, node: t.Node | null): { c: Res; v: V }[] {
    const out: { c: Res; v: V }[] = [];
    for (const [id, h] of st.heap) if (h.cls === 'env' && h.kind === 'outer' && h.layout === this.code.layout) for (const k of Object.keys(h.list!)) {
      const slot = Number(k), base = this.m.base.get(id)!;
      if (!(slot in base.list!)) { if (!this.hears(h.layout!, slot, node)) continue; base.list![slot] = this.ses.variable(h.layout!, slot); this.late.add(id + ':' + slot); } else if (!this.late.has(id + ':' + slot) || !this.hears(h.layout!, slot, node)) continue;
      if (base.list![slot] instanceof Res) out.push({ c: base.list![slot] as Res, v: h.list![slot] });
    }
    return out;
  }
  private readonly late = new Set<string>();
  private hears(layout: Layout, slot: number, node: t.Node | null): boolean {
    if (!node) return false;
    if (!this.ears) {
      const m = this.ears = new Map<string, t.Node[]>();
      const go = (n: any, fn: t.Node | null): void => {
        if (!n || typeof n.type !== 'string') return;
        if (fn && n.type === 'Identifier') { const l = m.get(n.name); if (!l) m.set(n.name, [n]); else l.push(n); }
        const into = FNS(n) && n !== this.site.fn && !this.site.via?.includes(n) && !this.nodes.has(n) && !this.atOnce(n) ? n : fn;
        for (const k of KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) for (const e of v) go(e, into); else go(v, into); }
      };
      go(this.site.fn, null);
    }
    const name = layout.names[slot];
    return (this.ears.get(name) ?? []).some((x) => { const r = this.unit.resolve(this.unit.scopeAround(x), name); return !!r && r.scope.layout === layout && r.slot === slot && !this.inside(x, node); });
  }
  /** 当场就执行完的函数：写完就调用的、交给 forEach 这一类方法的。不会留到别的指令改了变量以后再执行 */
  private atOnce(f: t.Node): boolean {
    const up: any = this.unit.parentOf(f);
    if (up?.type !== 'CallExpression' && up?.type !== 'OptionalCallExpression') return false;
    if (up.callee === f) return !(f as any).async && !(f as any).generator;
    const p = up.callee.type === 'MemberExpression' ? up.callee.property : null;
    return up.arguments[0] === f && /^(?:forEach|map|filter|some|every|reduce|reduceRight|find|findIndex|sort|replace)$/.test(p?.type === 'StringLiteral' ? p.value : p?.type === 'Identifier' && !up.callee.computed ? p.name : '');
  }
  private readonly inner = new Map<number, boolean>();
  /** 这一层的变量有没有被里面的函数用到。分发单独写在一个函数里的（execute、step），那个函数自己用的不算：处理代码的临时变量声明在外面 */
  private usedInside(layout: Layout, slot: number): boolean {
    const via = this.site.via;
    if (!via) return this.unit.usedInside(layout, slot, this.site.loop);
    let r = this.inner.get(slot);
    if (r !== undefined) return r;
    const at = layout.at[slot], name = layout.names[slot], scope = this.unit.scopeOf(at);
    const go = (n: any, inside: boolean): boolean => {
      if (!n || typeof n.type !== 'string' || n === this.site.loop || via.includes(n)) return false;
      if (inside && n.type === 'Identifier' && n.name === name) { const p: any = this.unit.parentOf(n); if (!(p?.type === 'MemberExpression' && p.property === n && !p.computed) && !(p?.type === 'ObjectProperty' && p.key === n && !p.computed && p.value !== n) && this.unit.resolve(this.unit.scopeAround(n), name)?.scope === scope) return true; }
      const into = inside || (FNS(n) && n !== at);
      for (const k of KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v) ? v.some((e) => go(e, into)) : go(v, into)) return true; }
      return false;
    };
    this.inner.set(slot, r = go(at, false));
    return r;
  }
  /** 找到分叉依据的那个值：从循环头走到 site.at */
  selector(): Res | null {
    const had = this.m.fuel, give = this.m.fuel = Math.min(had, STEPS.selector);
    try { return this.seek(); } finally { this.m.fuel = had - (give - this.m.fuel); }
  }
  private seek(): Res | null {
    // 轮到了才复制状态：一个 switch 几十上百个分支，多数轮不到
    const todo: (() => State)[] = [() => this.start.clone()];
    for (let n = 0; todo.length && n < (this.site.kind === 'table' ? 60 : 300); n++) {
      const st = todo.pop()!();
      try {
        for (let turns = 0; ;) {
          const s = this.m.run(st);
          if (s.k === 'loop') { if ((s.code === this.code && s.ip === this.ip) || ++turns > 2000) break; continue; }
          if (s.k === 'cases' || s.k === 'index') { if (s.k === 'index' || this.covers(s.n)) return s.on; for (const x of this.split(st, s)) todo.push(x.make); break; }
          if (s.k === 'fork') { if (this.covers(s.n)) { const e = this.compared(s.cond); if (e) return e; } for (const x of this.split(st, s)) todo.push(x.make); break; }
          break;
        }
      } catch (e) {
        if (!(e instanceof Fail || e instanceof Unsupported)) throw e;
        // 这条路走不下去，别的路还可能走得到；步数用完了就不找了
        if (this.m.fuel < 0) return null;
      }
    }
    return null;
  }
  /** x 在 y 里面（或者就是 y）。按上下级看，不按位置（还原过的代码里有的节点没有位置） */
  private inside(x: t.Node, y: t.Node): boolean { for (let p: t.Node | null = x; p; p = this.unit.parentOf(p)) if (p === y) return true; return false; }
  /** 停下的地方是不是要找的那个分发 */
  private covers(n: t.Node | null): boolean {
    const a = this.site.at;
    if (!n) return false;
    // 在里面的；包着它的（两层分发外面那层）
    return this.inside(n, a) || (!t.isLoop(n) && this.inside(a, n));
  }
  /** 条件里和数字比较的那个值 */
  compared(c: Res): Res | null {
    if (c.op === 'un' && c.a[0] instanceof Res) return this.compared(c.a[0]);
    if (c.op !== 'bin') return null;
    const [x, y] = c.a;
    if (x instanceof Res && typeof y === 'number') return x;
    if (y instanceof Res && typeof x === 'number') return y;
    return null;
  }
  /** 分成几份状态（make 时才真的复制）；分完以后 st 不能再接着走 */
  split(st: State, s: Exclude<Stop, { k: 'loop' | 'ret' | 'throw' }>): { make: () => State; c: Res | null; yes: boolean; pick: { on: Res; v: Prim | null } | null; node: t.Node | null }[] {
    if (s.k === 'fork') {
      const go = (yes: boolean) => (): State => { const b = st.clone(); this.m.assume(b, s.cond, yes); b.top.ip = yes ? s.yes : s.no; return b; };
      const sel = this.isSel(s.cond), n = s.n as any;
      const side = (yes: boolean): t.Node | null => !sel || !n ? null : t.isIfStatement(n) || t.isConditionalExpression(n) ? (yes ? n.consequent : n.alternate ?? null) : t.isLogicalExpression(n) ? ((n.operator === '&&') === yes ? n.right : null) : t.isSwitchCase(n) && yes ? n : null;
      // case 写常量名字的（case Op.ADD）是一个个比下来的：最后一个也不是，走的是 default
      const sw = sel && t.isSwitchCase(n) ? this.unit.parentOf(n) as t.SwitchStatement : null, last = sw ? sw.cases.filter((x) => x.test).pop() === n : false;
      return [{ make: go(false), c: s.cond, yes: false, pick: last ? { on: this.compared(s.cond)!, v: null } : null, node: last ? sw!.cases.find((x) => !x.test) ?? null : side(false) }, { make: go(true), c: s.cond, yes: true, pick: null, node: side(true) }];
    }
    if (s.k === 'cases') {
      const out: { make: () => State; c: null; yes: true; pick: { on: Res; v: Prim | null }; node: t.Node | null }[] = [];
      const sw = t.isSwitchStatement(s.n) ? s.n : null;
      const caseOf = (v: Prim | null): t.Node | null => sw?.cases.find((x) => (v === null ? !x.test : x.test && labelValue(x.test) === v)) ?? null;
      const d = st.doms.get(s.on.id);
      for (const { v, ip } of s.to) {
        if (d && typeof v === 'number' && (v < d.lo || v > d.hi || d.not?.has(v))) continue;
        out.push({ make: () => { const b = st.clone(); b.top.ip = ip; b.own().doms.set(s.on.id, { lo: typeof v === 'number' ? v : -Infinity, hi: typeof v === 'number' ? v : Infinity, not: null, is: { v } }); return b; }, c: null, yes: true, pick: { on: s.on, v }, node: caseOf(v) });
      }
      out.push({ make: () => { const b = st.clone(); b.top.ip = s.other; b.own().doms.set(s.on.id, { lo: d?.lo ?? -Infinity, hi: d?.hi ?? Infinity, is: null, not: new Set([...(d?.not ?? []), ...s.to.map((x) => x.v as number)]) }); return b; }, c: null, yes: true, pick: { on: s.on, v: null }, node: caseOf(null) });
      return out.reverse();
    }
    return s.keys.map((key) => { const go = (): State => { const b = st.clone(); s.go(b, key); return b; }; let b: State | null = go(); const f = b.top.st[b.top.st.length - 1]; const h = f instanceof Ref ? this.m.h(b, f) : null; return { make: () => { const r = b ?? go(); b = null; return r; }, c: null, yes: true, pick: { on: s.on, v: key }, node: (h?.code?.node as t.Node) ?? null }; }).reverse();
  }

  /**
   * 每条路走到头。stop：看了一批（round 0）、走了 PAUSE 步（1）、四倍（2）、十倍（3）以后各问一次要不要再看，一看就不是虚拟机的早点停；
   * all：一共有几个分支，还没走的也算。
   * 步数、条数用完了，剩下的路不走，但都记一条（cut）：没有走完的指令要写明，不能拿走过的那一半当它的意思。
   * few：先试试，从后面的分支看起，每条指令只看两条正常走完的（解释器自己检查出错、抛异常的不算，但也有上限），一共最多走这么多步
   */
  leaves(stop: ((soFar: Leaf[], round: 0 | 1 | 2 | 3, all: number) => boolean) | null = null, few = 0, start: Job | null = null): Leaf[] {
    const out: Leaf[] = [];
    const todo: Job[] = [start ?? { make: () => this.start.clone(), conds: [], asked: 0, picks: [], last: null, turns: new Map(), node: null, root: null }];
    // 岔路、步数按操作码各算各的：一条指令的岔路再多，别的指令也要看到
    const most = few ? 16 : PER_OP, per = new Map<unknown, { paths: number; steps: number; short: boolean }>(), share = this.m.fuel / 4;
    const from = this.m.fuel;
    let first = true, round: 1 | 2 | 3 | 4 = 1;
    /** 走了很多步了：不用再看了没有。一条路里的循环可能很长，路走到一半也要问 */
    const enough = (): boolean => {
      const used = from - this.m.fuel;
      if (few) return used > few;
      if (!stop || round === 4 || used <= PAUSE * [1, 4, 10][round - 1]) return false;
      const now = round;
      round = (now + 1) as 2 | 3 | 4;
      return stop(out, now, new Set([...out, ...todo].map((x) => x.node).filter((x) => x)).size);
    };
    while (todo.length) {
      if (enough()) return out;
      if (stop && first && out.length >= 60) { first = false; if (stop(out, 0, 0)) return out; }
      const j = todo.pop()!;
      const st = j.make(), began = this.m.fuel, key = this.opcodeOf(st, j), mine = key === null ? null : per.get(key) ?? { paths: 0, steps: 0, short: false };
      if (mine) per.set(key, mine);
      const over = this.m.fuel < 0 || out.length >= MAX_LEAVES ? CUT.steps : mine && mine.paths >= most ? CUT.paths : mine && mine.steps > share ? CUT.long : null;
      if (over) { if (!mine?.short) { if (mine) mine.short = true; out.push({ st, end: 'fail', v: undefined, why: over, conds: j.conds, picks: j.picks, node: j.node, root: j.root, cut: true }); } continue; }
      if (j.node) this.nodes.add(j.node);
      const done = (end: Leaf['end'], v: V = undefined, why = '', cut = false): void => { if (mine) { mine.paths += few && (end === 'loop' || end === 'ret') ? most / 2 : 1; mine.steps += began - this.m.fuel; } out.push({ st, end, v, why, conds: j.conds, picks: j.picks, node: j.node, root: j.root, ...(cut ? { cut } : {}) }); };
      try {
        for (;;) {
          const s = this.m.run(st);
          if (s.k === 'loop') {
            if (s.code === this.code && s.ip === this.ip && st.frames.length === 1) { done('loop'); break; }
            const k = s.code.id * 100000 + s.ip, n = (j.turns.get(k) ?? 0) + 1;
            j.turns.set(k, n);
            if (n > 70 && (n > 3000 || !this.fixed(st))) { done('deep', undefined, '循环的圈数定不下来'); break; }
            if (enough()) return out;
            if (few && began - this.m.fuel > few / 4) { done('fail', undefined, CUT.steps, true); break; }
            continue;
          }
          // 没有循环、由别处的循环一次次调用的：返回就是走完了一条
          if (s.k === 'ret') { done(!this.site.loop && s.v === undefined ? 'loop' : 'ret', s.v); break; }
          if (s.k === 'throw') { done('throw', s.v); break; }
          // 循环几次由操作数决定：挑个样本走下去
          if (s.k === 'fork' && t.isLoop(s.n) && !this.isSel(s.cond)) {
            const q = this.m.masked(s.cond).length ? null : this.m.pin(st, s.cond);
            if (q) { st.top.ip = q.v ? s.yes : s.no; continue; }
            const k = -(s.n!.start ?? 0) - 1, n = (j.turns.get(k) ?? 0) + 1;
            j.turns.set(k, n);
            if (n > 2) { done('deep', undefined, '循环的条件不知道'); break; }
          }
          if (j.asked > 40) { done('deep', undefined, '条件太多'); break; }
          // 选操作码的那些比较不算条件
          const sel = s.k === 'fork' && this.isSel(s.cond);
          const ways = this.split(st, s);
          if (few && ways.length > 2) ways.reverse();
          // 处理代码里按操作数再分的 switch：不是选操作码的，记成条件
          const inner = s.k === 'cases' && this.chooses && !this.chooses(s.on) ? ways.map((x) => x.pick!.v).filter((v): v is Prim => v !== null).reverse() : null;
          // 处理代码自己的循环；包着分发的那个（分发写在 execute() 里的，是调用它的循环），问的是还有没有下一条指令
          const loop = s.k === 'fork' && t.isLoop(s.n) && !this.inside(this.site.at, s.n) && !(this.site.loop && this.inside(this.site.loop, s.n)) ? s.n : null;
          for (const x of ways) {
            const more: Leaf['conds'] = inner ? [{ c: x.pick!.on, yes: true, pick: { v: x.pick!.v, of: inner } }] : x.c && !sel ? [{ c: x.c, yes: x.yes, ...(loop ? { loop } : {}) }] : [];
            const next: Job = { make: x.make, conds: more.length ? [...j.conds, ...more] : j.conds, asked: j.asked + (inner ? 0 : more.length), picks: x.pick && !inner ? [...j.picks, x.pick] : j.picks, last: x.pick ?? j.last, turns: new Map(j.turns), node: inner ? j.node : x.node ?? j.node, root: j.root };
            // 选操作码的：从这里往后都是这一条的
            if (sel || (x.pick && !inner)) next.root = next;
            todo.push(next);
          }
          break;
        }
      } catch (e) {
        if (!(e instanceof Fail || e instanceof Unsupported)) throw e;
        const out = this.m.fuel < 0;
        done('fail', undefined, out ? CUT.steps : e.what, out);
      }
    }
    return out;
  }
  /** 正在参数全是写死的值的函数里（解码字符串的）：循环几圈是定的，让它转完 */
  private fixed(st: State): boolean {
    const a = st.frames.length > 1 && st.top.args instanceof Ref ? this.m.h(st, st.top.args) : null, l = a && a.cls === 'arr' && !a.res && a.len === undefined ? this.m.itemsOf(a) : [];
    return l.length > 0 && l.every(isPrim);
  }
  /** 这条路选中的是哪个操作码；还没有定下来的，按走到的那段源码分 */
  private opcodeOf(st: State, j: Job): unknown {
    for (const id of this.sels) { const d = st.doms.get(id); if (d?.is) return 'op' + String(d.is.v); if (d && d.lo === d.hi) return 'op' + d.lo; }
    const p = j.last;
    return p && p.v !== null ? 'op' + String(p.v) : j.node;
  }
  private sels = new Set<number>();
  private isSel(c: Res): boolean { const e = this.compared(c); return !!e && this.sels.has(e.id); }
  setSelector(s: Res): void { this.sels.add(s.id); }
}

/** 一个残余运算写成一行字（调试、说明用） */
export function show(m: Machine, st: State, v: V, depth = 0): string {
  if (isPrim(v)) return typeof v === 'string' ? JSON.stringify(v) : Object.is(v, -0) ? '-0' : String(v);
  if (v instanceof Ref) { const h = m.h(st, v); return h.res ? show(m, st, h.res, depth) : h.cls === 'nat' ? h.nat : h.cls === 'fn' ? 'ƒ' + (h.code?.name ?? '') : h.cls === 'arr' && h.len === undefined ? (m.lengthOf(h) > 12 ? '[…' + m.lengthOf(h) + ']' : '[' + m.itemsOf(h).map((x) => show(m, st, x, depth + 1)).join(', ') + ']') : h.cls === 'obj' ? '{' + [...(h.props ?? [])].map(([k, x]) => k + ': ' + show(m, st, x, depth + 1)).join(', ') + '}' : h.cls === 'glob' ? 'globalThis' : '<' + h.cls + '>'; }
  if (depth > 7) return '…';
  const s = (x: V): string => show(m, st, x, depth + 1);
  const r = v;
  switch (r.op) {
    case 'cell': return r.x;
    case 'lin': return s(r.a[0]) + (r.x < 0 ? ' - ' + -r.x : ' + ' + r.x);
    case 'elem': return s(r.a[0]) + (r.x ? '.' + r.x + '(' + s(r.a[1]) + ')' : '[' + s(r.a[1]) + ']');
    case 'table': return '表' + r.x;
    case 'bin': return '(' + s(r.a[0]) + ' ' + r.x + ' ' + s(r.a[1]) + ')';
    case 'in': return '(' + s(r.a[0]) + ' in ' + s(r.a[1]) + ')';
    case 'un': return r.x + (r.x.length > 1 ? ' ' : '') + s(r.a[0]);
    case 'num': return '+' + s(r.a[0]);
    case 'get': return s(r.a[0]) + (typeof r.a[1] === 'string' && /^[\w$]+$/.test(r.a[1]) ? '.' + r.a[1] : '[' + s(r.a[1]) + ']');
    case 'set': return s(r.a[0]) + '[' + s(r.a[1]) + '] = ' + s(r.a[2]);
    case 'call': return s(r.a[0]) + '.call(' + r.a.slice(1).map(s).join(', ') + ')';
    case 'new': return 'new ' + s(r.a[0]) + '(' + r.a.slice(1).map(s).join(', ') + ')';
    case 'array': return '[' + r.a.map(s).join(', ') + ']';
    case 'object': return '{' + r.x.keys.map((k: string, i: number) => k + ': ' + s(r.a[i])).join(', ') + '}';
    case 'closure': return 'function';
    case 'builtin': case 'glob': return r.x;
    case 'setglob': return r.x + ' = ' + s(r.a[0]);
    case 'spread': return '...' + s(r.a[0]);
    default: return r.op + (typeof r.x === 'string' || typeof r.x === 'number' ? ':' + r.x : '') + '(' + r.a.map(s).join(', ') + ')';
  }
}
