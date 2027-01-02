/**
 * 断点带的条件判断了几次。2026-12-29 用户：「解决插件卡顿问题，保证用户体验流畅」（music.163.com 记录加密调用时，页面一停几十秒）。
 *
 * Chrome 159 实测：带条件的断点每判断一次，V8 都把条件编译成一段新脚本，给每个调试会话（插件的、DevTools 自己的）各报一次 Debugger.scriptParsed，
 * 判断出来不停的也一样。后台原来当成页面的新脚本，每段取一次源码、交给面板。那个网站的指纹脚本在两个窗口里互相改 Cookie（不装插件也会），每秒写上千次，
 * 写 Cookie 处的条件一次都没成立：「太频繁就撤掉」的几条规则只数真的停下的，撤不掉它。四分钟里取了 32 万次源码，页面最长 71 秒没有答复。
 *
 * 现在给条件写上 DevTools 自己的条件断点用的地址，cdp-client 认出来就不当成页面的脚本，「源代码」的列表里也不会多出来；每个断点的条件长短都不一样，
 * 报上来的 length 说得出是哪一个，判断得太频繁的撤掉，停没停下都算
 */

/** DevTools 给断点条件的脚本用的地址（front_end/core/sdk：COND_BREAKPOINT_SOURCE_URL） */
export const CONDITION_URL = 'debugger://breakpoint';
/** 比这长的不会是断点的条件：页面也可以给自己的脚本起这个名字，照常当脚本 */
const CONDITION_CHARS = 20_000;
/** 这段新脚本是断点的条件（插件的，或用户在 DevTools 里写的）：不是页面的脚本 */
export const isConditionScript = (p: { url?: unknown; length?: unknown } | undefined): boolean => p?.url === CONDITION_URL && !(Number(p.length) > CONDITION_CHARS);

/**
 * 条件末尾写上这个地址：不当成页面的脚本。长度都凑成单数；even：凑成双数，只给 debugger-source.ts 的断点用。
 * 两边都靠长度认自己的：它的从三百多个字符起，每个加几个空格，和 USER_ACTS 那几种撞上过，判断的次数算到了别人头上（2027-01-02）
 */
const TAIL = '\n//# sourceURL=' + CONDITION_URL + '\n';
export const asCondition = (text: string, even = false): string => text + ((text.length + TAIL.length) % 2 === (even ? 0 : 1) ? '' : ' ') + TAIL;

/** 这么久里数一次 */
export const CHECK_WINDOW_MS = 2000;
/**
 * 一个断点没停下的判断比这多，就撤掉。判断一次页面多花约 0.1 毫秒，隔着一段段脚本来的，到这里一共二三十毫秒。
 * 全在一段脚本里的不是：V8 要等那段执行完才把次数报上来，撤的时候它早就判断完了（2026-12-30 实测），那种由 call-recorder.ts 的 watchAnswer 管
 */
export const CHECK_HITS = 200;
/** 所有断点没停下的判断加起来比这多（一个个都不到 CHECK_HITS）：从最多的撤起，撤到剩下的不到一半 */
export const CHECK_BUDGET = 600;

/** 每个断点有一个编号（key），同一个编号的几个断点用同一个条件 */
export class ConditionChecks {
  private texts = new Map<number, { condition: string; text: string }>();
  private keyOf = new Map<number, number>();
  private counts = new Map<number, number>();
  private total = 0;
  private from = 0;

  /** 给这个断点用的条件：末尾补几个空格，长度和别的都不一样，再写上名字 */
  name(key: number, condition: string): string {
    const had = this.texts.get(key);
    let text = had?.condition === condition ? had.text : '';
    if (!text) {
      if (had) this.keyOf.delete(had.text.length);
      let size = asCondition(condition).length;
      while (this.keyOf.has(size)) size += 2;
      text = asCondition(condition + ' '.repeat(size - condition.length - TAIL.length));
      this.texts.set(key, { condition, text });
    }
    this.keyOf.set(text.length, key);
    return text;
  }

  /** 又判断了一次（length：那段脚本的长度）。返回现在该撤掉的断点，和它们没停下的判断有几次；撤掉以后还在路上的几次不再数 */
  hit(length: number, now: number): [key: number, times: number][] {
    const key = this.keyOf.get(length);
    if (key === undefined) return [];
    if (now - this.from > CHECK_WINDOW_MS) { this.from = now; this.total = 0; this.counts.clear(); }
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    this.total++;
    const off: [number, number][] = n > CHECK_HITS ? [[key, n]] : [];
    if (!off.length && this.total > CHECK_BUDGET) {
      let left = this.total;
      for (const x of [...this.counts].sort((a, b) => b[1] - a[1])) { if (left <= CHECK_BUDGET / 2) break; off.push(x); left -= x[1]; }
    }
    for (const [k, times] of off) { this.total -= times; this.counts.delete(k); this.keyOf.delete(this.texts.get(k)!.text.length); }
    return off;
  }

  /** 这一次判断以后停下了：停下的另有规则数，这里不算 */
  stopped(key: number): void {
    const n = this.counts.get(key);
    if (!n) return;
    this.counts.set(key, n - 1);
    this.total--;
  }

  clear(): void {
    this.texts.clear();
    this.keyOf.clear();
    this.counts.clear();
    this.total = 0;
  }
}
