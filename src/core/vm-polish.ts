/**
 * 2027-01-01 JSVMP 升级第 4 步，最后收拾一下翻出来的一个函数（vm-structure.ts 之后）：只换写法，做的事、先后、次数都不变。
 *   1. i = 0; while (i < n) { …; i++; } → for (i = 0; i < n; i++) { … }；为了走到 i++ 而写的「break 标签」变成 continue；
 *   2. 键的清单：it = [keysOf(o), 0]; while (it[1] < it[0].length) { k = it[0][it[1]++]; … } → for (k of keysOf(o)) { … }。
 *      走的还是一开始取好的那份清单，所以循环里加键、删键结果也一样（写成 for (k in o) 就不一样了）；
 *   3. 变量在第一次赋值的地方声明（var v = …）：别处用到它的都在同一段语句里、在它后面才行。一直是 var，提升、闭包都不受影响。
 *
 * 一次收拾一个函数，不进里面的函数（它们各自收拾过了）。语句的字节码位置（addressOf）跟着新的语句走。
 */
import * as t from '@babel/types';
import { addressOf } from './vm-exprs.js';

type Loop = t.WhileStatement | t.DoWhileStatement | t.ForStatement | t.ForInStatement | t.ForOfStatement;
const isLoop = (n: t.Node | null | undefined): n is Loop => t.isWhileStatement(n) || t.isDoWhileStatement(n) || t.isForStatement(n) || t.isForInStatement(n) || t.isForOfStatement(n);

/** 每个子节点：f 返回 false 就不再往里 */
function visit(n: t.Node, f: (n: t.Node, parent: t.Node | null, key: string) => boolean | void, parent: t.Node | null = null, key = ''): void {
  if (f(n, parent, key) === false) return;
  for (const k of t.VISITOR_KEYS[n.type] ?? []) { const c = (n as any)[k]; if (Array.isArray(c)) { for (const x of c) if (x) visit(x, f, n, k); } else if (c) visit(c, f, n, k); }
}
/** 是变量的名字，不是属性名、标签 */
const isName = (n: t.Node, parent: t.Node | null, key: string): n is t.Identifier => t.isIdentifier(n) && !(parent && ((key === 'property' && t.isMemberExpression(parent) && !parent.computed) || (key === 'key' && (t.isObjectProperty(parent) || t.isObjectMethod(parent)) && !parent.computed) || (key === 'label')));
/** 函数自己声明的名字（参数、里面的 var，不进更里面的函数） */
function locals(f: t.Function): Set<string> {
  const out = new Set<string>();
  for (const p of f.params) visit(p, (x, q, k) => { if (isName(x, q, k)) out.add(x.name); });
  visit(f.body, (x) => { if (t.isFunction(x)) return false; if (t.isVariableDeclarator(x) && t.isIdentifier(x.id)) out.add(x.id.name); return true; });
  if (t.isFunctionExpression(f) && f.id) out.add(f.id.name);
  return out;
}
/** 每一处变量名；里面的函数自己声明的同名变量不算 */
function eachName(n: t.Node, f: (name: string) => void): void {
  const go = (x: t.Node, p: t.Node | null, k: string, own: Set<string>[]): void => {
    if (isName(x, p, k)) { if (!own.some((s) => s.has(x.name))) f(x.name); return; }
    const deep = t.isFunction(x) ? [...own, locals(x)] : own;
    for (const q of t.VISITOR_KEYS[x.type] ?? []) { const c = (x as any)[q]; if (Array.isArray(c)) { for (const y of c) if (y) go(y, x, q, deep); } else if (c) go(c, x, q, deep); }
  };
  go(n, null, '', []);
}
function count(n: t.Node, name: string): number { let k = 0; eachName(n, (x) => { if (x === name) k++; }); return k; }

const pcOf = (...list: (t.Node | null | undefined)[]): number | undefined => { const l = list.flatMap((n) => (n && addressOf.has(n) ? [addressOf.get(n)!] : [])); return l.length ? Math.min(...l) : undefined; };
function keepPc<T extends t.Statement>(s: T, ...from: (t.Node | null | undefined)[]): T { const pc = pcOf(...from); if (pc !== undefined) addressOf.set(s, pc); return s; }
/** v = …，当一句话用的 */
function assigned(s: t.Node | undefined): { name: string; value: t.Expression } | null { return t.isExpressionStatement(s) && t.isAssignmentExpression(s.expression, { operator: '=' }) && t.isIdentifier(s.expression.left) ? { name: s.expression.left.name, value: s.expression.right } : null; }
/** i++、i -= 2 这样的：改的是哪个变量。加的东西里有调用的不算（那多半是攒结果，不是往前走） */
function updated(s: t.Node | undefined): string | null {
  if (!t.isExpressionStatement(s)) return null;
  const e = s.expression;
  if (t.isUpdateExpression(e) && t.isIdentifier(e.argument)) return e.argument.name;
  if (!t.isAssignmentExpression(e) || e.operator === '=' || !t.isIdentifier(e.left)) return null;
  let plain = true;
  visit(e.right, (n) => { if (t.isCallExpression(n) || t.isNewExpression(n) || t.isAssignmentExpression(n) || t.isUpdateExpression(n) || t.isFunction(n)) plain = false; });
  return plain ? e.left.name : null;
}
const bodyOf = (s: t.Statement): t.Statement[] => (t.isBlockStatement(s) ? s.body : t.isEmptyStatement(s) ? [] : [s]);

class Polisher {
  /** 每个名字在整个函数里出现几次（连里面的函数） */
  private uses = new Map<string, number>();
  constructor(private readonly names: Set<string>, private readonly fresh: (base: string) => string) {}

  run(body: t.Statement[]): t.Statement[] {
    this.tally(body);
    const out = this.list(body);
    this.tally(out);
    return this.place(out);
  }
  private tally(body: t.Statement[]): void { this.uses.clear(); for (const s of body) eachName(s, (n) => { this.uses.set(n, (this.uses.get(n) ?? 0) + 1); }); }

  // ── 循环 ──

  /** 一段语句，里面的先收拾 */
  private list(body: t.Statement[]): t.Statement[] {
    const out: t.Statement[] = [];
    for (const s of body) { this.inside(s); out.push(s); this.keys(out); this.toFor(out); }
    return out;
  }
  private inside(s: t.Statement): void {
    /** 不带花括号的一句也可能要加标签、变成两句 */
    const block = (o: any, k: string): void => { const x = o?.[k] as t.Statement | null | undefined; if (!x) return; if (t.isBlockStatement(x)) { x.body = this.list(x.body); return; } const l = this.list([x]); o[k] = l.length === 1 ? l[0] : t.blockStatement(l); };
    if (t.isBlockStatement(s)) s.body = this.list(s.body);
    else if (t.isIfStatement(s)) { block(s, 'consequent'); block(s, 'alternate'); } else if (t.isLabeledStatement(s)) { this.inside(s.body); return void (isLoop(s.body) && this.jumps(s)); } else if (t.isTryStatement(s)) { block(s, 'block'); block(s.handler, 'body'); block(s, 'finalizer'); } else if (t.isSwitchStatement(s)) for (const c of s.cases) c.consequent = this.list(c.consequent);
    else if (isLoop(s)) block(s, 'body');
    if (isLoop(s)) this.jumps(s);
  }

  /** 循环体最后是 L: { … break L; … }：break L 就是 continue。返回要不要给循环加标签、加了没有都在里面办好 */
  private jumps(s: t.Statement): void {
    const loop = (t.isLabeledStatement(s) ? s.body : s) as Loop, body = bodyOf(loop.body), last = body[body.length - 1];
    if (t.isLabeledStatement(last) && t.isBlockStatement(last.body)) this.unwrap(s, loop, body, body.length - 1);
  }
  /** 第 at 句的带标签的块拆开，里面的 break 换成 continue。s 是循环（或者带标签的循环）。要用标签而循环还没有的，就用这个块的 */
  private unwrap(s: t.Statement, loop: Loop, body: t.Statement[], at: number): void {
    const block = body[at] as t.LabeledStatement, label = block.label.name, inner = (block.body as t.BlockStatement).body;
    let far = false;
    const go = (n: t.Node, deep: boolean): void => {
      if (t.isFunction(n)) return;
      for (const k of t.VISITOR_KEYS[n.type] ?? []) {
        const c = (n as any)[k], one = (x: t.Node, put: (y: t.Node) => void): void => {
          if (t.isBreakStatement(x) && x.label?.name === label) { if (deep) far = true; put(keepPc(t.continueStatement(deep ? t.identifier('\u0000') : null), x)); return; }
          go(x, deep || isLoop(x));
        };
        if (Array.isArray(c)) c.forEach((x, i) => { if (x) one(x, (y) => { c[i] = y; }); }); else if (c) one(c, (y) => { (n as any)[k] = y; });
      }
    };
    go(block.body, false);
    body.splice(at, 1, ...inner);
    // 拆开以后才挨着的初值：j = 0; for (; j < n; j++)
    for (let i = at; i < body.length; i++) i -= this.pull(body, i);
    loop.body = t.blockStatement(body);
    if (!far) return;
    const name = t.isLabeledStatement(s) ? s.label.name : label;
    visit(loop.body, (n) => { if (t.isContinueStatement(n) && n.label?.name === '\u0000') n.label = t.identifier(name); });
    if (!t.isLabeledStatement(s)) this.wrap.set(s, name);
  }
  /** 要加标签的循环：写进上一层的时候加 */
  private wrap = new Map<t.Statement, string>();
  private labelled(s: t.Statement): t.Statement { const l = this.wrap.get(s); if (l === undefined) return s; this.wrap.delete(s); return keepPc(t.labeledStatement(t.identifier(l), s), s); }

  /** out 的最后一句是 while，前面挨着的是它的初值：合成 for */
  private toFor(out: t.Statement[]): void {
    let s = out[out.length - 1];
    const loop = t.isLabeledStatement(s) ? s.body : s;
    if (t.isWhileStatement(loop)) {
      const body = [...bodyOf(loop.body)], updates: t.ExpressionStatement[] = [], vars: string[] = [];
      for (let v = updated(body[body.length - 1]); v && !vars.includes(v) && count(loop.test, v); v = updated(body[body.length - 1])) { updates.unshift(body.pop() as t.ExpressionStatement); vars.push(v); }
      const inits: t.ExpressionStatement[] = [];
      for (let i = out.length - 2; i >= 0 && vars.length; i--) { const a = assigned(out[i]); if (!a || !vars.includes(a.name) || inits.some((x) => assigned(x)!.name === a.name)) break; inits.unshift(out[i] as t.ExpressionStatement); }
      // 没有初值挨着的：只有 i++ 这样一步步走的才写成 for
      const steps = updates.every((u) => t.isUpdateExpression(u.expression));
      if (updates.length && (inits.length || steps) && !this.continues(loop, t.isLabeledStatement(s) ? s.label.name : null)) {
        const seq = (l: t.ExpressionStatement[]): t.Expression | null => (l.length > 1 ? t.sequenceExpression(l.map((x) => x.expression)) : l[0]?.expression ?? null);
        const f = keepPc(t.forStatement(seq(inits), loop.test, seq(updates), t.blockStatement(body)), ...inits, loop, s);
        const w = this.wrap.get(s);
        if (t.isLabeledStatement(s)) s.body = f; else { if (w !== undefined) { this.wrap.delete(s); this.wrap.set(f, w); } s = f; }
        out.splice(out.length - 1 - inits.length, inits.length + 1, s);
        const last = body[body.length - 1];
        if (t.isLabeledStatement(last) && t.isBlockStatement(last.body)) this.unwrap(s, f, body, body.length - 1);
      }
    }
    out[out.length - 1] = this.labelled(s);
  }
  /** for (; …; j++) 前面挨着 j = …：收进去。返回收了几句 */
  private pull(body: t.Statement[], at: number): number {
    const s = body[at], loop = t.isLabeledStatement(s) ? s.body : s;
    if (!t.isForStatement(loop) || loop.init || !loop.update) return 0;
    const steps = (t.isSequenceExpression(loop.update) ? loop.update.expressions : [loop.update]).map((e) => updated(t.expressionStatement(e))), inits: t.Statement[] = [];
    for (let i = at - 1; i >= 0; i--) { const a = assigned(body[i]); if (!a || !steps.includes(a.name) || inits.some((x) => assigned(x)!.name === a.name)) break; inits.unshift(body[i]); }
    if (!inits.length) return 0;
    const list = inits.map((x) => (x as t.ExpressionStatement).expression);
    loop.init = list.length > 1 ? t.sequenceExpression(list) : list[0];
    keepPc(s, ...inits, s);
    body.splice(at - inits.length, inits.length);
    return inits.length;
  }
  /** 循环体里有没有已经写着的、回到这个循环开头的 continue：它们会跳过最后的 i++，不能变成 for */
  private continues(loop: t.WhileStatement, label: string | null): boolean {
    let found = false;
    const go = (n: t.Node, deep: boolean): void => {
      if (found || t.isFunction(n)) return;
      if (t.isContinueStatement(n) && (n.label ? n.label.name === label : !deep)) { found = true; return; }
      for (const k of t.VISITOR_KEYS[n.type] ?? []) { const c = (n as any)[k]; for (const x of Array.isArray(c) ? c : [c]) if (x) go(x, deep || isLoop(x)); }
    };
    go(loop.body, false);
    return found;
  }

  /** it = [清单, 0]; while (it[1] < it[0].length) { … it[0][it[1]++] … }，别处没有用过 it */
  private keys(out: t.Statement[]): void {
    const s = out[out.length - 1], loop = t.isLabeledStatement(s) ? s.body : s, a = assigned(out[out.length - 2]);
    if (!a || !t.isWhileStatement(loop) || !t.isArrayExpression(a.value) || a.value.elements.length !== 2 || !t.isNumericLiteral(a.value.elements[1], { value: 0 }) || this.uses.get(a.name) !== 5) return;
    const it = a.name, item = (n: t.Node | null | undefined, i: number): boolean => t.isMemberExpression(n) && n.computed && t.isIdentifier(n.object, { name: it }) && t.isNumericLiteral(n.property, { value: i });
    const c = loop.test;
    if (!t.isBinaryExpression(c, { operator: '<' }) || !item(c.left, 1) || !t.isMemberExpression(c.right) || c.right.computed || !t.isIdentifier(c.right.property, { name: 'length' }) || !item(c.right.object, 0)) return;
    const body = [...bodyOf(loop.body)], first = body[0], next = (n: t.Node): boolean => t.isMemberExpression(n) && n.computed && item(n.object, 0) && t.isUpdateExpression(n.property, { operator: '++', prefix: false }) && item(n.property.argument, 1);
    if (!first) return;
    const list = a.value.elements[0] as t.Expression, k = assigned(first);
    let left: t.LVal;
    if (k && next(k.value)) { left = t.identifier(k.name); body.shift(); } else {
      // 直接用在式子里的：得是每一圈都走到、先走到的地方
      const name = this.fresh('key');
      let done = false;
      const put = (n: any): void => {
        if (done) return;
        for (const q of this.always(n)) { const v = n[q]; if (Array.isArray(v)) { for (let i = 0; i < v.length && !done; i++) if (v[i]) { if (next(v[i])) { v[i] = t.identifier(name); done = true; } else put(v[i]); } } else if (v) { if (next(v)) { n[q] = t.identifier(name); done = true; } else put(v); } }
      };
      put(first);
      if (!done) return;
      this.names.add(name);
      left = t.identifier(name);
    }
    const f = keepPc(t.forOfStatement(left, list, t.blockStatement(body)), out[out.length - 2], loop);
    if (t.isLabeledStatement(s)) { s.body = f; out.splice(out.length - 2, 1); } else out.splice(out.length - 2, 2, f);
    this.uses.delete(it);
    this.names.delete(it);
  }
  /** 一定会走到的子节点 */
  private always(n: t.Node): string[] {
    switch (n.type) {
      case 'ExpressionStatement': return ['expression']; case 'IfStatement': return ['test']; case 'ReturnStatement': case 'ThrowStatement': case 'UnaryExpression': case 'SpreadElement': return ['argument'];
      case 'BinaryExpression': return ['left', 'right']; case 'LogicalExpression': return ['left']; case 'ConditionalExpression': return ['test']; case 'AssignmentExpression': return n.operator === '=' && t.isIdentifier(n.left) ? ['right'] : ['left', 'right'];
      case 'CallExpression': case 'NewExpression': return ['callee', 'arguments']; case 'MemberExpression': return n.computed ? ['object', 'property'] : ['object']; case 'ArrayExpression': return ['elements']; case 'SequenceExpression': return ['expressions'];
      case 'ObjectExpression': return ['properties']; case 'ObjectProperty': return ['value'];
      default: return [];
    }
  }

  // ── 声明 ──

  /** 变量第一次赋值就声明；做不到的写在最前面 */
  private place(body: t.Statement[]): t.Statement[] {
    const left = new Set(this.names);
    this.declare(body, left);
    const top = [...left].filter((n) => this.uses.has(n));
    return top.length ? [t.variableDeclaration('var', top.map((n) => t.variableDeclarator(t.identifier(n)))), ...body] : body;
  }
  private declare(body: t.Statement[], left: Set<string>): void {
    if (!left.size) return;
    // 这一段里每个名字第一次、最后一次出现在哪一句；整个函数里的次数都在这一段里，才归这一段管
    const where = new Map<string, { first: number; n: number }>();
    body.forEach((s, i) => eachName(s, (x) => { if (left.has(x)) { const w = where.get(x); if (w) w.n++; else where.set(x, { first: i, n: 1 }); } }));
    for (const [name, w] of where) {
      if (w.n !== this.total(name)) continue;
      const s = body[w.first], a = assigned(s), loop = t.isLabeledStatement(s) ? s.body : s;
      if (a && a.name === name && !count(a.value, name)) { body[w.first] = keepPc(t.variableDeclaration('var', [t.variableDeclarator(t.identifier(name), a.value)]), s); left.delete(name); } else if (t.isForOfStatement(loop) && t.isIdentifier(loop.left, { name }) && !count(loop.right, name)) { loop.left = t.variableDeclaration('var', [t.variableDeclarator(t.identifier(name))]); left.delete(name); } else if (t.isForStatement(loop) && loop.init && !t.isVariableDeclaration(loop.init)) {
        // for (i = 0, j = n; …)：都能在这里声明才写成 var
        const parts = t.isSequenceExpression(loop.init) ? loop.init.expressions : [loop.init], vars = parts.map((e) => (t.isAssignmentExpression(e, { operator: '=' }) && t.isIdentifier(e.left) ? e : null));
        if (vars.every((e) => e && left.has((e.left as t.Identifier).name) && where.get((e.left as t.Identifier).name)?.first === w.first && where.get((e.left as t.Identifier).name)?.n === this.total((e.left as t.Identifier).name) && !parts.some((q) => count((q as t.AssignmentExpression).right, (e.left as t.Identifier).name)))) {
          loop.init = t.variableDeclaration('var', vars.map((e) => t.variableDeclarator(t.identifier((e!.left as t.Identifier).name), e!.right)));
          for (const e of vars) left.delete((e!.left as t.Identifier).name);
        }
      }
    }
    // 只在里面某一段用到的，到那一段里去放
    for (const s of body) this.nested(s, left);
  }
  private total(name: string): number { return this.uses.get(name) ?? 0; }
  private nested(s: t.Statement, left: Set<string>): void {
    const block = (x: t.Statement | null | undefined): void => { if (x) { if (t.isBlockStatement(x)) this.declare(x.body, left); else this.nested(x, left); } };
    if (t.isBlockStatement(s)) this.declare(s.body, left);
    else if (t.isIfStatement(s)) { block(s.consequent); block(s.alternate); } else if (t.isLabeledStatement(s)) this.nested(s.body, left);
    else if (t.isTryStatement(s)) { block(s.block); block(s.handler?.body); block(s.finalizer); } else if (t.isSwitchStatement(s)) for (const c of s.cases) this.declare(c.consequent, left);
    else if (isLoop(s)) block(s.body);
  }
}

/**
 * body：structure() 写出来的语句（会就地改）；declare：要在这个函数里声明的名字；fresh：取一个没用过的名字。
 * 返回的语句里声明都写好了，不用再在前面加 var
 */
export function polish(body: t.Statement[], declare: string[], fresh: (base: string) => string): t.Statement[] { return new Polisher(new Set(declare), fresh).run(body); }
