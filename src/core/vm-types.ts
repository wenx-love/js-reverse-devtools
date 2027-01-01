/**
 * 2027-01-01 JSVMP 升级：几个文件共用的类型（识别结果、指令表、模型）。单独放，免得互相引用。
 */
import type * as t from '@babel/types';
import type { Res } from './vm-machine.js';
import type { Leaf, Probe, Site } from './vm-find.js';

// 2026-12-07 用户（只修会误导结论的标签）：operand = 读操作数。双流解释器（瑞数 RS6）经同层取值函数读操作数的分支
// 原来归成「调用（_$gZ）」，取值调用不是分支真正做的事，见 classify
export type VmOpKind = 'push-const' | 'load' | 'store' | 'get-prop' | 'set-prop' | 'arith' | 'compare' | 'unary' | 'call' | 'new'
  | 'jump' | 'cond-jump' | 'return' | 'throw' | 'try' | 'alloc' | 'closure' | 'stack' | 'operand' | 'nop' | 'other';

export interface VmHandler {
  /**
   * switch 的 case 值（几个 case 共用一段时都列出）、处理函数在表里的下标或键、if 树叶子实际处理的操作码
   * （按条件走下来能到这个叶子的值；连续的一段写成 "a–b"，最外层不知道上界的那一段写它的起点）
   */
  labels: (number | string)[];
  /** 行尾说明挂在这个节点上：case、处理函数、if 树的叶子语句 */
  node: t.Node;
  kind: VmOpKind;
  /** 运算符、调用方式（apply、call）、读的是什么等 */
  detail: string;
  /** detail 是变量名时的节点（显示时按改名后的名字重新生成） */
  detailNode: t.Node | null;
  /** 处理代码里另外从字节码读的操作数个数 */
  operands: number;
  /**
   * 2026-12-07 指令 A2：operands 里从另一条流读的那些（双流解释器，见 VmInterpreter.streams），每个一项：流的写法 Y[q]、
   * 经哪个同层取值函数读的（原名）；节点给说明文字用，还原视图里显示改名之后的名字。取指那条流的读取不在这里
   */
  operandFrom: { stream: string; helper: string | null; program: t.Node; pc: t.Node; helperNode: t.Node | null }[];
  /**
   * 2026-12-08 用户（报告 8.10 第 3 条）：operandFrom 里的取值函数不是这个解释器同层的，是同一组组长（这个名字）的同层取值函数
   * （瑞数 _$_Y、_$$$ 的分支调用 _$lG 的 _$gZ 读操作数）；同层的、没有的为 undefined
   */
  operandVia?: string;
  /** 表分发：处理函数里状态对象的参数名（在处理函数里读 pc 要用它）；其余为 null */
  stateParam: string | null;
  /** 处理代码在分析所用源码里的起止 */
  start: number | null;
  end: number | null;
  /**
   * 处理代码的语句（显示时看分支做了什么）：switch 几个 case 共用一段时是最后一个 case 的语句（node 是第一个 case，给说明文字定位用），
   * if 树是叶子语句，表分发是处理函数体的语句（箭头函数的表达式体就是那个表达式）
   */
  stmts: t.Node[];
  /**
   * 2027-01-01 JSVMP 升级：从解释器自己的代码推出来的含义（vm-ops.ts）。text 里 a、b、c 是栈上从深到浅的几个值，n1、n2 是操作数；
   * render 把里面的变量名换成右栏里显示的名字
   */
  sem?: { text: string; render: (show: (n: t.Node) => string) => string; pops: number; pushes: number; width: number | null; varies: boolean; popsAs: string | null; pushesAs: string | null; reads: number };
}

export interface VmInterpreter {
  dispatch: 'switch' | 'table' | 'if-tree';
  confidence: 'high' | 'medium';
  fnName: string | null;
  fn: t.Function | null;
  loop: t.Node;
  /** 取指语句：这时 pc 还指着本条指令（逐条记录在这里停） */
  fetch: t.Statement;
  /** 在取指语句处求值、不改状态的写法（页面里的原名） */
  pc: string;
  program: string;
  opcode: string;
  stack: string | null;
  /** 显示用：改名之后从这些节点重新生成写法 */
  pcNode: t.Node;
  programNode: t.Node;
  stackNode: t.Node | null;
  /** 表分发：取指处状态对象的写法（处理函数里换成 VmHandler.stateParam） */
  stateBase: string | null;
  handlers: VmHandler[];
  histogram: Partial<Record<VmOpKind, number>>;
  /**
   * 字节码流，写成 program[pc]：第一条是取指的那条；其余是处理代码里另外读操作数的流，按用到它的分支数从多到少
   * （瑞数 RS6：操作码走 _$ll[_$cv++]，操作数走 _$as.charCodeAt(_$_d++)，见 factsOf；只在 64 个分支以上、有解释器式跳转的分发里认，见 evaluate）。
   * 只是标识，不是可以求值的写法：charCodeAt 的流在页面里求 _$as[_$_d] 得到的是字符，不是字符编码
   */
  streams: string[];
  /** 另一条流经哪些同层取值函数读（原名，瑞数是 _$gZ 这样的一个）；直接写在分支里读的不算 */
  operandHelpers: string[];
  evidence: string[];
  /** 字节码是字面量（数组、字符串）时的长度；运行时才组装出来的（瑞数）为 null，evidence 里写明 */
  programLength: number | null;
  /**
   * 2026-12-08 用户（D）：同一组——几个分发循环的字节码取自同一张表的不同格（瑞数：_$bl[1]、_$bl[2]、_$bl[3]）。
   * table：表的原名；slot：这一格；lead：门槛之外按同一组认的（companion）挂在哪个过了门槛的解释器后面，过了门槛的是 null。
   * 字节码不是「表[数字]」的、或者表的名字指向的不是同一个绑定的，是 null
   */
  family?: { table: string; slot: number; lead: string | null } | null;
  /**
   * 静态可证的调用（直接调用、.call、.apply，按作用域绑定认）：这个解释器函数的代码里调用了哪些解释器（自己也算）、各几处；
   * nested：其中在它里面定义的内层函数里的处数（那些要内层函数被调用才执行）
   */
  calls?: { name: string; sites: number; nested: number }[];
  /** 哪些别的解释器的代码里调用了它、各几处 */
  calledBy?: { name: string; sites: number; nested: number }[];
  /** 解释器以外的代码里调用它的处数 */
  outsideCalls?: number;
  /** 证不出调用关系的原因（函数没有名字、名字被重新赋值、函数被当作值传出去……）；同一组里没找到直接调用的，写「和 X：关系不明」 */
  unclear?: string[];
  /** 词法上套在哪个解释器函数里（最里面那个） */
  inside?: string | null;
  /** 2026-12-08 用户（报告 8.10 第 3 条）：经同一组组长（owner）的同层取值函数（helper）读操作数（原名） */
  operandVia?: { helper: string; owner: string }[];
  /** 栈是「数组 + 指针」的：栈顶、次栈顶、指针在取指处的写法（页面里的原名）；用 push / pop 的没有 */
  stackAt?: { top: string; second: string; depth: string } | null;
  /** 说明挂在哪（取字节码的那个表达式）：取指写在一长串三元的开头时，挂在整句上会落到最后面 */
  noteAt?: t.Node | null;
  /** 2027-01-01：推出来的指令表（只在分析的线程里用，不往外传） */
  model?: Found;
}

export interface VmOp {
  /** 操作码（同一段代码处理几个的都列出；最后一段不知道上界，写它的起点） */
  labels: (number | string)[];
  node: t.Node | null;
  /** 连操作码占几格；按操作数变的、跳走的给最常见的那个，不知道给 null */
  width: number | null;
  pops: number;
  pushes: number;
  /** 弹几个、循环几圈由操作数决定（pops 按样本数 2 算的；写法见 popsAs） */
  varies: boolean;
  /** 弹几个、压几个不是一个固定的数时的写法：n1 + 2、0 或 1；固定的是 null。和 text 一样，用到时才算 */
  popsAs: string | null;
  pushesAs: string | null;
  /** 读了几个操作数：几格拼成一个数的算一个（operands 是按格数的） */
  reads: number;
  kind: VmOpKind;
  detail: string;
  /** 做什么，写成一行（vm-rows.ts，用到时才写）；里面的变量名是解释器源码里的原名，用 \u0001名字\u0002 括着（显示时换成改过的名字，见 opText） */
  text: string;
  /** 另外从字节码读了几个操作数 */
  operands: number;
  understood: boolean;
  why: string;
  stackOp: boolean;
  regOp: boolean;
  jump: boolean;
  /** 跳到操作数给的位置 */
  toOperand: boolean;
  /** 跳不跳由程序算出来的值决定 */
  onValue: boolean;
  /** 对程序的值做的运算：运算符 */
  calc: string | null;
  /** 调用的是程序给的函数（栈上、寄存器里取出来的） */
  callsValue: boolean;
  leaves: Leaf[];
}

export interface VmStack { arr: Res; ptr: Res; /** 往上长是 1，往下长是 -1 */ dir: 1 | -1; /** 栈顶在 指针 + top */ top: number; method: boolean }
export interface VmModel {
  probe: Probe;
  sel: Res;
  /** 每条指令不一样的那个数，labels 就是它的值。一层分发就是 sel；两层的（switch (o & 3) 里面再 switch (o >> 2)）是两层都由它算出来的 o */
  opcode: Res;
  program: Res;
  pc: Res;
  /** 操作码自己占几格 */
  cell: number;
  stack: VmStack | null;
  /** 取指那条之外的操作数流 */
  streams: { arr: Res; ptr: Res }[];
  ops: VmOp[];
  /** 用操作数当下标：只读的（常量表）、会写的（寄存器、变量） */
  consts: string[];
  regs: string[];
  /** 程序的变量放在哪：regs，加上按名字存的作用域对象 */
  scopes: string[];
  /** 存着程序自己的值的解释器变量（寄存器写成局部变量的） */
  locals: string[];
  /** 处理代码自己的临时变量：没有哪条指令用到它原来的值 */
  temps: Set<string>;
}

/** 各项计数：认定、说明依据用 */
export interface VmFacts { ops: number; understood: number; calcs: number; toOperand: number; onValue: number; stackOps: number; regOps: number; operands: number; /** 几条调用程序给的函数 */ calls: number }
export interface Found { site: Site; model: VmModel; facts: VmFacts; level: 'high' | 'medium' | null }
