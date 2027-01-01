/**
 * 2027-01-01 JSVMP 升级第 4 步：翻完以后，把不再用到的解释器、字节码、辅助函数从脚本里去掉。
 *
 * 只去「原来有人用、换掉以后没人用」的，而且执行它本身没有别的作用的：函数声明、值写死的变量、往自己的对象上挂方法。
 * 原来就没人用的、说不清有没有作用的，都留着。
 */
import * as t from '@babel/types';
import { Unit, type Layout } from './vm-code.js';
import type { World } from './vm-lift.js';

/** 一条定义：属于哪个变量，去掉它要怎么改 */
interface Def { owner: string; node: t.Node; list: t.Statement[]; stmt: t.Statement; decl: t.VariableDeclarator | null }

const FN = (n: any): n is t.Function => t.isFunction(n);

class Defs {
  private readonly lists: { list: t.Statement[]; at: t.Node }[] = [];
  private readonly defs = new Map<string, Def[]>();
  private readonly roots: t.Node[] = [];
  private readonly alive: Set<string>;
  /** 各个语句列表本身：看里面的语句时不整段看 */
  private readonly bodies = new Set<t.Node>();
  constructor(private readonly unit: Unit, private readonly ast: t.File, private readonly w: World) {
    const open = (list: t.Statement[], at: t.Node): void => {
      this.lists.push({ list, at }); this.bodies.add(at);
      for (const s of list) for (const e of t.isExpressionStatement(s) ? [s.expression] : t.isVariableDeclaration(s) ? s.declarations.map((d) => d.init) : []) this.iife(e, open);
    };
    open(ast.program.body, ast.program);
    // 解释器写在别的函数里的：那些函数的开头也看
    for (const p of w.points.keys()) for (let f: t.Node | null = unit.parentOf(FN(p) ? p : unit.enclosingFunction(p)); f; f = unit.parentOf(f)) if (FN(f) && t.isBlockStatement(f.body) && !this.bodies.has(f.body) && this.module(f)) open(f.body.body, f.body);
    for (const { list } of this.lists) for (const s of list) this.sort(list, s);
    this.alive = this.mark();
  }
  /** 模块函数（写在对象、数组里，或者当参数传出去的）：里面的定义也能去。有名字的函数整个算一条定义 */
  private module(f: t.Function): boolean { const p = this.unit.parentOf(f); return !t.isFunctionDeclaration(f) && !t.isClassMethod(f) && !!p && (t.isObjectProperty(p) || t.isObjectExpression(p) || t.isArrayExpression(p) || t.isCallExpression(p)); }
  /** (function () { … })()、!function () { … }() 里面的也是只执行一次的 */
  private iife(e: t.Node | null | undefined, open: (l: t.Statement[], at: t.Node) => void): void {
    if (!e) return;
    if (t.isSequenceExpression(e)) { e.expressions.forEach((x) => this.iife(x, open)); return; }
    if (t.isUnaryExpression(e) || t.isAwaitExpression(e)) { this.iife(e.argument, open); return; }
    if (t.isAssignmentExpression(e)) { this.iife(e.right, open); return; }
    if (!t.isCallExpression(e)) return;
    let f: t.Node = e.callee;
    if (t.isMemberExpression(f) && t.isIdentifier(f.property) && (f.property.name === 'call' || f.property.name === 'apply')) f = f.object;
    if (FN(f) && t.isBlockStatement(f.body)) open(f.body.body, f.body);
  }
  private key(name: string, at: t.Node): string | null { const r = this.unit.resolve(this.unit.scopeAround(at), name); return r ? r.scope.layout.id + ':' + r.slot : null; }

  private add(d: Def): void { const l = this.defs.get(d.owner); if (l) l.push(d); else this.defs.set(d.owner, [d]); }
  private sort(list: t.Statement[], s: t.Statement): void {
    if (t.isFunctionDeclaration(s) && s.id) { const k = this.key(s.id.name, s); if (k) { this.add({ owner: k, node: s, list, stmt: s, decl: null }); return; } }
    if (t.isClassDeclaration(s) && s.id && s.body.body.every((x) => !t.isStaticBlock(x) && !(t.isClassProperty(x) && x.static))) { const k = this.key(s.id.name, s); if (k) { this.add({ owner: k, node: s, list, stmt: s, decl: null }); return; } }
    if (t.isVariableDeclaration(s)) {
      for (const d of s.declarations) {
        const k = t.isIdentifier(d.id) ? this.key(d.id.name, d) : null;
        if (k && (!d.init || this.pure(d.init) || this.known(d))) this.add({ owner: k, node: d, list, stmt: s, decl: d }); else this.roots.push(d);
      }
      return;
    }
    if (t.isExpressionStatement(s)) {
      const k = this.patched(s.expression);
      if (k) { this.add({ owner: k, node: s, list, stmt: s, decl: null }); return; }
    }
    this.roots.push(s);
  }
  /** X.prototype.run = function…、X[3] = …、X = …：都是往同一个变量上挂东西 */
  private patched(e: t.Expression): string | null {
    if (t.isSequenceExpression(e)) { let k: string | null = null; for (const x of e.expressions) { const q = this.patched(x); if (!q || (k && q !== k)) return null; k = q; } return k; }
    if (!t.isAssignmentExpression(e) || e.operator !== '=') return null;
    let root: t.Node = e.left;
    while (t.isMemberExpression(root)) { if (root.computed && !this.pure(root.property)) return null; root = root.object; }
    const k = t.isIdentifier(root) ? this.key(root.name, root) : null;
    if (!k) return null;
    if (t.isAssignmentExpression(e.right)) return this.patched(e.right) === k ? k : null;
    return this.pure(e.right) ? k : null;
  }
  /** 算它没有别的作用 */
  private pure(e: t.Node | null | undefined): boolean {
    if (!e) return true;
    if (FN(e) || t.isLiteral(e) && !t.isTemplateLiteral(e) || t.isIdentifier(e) || t.isThisExpression(e)) return true;
    if (t.isTemplateLiteral(e)) return e.expressions.every((x) => this.pure(x));
    if (t.isClassExpression(e)) return e.body.body.every((x) => !t.isStaticBlock(x) && !(t.isClassProperty(x) && x.static));
    if (t.isArrayExpression(e)) return e.elements.every((x) => !x || (!t.isSpreadElement(x) && this.pure(x)));
    if (t.isObjectExpression(e)) return e.properties.every((x) => t.isObjectMethod(x) || (t.isObjectProperty(x) && (!x.computed || this.pure(x.key)) && this.pure(x.value)));
    if (t.isUnaryExpression(e)) return e.operator !== 'delete' && this.pure(e.argument);
    if (t.isBinaryExpression(e) || t.isLogicalExpression(e)) return this.pure(e.left) && this.pure(e.right);
    if (t.isConditionalExpression(e)) return this.pure(e.test) && this.pure(e.consequent) && this.pure(e.alternate);
    if (t.isMemberExpression(e)) return t.isIdentifier(e.object) && this.pure(e.property);
    if (t.isParenthesizedExpression(e)) return this.pure(e.expression);
    // Object.create(null)、new Map：只是造一个空的
    if ((t.isCallExpression(e) || t.isNewExpression(e)) && e.arguments.every((x) => t.isExpression(x) && this.pure(x))) {
      const c = e.callee;
      if (t.isIdentifier(c) && ['Map', 'WeakMap', 'Set', 'WeakSet', 'Array', 'Object', 'Uint8Array', 'Uint16Array', 'Uint32Array', 'Int32Array'].includes(c.name)) return true;
      if (t.isMemberExpression(c) && t.isIdentifier(c.object, { name: 'Object' }) && t.isIdentifier(c.property, { name: 'create' })) return true;
      if (t.isFunctionExpression(c) || t.isArrowFunctionExpression(c)) return this.quiet(c);
    }
    return false;
  }
  /** 立即执行的函数，里面只有定义和 return */
  private quiet(f: t.FunctionExpression | t.ArrowFunctionExpression): boolean {
    if (!t.isBlockStatement(f.body)) return this.pure(f.body);
    return f.body.body.every((s) => t.isFunctionDeclaration(s) || (t.isReturnStatement(s) && this.pure(s.argument)) || (t.isVariableDeclaration(s) && s.declarations.every((d) => this.pure(d.init))) || (t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression) && this.patched(s.expression) !== null));
  }
  /** 初值是一次调用（解码出来的字节码），但机器算得出来：去掉也没有影响 */
  private known(d: t.VariableDeclarator): boolean {
    if (!t.isIdentifier(d.id)) return false;
    const r = this.unit.resolve(this.unit.scopeAround(d), d.id.name);
    if (!r) return false;
    try { return this.w.outer.value(this.w.m, r.scope.layout as Layout, r.slot) !== null; } catch { return false; }
  }

  /** 从有作用的语句开始，用到谁谁就留着 */
  private mark(unit = this.unit): Set<string> {
    const alive = new Set<string>(), todo: t.Node[] = [...this.roots];
    const see = (n: any, from: t.Node): void => {
      if (!n || typeof n.type !== 'string') return;
      if (this.bodies.has(n) && n !== from) return;
      if (n.type === 'Identifier') {
        const p = unit.parentOf(n);
        if ((t.isMemberExpression(p) && p.property === n && !p.computed) || (t.isObjectProperty(p) && p.key === n && !p.computed && p.value !== n)) return;
        const r = unit.resolve(unit.scopeAround(n), n.name), k = r ? r.scope.layout.id + ':' + r.slot : null;
        if (k && !alive.has(k)) { alive.add(k); for (const d of this.defs.get(k) ?? []) todo.push(d.node); }
        return;
      }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) { for (const e of v) see(e, from); } else see(v, from); }
    };
    while (todo.length) { const n = todo.pop()!; see(n, n); }
    return alive;
  }
  /** 换掉以后再看一遍，去掉没人用了的 */
  sweep(): void {
    // 语法树改过：上下级重新记
    const after = this.again(), top = this.unit.scopeOf(this.ast.program).layout, gone: string[] = [];
    for (const [k, list] of this.defs) {
      if (!this.alive.has(k) || after.has(k)) continue;
      if (k.startsWith(top.id + ':')) gone.push(top.names[Number(k.slice(k.indexOf(':') + 1))]);
      for (const d of list) {
        if (d.decl) { const s = d.stmt as t.VariableDeclaration; s.declarations = s.declarations.filter((x) => x !== d.decl); if (!s.declarations.length) drop(d.list, s); } else drop(d.list, d.stmt);
      }
    }
    // 最外层的变量就是 window 上的成员，有的脚本会数一共有几个：名字留着
    if (gone.length) this.ast.program.body.unshift(t.variableDeclaration('var', gone.map((n) => t.variableDeclarator(t.identifier(n)))));
  }
  /** 名字在各层的编号不变，只重新看用到了谁 */
  private again(): Set<string> {
    const alive = new Set<string>(), todo: { n: t.Node; scope: t.Node }[] = this.roots.map((n) => ({ n, scope: n }));
    // 换进来的节点没有上下级：在它外面那个原来的节点的作用域里找名字，里面自己声明的名字先去掉
    const see = (n: any, scope: t.Node, mine: Set<string>, top: t.Node): void => {
      if (!n || typeof n.type !== 'string') return;
      if (this.bodies.has(n) && n !== top) return;
      const known = this.unit.parentOf(n) !== null || n.type === 'Program';
      const at = known ? n : scope;
      if (n.type === 'Identifier') {
        if (mine.has(n.name)) return;
        const r = this.unit.resolve(this.unit.scopeAround(at), n.name), k = r ? r.scope.layout.id + ':' + r.slot : null;
        if (k && !alive.has(k)) { alive.add(k); for (const d of this.defs.get(k) ?? []) todo.push({ n: d.node, scope: d.node }); }
        return;
      }
      let own = mine;
      if (!known && FN(n)) { own = new Set(mine); for (const p of n.params) for (const k of Object.keys(t.getBindingIdentifiers(p as any))) own.add(k); declared(n.body, own); }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) {
        if ((n.type === 'MemberExpression' && k === 'property' && !n.computed) || (n.type === 'ObjectProperty' && k === 'key' && !n.computed)) continue;
        const v = n[k];
        if (Array.isArray(v)) { for (const e of v) see(e, at, own, top); } else see(v, at, own, top);
      }
    };
    while (todo.length) { const x = todo.pop()!; see(x.n, x.scope, new Set(), x.n); }
    return alive;
  }
}
/** 一个函数里用 var 声明的、catch 的名字（不进里面的函数） */
function declared(n: any, out: Set<string>): void {
  if (!n || typeof n.type !== 'string' || FN(n)) return;
  if (n.type === 'VariableDeclarator' || n.type === 'CatchClause') for (const k of Object.keys(t.getBindingIdentifiers((n.type === 'CatchClause' ? n.param : n.id) ?? t.identifier('_')))) out.add(k);
  for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) { for (const e of v) declared(e, out); } else declared(v, out); }
}
const drop = (list: t.Statement[], s: t.Statement): void => { const i = list.indexOf(s); if (i >= 0) list.splice(i, 1); };

export const prune = { defs: (unit: Unit, ast: t.File, w: World): Defs => new Defs(unit, ast, w) };
