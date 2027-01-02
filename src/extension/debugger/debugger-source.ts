/**
 * 从源头停掉反复生成 debugger 的函数（2027-01-02）。
 *
 * 用户：「点了记录加密调用，然后点下一页……没问题，但是我又点下一页插件什么都不触发，但是请求里会显示有一个新的请求，还是要重新加载插件」。
 * 混淆器自带的反调试（obfuscator.io 的 debugProtection，sojson 也是它）：一个函数不停地调用自己，每一层 Function("debugger") 新建一段脚本，一直到栈满，
 * 定时器隔几秒再来一轮，一轮上万段。猿人学 match/14、match/2 每翻一页又多一份这样的代码、多一个定时器：第一次翻页还正常，再翻就超过
 * tiny-scripts.ts 的 FloodMeter，插件关掉自己的 Debugger，断点、记录加密调用全停，要刷新网页才恢复；match/10 一打开就是这样（scripts/p77、p78 实测）。
 *
 * 做法和手工逆向一样：把那个函数换成空函数。同一处 SAME_MS 里新建了 SAME_MAX 段内容相同的，就在那里下一个断点：
 *  1. 条件自己动手（cutIf）：条件在那个函数的作用域里执行，看它是不是在调用自己，核对名字指的就是它，当场赋成空函数，这一层执行完就一层层退出去。网页一次也不停；
 *  2. 源码里看不出名字能改的（中间隔着 function (f, x) { return f(x) } 这种转手函数，或者 const）：用只在调用栈浅的时候成立的条件（SHALLOW），停下一次，
 *     认出那个函数，换掉，再在它里面下第 1 种。深的时候不能停：V8 要给每一层都拷一份作用域，几千层要几十秒。
 * 分得出才下第 1 种：几千层的递归里 V8 每判断一次条件要先数一遍调用栈（0.5 毫秒以上），没换成的话一轮要多花好几秒。
 * 断点一直留着：外层函数每执行一次都新建一个里层的，换掉的只管这一轮；留着，每一轮到第二层就断，一共多判断两三次条件。定时器照样跑，网页自己的别的代码不动。
 * 每一份新代码的第一阵挡不住：V8 的通知要等网页这一段代码执行完才送出来（Edge 159 实测），那时一轮已经跑完了。
 * 只换正在生成 debugger 的那一个，看不准的不换，照旧停一下就继续（见 cut）：换错了网页就坏了。
 */
import { asCondition } from './condition-checks.js';
import { breakpointIdOf } from './placing.js';
import { tagOf, targetNo } from './target-ids.js';

interface Place { scriptId: string; lineNumber: number; columnNumber: number }
export interface SourceIo {
  /** 发到这个会话的命令 */
  send(method: string, params: any): Promise<any>;
  log(level: 'info' | 'warn', message: string): void;
  /** 写给人看的脚本名字 */
  nameOf(scriptId: string): string;
}
interface Site { /** SAME_MS 里的段数，和从什么时候数起 */ n: number; since: number; hash: string; sample: string; at: Place; fn: string; /** 从什么时候起由这里管着 */ on?: number; /** 下断点以前生成的都报完了（见 arm 的记号） */ clear?: boolean; /** 管不住 */ failed?: true }
/** cut 条件自己动手；stop 浅的时候停一次；inner 停过以后在那个函数里面下的 cut。key：哪一处；sites：靠它管着的是哪几处（撤了它，这几处就没人管了）。length：条件那段脚本的长度，各不相同，报上来时认得出是哪一个 */
interface Trap { key: string; sites: string[]; kind: 'cut' | 'stop' | 'inner'; at: Place; fn: string; length: number; /** SAME_MS 里判断了几次 */ hits: number; since: number; tries: number; told?: true }

/** 同一处这么多毫秒里新建了这么多段内容相同的：平常的网页远到不了（模板引擎、JSONP 这些一共几十段） */
const SAME_MS = 2000, SAME_MAX = 200;
/** 记着几处、留着几个断点 */
const SITES_MAX = 200, TRAPS_MAX = 400;
/** 换成了的每一轮只判断两三次；SAME_MS 里判断了这么多次，就是没换成 */
const HITS_MAX = 40, HITS_FEW = 12;
/** 条件第一次判断过以后，过这么久看换没换成 */
const LOOK_MS = 200;
/** 停了这么多次还看不出是哪个函数，不再试 */
const TRIES = 4;
/**
 * 断点下好以后，SAME_MS 里还有 STILL_MAX 段的，是没管住。不过下好以后还会来一阵以前的：通知有积压，先打开网页后按 F12 的，连上那一下就有几万段，
 * 机器忙的时候要很久才报得完（原来满 15 秒就算没管住，断点已经管用了也会停收）。
 * 所以下好断点以后让网页执行一小段做记号，轮到它的通知时，以前的都报完了，从那时起才数。BACKLOG_MS 还没轮到它的，也算没管住
 */
const BACKLOG_MS = 60_000, STILL_MAX = 1000;
/**
 * 记号也用断点条件的地址（不当成网页的脚本，开发者工具里也不列出来），按长度认：都比停反调试的条件短。
 * 不等它的答复：网页停在「脚本开始执行前」的时候求值要等放行以后才执行，等的话两边就卡住了；disableBreaks：它自己不再停一次（Edge 159 实测）
 */
const MARKS = 90;
/** 管着的那几处生成的脚本，记着最近这么多个：它们自己又生成的紧跟在后面 */
const KIDS_MAX = 64;

/**
 * 第 1 种的条件，总是不成立。断点在叫 name 的函数里：调用它的是它自己、或者隔着转手函数（收下的正好是它和给它的参数）还是它自己，传给自己的又没有对象、函数，就是在不停地调用自己（为什么要看这几样，见 cut）；
 * 名字指的确实是它，就改成空函数。
 * 名字直接写在里面，不用 eval：记录加密调用等 eval 出来的脚本时，每一段新脚本执行前都停一下，条件里 eval 的也算。
 * 严格模式的代码（ES 模块、"use strict"）不让看 callee，是它在调用的也看不到 caller：看调用栈里这个名字隔着不超过两层又出现一次，名字指的函数源码里就写着没有出口的递归（同 runsAway）
 */
const cutIf = (name: string): string => '(() => { try { let f = null, g = null, me, n = 0; try { f = arguments.callee; g = f.caller; while (g && g !== f && ++n < 5 && g.arguments.length === arguments.length + 1 && [].includes.call(g.arguments, f)) g = g.caller } catch { g = null }'
  + ' if (g) me = g === f && ' + name + ' === f;'
  + ' else { const E = Error, l = E.stackTraceLimit; let s; E.stackTraceLimit = 9; try { s = new E().stack } finally { E.stackTraceLimit = l }'
  + ' const a = s.split("\\n").filter((x) => /^\\s+at /.test(x) && !x.includes("debugger://breakpoint")).map((x) => (/^\\s+at (?:\\S+\\.)?([\\w$]+) \\(/.exec(x) || [])[1]);'
  + ' me = a[0] === ' + JSON.stringify(name) + ' && a.slice(1, 4).includes(a[0]) && ' + runsAwayRe(name) + '.test(Function.prototype.toString.call(' + name + ')) }'
  + ' if (me && [].every.call(arguments, (x) => Object(x) !== x)) ' + name + ' = function () {} } catch {} return false })()';
/** 第 2 种的条件：调用栈里看得到同一处出现了两次（递归），又不深。前三行是 Error 和条件自己的两层；网页平时只留 10 层，取的这一下多留几层再放回去 */
const SHALLOW = '(() => { try { const E = Error, l = E.stackTraceLimit; let s; E.stackTraceLimit = 40; try { s = new E().stack } finally { E.stackTraceLimit = l } const a = s.split("\\n").slice(3); return a.length < 34 && new Set(a).size < a.length } catch { return false } })()';

/** 内容是不是反调试：debugger 语句，拼出来的（Function(arguments[0] + "bugger")()），死循环 */
export const makesDebugger = (code: string): boolean => code.length < 500 && /debugger|['"`](?:de?b?u?g?|d?e?b?ugger|b?ugger|gger|ger)['"`]|while\s*\(\s*(?:true|1|!0|!!\[\])\s*\)\s*\{?\s*\}?/.test(code);
/** Function("debugger") 生成的那一段的哈希（内容的 SHA-256）：不用再取源码，马上就能动手 */
const KNOWN = '065efe9d7b1cbf5a6ede6e5597adda2e2d4ed4fedb8a3bd7d72be15924440cb8';
const NAME = /^[A-Za-z_$][\w$]*$/;
const placeKey = (p: any): string => String(p?.scriptId ?? '') + ':' + Number(p?.lineNumber ?? 0) + ':' + Number(p?.columnNumber ?? 0);

/** 记着最近生成的几小段脚本；停下时最多看最里面的几层 */
const FRESH_MAX = 50, FRAMES_MAX = 200;
/** x 这一层的函数写在 f 这一层的函数里面，是它的代码的一部分 */
function inside(x: any, f: any): boolean {
  const s = f?.scopeChain?.find((y: any) => y?.type === 'local'), p = x?.functionLocation, [from, to] = [s?.startLocation, s?.endLocation];
  const before = (a: any, b: any): boolean => a.lineNumber < b.lineNumber || (a.lineNumber === b.lineNumber && a.columnNumber < b.columnNumber);
  return !!p && !!from && !!to && p.scriptId === from.scriptId && before(from, p) && before(p, to);
}
/** 源码里就写着没有出口的递归：自己(++计数)，或者隔着转手函数 h(自己, ++计数)。debugProtection 都是这样，混淆以后也还在 */
function runsAwayRe(name: string): RegExp { return new RegExp('(?:^|[^\\w$])' + name.replace(/\$/g, '\\$&') + '\\s*[(,]\\s*\\+\\+\\s*[A-Za-z_$]'); }
const runsAway = (name: string, code: string): boolean => runsAwayRe(name).test(code);
/** 是声明（在语句的开头）：名字能改。var x = function F(…) 里给自己起的名字不让改，每一层都试一遍网页要卡好几秒 */
const declares = (name: string, code: string): boolean => new RegExp('(?:^|[;{}\\n])\\s*function\\s+' + name.replace(/\$/g, '\\$&') + '\\s*\\(').test(code);

/** 一个会话（主页面、一个 Worker、一个跨站 iframe）一个 */
export class DebuggerSource {
  private sites = new Map<string, Site>();
  /** 下着的断点，按编号 */
  private traps = new Map<string, Trap>();
  /** 没能换掉的函数（位置）：不再试 */
  private failed = new Set<string>();
  /** 看过源码、确实是反调试的那几种内容（哈希） */
  private bad = new Set<string>([KNOWN]);
  /** 上一次停下以后生成的那几小段脚本（编号）：停在它们里面时，生成它们的在外面 */
  private fresh = new Set<string>();
  /** 上一次停在 debugger 上时，生成它的函数（位置）和它连同下面一共几层 */
  private last: { key: string; depth: number; at: number } | null = null;
  private made = 0;
  /** 还没轮到的记号：长度 → 管着哪几处 */
  private marks = new Map<number, string[]>();
  /** 管着的那几处最近生成的脚本（见 KIDS_MAX） */
  private kids = new Set<string>();
  constructor(private io: SourceIo) {}

  /** 设置里关了「自动跳过 debugger」：下着的都撤掉 */
  stop(): void { for (const t of new Set(this.traps.values())) this.drop(t); this.clear(); }
  /** 换了网页：断点随旧网页的脚本没了 */
  clear(): void {
    this.traps.clear();
    this.sites.clear();
    this.failed.clear();
    this.fresh.clear();
    this.marks.clear();
    this.kids.clear();
    this.last = null;
  }

  /**
   * 新建了一段很短的匿名脚本（scriptParsed 的参数。打开调试时补报的不要给：那些的调用栈不是生成它的地方）。
   * 是这里管着的那几处生成的给 true：不算进 tiny-scripts.ts 的 FloodMeter，来得再密也不用关 Debugger
   */
  parsed(params: any): boolean {
    this.fresh.add(String(params?.scriptId));
    if (this.fresh.size > FRESH_MAX) this.fresh.delete(this.fresh.keys().next().value as string);
    const top = params?.stackTrace?.callFrames?.[0], hash = String(params?.hash ?? '');
    if (!top?.scriptId || !hash) return false;
    // 管着的那几处生成的那一段，自己又生成的（猿人学 match/10 每一层两段）：每一段都是新的一处，也算管着的
    if (this.kids.has(String(top.scriptId))) return this.keep(params.scriptId);
    const at: Place = { scriptId: String(top.scriptId), lineNumber: Number(top.lineNumber ?? 0), columnNumber: Number(top.columnNumber ?? 0) }, key = placeKey(at), now = Date.now();
    let s = this.sites.get(key);
    // 刚用到的放在最后，满了先去掉最久没用到的：生成出来的那一段自己又生成一段的（猿人学 match/10），每一段都是新的一处，真正的源头不能被它们挤掉
    if (s) this.sites.delete(key); else s = { n: 0, since: now, hash, sample: '', at, fn: String(top.functionName ?? '') };
    this.sites.set(key, s);
    if (this.sites.size > SITES_MAX) this.sites.delete(this.sites.keys().next().value as string);
    if (s.failed) return false;
    if ((!s.on && s.hash !== hash) || now - s.since > SAME_MS) { s.hash = hash; s.n = 0; s.since = now; }
    s.n++;
    if (s.on) {
      if (s.clear ? s.n > STILL_MAX : now - s.on > BACKLOG_MS) s.failed = true;
      return !s.failed && this.keep(params.scriptId);
    }
    s.sample = String(params.scriptId);
    if (s.n < SAME_MAX) return false;
    s.on = now;
    void this.start(key, s);
    return this.keep(params.scriptId);
  }
  private keep(scriptId: unknown): true {
    this.kids.add(String(scriptId));
    if (this.kids.size > KIDS_MAX) this.kids.delete(this.kids.keys().next().value as string);
    return true;
  }
  /** 这几处没有断点管着了：马上改口，照常去数，不等 BACKLOG_MS */
  private giveUp(keys: string[]): void { for (const k of keys) { const s = this.sites.get(k); if (s) s.failed = true; } }

  private async start(key: string, s: Site): Promise<void> {
    try {
      if (!this.bad.has(s.hash)) {
        if (!makesDebugger(String((await this.io.send('Debugger.getScriptSource', { scriptId: s.sample }))?.scriptSource ?? ''))) { s.failed = true; return; }
        this.bad.add(s.hash);
      }
      const code = NAME.test(s.fn) ? String((await this.io.send('Debugger.getScriptSource', { scriptId: s.at.scriptId }).catch(() => null))?.scriptSource ?? '') : '';
      if (this.sites.get(key) === s) await this.arm(key, code && declares(s.fn, code) && runsAway(s.fn, code) ? 'cut' : 'stop', s.at, s.fn);
    } catch { s.failed = true; }
  }

  private async arm(key: string, kind: Trap['kind'], at: Place, fn: string, sites = [key]): Promise<void> {
    // 子目标（Worker、跨站 iframe）的编号前面带着「w几!」，断点的编号是整个前面带
    const tag = tagOf(targetNo(at.scriptId)), text = kind === 'stop' ? SHALLOW : cutIf(fn), condition = asCondition(text + ' '.repeat(kind === 'stop' ? 0 : ++this.made % 200 * 2), true), params = { location: at, condition }, id = tag + breakpointIdOf('Debugger.setBreakpoint', { location: { ...at, scriptId: at.scriptId.slice(tag.length) } });
    const there = this.traps.get(id);
    // 认出那个函数以后在它里面下的，可能就是停下的这一处：先撤掉原来那个
    if (there && !(kind === 'inner' && there.kind === 'stop')) return;
    if (there) this.drop(there);
    // 答复回来以前条件就可能判断过了、停在上面了：编号是算得出来的，先记下
    for (const k of sites) { const s = this.sites.get(k); if (s) { s.clear = false; if (s.on) s.on = Date.now(); } }
    const t: Trap = { key, sites, kind, at, fn, length: condition.length, hits: 0, since: 0, tries: 0 };
    this.traps.set(id, t);
    const r = await this.io.send('Debugger.setBreakpoint', params).catch(() => null), now = String(r?.breakpointId ?? '');
    if (this.traps.get(id) !== t) { if (now && !this.traps.has(now)) void this.io.send('Debugger.removeBreakpoint', { breakpointId: now }).catch(() => undefined); return; }
    if (now !== id) { this.traps.delete(id); if (now) this.traps.set(now, t); else this.giveUp(sites); }
    if (now) { const mark = asCondition('0' + ' '.repeat(++this.made % MARKS * 2), true); this.marks.set(mark.length, sites); void this.io.send('Runtime.evaluate', { expression: mark, silent: true, disableBreaks: true }).catch(() => undefined); }
    if (this.traps.size > TRAPS_MAX) { const old = [...this.traps.values()][0]; this.drop(old); this.giveUp(old.sites); }
  }

  private drop(t: Trap): void {
    for (const [id, x] of [...this.traps]) if (x === t) { this.traps.delete(id); void this.io.send('Debugger.removeBreakpoint', { breakpointId: id }).catch(() => undefined); }
  }

  /** 一个断点的条件判断了一次（length：那段脚本的长度），或者轮到了一个记号。是这里的给 true */
  condition(length: number): boolean {
    const due = this.marks.get(length);
    if (due) {
      this.marks.delete(length);
      for (const k of due) { const s = this.sites.get(k); if (s) { s.clear = true; s.n = 0; s.since = Date.now(); } }
      return true;
    }
    const t = [...this.traps.values()].find((x) => x.length === length && x.kind !== 'stop');
    if (!t) return false;
    const now = Date.now();
    if (now - t.since > SAME_MS) { t.since = now; t.hits = 0; }
    if (++t.hits > HITS_MAX) {
      // 每一层都判断、一层也没断：名字在这里看不到。换成停一次；在那个函数里面下的也不行，就不管了
      this.drop(t);
      if (t.kind === 'cut') void this.arm(t.key, 'stop', t.at, t.fn); else this.giveUp(t.sites);
      return true;
    }
    if (!t.told) { t.told = true; setTimeout(() => { if (t.hits <= HITS_FEW && [...this.traps.values()].includes(t)) this.say(t.at.scriptId, t.fn); }, LOOK_MS); }
    return true;
  }

  /** 停在 stop 那种断点上没有（同时还停在别的断点上的不算，交给别人） */
  mine(params: any): boolean {
    const hits: string[] = Array.isArray(params?.hitBreakpoints) ? params.hitBreakpoints.map(String) : [];
    return hits.length > 0 && hits.every((x) => this.traps.has(x));
  }

  /** 停在上面了：认出那个函数换掉。由调用的人放行 */
  async onTrap(params: any): Promise<void> {
    const on = (params.hitBreakpoints as unknown[]).flatMap((x) => this.traps.get(String(x)) ?? []), got = await this.cut(params.callFrames, on.map((t) => t.key));
    // 还看不出是哪个函数的，下一层再看；名字不让改的，不再试
    for (const t of on) { if (got === 'unsure' && ++t.tries < TRIES) continue; this.drop(t); if (got !== 'done') this.giveUp(t.sites); }
  }

  private on(frame: any, expression: string): Promise<any> {
    return this.io.send('Debugger.evaluateOnCallFrame', { callFrameId: frame.callFrameId, expression, silent: true, objectGroup: 'ob-recover-source' }).catch(() => null);
  }
  private props(v: any): Promise<any> {
    return v?.objectId ? this.io.send('Runtime.getProperties', { objectId: v.objectId, ownProperties: true }).catch(() => null) : Promise.resolve(null);
  }
  /** 一个函数写在哪里。不是函数、浏览器自带的给空的 */
  private async placeOf(v: any): Promise<string> {
    const at = v?.type === 'function' ? ((await this.props(v))?.internalProperties ?? []).find((x: any) => x?.name === '[[FunctionLocation]]')?.value?.value : null;
    return at ? placeKey(at) : '';
  }
  /** 这一层收到的参数。看不到的（箭头函数、不在函数里的代码）null */
  private async args(frame: any): Promise<any[] | null> {
    const r = (await this.on(frame, 'arguments'))?.result, p = r?.className === 'Arguments' ? await this.props(r) : null;
    return p?.result ? p.result.filter((x: any) => /^\d+$/.test(String(x?.name))).map((x: any) => x.value) : null;
  }
  /** 转手函数（function (f, x) { return f(x) }）：要调用的函数（key：写在哪里）是别人当参数交给它的。native：交给它的是浏览器自带的 Function、eval 也算 */
  private async handed(args: any[] | null, key: string, native = false): Promise<boolean> {
    for (const v of args ?? []) if (v?.type === 'function' && ((native && /^function (?:Function|eval)\(\)/.test(String(v.description))) || (key && await this.placeOf(v) === key))) return true;
    return false;
  }

  /**
   * 现在停着，有一个函数在不停地调用自己、每一层生成一段 debugger：把它换成空函数。这一层接着执行完，再调用自己时调用的已经是空函数，一层层退出去。
   * 以后的每一轮由留在它里面的断点管（见 arm）。done 换成了；no 名字不让改；unsure 认不出是哪个函数。flood：停在 stop 那种断点上的，是哪几处（同一处已经生成了很多段）。
   * 停在「脚本开始执行前」（插桩断点）的时候不能用：求值本身也是一段新脚本，又要停在开始执行前，Edge 159 里两边等着，网页再也不动（Node 22 里不会）。
   *
   * 调用栈里重复出现的不一定是它：webpack 的 __webpack_require__（一个模块加载时执行了一次 debugger）、遍历一棵树的、字节码解释器，都是网页自己要用的。
   * 原来凡是重复出现的都换，webpack 打包的网页一打开就报错（2027-01-02）。现在几样都要对得上：
   *  1. 是它自己的代码生成的：最里面除了生成出来的那几小段、转手函数，第一个就是它，或者写在它里面（猿人学 match/10 在里面又包了两层小函数）；
   *  2. 它直接调用自己，中间最多隔着转手函数：收下的正好是它和给它的那几个参数（webpack 的模块也收到 __webpack_require__，不过一共收三个）；
   *  3. 传给自己的没有对象、函数（混淆器的只传一个计数），源码里就写着没有出口的递归（runsAway）；
   *  4. 停在 debugger 上的，还要连着两圈都一样，又比上一次停下时正好深了一圈：只执行一次 debugger 的不算。flood 的已经看到了很多段，不用再看这一条。
   */
  async cut(frames: any[], flood?: string[]): Promise<'done' | 'no' | 'unsure'> {
    try { return await this.cutIn(Array.isArray(frames) ? frames : [], flood); }
    finally { void this.io.send('Runtime.releaseObjectGroup', { objectGroup: 'ob-recover-source' }).catch(() => undefined); }
  }
  private async cutIn(frames: any[], flood?: string[]): Promise<'done' | 'no' | 'unsure'> {
    const keys = frames.slice(0, FRAMES_MAX).map((f, i) => (f?.functionLocation?.scriptId ? placeKey(f.functionLocation) : '?' + i)), again = (i: number): number => keys.indexOf(keys[i], i + 1);
    let i = 0, made = '', args: any[] | null = null;
    for (; i < keys.length; i++) {
      if (!flood && again(i) < 0 && this.fresh.has(String(frames[i].location?.scriptId))) { made = keys[i]; continue; }
      args = await this.args(frames[i]);
      if (!(await this.handed(args, made, true))) break;
    }
    const maker = frames[i];
    if (i < keys.length && again(i) < 0) {
      do i++; while (i < keys.length && !(again(i) > 0 && inside(maker, frames[i])));
      args = i < keys.length ? await this.args(frames[i]) : null;
    }
    const f = frames[i], key = keys[i], next = i < keys.length ? again(i) : -1, ring = next - i, was = this.last, now = Date.now(), depth = frames.length - i;
    this.last = next < 0 ? null : { key, depth, at: now };
    this.fresh.clear(); // 下一次停下时，这以后生成的才算。一直在那里的一小段脚本是网页自己的代码
    if (next < 0 || !args || (!flood && !made) || args.some((v) => v?.type === 'function' || (v?.type === 'object' && v.subtype !== 'null'))) return 'unsure';
    if (this.failed.has(key)) return 'no';
    const deeper = keys[next + ring] === key && keys.slice(i, next).join() === keys.slice(next, next + ring).join() && was?.key === key && depth === was.depth + ring && now - was.at < SAME_MS;
    if (!flood && !deeper) return 'unsure';
    for (let j = i + 1; j < next; j++) {
      if (inside(frames[j], f)) continue;
      const a = await this.args(frames[j]);
      if (a?.length !== args.length + 1 || !(await this.handed(a, key))) return 'unsure';
    }
    const name = String(f.functionName ?? '').split('.').pop()!, place = async (): Promise<string> => this.placeOf((await this.on(f, name))?.result);
    if (!NAME.test(name) || await place() !== key || !runsAway(name, String((await this.on(f, 'Function.prototype.toString.call(' + name + ')'))?.result?.value ?? ''))) return 'unsure';
    await this.on(f, name + ' = function () {}');
    const to = await place(), script = String(f.functionLocation.scriptId);
    // 名字不让改（const、给自己起的名字）
    if (!to || to === key) { this.failed.add(key); this.io.log('warn', '反调试：' + this.io.nameOf(script) + ' 里的函数 ' + name + ' 不停地生成 debugger，没能停掉它'); return 'no'; }
    this.say(script, name);
    await this.arm(key, 'inner', { scriptId: String(f.location?.scriptId ?? script), lineNumber: Number(f.location?.lineNumber ?? 0), columnNumber: Number(f.location?.columnNumber ?? 0) }, name, flood);
    return 'done';
  }

  private saidFor = new Set<string>();
  private say(scriptId: string, name: string): void {
    const k = scriptId + name;
    if (this.saidFor.has(k)) return;
    this.saidFor.add(k);
    this.io.log('info', '反调试：' + this.io.nameOf(scriptId) + ' 里的 ' + (name || '一个函数') + ' 不停地调用自己、每一层生成一段 debugger，已经从源头停掉，免得拖垮开发者工具；网页的别的代码没有动');
  }
}
