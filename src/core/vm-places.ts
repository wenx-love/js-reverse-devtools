/**
 * 2027-01-02 JSVMP 升级第 6 步：在翻出来的代码上下断点、停下时看变量。这里只有数据的样子和查法，不引用语法分析、翻译那些大块头：
 * 面板的主线程直接用。数据由 vm-debug.ts 在翻译时顺带造好。
 *
 * 做法：翻出来的一行 = 解释器执行到字节码的某一格。断点设在解释器里，条件是「指令指针正好在这一格、字节码正好是这一份」。取指那一句每条指令都经过，
 * 抖音一次签名 70 万条指令，条件判断 70 万次要慢十几秒以上；所以设在处理某一种指令的那几句上，并且在这一行开始做事以前挑最少见的那种指令。
 * 2027-01-02 真实 Chrome 实测：抖音 0.1～1.6 秒，京东几毫秒。页面的代码不改，条件、读变量都只读。
 */

/** 一个函数在脚本原文里的位置（从 0 数的字符）：函数节点的开头、函数体的开头、结尾 */
export interface VmFrame { start: number; body: number; end: number }
/** 脚本里能停的一处。start～end 里第一个能停的位置 */
export interface VmSpot {
  start: number; end: number;
  /** 停在那里时怎么读指令指针；它比这条指令的位置多几格；怎么读字节码（读不到是 null） */
  pc: string; off: number; code: string | null;
  /** 每 100 条指令大约经过几次 */
  share: number;
}
/** 一个解释器 */
export interface VmEngine {
  frame: VmFrame;
  /** 在解释器那一帧里怎么读：指令指针、字节码 */
  pc: string; code: string | null;
  /** 看字节码的哪几格就分得出是哪一份 */
  keys: number[];
  /** 有好几份字节码 */
  many: boolean;
}
/**
 * 能停的一行：行号（从 1 数）、这一行从字节码的第几格开始、停在第几格、能停的各处（spots 的编号，先试前面的）、停在这里时另外能读的变量
 * （名字、写法，words 的编号）、作用域里的变量看 scopes 的第几份、其中哪几个名字这时说不准（翻的时候省掉过一次没人读的赋值）
 */
export type VmRow = [line: number, first: number, cell: number, spots: number[], vars: number[], scope: number, unsure?: number[]];
export interface VmDebugFn {
  /** VmFunction.id */
  id: string;
  /** 在翻出来的代码里从第几行到第几行 */
  from: number; to: number;
  /** engines 的编号 */
  vm: number;
  /** 它的字节码有多长、keys 那几格各是什么；和一样长的别的字节码比，看哪几格就够（keys 的第几个） */
  size: number; cells: (string | number | null)[]; tell: number[];
  /** 它就是哪个变量里的哪一项（z[499][0]）：内容一模一样的几份也分得开。不知道的没有 */
  exact?: string;
  /** 还有几份字节码和它一模一样、又分不开（打包时同一段代码抄了几份）：在它这里下断点，执行到那几份也会停 */
  twins?: number;
  /** 按行号排 */
  rows: VmRow[];
  /** 自己停不了的行（字节码里没有单独的指令）→ 接着执行到的那一行：[行, 行, …] */
  next: number[];
  /** 作用域里的变量怎么读（名字、写法，words 的编号）。同一格前后放的东西不同的，分成几份 */
  scopes: number[][];
  /** 参数，别处没有写明怎么读的 */
  args: number[];
  /** this 怎么读 */
  self: string | null;
}
export interface VmDebug { engines: VmEngine[]; spots: VmSpot[]; words: string[]; fns: VmDebugFn[] }

/** 停在翻出来的一行 */
export interface VmStop {
  line: number;
  fn: VmDebugFn;
  /** 同一条指令还写成了别的几行（循环拆开写的时候）：停下时分不出是哪一行 */
  also: number[];
  /** 还有几个函数的字节码和这个一模一样，执行到它们也会停 */
  twins?: number;
  /** 先试前面的：在 start～end 里第一个能停的位置上设断点。条件在停下的那一帧（最上面的）里求值，是一个没有副作用的式子 */
  places: { start: number; end: number; condition: string; share: number }[];
  /** 停下以后读变量：在解释器那一帧（frame）里求值，只读；读不到的会抛错 */
  vars: { name: string; expr: string }[];
  self: string | null;
  frame: VmFrame;
}

const lit = (v: string | number | null): string => JSON.stringify(v);
/** 字节码是不是这一份 */
function same(e: VmEngine, f: VmDebugFn, code: string): string { return f.exact ? code + ' === ' + f.exact : [code + '.length === ' + f.size, ...f.tell.map((i) => code + '[' + e.keys[i] + '] === ' + lit(f.cells[i]))].join(' && '); }

/** 包着这一行的、最里面的函数 */
export function fnAt(d: VmDebug, line: number): VmDebugFn | null {
  let best: VmDebugFn | null = null;
  for (const f of d.fns) if (f.from <= line && line <= f.to && (!best || f.to - f.from <= best.to - best.from)) best = f;
  return best;
}

/** 在这一行停要怎么设断点。这一行自己停不了的（花括号、声明），给同一个函数里下一个能停的 */
export function stopAt(d: VmDebug, line: number): VmStop | { why: string } {
  const f = fnAt(d, line);
  let hit: { f: VmDebugFn; row: VmRow } | null = null;
  for (const x of d.fns) for (const row of x.rows) if (row[0] === line && (!hit || x === f)) hit = { f: x, row };
  if (!hit && f) {
    const i = f.next.findIndex((x, k) => k % 2 === 0 && x === line), to = i >= 0 ? f.next[i + 1] : line, row = f.rows.find((r) => r[0] >= to);
    if (row) hit = { f, row };
  }
  if (!hit) return { why: f ? '这个函数从这里往后没有能停的地方' : '这一行不是从字节码翻出来的' };
  const { f: fn, row } = hit, e = d.engines[fn.vm], places: VmStop['places'] = [];
  for (const i of row[3]) {
    const s = d.spots[i], pc = s.pc + ' === ' + (row[2] + s.off);
    if (e.many && s.code === null) continue;
    places.push({ start: s.start, end: s.end, condition: e.many ? pc + ' && ' + same(e, fn, s.code!) : pc, share: s.share });
  }
  if (!places.length) return { why: '认不出解释器停在哪份字节码上' };
  const also = [...new Set(fn.rows.filter((r) => r[2] === row[2] && r[0] !== row[0]).map((r) => r[0]))];
  return { line: row[0], fn, also, twins: fn.twins ?? 0, places, vars: varsOf(d, fn, row), self: fn.self, frame: e.frame };
}

/** 停在这一行时能读的变量：名字、写法。stopAt 给的也是它 */
export function varsOf(d: VmDebug, fn: VmDebugFn, row: VmRow): { name: string; expr: string }[] {
  const vars: { name: string; expr: string }[] = [], seen = new Set<string>((row[6] ?? []).map((i) => d.words[i]));
  for (const l of [row[4], fn.scopes[row[5]] ?? [], fn.args]) for (let i = 0; i < l.length; i += 2) { const name = d.words[l[i]]; if (!seen.has(name)) { seen.add(name); vars.push({ name, expr: d.words[l[i + 1]] }); } }
  return vars;
}

/** 停在别处（字节码调用的页面函数里），这个解释器正执行到翻出来的哪一行：在它那一帧里求 expr，把结果给 find */
export function whereAt(d: VmDebug, vm: number): { expr: string; find(v: unknown): { fn: VmDebugFn; line: number } | null } {
  const e = d.engines[vm];
  return {
    expr: '[' + [e.pc, ...(e.many && e.code ? [e.code + '.length', ...e.keys.map((k) => e.code + '[' + k + ']')] : [])].join(', ') + ']',
    find(v) {
      if (!Array.isArray(v) || typeof v[0] !== 'number') return null;
      const pc = v[0];
      let best: { fn: VmDebugFn; line: number; at: number } | null = null;
      for (const fn of d.fns) {
        if (fn.vm !== vm || (e.many && (v[1] !== fn.size || fn.cells.some((x, i) => x !== v[i + 2])))) continue;
        // 调用的时候指针已经走过了操作数：往前找最近的一行
        for (const r of fn.rows) if (r[1] < pc && (!best || r[1] > best.at)) best = { fn, line: r[0], at: r[1] };
      }
      return best && { fn: best.fn, line: best.line };
    },
  };
}
