/**
 * 记录加密调用时，页面自己反复调用、和要找的请求没有关系的函数：用户没在操作页面的时候不再停。
 * 2026-12-30 用户（码上爬第 10 题，录像：点了「记录加密调用」以后什么也没做，开发者工具每秒闪一次；「反正就是一直在闪」）。
 * 那一页有个每秒一次的反调试定时器，它调用的一个函数被当成做计算的挑中了。别的网站上更常见的是轮询未读数、给心跳请求签名、解码轮询的结果：每次都闪一两下，直到停止记录
 * （scripts/p53-idle-page.ts 量的）。「停得太多就撤掉」的几条看的都是有多密（十秒 24 次起），这么慢的永远够不上。
 *
 * 按轮看：隔了 ROUND_MS 以上、不在同一段执行里的又一次调用，算新的一轮。前后 NEAR_MS 里没有收发要找的请求、又是从以前见过的地方来的，这一轮没有用。最近连着几轮没有用，而且
 *  - same：什么新内容都没有记到，SAME_ROUNDS 轮；
 *  - beside：每一轮都跟着别的请求（算出来的值是给它们用的），BESIDE_ROUNDS 轮；
 *  - often：OFTEN_MS 里已经有 OFTEN_ROUNDS 轮。再慢、又不跟着请求的不算：隔十几秒换一次的令牌，后面的请求会用上
 *  - stray：上面三条都是从最近一轮往前数，数到有要找的请求的那一轮为止。要找的请求页面自己隔几秒就发一次的，每秒调用一次的无关函数总有几轮正好赶上，永远数不满
 *    （2027-01-02 量的：请求每 5 秒一次、4 个无关的函数，每分钟停 480 次，一直不少）。STRAY_MS 里最近 STRAY_ROUNDS 轮有赶上的、又不到一半，就是碰巧：
 *    签名函数每一轮都挨着请求。页面自己发那个请求时用到过的（kept）、正等着它再发一次的（held），这一条照样算。
 *    赶上的有用户点出来的请求就不算碰巧：一页一页地翻、签名函数在别处还要用几次的，安静了点完以后在回调里就不停了
 * kept 也有过期的时候：又连着 KEPT_ROUNDS 轮没有要找的请求，那一次就是碰巧赶上的，照上面几条看
 * 四条满足一条，就该安静了。安静以后怎么停、什么时候恢复，见 call-recorder.ts 的 judge、selfSent。
 *
 * 刚加载的页面（young）只认定时器直接调用、内容又都一样的：页面加载时一口气发好几个请求，都从同一个拦截器去算签名，要找的可能排在后面
 *
 * 2027-01-02：一直在跑的脚本（鼠标监控、上报，见 call-recorder.ts 的 SCRIPT_NOISE_TASKS）里的函数多半也是监控，不看内容、不看从哪里来的（见 Mode）：
 *  - apart：连着 APART_ROUNDS 轮前后一个请求也没有，安静下来；
 *  - noisy：连着 BESIDE_ROUNDS 轮没有要找的请求，也安静下来；enough：跟着要找的请求，已经记了 ENOUGH_ROUNDS 轮，够看了。
 *    在等页面自己再发一次要找的请求时（held），别的脚本里的都不安静，这里的照样；
 *  - drop：安静了以后只在用户点页面的那几秒里停，又连着 APART_ROUNDS 轮没有请求（往后多看一会儿，LATE_MS），撤掉。
 * 不是第一次就撤：签完名过一两秒才发请求的、登录页改一下输入框就加密一次的，前后也没有请求
 */

/** 前后这么久里收发过请求的，算是和它有关（页面自己运行的时间） */
export const NEAR_MS = 500;
/** 隔几十毫秒一次的定时器，几次合成一轮 */
export const ROUND_MS = 250;
/** 那些内容第一次记到的一轮不算在内：同一个定时器是第三次停下时 */
export const SAME_ROUNDS = 2;
export const BESIDE_ROUNDS = 3;
export const APART_ROUNDS = 2;
export const ENOUGH_ROUNDS = 12;
/** 签完名以后，最多隔这么久才发请求 */
export const LATE_MS = 2000;
export const OFTEN_ROUNDS = 5;
export const STRAY_ROUNDS = 10;
export const STRAY_MS = 60_000;
export const KEPT_ROUNDS = 20;
export const OFTEN_MS = 10_000;
/** 换了网页以后这么久里算刚加载 */
export const YOUNG_MS = 15_000;
/** 一个函数最多记住几个调用处、几份内容、几轮 */
const KEEP = 400;
const KEEP_ROUNDS = 24;

/** 从哪里调用的。timer：定时器直接调用的 */
export interface Made { timer: boolean; place: string }
/**
 * 停下的这一次从哪里来（params：Debugger.paused 的参数）：调用它的各层（from：从第几层数起），加上异步调用栈上的各层，都一样才算同一个地方。
 * 页面加载时几个组件都经过同一个请求拦截器去算签名的，是从不同的地方来的。异步调用栈里一样的几层只留一份：每次重新 setTimeout 的，一次比一次多一层。
 * nameOf：脚本编号换成不变的名字（每次重新生成的匿名脚本，内容一样的算同一个）
 */
export function madeFrom(params: any, nameOf: (scriptId: string) => string, from = 1): Made {
  const at = (f: any): string => { const l = f?.location ?? f; return nameOf(String(l?.scriptId ?? '')) + ':' + (l?.lineNumber ?? 0) + ':' + (l?.columnNumber ?? 0); };
  const list = (x: any): any[] => (Array.isArray(x) ? x : []), levels = new Set<string>();
  for (let s = params?.asyncStackTrace, k = 0; s && k < 32; s = s.parent, k++) levels.add(String(s.description ?? '') + ' ' + list(s.callFrames).slice(0, 32).map(at).join(' '));
  return { timer: /^(?:setTimeout|setInterval|requestAnimationFrame|requestIdleCallback)$/.test(String(params?.asyncStackTrace?.description ?? '')), place: [list(params?.callFrames).slice(from, from + 64).map(at).join(' '), ...levels].join('\n') };
}

/** place：从没见过的地方来的；value：记到了没记过的内容；near：前后收发过要找的请求（wanted）、别的请求（other）、都没有（过了 NEAR_MS 才知道）；alone：往后看 LATE_MS 也没有 */
interface Round { from: number; to: number; task: number; timer: boolean; place: boolean; value: boolean; near?: 'wanted' | 'other' | 'none'; alone?: boolean }
interface Fn { places: Set<number>; values: Set<number>; rounds: Round[]; /** 页面自己发要找的请求时用到它：一直记 */ kept: boolean; /** 算出来的存进了 Cookie、本地存储（见 keep） */ stored?: true; /** 要往后多看一会儿的（见 LATE_MS） */ late?: boolean }
/** 一直在跑的脚本里的函数，没有证实过有用的：还照常停着（loud）、已经安静了（quiet） */
export type Mode = 'loud' | 'quiet' | null;
/** own：页面自己发要找的请求时用到过；others：多半跟着别的请求（stray 的） */
export interface Due { key: number; why: 'same' | 'beside' | 'often' | 'stray' | 'noisy' | 'enough' | 'apart' | 'drop'; own?: true; others?: true }

/** 只拿来比是不是见过：留散列，不留原文（一段参数可能有几十 KB） */
function hashOf(s: string): number {
  let a = 0x811c9dc5, b = 0x1b873593;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ c, 0x5bd1e995); }
  return (a >>> 0) * 0x200000 + ((b >>> 0) & 0x1fffff);
}
/** 没见过的，记下 */
function unseen(set: Set<number>, s: string): boolean {
  const h = hashOf(s);
  if (set.has(h)) return false;
  if (set.size < KEEP) set.add(h);
  return true;
}

export class SelfCalls {
  private fns = new Map<number, Fn>();
  /** 最近几次收发请求的时刻：要找的、别的、要找的里面页面自己发的 */
  private wanted: number[] = [];
  private others: number[] = [];
  private own: number[] = [];
  /** 最近发出的。own：页面自己发的 */
  private sends: { t: number; wanted: boolean; own?: true }[] = [];

  /** 停了一次（now：页面自己运行到什么时候；task：在第几段执行里）。what：这一次记到的内容，没有的是空的 */
  stop(key: number, now: number, task: number, from: Made, what: string): void {
    const f = this.fns.get(key) ?? { places: new Set(), values: new Set(), rounds: [], kept: false };
    this.fns.set(key, f);
    let r = f.rounds[f.rounds.length - 1];
    if (!r || (r.task !== task && now - r.from >= ROUND_MS)) {
      r = { from: now, to: now, task, timer: true, place: false, value: false };
      f.rounds.push(r);
      if (f.rounds.length > KEEP_ROUNDS) f.rounds.shift();
    }
    r.to = now;
    r.task = task;
    if (!from.timer) r.timer = false;
    if (unseen(f.places, from.place)) r.place = true;
    if (unseen(f.values, what)) r.value = true;
  }

  /** 发出了一个请求（sent）、收完了一个返回。own：是要找的，而且没有人在操作页面 */
  request(now: number, kind: 'wanted' | 'other' | 'own', sent = false): void {
    const l = kind === 'wanted' ? this.wanted : kind === 'own' ? this.own : this.others;
    l.push(now);
    if (l.length > 64) l.shift();
    if (kind === 'own') for (const x of this.sends) if (x.t === now && x.wanted) x.own = true;
    if (!sent) return;
    this.sends.push({ t: now, wanted: kind === 'wanted' });
    if (this.sends.length > 64) this.sends.shift();
  }

  /** 从这个时刻（往前 NEAR_MS）起发出了几个请求。turned：只数用户翻页、刷新带出来的要找的那些 */
  sent(from: number, turned = false): number { return this.sends.filter((x) => x.t >= from - NEAR_MS && (!turned || (x.wanted && !x.own))).length; }

  /** 现在该安静的、该撤掉的（drop）。held：在等页面自己再发一次要找的请求；modeOf：是不是一直在跑的脚本里的 */
  due(now: number, young: boolean, held = false, modeOf: (key: number) => Mode = () => null): Due[] {
    const out: Due[] = [];
    for (const [key, f] of this.fns) {
      const done = f.rounds.filter((r) => now - r.to >= NEAR_MS);
      for (const r of done) {
        const near = (l: number[], after = NEAR_MS): boolean => l.some((t) => t >= r.from - NEAR_MS && t <= r.to + after);
        if (near(this.own)) f.kept = true;
        r.near ??= near(this.wanted) ? 'wanted' : near(this.others) ? 'other' : 'none';
        if (now - r.to >= LATE_MS) r.alone ??= !near(this.wanted, LATE_MS) && !near(this.others, LATE_MS);
      }
      const mode = modeOf(key);
      f.late = mode === 'quiet';
      if (mode === 'quiet') {
        const seen = done.filter((r) => r.alone !== undefined).slice(-APART_ROUNDS);
        if (seen.length === APART_ROUNDS && seen.every((r) => r.alone)) out.push({ key, why: 'drop' });
        continue;
      }
      if (mode) {
        let idle = 0, apart = 0;
        for (let k = done.length - 1; k >= 0 && done[k].near !== 'wanted'; k--) { if (apart === idle && done[k].near === 'none') apart++; idle++; }
        if (apart >= (young || held ? BESIDE_ROUNDS : APART_ROUNDS)) out.push({ key, why: 'apart' });
        else if (!young && idle >= BESIDE_ROUNDS) out.push({ key, why: 'noisy', ...(f.kept ? { own: true as const } : {}) });
        else if (!young && done.length >= ENOUGH_ROUNDS) out.push({ key, why: 'enough' });
        continue;
      }
      const last = done.slice(-STRAY_ROUNDS), count = (x: Round['near']): number => last.filter((r) => r.near === x).length;
      const stray = !young && !f.stored && last.length === STRAY_ROUNDS && now - last[0].from <= STRAY_MS && last.every((r) => !r.place) && count('wanted') > 0 && count('wanted') * 2 <= STRAY_ROUNDS
        && !last.some((r) => this.sends.some((x) => x.wanted && !x.own && x.t >= r.from - NEAR_MS && x.t <= r.to + NEAR_MS)), others = count('other') > count('none');
      if (f.kept && !f.stored && done.length >= KEPT_ROUNDS && done.slice(-KEPT_ROUNDS).every((r) => r.near !== 'wanted')) f.kept = false;
      if (f.kept || held) { if (stray) out.push({ key, why: 'stray', ...(others ? { others: true as const } : {}) }); continue; }
      // 从最近的一轮往前数，数到有用的、从新地方来的为止
      let idle = 0, same = 0, beside = 0, often = 0, timer = 0;
      for (let k = done.length - 1; k >= 0 && done[k].near !== 'wanted' && !done[k].place; k--) {
        const r = done[k];
        if (same === idle && !r.value) same++;
        if (beside === idle && r.near === 'other') beside++;
        if (timer === idle && r.timer) timer++;
        if (now - r.from <= OFTEN_MS) often++;
        idle++;
      }
      if (same >= SAME_ROUNDS && (!young || timer >= SAME_ROUNDS)) out.push({ key, why: 'same' });
      else if (!young && beside >= BESIDE_ROUNDS) out.push({ key, why: 'beside' });
      else if (!young && often >= OFTEN_ROUNDS) out.push({ key, why: 'often' });
      else if (stray) out.push({ key, why: 'stray', ...(others ? { others: true as const } : {}) });
    }
    return out;
  }

  /** 还有刚停过、没到时候看的（过了 NEAR_MS、LATE_MS 再来） */
  waiting(now: number): boolean {
    return [...this.fns.values()].some((f) => f.rounds.length > 0 && now - f.rounds[f.rounds.length - 1].to < (f.late ? LATE_MS : NEAR_MS));
  }

  /** 一直记，不再看它 */
  keep(key: number): void { const f = this.fns.get(key); if (f) { f.kept = true; f.stored = true; } }
  forget(key: number): void { this.fns.delete(key); }
  clear(): void { this.fns.clear(); this.wanted = []; this.others = []; this.own = []; this.sends = []; }
}
