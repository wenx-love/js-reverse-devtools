/**
 * 插件自己的只读调用（throwOnSideEffect）和下断点互相等（2026-12-31）。
 * 只读调用执行到一半时，往它后面还会执行到的函数里下断点（一个就够，带不带条件都一样），Chrome 159 的页面就再也不动了，Runtime.terminateExecution 也停不下来；
 * 轻的是把好好的调用说成「可能有副作用」：V8 这时用的是检查副作用的那一份字节码，下断点又改了它。不装扩展、只用调试协议就能重现（scripts/p53-call-gate.ts）；
 * 撤断点、列能停的位置、Debugger.pause 实测都没事。点一个返回内容加密的请求，插件会在页面里只读地试解密函数（剑鱼那种一次 0.4 秒），这时点「记录加密调用」、
 * 记录着的断点换条件，都会撞上。
 *  - 下断点的等前面的只读调用都返回；只读调用等前面的断点都下好（两种命令走两条通道，后发的可能先到）
 *  - 继续运行、单步排在还没发出去的断点后面：停着的时候下的，要赶在继续以前
 *  - 撤断点的马上发：停止记录、网页被断点拖着的时候都等不得。跟着就在同一处再下的（换条件）和下的那一条一起发，中间不漏
 */
import { breakpointIdOf } from './placing.js';

const SET = /^Debugger\.setBreakpoint(ByUrl|OnFunctionCall)?$/, GO = /^Debugger\.(resume|step(Into|Over|Out))$/;

/** call：只读调用；set：下断点；off：撤断点；go：继续运行、单步 */
interface Item { kind: 'call' | 'set' | 'off' | 'go'; /** 哪一处（见 breakpointIdOf） */ id: string; send: () => void; /** 刚来的撤断点，还不知道后面跟没跟着同一处的 */ fresh?: boolean; /** 跟着的 */ pair?: boolean }
/** 一个会话：发出去还没答复的只读调用、断点各几个，还没发的 */
interface Line { calls: number; sets: number; queue: Item[] }

/** 排在前面还没发的是 ahead，这一条能发了没有 */
function ready(l: Line, x: Item, ahead: Item[]): boolean {
  if (x.kind === 'call') return !l.sets && !ahead.some((y) => y.kind === 'set');
  if (x.kind === 'set' || x.pair) return !l.calls && !ahead.some((y) => y.kind === 'call');
  if (x.kind === 'go') return !ahead.some((y) => y.kind === 'set');
  return !x.fresh && !ahead.some((y) => y.kind === 'set' && y.id === x.id);
}

export class CallGate {
  private readonly lines = new Map<string, Line>();

  /** 有只读调用发出去了、还没返回（key：哪个会话） */
  calling(key: string): boolean { return !!this.lines.get(key)?.calls; }

  /**
   * 要发一条命令：轮到它时调 send，不用等的当场就调。返回的在答复到了、不再等了的时候调；和这几种都不相干的命令是 null。
   * light：这次求值执行不到页面的函数，不碍事
   */
  pass(key: string, method: string, params: any, light: boolean, send: () => void): (() => void) | null {
    const kind = SET.test(method) ? 'set' : method === 'Debugger.removeBreakpoint' ? 'off' : GO.test(method) ? 'go' : params?.throwOnSideEffect === true && !light ? 'call' : null;
    if (!kind) { send(); return null; }
    const l = this.lines.get(key) ?? { calls: 0, sets: 0, queue: [] };
    this.lines.set(key, l);
    // 按函数对象下的算不出编号，都当成同一处
    const x: Item = { kind, id: kind === 'set' ? breakpointIdOf(method, params) : kind === 'off' ? String(params?.breakpointId ?? '').replace(/^br:/, '').replace(/^7:.*/, '7:') : '', send };
    if (kind === 'off' && (l.calls || l.queue.some((y) => y.kind === 'call'))) {
      x.fresh = true;
      queueMicrotask(() => { x.fresh = false; x.pair = l.queue.slice(l.queue.indexOf(x) + 1).some((y) => y.kind === 'set' && y.id === x.id); this.flush(l); });
    }
    let on = false;
    x.send = () => { on = true; if (kind === 'call') l.calls++; else if (kind === 'set') l.sets++; send(); };
    if (ready(l, x, l.queue)) x.send(); else l.queue.push(x);
    let over = false;
    return () => {
      if (over) return;
      over = true;
      if (!on) l.queue = l.queue.filter((y) => y !== x);
      else if (kind === 'call') l.calls--;
      else if (kind === 'set') l.sets--;
      this.flush(l);
      if (!l.calls && !l.sets && !l.queue.length && this.lines.get(key) === l) this.lines.delete(key);
    };
  }

  private flush(l: Line): void {
    const left: Item[] = [], all = l.queue;
    l.queue = [];
    for (const x of all) if (ready(l, x, left)) x.send(); else left.push(x);
    l.queue = [...left, ...l.queue];
  }
}
