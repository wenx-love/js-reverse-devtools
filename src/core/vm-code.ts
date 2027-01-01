/**
 * 2027-01-01 JSVMP 升级（docs/OB-Recover-JSVMP升级-开发流程.md）：把解释器自己的 JS 函数编成一条条小指令，给 vm-machine.ts 执行。
 *
 * 为什么要编一遍：执行到一半要能把整台机器的状态复制一份（条件算不出来时两边都走）、在循环头上比较两次的状态、
 * 在解释器递归调用自己时照样停得下来。直接走语法树的话，走到哪了记在 JS 自己的调用栈里，这些都做不到。
 *
 * 变量在编译时就定好位置（往外几层、第几个）。块里的 let / const 和函数共用一份变量表；只有写在循环里、又被里面的函数用到的，
 * 每圈单独一份（闭包要记住当圈的值）。不支持的写法（生成器、async、with、super……）抛 Unsupported，不猜。
 */
import * as t from '@babel/types';

export class Unsupported extends Error {
  constructor(readonly what: string, readonly node: t.Node | null = null) { super(what); }
}

export type Op =
  | 'const' | 'var' | 'setvar' | 'glob' | 'setglob' | 'typeofglob' | 'this' | 'args' | 'arg' | 'rest' | 'callee' | 'newtarget' | 'fn'
  | 'arr0' | 'push1' | 'spread' | 'obj0' | 'put' | 'putc' | 'putacc' | 'objspread' | 'regex'
  | 'get' | 'getm' | 'set' | 'delete' | 'bin' | 'un' | 'num'
  | 'call' | 'callv' | 'new' | 'newv'
  | 'jmp' | 'jf' | 'jt' | 'jn' | 'sw'
  | 'dup' | 'pop' | 'swap' | 'dup2' | 'rot3' | 'rot4'
  | 'ret' | 'throw' | 'try' | 'endtry' | 'penv' | 'xenv' | 'cpenv'
  | 'forin' | 'nextin' | 'forof' | 'nextof' | 'loop' | 'join';

/** 一条小指令。a、b 是它的参数，n 是对应的源码节点（报错、定位用） */
/** s：执行到这里时，页面里能停在哪个节点上（一条语句的开头、一次调用），见 vm-places.ts */
export interface Ins { o: Op; a: any; b: any; n: t.Node | null; s: t.Node | null }

/** 运行时一份变量表的布局：名字按位置排；up 是外面一层 */
export interface Layout { id: number; names: string[]; up: Layout | null; node: t.Node; /** 各格是哪个作用域节点声明的（几个块共用一份时各不相同） */ at: t.Node[] }

/** 编好的一个函数 */
export interface Code {
  id: number;
  node: t.Function | t.Program | t.Expression | t.Statement;
  name: string;
  ins: Ins[];
  layout: Layout;
  params: number;
  /** 参数都放好以后的第一条小指令 */
  body: number;
  arrow: boolean;
  strict: boolean;
  /** 循环头在 ins 里的位置 → 循环语句（vm-find.ts 找分发循环用） */
  loops: Map<number, t.Node>;
}

export interface Scope { names: Map<string, number>; layout: Layout; up: Scope | null; node: t.Node }

type Jump = { at: number };
/** 编译 break / continue / return 时要依次退出的东西 */
type Ctx =
  | { k: 'loop'; labels: string[]; brk: number[]; cont: number[]; pops: number }
  | { k: 'switch'; labels: string[]; brk: number[] }
  | { k: 'block'; labels: string[]; brk: number[] }
  /** held：finally 因异常而执行的那一份，栈上压着那个异常 */
  | { k: 'try' } | { k: 'env' } | { k: 'finally'; body: t.BlockStatement } | { k: 'held'; pops: number };

const isFn = (n: any): n is t.Function => t.isFunction(n);

/** 一个节点底下（不进里面的函数）的 var 名字 */
function varNames(root: t.Node, out: Set<string>): void {
  const go = (n: any): void => {
    if (!n || typeof n.type !== 'string') return;
    if (t.isVariableDeclaration(n) && n.kind === 'var') for (const d of n.declarations) for (const k of Object.keys(t.getBindingIdentifiers(d.id))) out.add(k);
    // 块里的函数声明：不严格的时候外面也看得到，按函数一层的名字算
    if (t.isFunctionDeclaration(n)) { if (n.id) out.add(n.id.name); return; }
    if (isFn(n) || t.isClass(n)) return;
    if (t.isExpression(n) && !t.isSequenceExpression(n)) return;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = (n as any)[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
  };
  for (const k of t.VISITOR_KEYS[root.type] ?? []) { const v = (root as any)[k]; if (Array.isArray(v)) v.forEach(go); else if (k === 'body' || !isFn(root)) go(v); }
}

/** 直接写在这个语句列表里的 let / const / class */
function lexicalNames(list: t.Statement[]): string[] {
  const out: string[] = [];
  for (const s of list) {
    if (t.isVariableDeclaration(s) && s.kind !== 'var') for (const d of s.declarations) out.push(...Object.keys(t.getBindingIdentifiers(d.id)));
    else if (t.isClassDeclaration(s) && s.id) out.push(s.id.name);
  }
  return out;
}

/** 节点里面的函数用到的名字（不分有没有被遮住，只多不少） */
function namesInFunctions(root: t.Node, cache: WeakMap<t.Node, Set<string>>): Set<string> {
  let s = cache.get(root);
  if (s) return s;
  cache.set(root, s = new Set());
  const go = (n: any, inside: boolean): void => {
    if (!n || typeof n.type !== 'string') return;
    if (inside && t.isIdentifier(n)) s!.add(n.name);
    const into = inside || isFn(n) || t.isClass(n);
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) for (const e of v) go(e, into); else go(v, into); }
  };
  go(root, false);
  return s;
}

/** case 的标号写成算式的（-0x1f3 + 0x21a * 0x3）：都是写死的数就算出来 */
function constant(e: t.Node | null | undefined): number | null {
  if (t.isNumericLiteral(e)) return e.value;
  if (t.isParenthesizedExpression(e)) return constant(e.expression);
  if (t.isUnaryExpression(e)) { const v = constant(e.argument); return v === null ? null : e.operator === '-' ? -v : e.operator === '+' ? v : e.operator === '~' ? ~v : null; }
  if (!t.isBinaryExpression(e)) return null;
  const a = constant(e.left), b = constant(e.right);
  if (a === null || b === null) return null;
  switch (e.operator) { case '+': return a + b; case '-': return a - b; case '*': return a * b; case '/': return a / b; case '%': return a % b; case '^': return a ^ b; case '&': return a & b; case '|': return a | b; case '<<': return a << b; case '>>': return a >> b; case '>>>': return a >>> b; default: return null; }
}

/** 一份脚本：记着节点的上级、各层作用域、编好的函数 */
export class Unit {
  private parents: Map<t.Node, t.Node> | null = null;
  private readonly scopes = new Map<t.Node, Scope>();
  private readonly codes = new Map<t.Node, Code>();
  private readonly pieces = new Map<t.Node, Code>();
  private readonly captured = new WeakMap<t.Node, Set<string>>();
  private readonly ctors = new WeakMap<t.Class, t.ClassMethod>();
  private layoutIds = 0;
  private codeIds = 0;

  constructor(readonly ast: t.File) {}

  parentOf(n: t.Node): t.Node | null {
    if (!this.parents) {
      const m = this.parents = new Map<t.Node, t.Node>();
      const stack: any[] = [this.ast.program];
      while (stack.length) {
        const n2 = stack.pop();
        for (const k of t.VISITOR_KEYS[n2.type] ?? []) {
          const v = n2[k];
          if (Array.isArray(v)) { for (const e of v) if (e) { m.set(e, n2); stack.push(e); } } else if (v && typeof v.type === 'string') { m.set(v, n2); stack.push(v); }
        }
      }
    }
    return this.parents.get(n) ?? null;
  }
  /** 拿别的源码（内置函数的 JS 写法）编的时候，登记一棵新的子树 */
  adopt(root: t.Node, parent: t.Node): void {
    this.parentOf(root);
    this.parents!.set(root, parent);
    const go = (n: any): void => { for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; for (const e of Array.isArray(v) ? v : [v]) if (e && typeof e.type === 'string') { this.parents!.set(e, n); go(e); } } };
    go(root);
  }

  enclosingFunction(n: t.Node): t.Function | t.Program {
    let p = this.parentOf(n);
    while (p && !isFn(p) && !t.isProgram(p)) p = this.parentOf(p);
    return (p ?? this.ast.program) as t.Function | t.Program;
  }

  /** 开作用域的节点：函数、脚本、块、for、catch、switch、类 */
  private static opens(n: t.Node): boolean {
    return isFn(n) || t.isProgram(n) || t.isBlockStatement(n) || t.isFor(n) || t.isCatchClause(n) || t.isSwitchStatement(n) || t.isClassExpression(n);
  }

  /** 节点所在的最里面一层作用域（节点自己开作用域的，是外面那层） */
  scopeAround(n: t.Node): Scope {
    let p = this.parentOf(n);
    while (p && !Unit.opens(p)) p = this.parentOf(p);
    return this.scopeOf(p ?? this.ast.program);
  }

  scopeOf(node: t.Node): Scope {
    const old = this.scopes.get(node);
    if (old) return old;
    const up = t.isProgram(node) ? null : this.scopeAround(node);
    const fresh = (): Layout => ({ id: ++this.layoutIds, names: [], up: up ? up.layout : null, node, at: [] });
    let names: string[] = [];
    let own = false;
    if (isFn(node)) {
      own = true;
      const s = new Set<string>();
      for (const p of node.params) for (const k of Object.keys(t.getBindingIdentifiers(p as any))) s.add(k);
      if (t.isBlockStatement(node.body)) { varNames(node, s); for (const k of lexicalNames(node.body.body)) s.add(k); }
      names = [...s];
      // 函数表达式自己的名字：里面没有同名的才看得到
      if (t.isFunctionExpression(node) && node.id && !s.has(node.id.name)) names.push(node.id.name);
    } else if (t.isProgram(node)) {
      own = true;
      const s = new Set<string>();
      varNames(node, s);
      for (const k of lexicalNames(node.body)) s.add(k);
      names = [...s];
    } else if (t.isBlockStatement(node)) {
      // 函数体的那个块和函数是同一层
      const p = this.parentOf(node);
      if (p && isFn(p)) { const s = this.scopeOf(p); this.scopes.set(node, s); return s; }
      names = lexicalNames(node.body);
    } else if (t.isSwitchStatement(node)) names = node.cases.flatMap((c) => lexicalNames(c.consequent));
    else if (t.isForStatement(node)) { if (t.isVariableDeclaration(node.init) && node.init.kind !== 'var') names = lexicalNames([node.init]); }
    else if (t.isForInStatement(node) || t.isForOfStatement(node)) { if (t.isVariableDeclaration(node.left) && node.left.kind !== 'var') names = lexicalNames([node.left]); }
    else if (t.isCatchClause(node)) names = node.param ? Object.keys(t.getBindingIdentifiers(node.param as any)) : [];
    else if (t.isClassExpression(node)) names = node.id ? [node.id.name] : [];
    if (!own && names.length && this.perTurn(node)) {
      const used = namesInFunctions(node, this.captured);
      own = names.some((k) => used.has(k));
    }
    const layout = own ? fresh() : up!.layout;
    const s: Scope = { names: new Map(), layout, up, node };
    for (const k of names) { s.names.set(k, layout.names.length); layout.names.push(k); layout.at.push(node); }
    this.scopes.set(node, s);
    return s;
  }
  /** 在同一个函数里，这个块会不会执行不止一次（在循环里） */
  private perTurn(node: t.Node): boolean {
    if (t.isFor(node)) return true;
    for (let p = this.parentOf(node); p && !isFn(p); p = this.parentOf(p)) if (t.isLoop(p)) return true;
    return false;
  }
  /** 这一格变量有没有被里面的函数用到；写在 except 里面的函数不算（处理代码里临时用一下的回调） */
  usedInside(layout: Layout, slot: number, except: t.Node | null = null): boolean {
    const at = layout.at[slot], name = layout.names[slot], key = layout.id + ':' + slot + ':' + (except?.start ?? '');
    let r = this.inner.get(key);
    if (r !== undefined) return r;
    r = false;
    if (namesInFunctions(at, this.captured).has(name)) {
      const scope = this.scopeOf(at);
      const go = (n: any, inside: boolean): boolean => {
        if (!n || typeof n.type !== 'string' || n === except) return false;
        if (inside && t.isIdentifier(n) && n.name === name) { const p = this.parentOf(n); if (!(t.isMemberExpression(p) && p.property === n && !p.computed) && !(t.isObjectProperty(p) && p.key === n && !p.computed && p.value !== n) && this.resolve(this.scopeAround(n), name)?.scope === scope) return true; }
        const into = inside || (isFn(n) && n !== at);
        for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v) ? v.some((e) => go(e, into)) : go(v, into)) return true; }
        return false;
      };
      r = go(at, false);
    }
    this.inner.set(key, r);
    return r;
  }
  private readonly inner = new Map<string, boolean>();
  /** 这个块有没有自己的变量表 */
  ownsLayout(node: t.Node): boolean { const s = this.scopeOf(node); return s.node === node && s.layout.node === node; }

  /** 名字在哪一层、第几个；没有声明的是全局的，返回 null */
  resolve(from: Scope, name: string): { depth: number; slot: number; scope: Scope } | null {
    for (let s: Scope | null = from; s; s = s.up) {
      const slot = s.names.get(name);
      if (slot === undefined) continue;
      let depth = 0;
      for (let l: Layout | null = from.layout; l && l !== s.layout; l = l.up) depth++;
      return { depth, slot, scope: s };
    }
    return null;
  }

  /** 这个函数（或者它所在的地方）是不是严格模式 */
  strict(fn: t.Node): boolean {
    for (let n: t.Node | null = fn; n; n = this.parentOf(n)) {
      if (t.isClassBody(n) || (t.isProgram(n) && n.body.some((x) => t.isImportDeclaration(x) || t.isExportDeclaration(x)))) return true;
      const d = isFn(n) ? (t.isBlockStatement(n.body) ? n.body.directives : []) : t.isProgram(n) ? n.directives : [];
      if (d.some((x) => x.value.value === 'use strict')) return true;
    }
    return false;
  }
  codeOf(fn: t.Function): Code {
    let c = this.codes.get(fn);
    if (!c) { c = new Compiler(this, ++this.codeIds).func(fn); this.codes.set(fn, c); }
    return c;
  }
  /** 没有写构造函数的类：补一个空的（字段在构造函数开头赋值，见 Compiler.func） */
  emptyCtor(c: t.Class): t.ClassMethod {
    let f = this.ctors.get(c);
    if (!f) { f = t.classMethod('constructor', t.identifier('constructor'), [], t.blockStatement([])); this.adopt(f, c.body); this.ctors.set(c, f); }
    return f;
  }
  /** 把一个表达式、几条语句编成没有参数的一段（在 scope 这一层里执行）：取外层变量的初值用 */
  snippet(node: t.Expression | t.Statement, scope: Scope): Code {
    let c = this.pieces.get(node);
    if (!c) { c = new Compiler(this, ++this.codeIds).piece(node, scope); this.pieces.set(node, c); }
    return c;
  }
}

const nameOfFn = (fn: t.Function): string => ((t.isFunctionDeclaration(fn) || t.isFunctionExpression(fn)) && fn.id ? fn.id.name
  : (t.isObjectMethod(fn) || t.isClassMethod(fn)) && t.isIdentifier(fn.key) ? fn.key.name : '');

class Compiler {
  private ins: Ins[] = [];
  private ctx: Ctx[] = [];
  private scope!: Scope;
  private readonly loops = new Map<number, t.Node>();
  private pending: string[] = [];

  constructor(private readonly unit: Unit, private readonly id: number) {}

  func(fn: t.Function): Code {
    if (fn.async || fn.generator) throw new Unsupported('async / 生成器函数', fn);
    this.scope = this.unit.scopeOf(fn);
    const layout = this.scope.layout;
    if (t.isFunctionExpression(fn) && fn.id && this.scope.names.has(fn.id.name) && !fn.params.some((p) => fn.id!.name in t.getBindingIdentifiers(p as any))) {
      const s = new Set<string>();
      if (t.isBlockStatement(fn.body)) { varNames(fn, s); for (const k of lexicalNames(fn.body.body)) s.add(k); }
      if (!s.has(fn.id.name)) { this.e('callee'); this.store(fn.id.name, fn); }
    }
    fn.params.forEach((p, i) => {
      if (t.isRestElement(p)) { this.e('rest', i); this.bind(p.argument as any, p); }
      else if (t.isTSParameterProperty(p)) throw new Unsupported('TypeScript 参数', p);
      else { this.e('arg', i); this.bind(p as any, p); }
    });
    if (t.isClassMethod(fn) && fn.kind === 'constructor') {
      for (const f of (this.unit.parentOf(fn) as t.ClassBody).body) {
        if ((!t.isClassProperty(f) && !t.isClassPrivateProperty(f)) || f.static) continue;
        this.e('this'); this.e('const', this.propKey(f.key)); if (f.value) this.expr(f.value); else this.e('const', undefined);
        this.e('set', undefined, undefined, f); this.e('pop');
      }
    }
    const body = this.ins.length;
    if (t.isBlockStatement(fn.body)) {
      this.hoist(fn.body.body);
      for (const s of fn.body.body) this.stmt(s);
      this.e('const', undefined);
    } else { this.expr(fn.body); if (this.ins[body]) this.ins[body].s = fn.body; }
    this.e('ret');
    return { id: this.id, node: fn, name: nameOfFn(fn), ins: this.ins, layout, params: fn.params.length, arrow: t.isArrowFunctionExpression(fn), strict: this.unit.strict(fn), loops: this.loops, body };
  }
  piece(node: t.Expression | t.Statement, scope: Scope): Code {
    this.scope = scope;
    if (t.isStatement(node)) { this.hoist([node]); this.stmt(node); this.e('const', undefined); } else this.expr(node);
    this.e('ret');
    return { id: this.id, node, name: '', ins: this.ins, layout: scope.layout, params: 0, arrow: true, strict: false, loops: this.loops, body: 0 };
  }

  // ---- 发指令、跳转 ----
  private e(o: Op, a: any = undefined, b: any = undefined, n: t.Node | null = null): number { this.ins.push({ o, a, b, n, s: o === 'call' || o === 'callv' || o === 'new' || o === 'newv' ? n : null }); return this.ins.length - 1; }
  private jump(o: Op, n: t.Node | null = null): Jump { return { at: this.e(o, -1, undefined, n) }; }
  private land(...js: Jump[]): void { for (const j of js) this.ins[j.at].a = this.ins.length; }
  private here(): number { return this.ins.length; }
  /** 条件的两边在这里合上：翻字节码时可以当成一个位置，几十个条件连着也不会路路翻倍 */
  private join(n: t.Node): void { this.loops.set(this.e('join', n), n); }

  private load(name: string, n: t.Node): void {
    if (name === 'undefined' && !this.unit.resolve(this.scope, name)) { this.e('const', undefined); return; }
    const r = this.unit.resolve(this.scope, name);
    if (r) { this.e('var', r.depth, r.slot, n); return; }
    if (name === 'arguments') { this.e('args', undefined, undefined, n); return; }
    this.e('glob', name, undefined, n);
  }
  private store(name: string, n: t.Node): void {
    const r = this.unit.resolve(this.scope, name);
    if (r) this.e('setvar', r.depth, r.slot, n); else this.e('setglob', name, undefined, n);
  }
  /** 栈顶的值存进一个名字或解构 */
  private bind(p: t.LVal | t.Expression, n: t.Node): void {
    if (t.isIdentifier(p)) { this.store(p.name, p); return; }
    if (t.isAssignmentPattern(p)) {
      this.e('dup'); this.e('const', undefined); this.e('bin', '===');
      const j = this.jump('jf'); this.e('pop'); this.expr(p.right); this.land(j);
      this.bind(p.left as any, n);
      return;
    }
    if (t.isMemberExpression(p)) {
      // [v] → [obj, key, v]
      this.expr(p.object as t.Expression); this.key(p); this.e('rot3'); this.e('rot3');
      // 现在是 [obj, key, v]
      this.e('set', undefined, undefined, p); this.e('pop');
      return;
    }
    if (t.isArrayPattern(p)) {
      p.elements.forEach((x, i) => {
        if (!x) return;
        this.e('dup');
        if (t.isRestElement(x)) { this.e('const', 'slice'); this.e('getm', true); this.e('const', i); this.e('call', 1, undefined, n); this.bind(x.argument as any, n); return; }
        this.e('const', i); this.e('get', false, undefined, n); this.bind(x as any, n);
      });
      this.e('pop');
      return;
    }
    if (t.isObjectPattern(p)) {
      for (const q of p.properties) {
        if (t.isRestElement(q)) throw new Unsupported('对象解构里的 ...', q);
        this.e('dup');
        if (q.computed) this.expr(q.key as t.Expression); else this.e('const', t.isIdentifier(q.key) ? q.key.name : t.isStringLiteral(q.key) ? q.key.value : String((q.key as any).value));
        this.e('get', true, undefined, q); this.bind(q.value as any, n);
      }
      this.e('pop');
      return;
    }
    throw new Unsupported('赋值的左边：' + p.type, p);
  }

  /** 函数声明提到最前面 */
  private hoist(list: t.Statement[]): void {
    for (const s of list) if (t.isFunctionDeclaration(s) && s.id) { this.e('fn', s, undefined, s); this.store(s.id.name, s); }
  }

  // ---- 语句 ----
  private stmt(s: t.Statement): void {
    const at = this.ins.length;
    this.state(s);
    // 最里面那条：块、标签自己停不住。循环的记在条件上（loop 是转回开头时也要经过的）
    let k = at;
    while (this.ins[k]?.o === 'loop') k++;
    const i = this.ins[k];
    if (i && (i.s === null || !t.isStatement(i.s))) i.s = s;
  }
  private state(s: t.Statement): void {
    const labels = this.pending;
    this.pending = [];
    switch (s.type) {
      case 'ExpressionStatement': this.drop(s.expression); return;
      case 'VariableDeclaration': {
        for (const d of s.declarations) {
          if (d.init) { this.expr(d.init); this.bind(d.id as any, d); }
          // 循环里的 let x; 每圈都从 undefined 开始
          else if (s.kind !== 'var' && t.isIdentifier(d.id)) { this.e('const', undefined); this.store(d.id.name, d); }
        }
        return;
      }
      case 'FunctionDeclaration': case 'EmptyStatement': case 'DebuggerStatement': return;
      case 'ClassDeclaration': { this.klass(s); if (s.id) this.store(s.id.name, s); else this.e('pop'); return; }
      case 'ReturnStatement': {
        if (s.argument) this.expr(s.argument); else this.e('const', undefined);
        this.unwind(0);
        this.e('ret', undefined, undefined, s);
        return;
      }
      case 'ThrowStatement': this.expr(s.argument); this.e('throw', undefined, undefined, s); return;
      case 'IfStatement': {
        this.expr(s.test);
        const no = this.jump('jf', s);
        this.stmt(s.consequent);
        if (!s.alternate) { this.land(no); this.join(s); return; }
        const end = this.jump('jmp'); this.land(no); this.stmt(s.alternate); this.land(end); this.join(s);
        return;
      }
      case 'BlockStatement': {
        const c: Ctx | null = labels.length ? { k: 'block', labels, brk: [] } : null;
        if (c) this.ctx.push(c);
        this.scoped(s, () => { this.hoist(s.body); for (const x of s.body) this.stmt(x); });
        if (c) { this.ctx.pop(); for (const j of c.brk) this.land({ at: j }); }
        return;
      }
      case 'LabeledStatement': {
        this.pending = [...labels, s.label.name];
        const b = s.body;
        if (t.isLoop(b) || t.isSwitchStatement(b) || t.isBlockStatement(b) || t.isLabeledStatement(b)) { this.stmt(b); return; }
        const ls = this.pending; this.pending = [];
        const c: Ctx = { k: 'block', labels: ls, brk: [] };
        this.ctx.push(c); this.stmt(b); this.ctx.pop(); for (const j of c.brk) this.land({ at: j });
        return;
      }
      case 'WhileStatement': case 'DoWhileStatement': case 'ForStatement': this.loop(s, labels); return;
      case 'ForInStatement': case 'ForOfStatement': this.each(s, labels); return;
      case 'SwitchStatement': this.sw(s, labels); return;
      case 'BreakStatement': case 'ContinueStatement': this.leave(s); return;
      case 'TryStatement': this.tryStmt(s); return;
      default: throw new Unsupported('语句 ' + s.type, s);
    }
  }
  /** 块有自己的变量表时，进出各发一条 */
  private scoped(node: t.Node, body: () => void): void {
    const was = this.scope;
    this.scope = this.unit.scopeOf(node);
    const own = this.unit.ownsLayout(node);
    if (own) { this.e('penv', this.scope.layout); this.ctx.push({ k: 'env' }); }
    body();
    if (own) { this.ctx.pop(); this.e('xenv'); }
    this.scope = was;
  }
  private head(s: t.Node): number { const at = this.e('loop', s, undefined, s); this.loops.set(at, s); return at; }

  private loop(s: t.WhileStatement | t.DoWhileStatement | t.ForStatement, labels: string[]): void {
    const c: Ctx = { k: 'loop', labels, brk: [], cont: [], pops: 0 };
    if (t.isDoWhileStatement(s)) {
      const top = this.head(s);
      this.ctx.push(c); this.stmt(s.body); this.ctx.pop();
      for (const j of c.cont) this.land({ at: j });
      this.expr(s.test); this.e('jt', top, undefined, s);
      for (const j of c.brk) this.land({ at: j });
      return;
    }
    const test = s.test;
    if (t.isWhileStatement(s)) {
      const top = this.head(s);
      this.expr(s.test);
      const out = this.jump('jf', s);
      this.ctx.push(c); this.stmt(s.body); this.ctx.pop();
      for (const j of c.cont) this.ins[j].a = top;
      this.e('jmp', top);
      this.land(out); for (const j of c.brk) this.land({ at: j });
      return;
    }
    this.scoped(s, () => {
      if (s.init) { if (t.isVariableDeclaration(s.init)) this.stmt(s.init); else this.drop(s.init); }
      const top = this.head(s);
      let out: Jump | null = null;
      if (test) { this.expr(test); out = this.jump('jf', s); }
      this.ctx.push(c); this.stmt(s.body); this.ctx.pop();
      for (const j of c.cont) this.land({ at: j });
      if (this.unit.ownsLayout(s)) this.e('cpenv');
      if (s.update) this.drop(s.update);
      this.e('jmp', top);
      if (out) this.land(out);
      for (const j of c.brk) this.land({ at: j });
    });
  }
  private each(s: t.ForInStatement | t.ForOfStatement, labels: string[]): void {
    if (t.isForOfStatement(s) && s.await) throw new Unsupported('for await', s);
    const c: Ctx = { k: 'loop', labels, brk: [], cont: [], pops: 1 };
    this.expr(s.right);
    this.e(t.isForInStatement(s) ? 'forin' : 'forof', undefined, undefined, s);
    const top = this.head(s);
    const out = this.jump(t.isForInStatement(s) ? 'nextin' : 'nextof', s);
    this.ctx.push(c);
    this.scoped(s, () => {
      const l = s.left;
      if (t.isVariableDeclaration(l)) this.bind(l.declarations[0].id as any, l); else this.bind(l as any, l);
      this.stmt(s.body);
    });
    this.ctx.pop();
    for (const j of c.cont) this.ins[j].a = top;
    this.e('jmp', top);
    for (const j of c.brk) this.land({ at: j });
    this.e('pop');
    this.land(out);
  }
  private sw(s: t.SwitchStatement, labels: string[]): void {
    const c: Ctx = { k: 'switch', labels, brk: [] };
    this.expr(s.discriminant);
    const lit = (e: t.Expression | null | undefined): { v: any } | null => {
      if (t.isStringLiteral(e) || t.isBooleanLiteral(e)) return { v: e.value };
      if (t.isNullLiteral(e)) return { v: null };
      const n = constant(e);
      return n === null ? null : { v: n };
    };
    const vals = s.cases.map((x) => (x.test ? lit(x.test) : null));
    const plain = s.cases.every((x, i) => !x.test || vals[i]);
    const starts: number[] = [];
    this.scoped(s, () => {
      let swAt = -1;
      let tests: Jump[] = [], none: Jump | null = null;
      if (plain) swAt = this.e('sw', null, -1, s);
      else {
        tests = s.cases.map((x) => {
          if (!x.test) return { at: -1 };
          this.e('dup'); this.expr(x.test); this.e('bin', '===', undefined, x);
          return this.jump('jt', x);
        });
        none = this.jump('jmp');
      }
      this.ctx.push(c);
      for (const x of s.cases) this.hoist(x.consequent);
      const body = this.here();
      // 有函数声明提前的话，跳进各个分支之前要先执行它们；解释器里没有这种写法
      if (body !== (plain ? swAt + 1 : none!.at + 1)) throw new Unsupported('switch 里的函数声明', s);
      let fall: Jump | null = null;
      s.cases.forEach((x, i) => {
        if (plain) starts[i] = this.here();
        else {
          // 走比较过来的，栈上还留着 switch 的值，先丢掉；从上一个分支落下来的没有
          if (i) fall = this.jump('jmp');
          if (x.test) this.land(tests[i]);
          starts[i] = this.here();
          this.e('pop');
          if (fall) this.land(fall);
        }
        for (const y of x.consequent) this.stmt(y);
      });
      this.ctx.pop();
      const def = s.cases.findIndex((x) => !x.test);
      if (plain) {
        const m = new Map<any, number>();
        s.cases.forEach((x, i) => { if (x.test && !m.has(vals[i]!.v)) m.set(vals[i]!.v, starts[i]); });
        this.ins[swAt].a = m;
        this.ins[swAt].b = def >= 0 ? starts[def] : this.here();
      } else if (def >= 0) this.ins[none!.at].a = starts[def];
      else { const end = this.jump('jmp'); this.land(none!); this.e('pop'); this.land(end); }
      for (const j of c.brk) this.land({ at: j });
    });
  }
  /** 退到 ctx 的第 depth 层外面：依次关掉 try、执行 finally、退出变量表。keep：栈顶留着返回值 */
  private unwind(depth: number, jumping = false): void {
    const was = this.ctx;
    for (let i = was.length - 1; i >= depth; i--) {
      const c = was[i];
      if (c.k === 'try') this.e('endtry');
      else if (c.k === 'env') this.e('xenv');
      else if (c.k === 'finally') {
        this.ctx = was.slice(0, i);
        const sc = this.scope;
        this.scope = this.unit.scopeAround(c.body);
        this.stmt(c.body);
        this.scope = sc;
      } else if (c.k === 'loop' && jumping && i > depth) for (let k = 0; k < c.pops; k++) this.e('pop');
    }
    this.ctx = was;
  }
  private leave(s: t.BreakStatement | t.ContinueStatement): void {
    const label = s.label?.name;
    const brk = t.isBreakStatement(s);
    for (let i = this.ctx.length - 1; i >= 0; i--) {
      const c = this.ctx[i];
      if (c.k !== 'loop' && c.k !== 'switch' && c.k !== 'block') continue;
      if (label ? !c.labels.includes(label) : c.k === 'block' || (!brk && c.k !== 'loop')) continue;
      if (!brk && c.k !== 'loop') throw new Unsupported('continue 的标签', s);
      // 里面的层都退掉；i 这一层自己的 for-in 迭代器留着，落点那里会处理
      const was = this.ctx;
      for (let j = was.length - 1; j > i; j--) {
        const d = was[j];
        this.ctx = was.slice(0, j);
        if (d.k === 'try') this.e('endtry');
        else if (d.k === 'env') this.e('xenv');
        else if (d.k === 'finally') { const sc = this.scope; this.scope = this.unit.scopeAround(d.body); this.stmt(d.body); this.scope = sc; }
        else if (d.k === 'loop' || d.k === 'held') for (let k = 0; k < d.pops; k++) this.e('pop');
      }
      this.ctx = was;
      const at = this.e('jmp', -1, undefined, s);
      if (brk) c.brk.push(at); else (c as any).cont.push(at);
      return;
    }
    throw new Unsupported('break / continue 找不到去处', s);
  }
  private tryStmt(s: t.TryStatement): void {
    const fin = s.finalizer ?? null;
    const inner = (): void => {
      if (!s.handler) { this.stmt(s.block); return; }
      const h = s.handler;
      const t0 = this.jump('try', s);
      this.ctx.push({ k: 'try' }); this.stmt(s.block); this.ctx.pop();
      this.e('endtry');
      const end = this.jump('jmp');
      this.land(t0);
      this.scoped(h, () => { if (h.param) this.bind(h.param as any, h); else this.e('pop'); this.stmt(h.body); });
      this.land(end);
    };
    if (!fin) { inner(); return; }
    const t0 = this.jump('try', s);
    this.ctx.push({ k: 'finally', body: fin }, { k: 'try' });
    inner();
    this.ctx.pop(); this.ctx.pop();
    this.e('endtry');
    this.stmt(fin);
    const end = this.jump('jmp');
    this.land(t0);
    // 栈上是异常：执行 finally，再抛出去
    this.ctx.push({ k: 'held', pops: 1 }); this.stmt(fin); this.ctx.pop();
    this.e('throw', undefined, undefined, s);
    this.land(end);
  }

  // ---- 表达式 ----
  /** 只要副作用，不要值 */
  private drop(e: t.Expression): void {
    if (t.isSequenceExpression(e)) { for (const x of e.expressions) this.drop(x); return; }
    if (t.isUpdateExpression(e)) { this.update(e, false); return; }
    if (t.isConditionalExpression(e)) {
      this.expr(e.test); const no = this.jump('jf', e); this.drop(e.consequent); const end = this.jump('jmp'); this.land(no); this.drop(e.alternate); this.land(end);
      return;
    }
    if (t.isLogicalExpression(e) && e.operator !== '??') {
      this.expr(e.left); const out = this.jump(e.operator === '&&' ? 'jf' : 'jt', e); this.drop(e.right); this.land(out);
      return;
    }
    if (t.isUnaryExpression(e) && e.operator === 'void') { this.drop(e.argument); return; }
    if (t.isParenthesizedExpression(e)) { this.drop(e.expression); return; }
    this.expr(e); this.e('pop');
  }
  /** 成员读取的键（压栈）；返回是不是源码里写死的名字。text：混淆器的取字符串函数（_0x5edc27(0x87)），参数都是写死的 */
  private key(m: t.MemberExpression | t.OptionalMemberExpression): boolean | 'text' {
    if (!m.computed) {
      if (t.isPrivateName(m.property)) { this.e('const', '#' + m.property.id.name); return true; }
      this.e('const', (m.property as t.Identifier).name);
      return true;
    }
    if (t.isStringLiteral(m.property) || t.isNumericLiteral(m.property)) { this.e('const', m.property.value); return true; }
    this.expr(m.property as t.Expression);
    return t.isCallExpression(m.property) && t.isIdentifier(m.property.callee) && m.property.arguments.length > 0 && m.property.arguments.every((x) => t.isNumericLiteral(x) || t.isStringLiteral(x)) ? 'text' : false;
  }
  private expr(e: t.Expression | t.PrivateName | t.V8IntrinsicIdentifier): void {
    switch (e.type) {
      case 'NumericLiteral': case 'StringLiteral': case 'BooleanLiteral': this.e('const', e.value, undefined, e); return;
      case 'BigIntLiteral': this.e('const', BigInt(e.value), undefined, e); return;
      case 'NullLiteral': this.e('const', null); return;
      case 'Identifier': this.load(e.name, e); return;
      case 'ThisExpression': this.e('this', undefined, undefined, e); return;
      case 'ParenthesizedExpression': this.expr(e.expression); return;
      case 'RegExpLiteral': this.e('regex', e.pattern, e.flags, e); return;
      case 'FunctionExpression': case 'ArrowFunctionExpression': this.e('fn', e, undefined, e); return;
      case 'ClassExpression': { const was = this.scope; this.scope = this.unit.scopeOf(e); this.klass(e); if (e.id) { this.e('dup'); this.store(e.id.name, e); } this.scope = was; return; }
      case 'SequenceExpression': e.expressions.forEach((x, i) => { if (i < e.expressions.length - 1) this.drop(x); else this.expr(x); }); return;
      case 'TemplateLiteral': {
        this.e('const', e.quasis[0].value.cooked ?? '');
        e.expressions.forEach((x, i) => { this.expr(x as t.Expression); this.e('bin', '+', undefined, e); const q = e.quasis[i + 1].value.cooked ?? ''; if (q) { this.e('const', q); this.e('bin', '+', undefined, e); } });
        return;
      }
      case 'ArrayExpression': {
        this.e('arr0', undefined, undefined, e);
        for (const x of e.elements) { if (!x) { this.e('const', undefined); this.e('push1'); } else if (t.isSpreadElement(x)) { this.expr(x.argument); this.e('spread', undefined, undefined, x); } else { this.expr(x); this.e('push1'); } }
        return;
      }
      case 'ObjectExpression': this.object(e); return;
      case 'UnaryExpression': {
        if (e.operator === 'void') { this.drop(e.argument); this.e('const', undefined); return; }
        if (e.operator === 'delete') {
          const m = t.isParenthesizedExpression(e.argument) ? e.argument.expression : e.argument;
          if (t.isMemberExpression(m) || t.isOptionalMemberExpression(m)) { this.expr(m.object as t.Expression); this.key(m); this.e('delete', undefined, undefined, e); } else { this.drop(m); this.e('const', true); }
          return;
        }
        if (e.operator === 'typeof' && t.isIdentifier(e.argument) && !this.unit.resolve(this.scope, e.argument.name) && e.argument.name !== 'arguments' && e.argument.name !== 'undefined') { this.e('typeofglob', e.argument.name, undefined, e); return; }
        if (e.operator === 'throw') throw new Unsupported('throw 表达式', e);
        this.expr(e.argument); this.e('un', e.operator, undefined, e);
        return;
      }
      case 'UpdateExpression': this.update(e, true); return;
      case 'BinaryExpression': {
        if (e.operator === '|>') throw new Unsupported('管道运算', e);
        if (t.isPrivateName(e.left)) this.e('const', '#' + e.left.id.name); else this.expr(e.left);
        this.expr(e.right); this.e('bin', e.operator, undefined, e);
        return;
      }
      case 'LogicalExpression': {
        this.expr(e.left);
        if (e.operator === '??') { const has = this.jump('jn', e); const end = this.jump('jmp'); this.land(has); this.e('pop'); this.expr(e.right); this.land(end); this.join(e); return; }
        this.e('dup'); const out = this.jump(e.operator === '&&' ? 'jf' : 'jt', e); this.e('pop'); this.expr(e.right); this.land(out); this.join(e);
        return;
      }
      case 'ConditionalExpression': {
        this.expr(e.test); const no = this.jump('jf', e); this.expr(e.consequent); const end = this.jump('jmp'); this.land(no); this.expr(e.alternate); this.land(end); this.join(e);
        return;
      }
      case 'AssignmentExpression': this.assign(e); return;
      case 'MemberExpression': { if (t.isSuper(e.object)) throw new Unsupported('super', e); this.expr(e.object); const lit = this.key(e); this.e('get', lit, undefined, e); return; }
      case 'OptionalMemberExpression': case 'OptionalCallExpression': { const outs: Jump[] = []; this.chain(e, outs); const end = this.jump('jmp'); if (outs.length) { this.land(...outs); this.e('pop'); this.e('const', undefined); } this.land(end); return; }
      case 'CallExpression': this.call(e); return;
      case 'NewExpression': {
        this.expr(e.callee as t.Expression);
        if (e.arguments.some((a) => t.isSpreadElement(a))) { this.argList(e.arguments as any); this.e('newv', undefined, undefined, e); } else { for (const a of e.arguments) this.expr(a as t.Expression); this.e('new', e.arguments.length, undefined, e); }
        return;
      }
      case 'MetaProperty': if (e.meta.name === 'new') { this.e('newtarget'); return; } throw new Unsupported('import.meta', e);
      default: throw new Unsupported('表达式 ' + e.type, e);
    }
  }
  private argList(args: (t.Expression | t.SpreadElement)[]): void {
    this.e('arr0');
    for (const a of args) if (t.isSpreadElement(a)) { this.expr(a.argument); this.e('spread', undefined, undefined, a); } else { this.expr(a); this.e('push1'); }
  }
  /** 调用的接收者和函数压栈：[接收者, 函数] */
  private callee(c: t.Expression | t.Super | t.V8IntrinsicIdentifier | t.Import): void {
    const m = t.isParenthesizedExpression(c) ? c.expression : c;
    if (t.isSuper(m) || (t.isMemberExpression(m) && t.isSuper(m.object))) throw new Unsupported('super', m);
    if (t.isImport(m)) throw new Unsupported('import()', m);
    if (t.isMemberExpression(m)) { this.expr(m.object as t.Expression); const lit = this.key(m); this.e('getm', lit, undefined, m); return; }
    this.e('const', undefined); this.expr(m as t.Expression);
  }
  private call(e: t.CallExpression): void {
    this.callee(e.callee as any);
    if (e.arguments.some((a) => t.isSpreadElement(a))) { this.argList(e.arguments as any); this.e('callv', undefined, undefined, e); return; }
    for (const a of e.arguments) this.expr(a as t.Expression);
    this.e('call', e.arguments.length, undefined, e);
  }
  /** a?.b、a?.()：outs 是碰到空值时跳出去的地方（栈上留着那个空值） */
  private chain(e: t.Expression, outs: Jump[]): void {
    if (t.isOptionalMemberExpression(e)) {
      this.chain(e.object, outs);
      if (e.optional) outs.push(this.jump('jn', e));
      const lit = this.key(e); this.e('get', lit, undefined, e);
      return;
    }
    if (t.isOptionalCallExpression(e)) {
      const c = e.callee;
      if (t.isOptionalMemberExpression(c) || t.isMemberExpression(c)) {
        this.chain(c.object as t.Expression, outs);
        if ((c as any).optional) outs.push(this.jump('jn', c));
        const lit = this.key(c as any); this.e('getm', lit, undefined, c);
      } else { this.e('const', undefined); this.chain(c as t.Expression, outs); }
      if (e.optional) { /* 函数是空值：把接收者丢掉，留下空值 */ const ok = this.jump('jn', e); const go = this.jump('jmp'); this.land(ok); this.e('swap'); this.e('pop'); outs.push(this.jump('jmp')); this.land(go); }
      if (e.arguments.some((a) => t.isSpreadElement(a))) { this.argList(e.arguments as any); this.e('callv', undefined, undefined, e); } else { for (const a of e.arguments) this.expr(a as t.Expression); this.e('call', e.arguments.length, undefined, e); }
      return;
    }
    this.expr(e);
  }
  private propKey(k: t.Node): string {
    if (t.isIdentifier(k)) return k.name;
    if (t.isStringLiteral(k)) return k.value;
    if (t.isNumericLiteral(k)) return String(k.value);
    if (t.isPrivateName(k)) return '#' + k.id.name;
    throw new Unsupported('属性名', k);
  }
  private object(e: t.ObjectExpression): void {
    this.e('obj0', undefined, undefined, e);
    for (const p of e.properties) {
      if (t.isSpreadElement(p)) { this.expr(p.argument); this.e('objspread', undefined, undefined, p); continue; }
      if (t.isObjectMethod(p) && p.kind !== 'method') { if (p.computed) throw new Unsupported('计算出来的访问器名', p); this.e('fn', p, undefined, p); this.e('putacc', this.propKey(p.key), p.kind, p); continue; }
      const val = (): void => { if (t.isObjectMethod(p)) this.e('fn', p, undefined, p); else this.expr(p.value as t.Expression); };
      if (p.computed) { this.expr(p.key as t.Expression); val(); this.e('putc', undefined, undefined, p); } else { val(); this.e('put', this.propKey(p.key), undefined, p); }
    }
  }
  private klass(c: t.Class): void {
    if (c.superClass) throw new Unsupported('类的继承', c);
    const body = c.body.body;
    const ctor = body.find((m) => t.isClassMethod(m) && m.kind === 'constructor') as t.ClassMethod | undefined;
    this.e('fn', ctor ?? this.unit.emptyCtor(c), undefined, c);
    for (const m of body) {
      if (m === ctor) continue;
      if (t.isClassMethod(m) || t.isClassPrivateMethod(m)) {
        this.e('dup');
        if (!m.static) { this.e('const', 'prototype'); this.e('get', true); }
        const name = t.isClassPrivateMethod(m) ? '#' + m.key.id.name : null;
        if (name === null && (m as t.ClassMethod).computed) { this.expr((m as t.ClassMethod).key as t.Expression); this.e('fn', m, undefined, m); this.e('putc', undefined, undefined, m); }
        else { this.e('fn', m, undefined, m); if (m.kind === 'get' || m.kind === 'set') this.e('putacc', name ?? this.propKey((m as t.ClassMethod).key), m.kind, m); else this.e('put', name ?? this.propKey((m as t.ClassMethod).key), undefined, m); }
        this.e('pop');
      } else if (t.isClassProperty(m) || t.isClassPrivateProperty(m)) {
        if (!(m as t.ClassProperty).static) continue;
        this.e('dup'); if (m.value) this.expr(m.value); else this.e('const', undefined);
        this.e('put', this.propKey(m.key), undefined, m); this.e('pop');
      } else if (!t.isTSIndexSignature(m)) throw new Unsupported('类的成员 ' + m.type, m);
    }
  }
  private update(e: t.UpdateExpression, want: boolean): void {
    const op = e.operator === '++' ? '+' : '-';
    const a = (t.isParenthesizedExpression(e.argument as t.Node) ? (e.argument as any).expression : e.argument) as t.Expression;
    if (t.isIdentifier(a)) {
      this.load(a.name, a); this.e('num', undefined, undefined, e);
      if (want && !e.prefix) this.e('dup');
      this.e('const', 1); this.e('bin', op, undefined, e);
      if (want && e.prefix) this.e('dup');
      this.store(a.name, e);
      return;
    }
    if (!t.isMemberExpression(a)) throw new Unsupported('++ / -- 的对象', e);
    this.expr(a.object as t.Expression); const lit = this.key(a);
    this.e('dup2'); this.e('get', lit, undefined, a); this.e('num', undefined, undefined, e);
    if (want && !e.prefix) { this.e('dup'); this.e('rot4'); }
    this.e('const', 1); this.e('bin', op, undefined, e); this.e('set', undefined, undefined, e);
    if (!want || !e.prefix) this.e('pop');
  }
  private assign(e: t.AssignmentExpression): void {
    const l = (t.isParenthesizedExpression(e.left as t.Node) ? (e.left as any).expression : e.left) as t.LVal;
    const op = e.operator;
    if (op === '=') {
      if (t.isMemberExpression(l)) { this.expr(l.object as t.Expression); this.key(l); this.expr(e.right); this.e('set', undefined, undefined, e); return; }
      this.expr(e.right); this.e('dup'); this.bind(l as any, e);
      return;
    }
    const logic = op === '||=' || op === '&&=' || op === '??=';
    if (t.isIdentifier(l)) {
      this.load(l.name, l);
      if (logic) { const out = this.shortcut(op); this.e('pop'); this.expr(e.right); this.e('dup'); this.store(l.name, e); this.land(out); return; }
      this.expr(e.right); this.e('bin', op.slice(0, -1), undefined, e); this.e('dup'); this.store(l.name, e);
      return;
    }
    if (!t.isMemberExpression(l)) throw new Unsupported('赋值的左边：' + l.type, e);
    this.expr(l.object as t.Expression); const lit = this.key(l);
    this.e('dup2'); this.e('get', lit, undefined, l);
    if (logic) {
      const out = this.shortcut(op);
      this.e('pop'); this.expr(e.right); this.e('set', undefined, undefined, e);
      const end = this.jump('jmp');
      this.land(out); this.e('rot3'); this.e('pop'); this.e('pop'); this.land(end);
      return;
    }
    this.expr(e.right); this.e('bin', op.slice(0, -1), undefined, e); this.e('set', undefined, undefined, e);
  }
  /** ||=、&&=、??=：不用赋值时跳走，栈上留着原值 */
  private shortcut(op: string): Jump {
    if (op === '??=') { const j = this.jump('jn'); const out = this.jump('jmp'); this.land(j); return out; }
    this.e('dup');
    return this.jump(op === '&&=' ? 'jf' : 'jt');
  }
}
