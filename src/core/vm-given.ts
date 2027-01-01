/**
 * 2027-01-01 JSVMP 升级第 5 步：字节码不在这个脚本里的（别的脚本放在全局变量里的、运行时才拼好的）。这里管三件事：
 *   1. 找：翻不动的时候，缺的是哪份数据、在源码的哪几处读它；
 *   2. 放：从网页读回来以后，把读它的那几处换成一个占位的名字，机器见到这个名字就给出读到的数据；
 *   3. 还：翻完以后还留在代码里的占位名字，换回原来的写法。
 *
 * 一份数据的键写成「写法@起-止,起-止…」，例如 globalThis.__d@120-130,410-420：@ 后面是源码里要换成这份数据的那几处。第二次翻的时候按位置找，不用再
 * 分析一遍。全局变量里的，换的是读它的地方；是脚本自己的一个变量的（code@…），换的是给它填值的地方（var code = …）：变量的名字还在，认得出解释器。
 *
 * 优先要的是解释器自己在用的外层变量（它就是取指时读的那一份，解码、拼接都已经做完）；字节码放在状态对象里的（vm.program、this.code）看那个属性
 * 是用什么填的，当参数传进来的顺着参数往外找，找到全局变量里的数据、或者取指那里看得见的变量为止。
 */
import * as t from '@babel/types';
import type { Unit } from './vm-code.js';
import type { Outer } from './vm-outer.js';
import type { Found } from './vm-types.js';

/** extra：读不到也不要紧的（顺带要的表） */
export interface VmNeed { key: string; expr?: string; name?: string; skip?: number; extra?: boolean }
/** 给人看的名字：不带位置 */
export const needName = (key: string): string => key.split('@')[0];

const WINDOWS = new Set(['window', 'self', 'globalThis', 'top', 'parent', 'frames']);
/** 占位的名字 */
const HOLD = /^__given\d+\$$/;
const kids = (n: any): t.Node[] => (t.VISITOR_KEYS[n.type] ?? []).flatMap((k) => (Array.isArray(n[k]) ? n[k].filter(Boolean) : n[k] ? [n[k]] : []));
/** 子节点里会被读到的：不含写死的属性名、标签 */
const parts = (n: any): t.Node[] => kids(n).filter((x) => !(((t.isObjectProperty(n) || t.isObjectMethod(n) || t.isClassMethod(n) || t.isClassProperty(n)) && n.key === x && !n.computed && (n as any).value !== x) || (t.isMemberExpression(n) && n.property === x && !n.computed) || ((t.isLabeledStatement(n) || t.isBreakStatement(n) || t.isContinueStatement(n)) && n.label === x)));
const bare = (n: t.Node): t.Node => { while (t.isParenthesizedExpression(n)) n = n.expression; return n; };

const isPlain = (v: unknown): boolean => v === null || typeof v !== 'object' || Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype;
/** 读回来的是不是数据：空的数组、装的全是函数的（处理函数表）不是，放进去反而认不出解释器了 */
const isData = (v: unknown): boolean => isPlain(v) && (!Array.isArray(v) || v.some((x) => x !== undefined && isPlain(x)));
/** 读回来的数据里，函数这类抄不回来的写成 undefined */
function plainOf(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.some((x) => x !== null && typeof x === 'object') ? v.map(plainOf) : v;
  return Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plainOf(x)])) : undefined;
}

/** 要换的几处都换成占位的名字。given：占位的名字 → 数据；restore：翻完以后，还留着的换回原来的写法 */
export function plant(ast: t.File, values: Record<string, unknown>): { given: Map<string, unknown>; restore(root: t.Node): void } {
  const given = new Map<string, unknown>(), at = new Map<string, string>(), was = new Map<string, t.Node>();
  for (const [i, [key, v]] of Object.entries(values).entries()) {
    const name = '__given' + i + '$', places = key.slice(key.lastIndexOf('@') + 1).split(',');
    if (!isData(v)) continue;
    given.set(name, plainOf(v));
    for (const p of places) at.set(p, name);
  }
  const swap = (n: any, find: (x: t.Node) => t.Node | null): void => {
    if (!n || typeof n.type !== 'string') return;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) {
      const v = n[k], one = (x: any, put: (y: t.Node) => void): void => { const y = x ? find(x) : null; if (!y) { swap(x, find); return; } if (t.isObjectProperty(n)) n.shorthand = false; put(y); };
      if (Array.isArray(v)) v.forEach((x, i) => one(x, (y) => { v[i] = y; })); else one(v, (y) => { n[k] = y; });
    }
  };
  swap(ast.program, (x) => {
    const name = t.isExpression(x) ? at.get(x.start + '-' + x.end) : undefined;
    if (!name) return null;
    if (!was.has(name)) was.set(name, x);
    return Object.assign(t.identifier(name), { start: x.start, end: x.end, loc: x.loc });
  });
  return { given, restore: (root) => swap(root, (x) => (t.isIdentifier(x) && HOLD.test(x.name) && was.has(x.name) ? t.cloneNode(was.get(x.name)!, true) : null)) };
}

/** 翻不动的时候问它要：decompile 那边已经知道的东西 */
export interface Asking {
  unit: Unit;
  outer: Outer;
  /** 认出来的解释器，和它们的变量路径最前面那个名字是哪一格 */
  vms: Found[];
  rootOf(name: string): { layout: Parameters<Outer['value']>[1]; slot: number } | null;
  /** 试过的、走不通的调用（还没试过时是空的） */
  calls: Iterable<t.Node>;
  /** 调用（new）这个函数的地方 */
  callsTo(f: t.Function): t.Node[];
  /** 这个函数只执行一次（立即执行的、打包的模块）：里面的变量只有一份 */
  once(f: t.Function): boolean;
  /** 这一格变量的值算得出来（空的数组不算：多半是后来一项项填的） */
  known(layout: Parameters<Outer['value']>[1], slot: number): boolean;
  /** 写在源码里的是空数组，运行时才填 */
  hollow(layout: Parameters<Outer['value']>[1], slot: number): boolean;
  /** 算不出来的属性名（混淆器的取字符串函数） */
  text(k: t.Node): string | null;
  /** 浏览器自带的全局变量：里面不会有字节码 */
  standard(name: string): boolean;
}

/**
 * 缺的是哪份数据。一份也说不准的返回 null。每一处都试过、都因为操作码或者下一步在哪算不出来而走不通的，才来问。
 * first：还没有试过。只有一种情况不用试：解释器读字节码的那个变量只有一份、算不出来，而且填它的那一句里直接用着外面的东西（window.__bc）。
 * 一串 if 分发的，操作码不知道时每一条都要走一遍，试一处就要几十秒
 */
export function missing(q: Asking, first = false): { offset: number; items: VmNeed[] } | null {
  const { unit } = q, inside = (n: t.Node | null, f: t.Node): boolean => { for (let p = n; p; p = unit.parentOf(p)) if (p === f) return true; return false; };
  /** 取指那一句 */
  const fetchOf = (f: Found): t.Node => { let p: t.Node | null = f.model.sel.n ?? f.site.at; while (p && !t.isStatement(p)) p = unit.parentOf(p); return p ?? f.site.at; };
  const main = q.vms[0], fetch = main && fetchOf(main);
  if (!fetch || typeof fetch.start !== 'number') return null;
  const items: VmNeed[] = [], spots = (l: t.Node[]): string => '@' + [...new Set(l.map((n) => n.start + '-' + n.end))].join(',');
  /** 一格变量：取指那里看得见它，就按名字要；读到的放在给它填值的地方 */
  const taken = new Set<string>();
  /** 只有一份的变量才能要：解释器自己的、反复调用的函数里的，停下的那一刻是某一次的值，换到每一次上就全错了，两边一起错，核对也看不出来 */
  const alone = (at: t.Node): boolean => { for (let p: t.Node | null = at; p; p = unit.parentOf(p)) if (t.isFunction(p) && (q.vms.some((f) => f.site.fn === p) || !q.once(p))) return false; return true; };
  const byName = (name: string, layout: { id: number; node: t.Node }, slot: number, extra = false): boolean => {
    const id = layout.id + ':' + slot;
    if (taken.has(id)) return true;
    if (!alone(layout.node)) return false;
    let skip = 0, seen = false;
    for (let s: ReturnType<Unit['scopeAround']> | null = unit.scopeAround(fetch); s && !seen; s = s.up) if (s.names.has(name)) { if (s.layout.id === layout.id) seen = true; else skip++; }
    const puts = seen ? (q.outer.writes((layout as Parameters<Outer['value']>[1]).at[slot]).get(name) ?? []).flatMap((w) => (w.value && (w.kind === 'init' || t.isAssignmentExpression(w.node, { operator: '=' })) ? [w.value as t.Node] : [])) : [];
    if (!puts.length) return false;
    taken.add(id);
    items.push({ key: name + spots(puts), name, skip, ...(extra ? { extra } : {}) });
    return true;
  };
  /** 全局变量，或者它里面写死下标的一项：['__d', 'list', '3'] */
  const pathOf = (n: t.Node): string[] | null => {
    n = bare(n);
    if (t.isThisExpression(n)) { const f = unit.enclosingFunction(n); return t.isProgram(f) ? [] : null; }
    if (t.isIdentifier(n)) return unit.resolve(unit.scopeAround(n), n.name) ? null : WINDOWS.has(n.name) ? [] : /^(?:undefined|arguments|NaN|Infinity)$/.test(n.name) ? null : [n.name];
    if (!t.isMemberExpression(n)) return null;
    const up = pathOf(n.object);
    if (!up) return null;
    const k = n.computed ? (t.isNumericLiteral(n.property) ? String(n.property.value) : q.text(n.property)) : t.isIdentifier(n.property) ? n.property.name : null;
    return k === null ? null : [...up, k];
  };
  const found: { path: string[]; n: t.Node }[] = [], been = new Set<unknown>();
  /** f.call(this, 字节码)：参数往后错一位 */
  const shift = (c: t.CallExpression | t.NewExpression): number => { const e = bare(c.callee); return t.isMemberExpression(e) && !e.computed && t.isIdentifier(e.property, { name: 'call' }) ? 1 : 0; };
  const look = (n: t.Node | null | undefined, deep: number): void => {
    if (!n || deep > 12 || been.has(n)) return;
    been.add(n);
    n = bare(n);
    const p = t.isIdentifier(n) || t.isMemberExpression(n) ? pathOf(n) : null;
    if (p) { if (p.length && !q.standard(p[0])) found.push({ path: p, n }); return; }
    if (t.isIdentifier(n)) {
      const r = unit.resolve(unit.scopeAround(n), n.name);
      if (!r || been.has(r.scope.layout.id + ':' + r.slot)) return;
      been.add(r.scope.layout.id + ':' + r.slot);
      // 是参数：看调用的地方在这个位置传了什么
      const f = r.scope.node, k = t.isFunction(f) ? f.params.findIndex((p) => t.isIdentifier(p, { name: n.name }) || (t.isAssignmentPattern(p) && t.isIdentifier(p.left, { name: n.name }))) : -1;
      if (k >= 0) { for (const c of q.callsTo(f as t.Function)) if (t.isCallExpression(c) || t.isNewExpression(c)) look(c.arguments[k + shift(c)], deep + 1); return; }
      if (q.known(r.scope.layout, r.slot)) return;
      const had = found.length;
      for (const w of q.outer.writes(r.scope.layout.at[r.slot]).get(n.name) ?? []) look(w.value, deep + 1);
      // 怎么来的说不清，取指那里又看得见：要它自己
      if (found.length === had) byName(n.name, r.scope.layout, r.slot);
      return;
    }
    if (t.isFunction(n)) { if (deep) look(n.body, deep + 1); return; }
    if (t.isCallExpression(n) || t.isNewExpression(n)) {
      const callee = bare(n.callee);
      // 脚本里的函数（取一份字节码、解码）：看它里面读了什么；调用网页的函数的结果算不出来
      if (t.isIdentifier(callee)) { const r = unit.resolve(unit.scopeAround(callee), callee.name), w = r && q.outer.writes(r.scope.layout.at[r.slot]).get(callee.name); for (const x of w ?? []) look(x.kind === 'fn' ? x.node : x.value, deep + 1); } else if (t.isMemberExpression(callee)) look(callee.object, deep + 1); else look(callee, deep + 1);
      n.arguments.forEach((x) => look(x, deep + 1));
      return;
    }
    parts(n).forEach((x) => look(x, deep + 1));
  };
  /** 状态对象的这个属性是用什么填的：{ code: … }、this.code = …、vm[3] = … */
  const filled = (key: string): t.Node[] => {
    const out: t.Node[] = [], name = (k: t.Node, computed: boolean): string | null => (t.isNumericLiteral(k) ? String(k.value) : t.isStringLiteral(k) ? k.value : t.isIdentifier(k) && !computed ? k.name : computed ? q.text(k) : null);
    const go = (n: t.Node): void => {
      if ((t.isObjectProperty(n) || t.isClassProperty(n)) && n.value && name(n.key, n.computed ?? false) === key) out.push(n.value);
      if (t.isAssignmentExpression(n) && n.operator === '=' && t.isMemberExpression(n.left) && name(n.left.property, n.left.computed) === key) out.push(n.right);
      if (t.isArrayExpression(n) && /^\d+$/.test(key) && n.elements.length > Number(key) && n.elements.length < 60 && n.elements[Number(key)]) out.push(n.elements[Number(key)]!);
      kids(n).forEach(go);
    };
    go(unit.ast.program);
    return out;
  };
  /** 这一句里直接用着外面的东西：不是浏览器自带的全局变量、函数 */
  const foreign = (n: t.Node | null): boolean => { if (!n || t.isFunction(n)) return false; const p = t.isIdentifier(n) || t.isMemberExpression(n) ? pathOf(n) : null; return p ? p.length > 0 && !q.standard(p[0]) : parts(n).some(foreign); };
  if (first && !q.vms.some((f) => {
    const path = f.model.program.op === 'cell' ? String(f.model.program.x) : '', r = path && !/[.[]/.test(path) ? q.rootOf(path) : null;
    return !!r && alone(r.layout.node) && !q.known(r.layout, r.slot) && !q.hollow(r.layout, r.slot) && (q.outer.writes(r.layout.at[r.slot]).get(r.layout.names[r.slot]) ?? []).some((w) => foreign(w.value));
  })) return null;
  const done = (): boolean => items.length > 0 || found.length > 0;
  for (const f of q.vms) {
    const mine = [f.model.program, ...f.model.streams.map((s) => s.arr)].filter((r) => r.op === 'cell').map((r) => String(r.x));
    for (const path of new Set([...mine, ...f.model.consts])) {
      const all = path.match(/[^.[\]]+/g) ?? [];
      // 放在状态对象里的（vm.program、this.code）：看这个属性是用什么填的
      if (all.length > 1) { for (const v of filled(all[all.length - 1])) look(v, 1); continue; }
      const r = q.rootOf(all[0] ?? '');
      if (!r) continue;
      const name = r.layout.names[r.slot];
      // 解释器外面、只有一份的：就要它
      if (alone(r.layout.node)) { if (!q.known(r.layout, r.slot)) byName(name, r.layout, r.slot); continue; }
      const p = t.isFunction(r.layout.node) ? r.layout.node.params.find((x) => t.isIdentifier(x, { name })) : null;
      if (p) look(p, 1); else for (const w of q.outer.writes(r.layout.at[r.slot]).get(name) ?? []) look(w.value, 1);
    }
  }
  // 还没有头绪：看试过的那些调用传了什么
  if (!done()) for (const c of q.calls) if (t.isCallExpression(c) || t.isNewExpression(c)) for (const a of c.arguments) if (!t.isFunction(a)) look(a, 1);
  // 要了解释器外面的一个变量的：它还读别的、运行时才填的数组（字符串表、常量表），一起要，不然解开它们的代码还得再执行一遍
  if (items.length) for (const f of q.vms) {
    const m = f.model, root = (p: string): string => /^[^.[]+/.exec(p)?.[0] ?? '', work = new Set([m.pc.x, m.stack?.arr.x, m.stack?.ptr.x, ...m.scopes, ...m.regs, ...m.locals].filter((x) => x !== undefined && x !== null).map((x) => root(String(x)))), seen = new Set<string>();
    const go = (n: t.Node): void => {
      if (t.isIdentifier(n) && !seen.has(n.name)) {
        const r = unit.resolve(unit.scopeAround(n), n.name);
        if (r && !inside(r.scope.node, f.site.fn)) { seen.add(n.name); if (!work.has(n.name) && q.hollow(r.scope.layout, r.slot)) byName(n.name, r.scope.layout, r.slot, true); }
      }
      parts(n).forEach(go);
    };
    go(f.site.fn);
  }
  // 同一个全局变量里读了好几处的，要它们共同的那一层；只有一处的，最后的数字下标去掉
  const tops = new Map<string, string[]>();
  for (const { path } of found) { const had = tops.get(path[0]); if (!had) { tops.set(path[0], path.slice()); continue; } let k = 0; while (k < had.length && had[k] === path[k]) k++; had.length = Math.max(1, k); }
  for (const p of tops.values()) while (p.length > 1 && /^\d+$/.test(p[p.length - 1])) p.pop();
  for (const p of tops.values()) {
    // 整份脚本里读它的地方都要换，不只是参数里的那几处
    const reads: t.Node[] = [];
    const go = (n: t.Node): void => {
      const same = t.isIdentifier(n) || t.isMemberExpression(n) ? pathOf(n) : null, up: any = unit.parentOf(n);
      if (same && same.length === p.length && same.every((x, i) => x === p[i]) && !(t.isAssignmentExpression(up) && up.left === n) && !t.isUpdateExpression(up) && !(t.isUnaryExpression(up) && (up.operator === 'delete' || up.operator === 'typeof')) && !(t.isMemberExpression(up) && up.property === n && !up.computed) && !((t.isCallExpression(up) || t.isNewExpression(up)) && up.callee === n)) { reads.push(n); return; }
      parts(n).forEach(go);
    };
    go(unit.ast.program);
    const expr = 'globalThis' + p.map((k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? '.' + k : '[' + (/^\d+$/.test(k) ? k : JSON.stringify(k)) + ']')).join('');
    if (reads.length) items.push({ key: expr + spots(reads), expr });
  }
  return items.length ? { offset: fetch.start, items } : null;
}
