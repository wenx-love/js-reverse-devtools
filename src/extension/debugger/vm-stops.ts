/**
 * 2027-01-02 JSVMP 升级第 6 步：在翻出来的代码上下断点，后台这一半（面板那一半是 panel/vm-stops.ts）。
 * 断点就是用户断点（cdp-client.ts 的 setUserBreakpoint），多带一个条件：翻出来的一行 = 解释器里一条指令的处理代码 + 正执行到字节码的哪一格。
 * 这里做两件事：找能停的位置；停下以后读翻出来的变量（它们在解释器的寄存器里）。都不执行网页的代码，不改网页
 */
/** 脚本里的位置，行、列都从 0 数（内联脚本的是在整个文档里的） */
export interface CdpPos { lineNumber: number; columnNumber: number }
/** 翻出来的一行停在脚本的哪里：这一段里第一个可以停的位置 */
export interface VmStopRange { start: CdpPos; end: CdpPos }
/** 停下以后读什么。可能是哪几样（几行停在同一处、几个解释器）就给几份：解释器在调用栈上、test 成立的才是，调用栈上越靠里的越先 */
export interface VmStopAsk {
  /** 在最上面那一帧里求；空的：不用问 */
  test: string;
  /** 解释器函数：在哪个脚本里，从哪里开始、函数体从哪里开始 */
  frame: { scriptId: string; start: CdpPos; body: CdpPos };
  /** 翻出来的变量在它那一帧里怎么读 */
  vars: { name: string; expr: string }[];
}

type Send = (method: string, params?: Record<string, unknown>) => Promise<any>;

/** 依次试，返回第一个停得住的。取那一段里最前的一处：那条指令还什么都没做，变量都是执行它之前的 */
export async function findStop(send: Send, scriptId: string, ranges: VmStopRange[]): Promise<{ index: number; at: CdpPos } | null> {
  for (const [index, r] of ranges.entries()) {
    const got = await send('Debugger.getPossibleBreakpoints', { start: { scriptId, ...r.start }, end: { scriptId, ...r.end }, restrictToFunction: true }).catch(() => null), at = got?.locations?.[0];
    if (at) return { index, at: { lineNumber: Number(at.lineNumber), columnNumber: Number(at.columnNumber ?? 0) } };
  }
  return null;
}

const upTo = (a: CdpPos, b: CdpPos): boolean => a.lineNumber < b.lineNumber || (a.lineNumber === b.lineNumber && a.columnNumber <= b.columnNumber);
/**
 * 解释器函数是调用栈上的哪一帧。最上面的不一定是它：指令的处理代码可以是单独的函数。
 * V8 给的函数位置（functionLocation）在参数前面的括号那里：函数从哪里开始和函数体从哪里开始之间
 */
export const frameOf = (frames: any[], fn: VmStopAsk['frame']): number => frames.findIndex((f) => {
  const at = f?.functionLocation;
  return !!at && at.scriptId === fn.scriptId && upTo(fn.start, at) && upTo(at, fn.body);
});

/**
 * 一次读完：每个各自 try，读不到的（还没声明、寄存器还没建）就没有这一个。包成一个对象，再按变量那样读它的属性。
 * 自己用的名字要是脚本里不会有的：原来叫 o，解释器的作用域正好也叫 o，读到的全是 undefined
 */
export const readAll = (vars: { name: string; expr: string }[]): string => '(() => { const __obRead$ = { __proto__: null }; ' + vars.map((v) => 'try { __obRead$[' + JSON.stringify(v.name) + '] = (' + v.expr + '); } catch {}').join(' ') + ' return __obRead$; })()';
