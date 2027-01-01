/**
 * 让出主线程：排着的点击、滚动、画面先处理（2026-11-30 用户：「点击什么滑动什么立刻响应」）
 */
let port: { post: () => void; queue: (() => void)[] } | null = null;
/**
 * 这一轮事件（和它的微任务）跑完之后执行。用 MessageChannel，不用定时器：面板不在前台时定时器会被拖到一秒一次，
 * 在前台时连着用几次以后每次也至少 4 毫秒（6 万项每 500 项让一次，光等就是半秒）
 */
export function defer(fn: () => void): void {
  if (typeof MessageChannel !== 'function') { setTimeout(fn, 0); return; }
  if (!port) {
    const ch = new MessageChannel();
    const queue: (() => void)[] = [];
    ch.port1.onmessage = () => { const next = queue.shift(); if (next) next(); };
    // Node 里（测试）不让这个端口拦着进程退出
    (ch.port1 as unknown as { unref?: () => void }).unref?.();
    port = { post: () => ch.port2.postMessage(0), queue };
  }
  port.queue.push(fn);
  port.post();
}
export const nextTurn = (): Promise<void> => new Promise((r) => defer(r));

/** 长循环里用：if (s.due()) await s.rest() —— 占着主线程超过 ms 毫秒就让出一次 */
export class Slice {
  private from = performance.now();
  constructor(private readonly ms = 12) {}
  due(): boolean { return performance.now() - this.from > this.ms; }
  async rest(): Promise<void> { await nextTurn(); this.from = performance.now(); }
}
