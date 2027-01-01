/**
 * 找到的写入位置：和这次请求对上关系以后，按先后一行行列出来
 */
import { recordedAt, type FieldWriter, type RelatedWriter, type StackOffset } from '../../../core/field-writers.js';
import type { WireField } from '../../../core/semantic-names.js';
import type { NetworkRequestInfo } from '../../debugger/types.js';
import type { Script } from './types.js';
import { isInlineScript, pageLine, scripts } from './script-store.js';
import { ROLE_TEXT, ROLE_TIP, actionLink, provLine } from './detail-lines.js';
import { prefetchRowView } from './restored-view.js';
import { callRec } from './recording-store.js';
import { tagOrigin } from './source-maps.js';
import { spotIn } from './view-spots.js';
import { lineStartsOfScript, wireFieldsOf } from './field-origin.js';
import { recomputeHint } from './requests.js';
import { scriptLabel } from './native-calls.js';
import { type CodeSpot, codeSpot } from './code-links.js';
import { startCallRecording } from './call-recording.js';
import { type FoundWriter, headerValueSourceLines, writerSpot } from './field-custom.js';

/** 看过的一个脚本：看的是哪一份代码（restored：还原后的），调用栈、断点、记录到的加密调用各在它的哪里，里面写这个字段的地方 */
export interface Prep { sc: Script; scriptId: string; restored: boolean; code: string; stack: StackOffset[]; paused: number[]; rec: number[]; writers: FieldWriter[]; offStack: boolean }
/**
 * 按调用栈分类时给每个脚本的名字（写在「在 某某 第几行调用」里）。2026-12-15：一个页面的几段内联脚本名字相同，带上起点分开，显示时换回名字和页面上的行号（见 callAtText）
 */
export const relLabel = (p: Prep): string => scriptLabel(p.sc) + (isInlineScript(p.sc) ? '@' + (p.sc.startLine ?? 0) + ':' + (p.sc.startColumn ?? 0) : '') + (p.restored ? ' 还原后' : ' ');
/** 「在 某某 第几行」：内联脚本的行号按页面；还原后的按那一行第一个字认位置 */
const callAtText = (prepared: Prep[], label: string, line: number | undefined): { text: string; spot?: CodeSpot } => {
  const p = prepared.find((x) => relLabel(x) === label);
  if (!p) return { text: label + '第 ' + line + ' 行' };
  if (!p.restored || !line) return { text: scriptLabel(p.sc) + (p.restored ? ' 还原后第 ' + line : ' 第 ' + pageLine(p.sc, line ?? 0)) + ' 行' };
  let at = 0;
  for (let n = 1; n < line; n++) at = p.code.indexOf('\n', at) + 1;
  while (p.code[at] === ' ') at++;
  const spot = codeSpot(p.sc, p.code, at, true);
  return { text: spot.text, spot };
};

/** 各脚本里的写入位置合在一起，按和这次请求的关系排好 */
export function foundWriters(prepared: Prep[], related: RelatedWriter[][]): FoundWriter[] {
  const found: FoundWriter[] = [];
  prepared.forEach((p, i) => {
    for (const w of related[i]) {
      // 断点停在过这个函数里（所在函数里最内层的那一个）：这次页面加载里、发这次请求之前，它执行过
      const pausedIn = !!w.fn && p.paused.some((o) => o >= w.fn!.start && o <= w.fn!.end);
      // 算出这个值的那次加密调用经过这一处写入（line），或发生在它所在的函数执行期间（fn）
      const rec = recordedAt(w, p.writers, p.rec);
      found.push({ sc: p.sc, scriptId: p.scriptId, w, restored: p.restored, code: p.code, offStack: p.offStack, ...(pausedIn ? { pausedIn } : {}), ...(rec ? { rec } : {}) });
    }
  });
  // 每个脚本各自排出了一个「最后一次写入」：跨脚本只留离发请求最近（帧号最小）的那个，其余的就是在调用栈上
  const lasts = found.filter((x) => x.w.role === 'last').sort((a, b) => (a.w.frame ?? 99) - (b.w.frame ?? 99));
  for (const x of lasts.slice(1)) x.w = { ...x.w, role: 'on-stack' };
  const order: Record<RelatedWriter['role'], number> = { last: 0, 'on-stack': 1, branch: 2, vm: 2.5, 'called-before': 3, used: 4, callback: 5, 'after-call': 6, elsewhere: 7 };
  const recRank = (x: { rec?: 'line' | 'fn' }): number => (x.rec === 'line' ? 0 : x.rec === 'fn' ? 1 : 2);
  found.sort((a, b) => recRank(a) - recRank(b) || order[a.w.role] - order[b.w.role] || Number(!!b.pausedIn) - Number(!!a.pausedIn) || Number(!!b.w.certain) - Number(!!a.w.certain)
    || Number(a.offStack) - Number(b.offStack) || (a.w.through?.length ?? 0) - (b.w.through?.length ?? 0) || (a.w.frame ?? 99) - (b.w.frame ?? 99));
  return found;
}

/** 列出写入位置。draft：还原视图还没好，先按原文列的（好了再核对一遍），不叫用户接着做什么 */
export function writerRows(r: NetworkRequestInfo, f: WireField, found: FoundWriter[], prepared: Prep[], draft = false): HTMLElement[] {
  const lines: HTMLElement[] = [];
  // 2026-12-26（mashangpa 第 10 题的 t）：jQuery 发每个请求之前都执行登记的回调，这一处每次都往地址后面拼一个 ?名字=；地址里只有一个、别处也没有拼它的：就是这里拼的。
  // 页面里有几份 jQuery 的，登记到哪一份上看不出来，不算
  const inUrl = f.where === 'query' ? wireFieldsOf(r).filter((g) => g.where === 'query' && g.field === f.field).length : 0;
  const onlyHook = (x: FoundWriter): boolean => !!x.w.hook && !!x.w.certain && x.w.kind === 'query-string' && inUrl === 1
    && !found.some((y) => y !== x && y.w.role !== 'elsewhere' && y.w.role !== 'after-call') && scripts.filter((sc) => /\bajaxPrefilter["']?\s*:/.test(sc.source)).length === 1;
  // 2026-12-26 用户（网易云的 params）：真正的写入在调用栈上的分支里，下面混着几十行别的脚本里同名的写入。
  // 对象的字段名和这次请求的一组字段完全一样的（{ params: …, encSecKey: … }，请求体正好是这两个）标出来：是很强的线索，但证明不了这次走了这个分支，不标成确认的
  const sent = f.path === f.field ? [...new Set(wireFieldsOf(r).filter((g) => g.where === f.where).map((g) => g.path))] : [];
  const sameKeys = (x: FoundWriter): boolean => (f.where === 'body' || f.where === 'form' || f.where === 'query') && sent.length > 1 && !!x.w.siblings
    && new Set(x.w.siblings).size === sent.length && sent.every((k) => x.w.siblings!.includes(k));
  const sure = (x: FoundWriter): boolean => x.w.role === 'last' || x.rec === 'line' || onlyHook(x);
  // 有确认的一行，或调用栈上有字段名完全一样的：不在调用栈上的收起来（网易云的会员收银台脚本里也有 7 处写 { params, encSecKey }，字段名一样的也不留在外面）
  const stray = (x: FoundWriter): boolean => !sure(x) && !x.rec && !x.pausedIn && (x.w.role === 'callback' || x.w.role === 'elsewhere' || x.w.role === 'after-call');
  const strays = found.filter(stray).length, fold = strays >= 4 && found.some((x) => sure(x) || (sameKeys(x) && !stray(x))) ? document.createElement('details') : null;
  if (fold) {
    fold.className = 'req-writers-more';
    const s = document.createElement('summary');
    s.textContent = '另外 ' + strays + ' 处也写了「' + f.field + '」，没有确认是这次请求用的';
    s.title = '它们不在这次请求的调用栈上，只是写了同名的字段。点一下展开';
    fold.append(s);
  }
  // 记录到的那次加密调用同时经过两处写入的（网易云的 encSecKey：asrsea 里 h.encSecKey = c(…)，返回以后 bc0a 再写 encSecKey: r.encSecKey）：
  // 发请求时还在调用栈上的函数在外层，写进请求的是它；已经返回的在里层，只是算出来先存着
  const live = (x: FoundWriter): boolean => x.w.role === 'last' || x.w.role === 'on-stack' || x.w.role === 'branch';
  const outer = found.find((x) => x.rec === 'line' && live(x));
  let toConfirm = !draft && !callRec.active && !found.some(sure);
  for (const x of found.slice(0, 40)) {
    const into = (...els: HTMLElement[]): void => { if (fold && stray(x)) fold.append(...els); else lines.push(...els); };
    const row = document.createElement('div');
    row.className = 'req-writer role-' + x.w.role;
    const tag = document.createElement('span');
    tag.className = 'req-tag' + (x.w.role === 'elsewhere' || x.w.role === 'after-call' ? ' lib' : '');
    // 发请求前调用过：是谁调用的（帧、函数；隔了几层时中间经过谁；在别的脚本里时写出脚本和行）、调用时用的名字（导出名、别名）；
    // 有一层没对到声明、或那次调用不一定走过的标「静态推断」。用到：是谁用到了哪个对象（都是静态推断）
    const calledAt = x.w.role === 'called-before' && x.w.callScript ? callAtText(prepared, x.w.callScript, x.w.callLine) : null;
    const calledBy = x.w.role === 'called-before'
      ? (x.w.certain ? '' : '（静态推断）') + '（帧 #' + x.w.frame + ' ' + (x.w.via || '(匿名函数)')
        + (x.w.through?.length ? '，经 ' + x.w.through.join(' → ') + ' 调到这里' : '')
        + (calledAt ? '，在 ' + calledAt.text : '') + (x.w.calledAs ? '，调用时用的名字是 ' + x.w.calledAs : '')
        + (x.w.callbackOf ? '，是它传给 ' + x.w.callbackOf + ' 的回调' : '') + (x.w.hook ? '，它发请求前会执行 ' + x.w.hook + ' 登记的回调' : '') + '）'
      : x.w.role === 'used' ? '（静态推断）（帧 #' + x.w.frame + ' ' + (x.w.via || '(匿名函数)') + ' 用到了 ' + x.w.object + '）' : null;
    // 调用栈上没有它的解释器：值是这个脚本里的函数算好了给出来的
    tag.textContent = (x.w.role === 'vm' && x.w.frame === null ? '写在字节码里（这个值是这个脚本里的函数给的）' : ROLE_TEXT[x.w.role]) + (calledBy !== null ? calledBy : x.w.role === 'callback' ? '（传给 ' + (x.w.via || '别的函数') + '，发请求前执行完已返回）'
      : x.w.frame !== null && x.w.role !== 'last' && x.w.role !== 'elsewhere' ? '（帧 #' + x.w.frame + (x.w.via ? ' ' + x.w.via : '') + '）' : x.w.role === 'last' ? '（帧 #' + x.w.frame + '）' : '');
    if (ROLE_TIP[x.w.role]) tag.title = ROLE_TIP[x.w.role]!;
    // 2026-12-18 用户（match/1 的 m）：分清拼接的位置和写进请求的位置（发请求前就执行完的、调用栈上的都写；只是同名的写入不写）
    // 值是别的脚本的函数给的（vm、没有帧）：那里只是把它放进返回的对象，不是写进请求
    const given = x.w.role === 'vm' && x.w.frame === null;
    if (x.w.value && x.w.role !== 'elsewhere' && x.w.role !== 'after-call' && !(given && x.w.value !== 'join')) tag.textContent += x.w.value === 'join' ? ' · 拼接位置' : ' · 写入请求位置';
    if (x.w.undecoded) tag.textContent += ' · 拼接用的函数名还没解码，按写法认的';
    if (!sure(x) && sameKeys(x)) tag.textContent += ' · 字段名和这次请求的完全一样（' + sent.slice(0, 6).join('、') + (sent.length > 6 ? '……' : '') + '）';
    if (x.rec === 'line' && outer && !live(x)) {
      tag.classList.remove('lib');
      tag.textContent = '算出来先存在这里（算出它的那次加密调用经过' + (x.w.valueAt?.name ? '给 ' + x.w.valueAt.name + ' 赋值的那一行' : '这一行') + '），再由 ' + (outer.w.fn?.name || '(匿名函数)') + ' 写进请求';
      tag.title = '这一行所在的函数发请求之前就返回了；记录到的那次加密调用的调用栈上，外层是 ' + (outer.w.fn?.name || '(匿名函数)') + '，它发请求时还在调用栈上，把这个值写进了请求（绿色的那一行）';
    } else if (x.rec === 'line' && x.w.role !== 'last' && x.w.role !== 'on-stack') {
      // 记录到的那次加密调用（返回值就是这个值）的调用栈经过这一行：这次的值就是这里写进去的，不再说「未确认」
      row.className = 'req-writer role-last';
      tag.classList.remove('lib');
      tag.textContent = '这次的值写在这里（算出它的那次加密调用经过' + (x.w.valueAt?.name ? '给 ' + x.w.valueAt.name + ' 赋值的那一行' : '这一行') + '）';
      tag.title = (x.w.role === 'branch' ? '这一行在 if 之类的分支里。发请求那一刻，调用栈上的 ' + (x.w.fn?.name || '(匿名函数)') + '（帧 #' + x.w.frame + '）已经执行到分支后面，只看调用栈定不了这次走没走这个分支；'
        : '发请求那一刻的调用栈上没有这一行（请求拦截器之类，发请求之前就执行完返回了）；') + '上面记录到的那次加密调用返回的正是这个值，它的调用栈经过' + (x.w.valueAt?.name ? '给 ' + x.w.valueAt.name + ' 赋值的那一行，这里再把 ' + x.w.valueAt.name + ' 写进请求' : '这一行');
    } else if (onlyHook(x)) {
      row.className = 'req-writer role-last';
      tag.textContent = '这次的值写在这里（' + x.w.hook + ' 登记的回调，jQuery 发每个请求之前都会执行）';
      tag.title = '发请求那一刻的调用栈上没有这一行：回调执行完就返回了。调用栈上的 ' + x.w.via + '（帧 #' + x.w.frame + '）在发出之前把登记的回调都执行一遍，这一处不在任何分支里，每次都往地址后面拼上 ' + f.field + '=；这个地址里只有一个 ' + f.field + '，代码里别处也没找到拼它的';
    } else if (x.rec === 'line' || x.rec === 'fn') {
      tag.classList.remove('lib');
      tag.textContent += x.rec === 'line' ? ' · 算出这个值的那次加密调用经过这一行' : ' · 算出这个值的那次加密调用发生在这个函数里';
    }
    if (x.pausedIn) {
      // 这次页面加载里、发这次请求之前断点停在过这个函数里：它确实执行过（是不是写给这次请求，看断点时的值）
      tag.classList.remove('lib');
      tag.textContent += ' · 发请求前断点停过这个函数';
    }
    const loc = document.createElement('span');
    loc.className = 'req-loc';
    // 原文压缩成一行时只写行号定不了位：把列也写出来
    const rawCol = x.restored ? 0 : x.w.start - (lineStartsOfScript(x.sc)[x.w.line - 1] ?? 0);
    const spot = writerSpot(x, x.w.start, '写入位置');
    loc.textContent = (x.restored ? spot.text : scriptLabel(x.sc) + ' 第 ' + pageLine(x.sc, x.w.line) + ' 行') + (rawCol >= 200 ? '第 ' + (rawCol + 1) + ' 列' : '') + (x.w.fn ? ' · ' + (x.w.fn.name || '(匿名函数)') : ' · 顶层')
      // 2026-12-07 用户（请求页四站实测）：字段名先放进变量再写的（var R = "X-Sign"; r.headers[R] = …），写明这个变量是什么
      + (x.w.keyVar ? ' · 字段名写的是变量 ' + x.w.keyVar.name + '（声明时是 ' + JSON.stringify(x.w.keyVar.value) + '）' : '');
    const code = document.createElement('code');
    code.className = 'req-writer-code';
    code.textContent = x.w.text;
    calledAt?.spot?.follow(tag);
    row.append(tag, loc, code);
    row.title = x.sc.vmOf ? '在右栏的「字节码还原」里定位这一行' : '在还原后代码里定位这一行';
    if (!draft && !x.sc.vmOf) prefetchRowView(x.sc, false);
    row.addEventListener('click', spot.jump);
    spot.follow(loc);
    if (x.sc.vmOf) { /* 翻出来的代码没有 source map */ } else if (!x.restored) tagOrigin(row, x.sc, x.w.start); else { const s = spotIn(x.sc, x.sc.recovered ?? '', x.w.start); if (s) tagOrigin(row, x.sc, s.input); }
    into(row, ...headerValueSourceLines(x));
    // 在调用栈上、但这次走没走定不了的：给一个确认的入口（记录到算出这个值的那次加密调用经过这里，就能定）
    if (toConfirm && x.w.role === 'branch') {
      toConfirm = false;
      lines.push(actionLink('要确认这次的值是不是写在这里：点这里开始记录加密调用', '这一行在 if 之类的分支里，发请求那一刻已经执行到分支后面，只看调用栈定不了这次走没走。记录加密调用以后，算出这个值的那次调用经过哪一行就看得出来（只读，不改页面）。开始以后' + recomputeHint(r, f), () => { void startCallRecording(); }));
    }
  }
  if (found.length > 40) (fold ?? { append: (e: HTMLElement) => lines.push(e) }).append(provLine('info', '……共 ' + found.length + ' 处，只列前 40 处'));
  if (fold) lines.push(fold as unknown as HTMLElement);
  return lines;
}
