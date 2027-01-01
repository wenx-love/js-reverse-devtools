/**
 * 正在下、答复还没到的断点（2026-12-30）。
 * 断点一下好，页面就可能停在它上面；「停下」的事件和「下好了」的答复挤在一起到时，事件会先被处理：这时还不知道编号是自己的，
 * 当成用户的断点交给面板，页面就一直停着没人放行。V8 的编号是按类型、行、列、地址拼的，发命令时就算得出来：
 * 命中的是正在下的，等它的答复处理完，再把这次停下往下交
 */
const SET = /^Debugger\.setBreakpoint(ByUrl|OnFunctionCall)?$/;
/** 最多等多久：停下了就说明 V8 已经下好，答复就在路上 */
const WAIT_MS = 1000;

/** V8 会给的编号（v8-debugger-agent-impl.cc 的 generateBreakpointId）；按函数对象下的算不出来，给 '7:'。Chrome 159 里按地址、正则、哈希下的前面多一个 br:（见 wait） */
export function breakpointIdOf(method: string, params: any): string {
  if (method === 'Debugger.setBreakpointOnFunctionCall') return '7:';
  if (method === 'Debugger.setBreakpoint') { const l = params?.location; return '4:' + Number(l?.lineNumber ?? 0) + ':' + Number(l?.columnNumber ?? 0) + ':' + String(l?.scriptId ?? ''); }
  const [type, by] = params?.urlRegex ? [2, params.urlRegex] : params?.url ? [1, params.url] : [3, params?.scriptHash ?? ''];
  return type + ':' + Number(params?.lineNumber ?? 0) + ':' + Number(params?.columnNumber ?? 0) + ':' + String(by);
}

export class Placing {
  private readonly on = new Map<string, Set<{ id: string; done: Promise<void> }>>();

  /** 一条命令发出去了（key：哪个会话）。是下断点的，返回答复到了（或者不等了）时要调的 */
  sent(key: string, method: string, params: any): (() => void) | null {
    if (!SET.test(method)) return null;
    let end = (): void => undefined;
    const row = { id: breakpointIdOf(method, params), done: new Promise<void>((r) => { end = r; }) }, rows = this.on.get(key) ?? new Set();
    this.on.set(key, rows.add(row));
    return () => { end(); rows.delete(row); if (!rows.size && this.on.get(key) === rows) this.on.delete(key); };
  }

  /** 停下时命中的（不带子目标的前缀）里有正在下的：等它们的答复都处理完；没有给 null */
  wait(key: string, hits: string[]): Promise<void> | null {
    const bare = hits.map((h) => h.replace(/^br:/, ''));
    const rows = [...this.on.get(key) ?? []].filter((r) => bare.some((h) => (r.id === '7:' ? h.startsWith('7:') : h === r.id)));
    if (!rows.length) return null;
    // 答复交给发命令的那一方以后，它要接着跑几步才记下编号：让它先跑完
    const answered = Promise.all(rows.map((r) => r.done)).then(() => new Promise<void>((r) => { setTimeout(r, 0); }));
    return Promise.race([answered, new Promise<void>((r) => { setTimeout(r, WAIT_MS); })]);
  }
}
