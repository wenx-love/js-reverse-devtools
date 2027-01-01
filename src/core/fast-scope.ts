/**
 * 作用域建得快一些，建出来的和 Babel 的一样（2026-12-29 用户：「解决插件卡顿问题，保证用户体验流畅」）。
 *
 * Babel 建一次作用域，要按通用的遍历把每个节点都走一遍：建路径、进出上下文、按类型找访问函数；登记一处引用，先从头看一遍登记过没有；
 * 找一个名字，每一层都沿着路径往上问「是不是作用域」。690 KB 的脚本一次 0.25 秒，1.1 MB 的 0.4 秒，还原一次要建六七次。
 * 这里自己走一遍，只给声明、引用、赋值和包着它们的节点建路径；别的路径用到时 Babel 自己会建（NodePath.get）。
 *
 * 登记的先后、重名怎么算、找不到的算全局，都照 @babel/traverse 7 的 scope/index.js（collectorVisitor、crawl）写。
 * 下面两种整个交给 Babel 原来的做法：有没见过的节点（TypeScript、JSX、Flow）；重复声明，Babel 会报错的。
 * test/fast-scope.test.ts 拿真实脚本和各种写法，逐项和 Babel 建的比。
 */
import * as t from '@babel/types';

/** 节点的类型：和作用域有关的几类 */
const enum F {
  /** 自己是一个作用域（Scopable） */
  Scope = 1, Block = 2, Pattern = 4, Function = 8, Catch = 16, Method = 32, Switch = 64,
  /** var 声明到这一层为止 */
  VarTop = 128,
  /** let、const、函数声明到这一层为止 */
  BlockTop = 256,
  Arrow = 512,
}
const enum Do { Nothing, Identifier, Variable, FunctionDeclaration, Function, ClassDeclaration, ClassExpression, Catch, ForX, Assign, Update, Unary, Label, Import, Export }
interface Info { keys: readonly string[]; flags: number; act: Do }

/** 作用域，和找名字要用的：外面一层、var 和 let 各声明到哪一层 */
interface Rec { scope: any; names: Record<string, any>; count: number; up: Rec | null; varTop: Rec; blockTop: Rec; flags: number }

/** 有没见过的节点、Babel 会报错的重名：改用 Babel 原来的做法 */
const GIVE_UP = Symbol('give up');

/** 标准语法的节点；别的（TypeScript、JSX、Flow）没有 */
const INFO: Record<string, Info | undefined> = Object.create(null);
{
  const alias = t.FLIPPED_ALIAS_KEYS as Record<string, string[] | undefined>, is = (a: string, type: string): boolean => !!alias[a]?.includes(type);
  const acts: Record<string, Do | undefined> = {
    Identifier: Do.Identifier, VariableDeclaration: Do.Variable, FunctionDeclaration: Do.FunctionDeclaration, ClassDeclaration: Do.ClassDeclaration, ClassExpression: Do.ClassExpression,
    CatchClause: Do.Catch, ForInStatement: Do.ForX, ForOfStatement: Do.ForX, AssignmentExpression: Do.Assign, UpdateExpression: Do.Update, UnaryExpression: Do.Unary, LabeledStatement: Do.Label,
    ImportDeclaration: Do.Import, ExportNamedDeclaration: Do.Export, ExportDefaultDeclaration: Do.Export,
  };
  for (const type of alias.Standardized ?? []) {
    const flags = (is('Scopable', type) ? F.Scope : 0) | (type === 'BlockStatement' ? F.Block : 0) | (is('Pattern', type) ? F.Pattern : 0) | (is('Function', type) ? F.Function : 0) | (type === 'CatchClause' ? F.Catch : 0)
      | (is('Method', type) ? F.Method : 0) | (type === 'SwitchStatement' ? F.Switch : 0) | (is('FunctionParent', type) || type === 'Program' ? F.VarTop : 0) | (is('BlockParent', type) ? F.BlockTop : 0) | (type === 'ArrowFunctionExpression' ? F.Arrow : 0);
    INFO[type] = { keys: (t.VISITOR_KEYS as Record<string, string[]>)[type] ?? [], flags, act: acts[type] ?? (is('Function', type) ? Do.Function : Do.Nothing) };
  }
}
/** Babel 自己打的记号：这个 let 原来是 var；这个函数名不算局部的 */
const WAS_VAR = Symbol.for('var used to be block scoped'), NOT_LOCAL = Symbol.for('should not be considered a local binding');

/** 换掉 Babel 的 Scope.prototype.crawl：从整个脚本建起的走这里，别的（一个函数里重新建）照旧 */
export function installFastScopes(traverse: any): void {
  if (traverse.fastScopes) return;
  traverse.fastScopes = true;
  let NodePath: any, Scope: any, Binding: any;
  traverse(t.file(t.program([t.variableDeclaration('var', [t.variableDeclarator(t.identifier('a'))])])), { Program(p: any) { NodePath = p.constructor; Scope = p.scope.constructor; Binding = p.scope.bindings.a.constructor; } });
  traverse.pathClass = NodePath;
  const slow = Scope.prototype.crawl;
  traverse.slowCrawl = slow;
  Scope.prototype.crawl = function (this: any): void {
    if (this.path.type !== 'Program' || this.crawling) { slow.call(this); return; }
    try { build(this, traverse.cache.path, NodePath, Scope, Binding); } catch (e) {
      this.crawling = false;
      if (e !== GIVE_UP) throw e;
      slow.call(this);
    }
  };
}

function build(top: any, cache: WeakMap<object, Map<any, any>>, NodePath: any, Scope: any, Binding: any): void {
  // 从 Program 到正看着的节点，每一层是什么；路径用到了才建
  const nodes: any[] = [], containers: any[] = [], keysAt: (string | number)[] = [], lists: (string | null)[] = [], paths: any[] = [];
  /** scopeAt：这一层的路径的 scope；upAt：写在这里面的作用域，外面一层是谁（switch (…) 括号里的，两个不一样） */
  const scopeAt: Rec[] = [], upAt: Rec[] = [];
  const refs: any[] = [], refAt: Rec[] = [], assigned: any[] = [], changed: any[] = [];
  const known = new Map<any, Set<any>>();
  let fresh = false;

  const emptied = (s: any): void => { s.references = Object.create(null); s.uids = Object.create(null); s.bindings = Object.create(null); s.globals = Object.create(null); };
  const pathOf = (up: any, parent: any, container: any, listKey: string | null, key: string | number): any => {
    let m = cache.get(parent);
    if (!m) cache.set(parent, m = new Map());
    const node = container[key];
    let p = m.get(node);
    fresh = !p;
    if (!p) { p = new NodePath(up.hub, parent); m.set(node, p); } else { p._traverseFlags = 0; if (p.skipKeys != null) p.skipKeys = {}; }
    p.listKey = listKey; p.container = container; p.parentPath = up; p.key = key; p.node = node; p.type = node.type;
    return p;
  };
  const pathAt = (d: number): any => {
    let p = paths[d];
    if (p) return p;
    p = pathOf(pathAt(d - 1), nodes[d - 1], containers[d], lists[d], keysAt[d]);
    p.scope = scopeAt[d].scope;
    return paths[d] = p;
  };

  const find = (r: Rec, name: string): any => {
    let pattern = false;
    for (let s: Rec | null = r; s; s = s.up) {
      const b = s.count ? s.names[name] : undefined;
      // 形参里解构的默认值，看不到函数里面声明的
      if (b) { if (!pattern || b.kind === 'param' || b.kind === 'local') return b; } else if (name === 'arguments' && (s.flags & (F.Function | F.Arrow)) === F.Function) return undefined;
      pattern = (s.flags & F.Pattern) !== 0;
    }
    return undefined;
  };
  const reassign = (b: any, p: any): void => {
    b.constant = false;
    const list = b.constantViolations;
    if (list.length < 40) { if (!list.includes(p)) list.push(p); return; }
    let set = known.get(b);
    if (!set) known.set(b, set = new Set(list));
    if (!set.has(p)) { set.add(p); list.push(p); }
  };
  const declare = (r: Rec, kind: string, name: string, id: any, p: any): void => {
    top.references[name] = true;
    const had = r.names[name];
    if (had) {
      if (had.identifier === id) return;
      if (kind !== 'param' && had.kind !== 'local' && (kind === 'let' || had.kind === 'let' || had.kind === 'const' || had.kind === 'module' || (had.kind === 'param' && kind === 'const'))) throw GIVE_UP;
      reassign(had, p);
    } else { r.names[name] = new Binding({ identifier: id, scope: r.scope, path: p, kind }); r.count++; }
  };
  /** n 声明的名字：Babel 的 registerBinding */
  const declareAll = (r: Rec, kind: string, n: any, p: any): void => {
    if (!n) return;
    if (n.type === 'Identifier') { declare(r, kind, n.name, n, p); return; }
    const ids = t.getBindingIdentifiers(n, true, true) as unknown as Record<string, any[]>;
    for (const name of Object.keys(ids)) for (const id of ids[name]) declare(r, kind, name, id, p);
  };

  const go = (n: any, d: number, outer: number): void => {
    const info = INFO[n.type];
    if (!info) throw GIVE_UP;
    const { flags, keys } = info;
    // 函数体、catch 的那对大括号不另算一层；形参写成解构的自己算一层
    if (flags & F.Block ? !(outer & (F.Function | F.Catch)) : flags & F.Pattern ? outer & (F.Function | F.Catch) : flags & F.Scope) {
      const p = pathAt(d), s = new Scope(p), up = upAt[d];
      if (!s.inited) { s.inited = true; s.data = Object.create(null); }
      emptied(s);
      p.scope = s;
      const r: Rec = { scope: s, names: s.bindings, count: 0, up, varTop: up.varTop, blockTop: up.blockTop, flags };
      if (flags & F.VarTop) r.varTop = r;
      if (flags & F.BlockTop) r.blockTop = r;
      scopeAt[d] = upAt[d] = r;
    }
    const here = scopeAt[d];
    switch (info.act) {
      case Do.Identifier:
        if (t.isReferenced(n, nodes[d - 1], nodes[d - 2])) { const p = pathAt(d); refs.push(p, fresh); refAt.push(here); }
        break;
      case Do.Variable: {
        const list = n.declarations, isVar = n.kind === 'var' && !n[WAS_VAR], to = isVar ? here.varTop : here.blockTop, kind = n.kind === 'using' || n.kind === 'await using' ? 'const' : n.kind, up = pathAt(d);
        for (let i = 0; i < list.length; i++) { const p = pathOf(up, n, list, 'declarations', i); p.scope = here.scope; declareAll(to, kind, list[i].id, p); }
        break;
      }
      case Do.FunctionDeclaration:
        declareAll(here.up!.blockTop, 'hoisted', n.id, pathAt(d));
        // falls through
      case Do.Function: {
        const list = n.params, up = pathAt(d);
        for (let i = 0; i < list.length; i++) { const p = pathOf(up, n, list, 'params', i); p.scope = here.scope; declareAll(here, 'param', list[i], p); }
        if (n.type === 'FunctionExpression' && n.id && !n.id[NOT_LOCAL]) declare(here, 'local', n.id.name, n.id, up);
        break;
      }
      case Do.ClassDeclaration:
        if (n.declare) throw GIVE_UP;
        if (n.id) { declare(here.up!.blockTop, 'let', n.id.name, n.id, pathAt(d)); here.names[n.id.name] = find(here.up!, n.id.name); here.count++; }
        break;
      case Do.ClassExpression:
        if (n.id && !n.id[NOT_LOCAL]) declare(here, 'local', n.id.name, n.id, pathAt(d));
        break;
      case Do.Catch: declareAll(here, 'let', n.param, pathAt(d)); break;
      case Do.ForX: if (n.left.type === 'Identifier' || (INFO[n.left.type]?.flags ?? 0) & F.Pattern) changed.push(pathAt(d)); break;
      // 写的是属性（a.b = …）的，没有哪个变量被改
      case Do.Assign: if (n.left.type !== 'MemberExpression') assigned.push(pathAt(d), here); break;
      case Do.Update: if (n.argument.type === 'Identifier') changed.push(pathAt(d)); break;
      case Do.Unary: if (n.operator === 'delete' && n.argument.type === 'Identifier') changed.push(pathAt(d)); break;
      case Do.Label: here.blockTop.scope.labels.set(n.label.name, pathAt(d)); break;
      case Do.Import: {
        const list = n.specifiers, up = pathAt(d), typed = (k: unknown): boolean => k === 'type' || k === 'typeof';
        for (let i = 0; i < list.length; i++) { const p = pathOf(up, n, list, 'specifiers', i); p.scope = here.scope; declareAll(here.blockTop, typed(n.importKind) || (list[i].type === 'ImportSpecifier' && typed(list[i].importKind)) ? 'unknown' : 'module', list[i].local, p); }
        break;
      }
      default:
    }
    const next = d + 1;
    nodes[d] = n;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i], v = n[key];
      if (!v) continue;
      const list = Array.isArray(v);
      // 方法名（写成 [x] 的）、装饰器在方法外面算；switch 括号里的在 switch 外面算
      const out = (flags & F.Method) && (key === 'key' || key === 'decorators'), test = (flags & F.Switch) && key === 'discriminant';
      const s = out || test ? scopeAt[d - 1] : here, u = out ? upAt[d - 1] : upAt[d];
      if (list) {
        for (let k = 0; k < v.length; k++) {
          const c = v[k];
          if (!c) continue;
          containers[next] = v; keysAt[next] = k; lists[next] = key; paths[next] = null; scopeAt[next] = s; upAt[next] = u;
          go(c, next, flags);
        }
      } else {
        containers[next] = n; keysAt[next] = key; lists[next] = null; paths[next] = null; scopeAt[next] = s; upAt[next] = u;
        go(v, next, flags);
      }
    }
    if (info.act === Do.Export && n.declaration) {
      const x = n.declaration, names = x.type === 'ClassDeclaration' || x.type === 'FunctionDeclaration' ? (x.id ? [x.id.name] : []) : x.type === 'VariableDeclaration' ? x.declarations.flatMap((y: any) => Object.keys(t.getBindingIdentifiers(y))) : [];
      for (const name of names) find(here, name)?.reference(pathAt(d));
    }
  };

  const program = top.path;
  emptied(top);
  top.data = Object.create(null);
  top.crawling = true;
  const first: Rec = { scope: top, names: top.bindings, count: 0, up: null, varTop: null as unknown as Rec, blockTop: null as unknown as Rec, flags: F.Scope | F.VarTop | F.BlockTop };
  first.varTop = first.blockTop = first;
  nodes[0] = program.node; paths[0] = program; scopeAt[0] = upAt[0] = first;
  const { keys } = INFO.Program!;
  for (const key of keys) {
    const v = program.node[key];
    for (let k = 0; k < (v?.length ?? 0); k++) { containers[1] = v; keysAt[1] = k; lists[1] = key; paths[1] = null; scopeAt[1] = upAt[1] = first; go(v[k], 1, first.flags); }
  }
  top.crawling = false;

  for (let i = 0; i < assigned.length; i += 2) {
    const p = assigned[i], r: Rec = assigned[i + 1], left = p.node.left;
    const ids = left.type === 'Identifier' ? { [left.name]: left } : (t as any).getAssignmentIdentifiers(p.node);
    for (const name of Object.keys(ids)) { const b = find(r, name); if (b) reassign(b, p); else top.globals[name] = ids[name]; }
  }
  for (let i = 0, k = 0; k < refAt.length; i += 2, k++) {
    const p = refs[i], b = find(refAt[k], p.node.name);
    if (!b) top.globals[p.node.name] = p.node;
    else if (refs[i + 1]) { b.referenced = true; b.references++; b.referencePaths.push(p); } else b.reference(p);
  }
  for (const p of changed) for (const name of Object.keys((t as any).getAssignmentIdentifiers(p.node))) { const b = p.scope.getBinding(name); if (b) reassign(b, p); }
}
