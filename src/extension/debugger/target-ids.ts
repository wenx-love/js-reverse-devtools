/**
 * Worker、跨站 iframe（子目标）里的编号（docs/OB-Recover-功能缺口-开发流程.md 第 4 步）。
 * 每个子目标有自己的 V8 会话，脚本、帧、对象、断点、执行上下文的编号都从头编，和主页面的会撞。进来的一律加上「w几!」的前缀
 * （执行上下文是数字，加上几个 2^32），发命令时按前缀送到那个会话、去掉前缀。只在 cdp-client.ts 一处做，后台别处和面板不用区分。
 * 请求编号不加：Chrome 在整个浏览器里不重复，而且 Worker 的主脚本、iframe 的文档是父页面报的请求、子目标报的完成，加了反而对不上
 */
const CTX_STEP = 2 ** 32;
const TAG = /^w(\d+)!/;
export const tagOf = (n: number): string => (n ? 'w' + n + '!' : '');
/** 一个编号是第几个子目标的；主页面的是 0 */
export const targetNo = (id: unknown): number => {
  if (typeof id === 'number') return id >= CTX_STEP ? Math.floor(id / CTX_STEP) : 0;
  const m = typeof id === 'string' ? TAG.exec(id) : null;
  return m ? Number(m[1]) : 0;
};

type Obj = Record<string, any>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === 'object';

/** 子目标第 n 个：它交来的命令结果、事件里的编号都加上前缀（就地改：收到的都是这一次的新对象） */
export class Tagger {
  private readonly tag: string;
  constructor(private readonly n: number) { this.tag = tagOf(n); }

  private id(o: Obj, key: string): void { const v = o[key]; if (typeof v === 'string' && v && !TAG.test(v)) o[key] = this.tag + v; }
  private ctx(o: Obj, key: string): void { const v = o[key]; if (typeof v === 'number' && v < CTX_STEP) o[key] = v + this.n * CTX_STEP; }
  private loc = (l: unknown): void => { if (isObj(l)) this.id(l, 'scriptId'); };
  /** RemoteObject。value 是页面里的数据，不看；只有 [[FunctionLocation]] 那种的 value 是脚本位置 */
  private remote = (o: unknown): void => {
    if (!isObj(o)) return;
    this.id(o, 'objectId');
    if (isObj(o.deepSerializedValue)) this.id(o.deepSerializedValue, 'objectId');
    if (o.subtype === 'internal#location') this.loc(o.value);
  };
  private stack = (s: unknown): void => {
    for (let at = s, depth = 0; isObj(at) && depth < 64; at = at.parent, depth++) {
      if (Array.isArray(at.callFrames)) at.callFrames.forEach(this.loc);
      if (isObj(at.parentId)) this.id(at.parentId, 'id');
    }
  };
  private error = (e: unknown): void => { if (isObj(e)) { this.id(e, 'scriptId'); this.remote(e.exception); this.stack(e.stackTrace); this.ctx(e, 'executionContextId'); } };
  private prop = (p: unknown): void => { if (isObj(p)) for (const k of ['value', 'get', 'set', 'symbol']) this.remote(p[k]); };
  private frame = (f: unknown): void => {
    if (!isObj(f)) return;
    this.id(f, 'callFrameId');
    this.loc(f.location);
    this.loc(f.functionLocation);
    this.remote(f.this);
    this.remote(f.returnValue);
    if (Array.isArray(f.scopeChain)) for (const s of f.scopeChain) if (isObj(s)) { this.remote(s.object); this.loc(s.startLocation); this.loc(s.endLocation); }
  };

  result(method: string, r: any): any {
    if (!isObj(r) || !/^(?:Debugger|Runtime|DOMDebugger)\./.test(method)) return r;
    for (const k of ['breakpointId', 'scriptId', 'streamId']) this.id(r, k);
    if (Array.isArray(r.callFrames)) r.callFrames.forEach(this.frame);
    if (Array.isArray(r.listeners)) for (const l of r.listeners) if (isObj(l)) { this.id(l, 'scriptId'); this.remote(l.handler); this.remote(l.originalHandler); }
    this.stack(r.asyncStackTrace);
    if (isObj(r.asyncStackTraceId)) this.id(r.asyncStackTraceId, 'id');
    this.loc(r.actualLocation);
    if (Array.isArray(r.locations)) r.locations.forEach(this.loc);
    this.error(r.exceptionDetails);
    if (method === 'Runtime.getProperties') for (const k of ['result', 'internalProperties', 'privateProperties']) { if (Array.isArray(r[k])) r[k].forEach(this.prop); }
    else this.remote(r.result);
    this.remote(r.objects);
    this.stack(r.stackTrace);
    return r;
  }

  event(method: string, p: any): any {
    if (!isObj(p)) return p;
    if (method === 'Debugger.scriptParsed' || method === 'Debugger.scriptFailedToParse') { this.id(p, 'scriptId'); this.ctx(p, 'executionContextId'); this.stack(p.stackTrace); }
    else if (method === 'Debugger.paused') {
      if (Array.isArray(p.callFrames)) p.callFrames.forEach(this.frame);
      if (Array.isArray(p.hitBreakpoints)) p.hitBreakpoints = p.hitBreakpoints.map((x: unknown) => (TAG.test(String(x)) ? x : this.tag + String(x)));
      // 抛异常停下的是那个异常的 RemoteObject，插桩停下的是 { scriptId, url }
      this.remote(p.data);
      this.loc(p.data);
      this.stack(p.asyncStackTrace);
      if (isObj(p.asyncStackTraceId)) this.id(p.asyncStackTraceId, 'id');
      if (isObj(p.asyncCallStackTraceId)) this.id(p.asyncCallStackTraceId, 'id');
    } else if (method === 'Debugger.breakpointResolved') { this.id(p, 'breakpointId'); this.loc(p.location); }
    else if (method === 'Runtime.exceptionThrown') this.error(p.exceptionDetails);
    else if (method === 'Runtime.consoleAPICalled') { if (Array.isArray(p.args)) p.args.forEach(this.remote); this.stack(p.stackTrace); this.ctx(p, 'executionContextId'); }
    else if (method === 'Runtime.inspectRequested') { this.remote(p.object); this.ctx(p, 'executionContextId'); }
    else if (method === 'Runtime.bindingCalled') this.ctx(p, 'executionContextId');
    else if (method === 'Runtime.executionContextCreated') { if (isObj(p.context)) this.ctx(p.context, 'id'); }
    else if (method === 'Runtime.executionContextDestroyed') this.ctx(p, 'executionContextId');
    else if (method.startsWith('Network.')) { if (isObj(p.initiator)) { this.stack(p.initiator.stack); this.id(p.initiator, 'scriptId'); } }
    return p;
  }
}

/** 发命令：参数里的编号是哪个子目标的（都没有的 undefined），和去掉前缀以后的参数。一条命令里混着两个会话的编号的不发 */
export function untag(params: Obj | undefined): { n: number | undefined; params: Obj } {
  let n: number | undefined;
  const see = (id: unknown): unknown => {
    const at = targetNo(id);
    if (n !== undefined && n !== at) throw new Error('编号属于不同的 Worker / iframe');
    n = at;
    return typeof id === 'number' ? id - at * CTX_STEP : (id as string).replace(TAG, '');
  };
  const out: Obj = { ...params };
  for (const k of ['scriptId', 'callFrameId', 'objectId', 'breakpointId', 'promiseObjectId', 'prototypeObjectId', 'functionObjectId', 'streamId']) if (typeof out[k] === 'string' && out[k]) out[k] = see(out[k]);
  for (const k of ['contextId', 'executionContextId']) if (typeof out[k] === 'number') out[k] = see(out[k]);
  for (const k of ['location', 'start', 'end', 'targetLocation']) if (isObj(out[k]) && typeof out[k].scriptId === 'string') out[k] = { ...out[k], scriptId: see(out[k].scriptId) };
  if (isObj(out.stackTraceId) && typeof out.stackTraceId.id === 'string') out.stackTraceId = { ...out.stackTraceId, id: see(out.stackTraceId.id) };
  if (Array.isArray(out.arguments)) out.arguments = out.arguments.map((a: unknown) => (isObj(a) && typeof a.objectId === 'string' ? { ...a, objectId: see(a.objectId) } : a));
  return { n, params: out };
}

/** 刷新以后还是不是「同一个」子目标：类型和地址（不看参数；blob: 的编号每次不同，只看是哪个站的） */
export function targetKey(type: string, url: string): string {
  const u = url.split(/[?#]/)[0];
  return type + ' ' + (u.startsWith('blob:') ? u.replace(/\/[0-9a-f-]{30,}$/i, '') : u);
}

/** 给人看、比先后用的脚本编号：去掉「w几!」的前缀，和没了以后加的记号（devtools/panel/targets.ts） */
export const plainId = (id: unknown): string => String(id ?? '').replace(TAG, '').replace(/~\d+$/, '');
