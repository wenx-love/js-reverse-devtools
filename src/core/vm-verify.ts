/**
 * 2027-01-01 JSVMP 升级第 4 步的核对（docs/OB-Recover-JSVMP升级-开发流程.md）：翻出来的代码和原来的解释器各执行一遍，看做的事是不是一样。
 * 只有这里比过、没有不同的函数才能标「核对过」。插件里不能用 eval，两份脚本都在自己的机器（vm-machine.ts）里执行。
 *
 * 网页是编出来的：document、没见过的全局变量、传进来的对象都由这里给值。给什么只看「种子、这个东西的路径、前面对外做过几件事」，两边问同一个东西得到的一样；
 * 多读几次不影响（解释器读全局变量之前常先看一眼有没有），挪到别的事情前面、后面去读，得到的就不同，比得出来。
 *
 * 比什么：对外做的事（调用网页的函数、写网页的东西）一件件连参数的内容按先后比；返回值、抛出的错误、传进去的和交出去的对象后来的样子也比。
 * 交出去的函数（存进全局变量、当参数、返回的）之后用同样的参数两边各调用几次：先传「什么都能问」的假对象，看它怎么用参数，再照着造字符串、数组、数传进去。
 *
 * 机器不会的写法、跑得太久的：两边都退回那一步之前，当没有比过，不算数也不算错。
 */
import * as t from '@babel/types';
import { parseCode } from './parser.js';
import { Unit, Unsupported, type Code, type Scope } from './vm-code.js';
import { plant as plantValues } from './vm-given.js';
import { calc, Fail, type Frame, H, isPrim, Machine, type Prim, PURE_CALLS, PUSHED, Ref, Res, State, type V } from './vm-machine.js';

export interface VerifyResult {
  /** 翻出来的代码里函数的开头位置 → 执行过几次，每次两边做的事都一样 */
  ran: Map<number, number>;
  /** 同上 → 里面的岔路口（if 的两边、循环、? :、catch……）走到过几个、一共几个 */
  cover: Map<number, { hit: number; all: number }>;
  /** 第一处不同。fn：在翻出来的哪个函数里；call：那时从外面调用的是哪个函数、传了什么（照写能重来；《》里是编出来的网页的东西），空的是脚本从头执行的时候 */
  diff: { fn: number | null; why: string; call: string } | null;
  rounds: number;
  /** 有的地方没法核对：为什么；没有的为空 */
  stuck: string;
}
/**
 * 里面的函数（没有交给网页的）两边怎么对上：原来那边在源码哪里造的、带着哪些固定的值（第几份字节码、从第几格开始），
 * 翻出来的是哪个函数（开头位置）。对得上的就直接调用来比，不用等外面走到它。
 * 值放在两种地方：造它的那一层的变量（写第几格），函数自己身上的属性（写属性名，小红书的 f.IIΙ 是起点）
 */
export interface Origin { at: number; slots: [number | string, Prim][]; fn: number }
/** 函数带着的、已经知道的值 */
export function slotsOf(m: Machine, st: State, h: H): [number | string, Prim][] {
  const env = h.env ? (m.h(st, h.env).list ?? []).flatMap((v, i): [number, Prim][] => (v !== undefined && isPrim(v) ? [[i, v]] : [])) : [];
  return [...env, ...[...(h.props ?? [])].flatMap(([k, v]): [string, Prim][] => (v !== undefined && isPrim(v) ? [[k, v]] : []))];
}

export interface VerifyOptions {
  ms?: number;
  seed?: number;
  /**
   * 从网页读到的数据（字节码）。键是 vm-given.ts 的写法（带着源码里读它的位置）时，翻出来的那份里也用它的占位名字；
   * 只是变量名的：at 是原来的脚本里读它们的地方，按那里看得见的那个变量算
   */
  values?: Record<string, unknown>;
  at?: number;
  /** 翻出来的函数的开头位置：先核对它们，都走遍了就停 */
  focus?: Iterable<number>;
  inner?: readonly Origin[];
  /** 翻的时候碰到过：解释器调用普通函数时把自己的作用域当 this 传，翻出来写成 f(x)。原来那边这样传的 this 当成没有 */
  scopeThis?: boolean;
  /** 翻的时候碰到过：解释器用 0 表示没有对象，程序对数字 0 调用方法时它去调用那个名字（"toString".apply），一定抛错。这一步不比 */
  zeroThis?: boolean;
  /** 核对到第几个函数了（一共几个由 focus 定） */
  onStep?: (ran: number) => void;
  /** 查问题用。rounds：最多几轮；log：原来的脚本对外做过的事，一件一行，最后一轮的（有不同的到不同的那一件为止） */
  rounds?: number;
  log?: string[];
}

/** 浏览器自带的全局变量 */
export const isBrowserName = (name: string): boolean => BROWSER.has(name) || INTERFACE.test(name) || ABSENT.has(name) || Object.hasOwn(KNOWN, name) || (name in globalThis && !name.startsWith('__'));

/** 翻不出来的函数写成抛这个错：碰到了不算不同 */
export const CANNOT = '这个函数翻不出来：';

type Got = V | typeof PUSHED;
const NO = Symbol('no'), GONE = Symbol('gone');
/** 脚本里抛出了 v */
class Thrown { constructor(readonly v: V) {} }
/** 全局变量是用 get 定义的 */
class Getter { constructor(readonly f: V) {} }
/** 两边不一样 */
class Differ { constructor(readonly fn: number | null, readonly why: string) {} }
/** 内置函数求值时会执行程序的 toString、valueOf：里面步数用完、网页的函数抛错、两边做的事不同，都要照原样往外传，不是内置函数自己抛的错 */
const signal = (e: unknown): boolean => e instanceof Thrown || e instanceof Differ || e instanceof Fail;

const hash = (s: string): number => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
};
/** 掷骰子：同一个种子每次一样 */
class Dice {
  private s: number;
  constructor(seed: string) { this.s = hash(seed) || 1; }
  next(): number { let x = (this.s = (this.s + 0x6d2b79f5) | 0); x = Math.imul(x ^ (x >>> 15), x | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }
  int(n: number): number { return Math.floor(this.next() * n); }
  chance(p: number): boolean { return this.next() < p; }
  pick<T>(l: readonly T[]): T { return l[this.int(l.length)]; }
}

// ── 网页里的东西：按名字猜是什么。猜错不要紧，两边得到的一样，只是走到的代码少一些 ──
const KNOWN: Record<string, Prim> = {
  'navigator.userAgent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36', 'navigator.platform': 'Win32', 'navigator.language': 'zh-CN', 'navigator.vendor': 'Google Inc.',
  'navigator.webdriver': false, 'navigator.hardwareConcurrency': 8, 'navigator.deviceMemory': 8, 'navigator.maxTouchPoints': 0, 'navigator.cookieEnabled': true, 'navigator.appName': 'Netscape',
  'location.href': 'https://www.example.com/list/2?a=1&b=x%20y#top', 'location.protocol': 'https:', 'location.host': 'www.example.com', 'location.hostname': 'www.example.com', 'location.origin': 'https://www.example.com', 'location.pathname': '/list/2',
  'location.search': '?a=1&b=x%20y', 'location.hash': '#top', 'location.port': '', 'document.cookie': 'sid=8f3a; uid=1024', 'document.referrer': 'https://www.example.com/', 'document.readyState': 'complete', 'document.hidden': false, 'document.title': '列表',
  'screen.width': 1920, 'screen.height': 1080, 'screen.availWidth': 1920, 'screen.availHeight': 1040, 'screen.colorDepth': 24, innerWidth: 1280, innerHeight: 720, outerWidth: 1296, outerHeight: 808, devicePixelRatio: 1,
};
/** 网页里没有的 */
const ABSENT = new Set(['module', 'exports', 'require', 'define', 'process', 'Buffer', '__dirname', '__filename', 'Deno', 'Bun', 'WScript', 'ActiveXObject', 'importScripts', 'phantom', '_phantom', 'callPhantom', '__nightmare', 'Cypress', 'opera', 'domAutomation', 'chrome']);
/** 浏览器自带的全局变量：一定有 */
const BROWSER = new Set(('document navigator location screen history localStorage sessionStorage performance crypto external indexedDB caches visualViewport customElements speechSynthesis styleMedia trustedTypes ' +
  'setTimeout setInterval setImmediate clearTimeout clearInterval requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback queueMicrotask structuredClone createImageBitmap reportError fetch alert confirm prompt print open close stop focus blur ' +
  'moveTo moveBy resizeTo resizeBy scroll scrollTo scrollBy find getComputedStyle getSelection matchMedia postMessage addEventListener removeEventListener dispatchEvent btoa atob innerWidth innerHeight outerWidth outerHeight devicePixelRatio screenX screenY screenLeft screenTop ' +
  'scrollX scrollY pageXOffset pageYOffset name status closed length opener frameElement origin isSecureContext Intl WebAssembly').split(' '));
/** 构造函数、接口：HTMLElement、XMLHttpRequest、MutationObserver…… */
const INTERFACE = /^(?:(?:HTML|SVG|Web|RTC|IDB|CSS|DOM|Audio|Media|Canvas|Mouse|Touch|Key|Pointer|Storage|Text|URL|XML|Form|File|Node|Mutation|Performance|Intersection|Resize|Abort|Custom|Error|Message|Readable|Writable|Offline|Speech|Service|Shared|Broadcast|Animation|Font|Image|Path2D|Crypto|Subtle|Worker|Event|Element|Document|Window|Navigator|Screen|History|Location|Plugin|Mime|Blob|Headers|Request|Response|Option|Attr|Comment|Range|Selection|Notification|Permissions|Battery|Gamepad|GPU|Worklet|webkit|Xpath|XPath|XSLT)\w*)$/;
/** 不能调用的 */
const PLAIN = new Set(['document', 'navigator', 'location', 'screen', 'history', 'localStorage', 'sessionStorage', 'performance', 'crypto', 'external', 'indexedDB', 'caches', 'body', 'head', 'documentElement', 'style', 'dataset', 'attributes', 'childNodes', 'children', 'classList', 'plugins', 'mimeTypes', 'languages', 'timing', 'connection', 'userAgentData']);
const TEXTS = /^(?:userAgent|appVersion|appName|platform|language|lang|vendor|product\w*|href|host|hostname|protocol|port|pathname|search|hash|origin|referrer|cookie|title|url|URL|src|type|id|name|tagName|nodeName|className|inner(?:HTML|Text)|outerHTML|textContent|value|data|text|response\w*|message|stack|method|charset|characterSet|domain|key|code|token|sign|signature|secret|body|path|query|version|content|visibilityState|compatMode|description|filename)$/;
const NUMBERS = /^(?:length|size|count|width|height|(?:avail|inner|outer|offset|client|scroll|natural|screen|page)(?:Width|Height|Top|Left|X|Y)|colorDepth|pixelDepth|devicePixelRatio|hardwareConcurrency|deviceMemory|maxTouchPoints|status|readyState|nodeType|time[sS]tamp|time|index|total|top|left|right|bottom|x|y|duration|byteLength|\d+)$/;
const FLAGS = /^(?:(?:is|has|can)[A-Z]\w*|webdriver|hidden|enabled|disabled|checked|onLine|cookieEnabled|ok|async|defer|complete|active)$/;
const GIVES: [RegExp, 'number' | 'text' | 'nothing' | 'list' | 'flag'][] = [
  [/^(?:indexOf|lastIndexOf|search|charCodeAt|codePointAt|getTime|now|getTimezoneOffset|push|unshift|set(?:Timeout|Interval|Immediate)|requestAnimationFrame|random|getUint\w+|getInt\d+|get(?:Full)?Year|get(?:Month|Date|Day|Hours|Minutes|Seconds|Milliseconds))$/, 'number'],
  [/^(?:to(?:String|JSON|LowerCase|UpperCase|Fixed|DataURL|GMTString|UTCString|ISOString|LocaleString)|charAt|substr|substring|slice|trim|replace|replaceAll|join|concat|get(?:Item|Attribute|ResponseHeader|AllResponseHeaders|PropertyValue)|encode\w*|decode\w*|stringify|padStart|padEnd|repeat)$/, 'text'],
  [/^(?:(?:add|remove|attach|detach)(?:EventListener|Event)|(?:set|remove)(?:Item|Attribute|Property)|setRequestHeader|send|abort|clear\w*|forEach|log|warn|error|info|debug|alert|preventDefault|stop\w*Propagation|open|close|postMessage|replaceState|pushState|(?:stroke|fill|begin|move|line)[A-Z]\w*|append|observe|disconnect)$/, 'nothing'],
  [/^(?:split|keys|entries|values|getElementsBy\w+|querySelectorAll|match|filter|map|sort|reverse|splice|getEntries\w*|getAll|toArray)$/, 'list'],
  [/^(?:test|includes|startsWith|endsWith|has\w*|is[A-Z]\w*|some|every|contains|equals|sendBeacon|dispatchEvent|javaEnabled|valueOf)$/, 'flag'],
];
const givesOf = (name: string): string | null => GIVES.find(([re]) => re.test(name))?.[1] ?? null;
const ON_TEXT = new Set(['charCodeAt', 'charAt', 'codePointAt', 'substring', 'substr', 'split', 'replace', 'replaceAll', 'match', 'search', 'trim', 'toLowerCase', 'toUpperCase', 'padStart', 'padEnd', 'startsWith', 'endsWith', 'repeat', 'localeCompare', 'normalize']);
const ON_LIST = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'join', 'map', 'forEach', 'filter', 'reduce', 'some', 'every', 'find', 'findIndex', 'fill', 'subarray', 'flat']);
const ON_BOTH = new Set(['length', 'slice', 'indexOf', 'lastIndexOf', 'concat', 'includes', 'at']);

/** 一个参数（它的一个属性）在脚本里是怎么用的：之后照着造 */
class Use {
  text = 0; list = 0; both = 0; fn = 0; num = 0; prim = 0;
  /** 键是一个个走过来的（for in、Object.keys），不是写死的 */
  each = 0;
  readonly keys = new Map<string, Use>();
  item: Use | null = null;
  /** 和哪些写死的值比过 */
  readonly same = new Set<Prim>();
  key(k: string): Use { let u = this.keys.get(k); if (!u) this.keys.set(k, u = new Use()); return u; }
}
/** 网页里的一个东西。by：哪个构造函数 new 出来的 */
interface Thing { path: string; name: string; of: string; call: boolean; use: Use | null; by: number; keys?: Set<string> }

/** 传进去的参数：只写样子，两边各造各的 */
type Arg = Prim | { list: Arg[]; kind?: string } | { obj: [string, Arg][] } | { page: string; use: Use | null; call: boolean; keys?: string[] };

/** 一边跑到现在记着的东西；退回去时一起退 */
class Memo {
  /** 脚本写过的全局变量 */
  globals = new Map<string, V | typeof GONE | Getter>();
  /** 改过 Array.prototype 这些：数组上读不到的要再去那里找 */
  patched = false;
  rolls = 0; ticks = 0; made = 0;
  /** 脚本自己造的、露过面的，是第几个露面的 */
  order = new Map<number, number>();
  fns: { f: Ref; home: Ref | null }[] = [];
  objs: Ref[] = [];
  /** 交出去的对象上次的样子；of：写的时候看过哪些对象，它们都没动过，样子就没变 */
  last = new Map<number, { text: string; of: number[] }>();
  /** 造过的、要对上的函数，按先后（见 Origin） */
  born: Ref[] = [];
  copy(): Memo { const m = new Memo(); Object.assign(m, this); m.globals = new Map(this.globals); m.order = new Map(this.order); m.fns = this.fns.slice(); m.objs = this.objs.slice(); m.last = new Map(this.last); m.born = this.born.slice(); return m; }
}
/** 一步之前的样子：只记这一步改过的对象原来是什么 */
interface Kept { undo: Map<number, H | undefined>; memo: Memo; log: number }
/** 整份抄下来的样子，能回去很多次 */
interface Shot { heap: Map<number, H>; memo: Memo; log: number }
/** 对象表。退回去只动改过的那几个：几万个对象的表，不能每一步都抄一份 */
class Table extends Map<number, H> {
  undo: Map<number, H | undefined> | null = null;
  private note(id: number): void { if (this.undo && !this.undo.has(id)) this.undo.set(id, super.get(id)); }
  override set(id: number, h: H): this { this.note(id); return super.set(id, h); }
  override delete(id: number): boolean { this.note(id); return super.delete(id); }
}

/** 去掉排版：空白、引号、多余的分号。排版不同、代码一样的，出来一样 */
const tight = (s: string): string => s.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\s+|;(?=\s*\})/g, (m, at: number) => (m[0] === '"' || m[0] === "'" ? '"' + m.slice(1, -1) + '"' : /^\s/.test(m) && /[\w$]/.test(s[at - 1] ?? '') && /[\w$]/.test(s[at + m.length] ?? '') ? ' ' : ''));
/** 机器编不了的函数（async、生成器、类的继承）：两边都当成网页的函数，只比调用它的时候传了什么 */
class SafeUnit extends Unit {
  /** 整份去掉排版以后的文字；twin：另一份的 */
  private whole: string | null = null;
  twin: SafeUnit | null = null;
  constructor(ast: t.File, private readonly source: string) { super(ast); }
  all(): string { return this.whole ??= tight(this.source); }
  /** 函数自己的源码（f.toString()）：有的脚本拿它看自己有没有被重新排版过。两份里都有的才给，翻出来的和解释器包的那层本来就不同 */
  textOf(fn: t.Node): string | null {
    if (typeof fn.start !== 'number' || typeof fn.end !== 'number') return null;
    const s = tight(this.source.slice(fn.start, fn.end));
    return this.twin && this.twin.all().includes(s) ? s : null;
  }
  /** 脚本里有没有 typeof name：先问过有没有 */
  private asked: Set<string> | null = null;
  asks(name: string): boolean {
    if (!this.asked) { const s = this.asked = new Set<string>(), go = (n: any): void => { if (!n || typeof n.type !== 'string') return; if (t.isUnaryExpression(n, { operator: 'typeof' }) && t.isIdentifier(n.argument)) s.add(n.argument.name); for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); } }; go(this.ast.program); }
    return this.asked.has(name);
  }
  readonly closed = new Map<Code, string>();
  private readonly blank = new Map<t.Node, Code>();
  override codeOf(fn: t.Function): Code {
    const had = this.blank.get(fn);
    if (had) return had;
    try { return this.exact(super.codeOf(fn)); } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
      const c = super.codeOf(this.empty(fn));
      this.blank.set(fn, c);
      this.closed.set(c, e.message);
      return c;
    }
  }
  override snippet(node: t.Expression | t.Statement, scope: Scope): Code { return this.exact(super.snippet(node, scope)); }
  /** x++ 里的 x 是数组、对象：机器直接当成 NaN，这里照 JS 的规则先变成数（x = [5]; x++ 以后是 6） */
  private exact(c: Code): Code { for (const i of c.ins) if (i.o === 'num') { i.o = 'un'; i.a = NUM; } return c; }
  private empty(fn: t.Function): t.Function { const f = t.functionExpression(null, fn.params.map((_p, i) => t.identifier('p' + i)), t.blockStatement([])); this.adopt(f, this.parentOf(fn) ?? this.ast.program); return f; }
}

/** 函数上本来就有的，不算记号 */
const USUAL = new Set(['prototype', 'name', 'length', 'toString', 'constructor', 'call', 'apply', 'bind']);
const NUM = '变成数', MARK = '__at$', GIVEN = '__given$';
const isSymbol = (v: V): boolean => typeof v === 'string' && v.charCodeAt(0) === 64 && v.charCodeAt(1) === 64;
/** 抹掉编号，给人看 */
const plain = (s: string): string => s.replace(/#\d+(?=[[{(])/g, '').replace(/ƒ\d+/g, 'function').replace(/@\d+/g, '');
const cut = (s: string, at: number): string => (s.length <= 90 ? s : (at > 50 ? '…' : '') + s.slice(Math.max(0, at - 50), at + 40) + (at + 40 < s.length ? '…' : ''));
function unlike(a: string, b: string): string {
  const x = plain(a), y = plain(b);
  let i = 0;
  while (i < x.length && x[i] === y[i]) i++;
  return x === y ? '交出去的不是同一个东西：' + cut(x, 0) : '原来是 ' + cut(x, i) + '，翻出来的是 ' + cut(y, i);
}

/** 一边：一台机器，加上编出来的网页 */
class Side extends Machine {
  st = new State();
  sideMemo = new Memo();
  readonly log: string[] = [];
  /** 要对上的另一边的记录 */
  expect: string[] | null = null;
  readonly entered = new Map<t.Node, number>();
  readonly hits = new Set<number>();
  /** 出错时不能扫掉的 */
  pinned: V[] = [];
  /** 网页的函数多容易抛错（0～1） */
  rough = 0;
  /** 现在从外面调用的是哪个函数 */
  calling: t.Node | null = null;
  given: Record<string, unknown> = {};
  held: ReadonlyMap<string, unknown> | null = null;
  /** 在这些地方造的函数记下来 */
  watch: ReadonlySet<number> | null = null;
  /** 见 VerifyOptions.scopeThis、zeroThis */
  scopeThis = false;
  zeroThis = false;
  /** 脚本往自己的函数上放过的属性名（见 badges） */
  readonly put = new Set<string>();
  /** 执行中比较过的字符串：写在字节码里的也在内，之后拿来当参数 */
  readonly met = new Set<string>();
  /** 问过网页的哪些全局变量；fair：另一边问过的 */
  readonly asked = new Set<string>();
  fair: Set<string> | null = null;
  private readonly things = new Map<number, Thing>();
  private readonly byPath = new Map<string, Ref>();
  private depth = 0;
  private sweepAt = 60_000;
  private soft = false;
  private readonly markRef: Ref;
  private readonly givenRef: Ref;
  private readonly program: number;

  /** bare：两份代码里直接写名字用的全局变量（log(1)），得有：没有的时候解释器抛的错（不是函数）和直接写名字抛的（没有定义）本来就不同；只在 window 上找的（window.__store || …），多半是脚本自己要建的，先说没有。
   *  badges：解释器给自己造的函数做的记号（f._env = …），凭它认是不是自己的函数。网页的函数上没有：问到就说没有，不然它拿网页的函数当自己的执行 */
  constructor(private readonly code: SafeUnit, public seed: number, private readonly round: number, private readonly badges: ReadonlySet<string>, private readonly bare: ReadonlySet<string>) {
    super(code, { fuel: 1e9 });
    // 机器自己的回收只认调用栈，不知道这里还拿着哪些对象：关掉，用下面的 sweep
    (this as unknown as { gcAt: number }).gcAt = Infinity;
    this.st.heap = new Table(this.st.heap);
    this.markRef = this.native('\0mark');
    this.givenRef = this.native('\0given');
    this.program = this.outerEnv(code.scopeOf(code.ast.program).layout);
    this.onEnter = (c) => { this.entered.set(c.node, (this.entered.get(c.node) ?? 0) + 1); };
    this.oracle = (_st, op, a, x, n) => this.answer(op, a, x, n);
  }

  override alloc(st: State, h: H): Ref {
    const r = super.alloc(st, h);
    if (this.watch && h.cls === 'fn' && this.watch.has(h.code?.node.start ?? -1) && this.sideMemo.born.length < 4000) this.sideMemo.born.push(r);
    return r;
  }

  // ---- 一步：从头执行、调用一个函数 ----
  /** 换一个主人编号：已有的对象都不算自己的，写之前先抄一份（机器的规矩），原来的那份不会被改 */
  private disown(): void { this.st.id = new State().id; }
  keep(): Kept { const undo = new Map<number, H | undefined>(); (this.st.heap as Table).undo = undo; this.disown(); return { undo, memo: this.sideMemo.copy(), log: this.log.length }; }
  back(k: Kept): void {
    const t = this.st.heap as Table;
    t.undo = null;
    for (const [id, h] of k.undo) if (h) t.set(id, h); else t.delete(id);
    this.returnTo(k.memo, k.log);
  }
  shot(): Shot { this.disown(); return { heap: new Map(this.st.heap), memo: this.sideMemo.copy(), log: this.log.length }; }
  restore(s: Shot): void { this.st.heap = new Table(s.heap); this.returnTo(s.memo.copy(), s.log); }
  private returnTo(memo: Memo, log: number): void { this.disown(); this.st.frames = []; this.sideMemo = memo; this.log.length = log; this.depth = 0; }

  /** 在 scope 这一层执行几句，再读变量 name */
  some(scope: Scope, list: t.Statement[], name: string): V {
    const env = this.outerEnv(scope.layout);
    for (const s of list) this.inside(() => { this.st.frames.push(this.frame(this.code.snippet(s, scope), env, this.globalRef, undefined)); return PUSHED; });
    return this.h(this.st, env).list![scope.names.get(name)!];
  }
  askFn(f: V, args: V[]): V { return this.inside(() => this.call(this.st, f, undefined, args, null)); }
  /** 整份脚本从头到尾 */
  top(): void {
    const { body } = this.code.ast.program, scope = this.code.scopeOf(this.code.ast.program);
    const exec = (s: t.Statement): void => { this.inside(() => { this.st.frames.push(this.frame(this.code.snippet(s, scope), this.program, this.globalRef, undefined)); return PUSHED; }); };
    try {
      for (const s of body) if (t.isFunctionDeclaration(s)) exec(s);
      for (const s of body) if (!t.isFunctionDeclaration(s)) exec(s);
    } catch (e) { if (!(e instanceof Thrown)) throw e; this.does('脚本抛出 ' + this.text(e.v)); }
    this.outside();
  }
  /** 调用第 i 个交出去的函数 */
  invoke(i: number, args: Arg[], how: 'plain' | 'method' | 'new' | 'page', page: Arg): void {
    const { f, home } = this.sideMemo.fns[i], vals = args.map((a) => this.make(a)), self = how === 'method' ? home : how === 'page' ? this.make(page) : undefined;
    this.pinned = [f, home, self, ...vals].filter((v): v is Ref => v instanceof Ref);
    let end: string;
    try { end = '返回 ' + this.text(this.inside(() => (how === 'new' ? this.construct(this.st, f, vals, null) : this.call(this.st, f, self, vals, null)))); } catch (e) { if (!(e instanceof Thrown)) throw e; end = '抛出 ' + this.text(e.v); }
    this.does(end);
    vals.forEach((v, k) => { if (v instanceof Ref && !this.things.has(v.id)) this.does('第 ' + (k + 1) + ' 个参数后来是 ' + this.text(v)); });
    this.outside();
    this.pinned = [];
  }
  /** 交出去的对象后来有没有变 */
  private outside(): void {
    const moved = (this.st.heap as Table).undo;
    for (const r of this.sideMemo.objs.slice(0, 80)) {
      const was = this.sideMemo.last.get(r.id);
      if (was && moved && !was.of.some((id) => moved.has(id))) continue;
      const looked = new Set<number>(), now = this.text(r, looked);
      this.sideMemo.last.set(r.id, { text: now, of: [...looked] });
      if (was && was.text !== now) this.does('交出去的对象变成 ' + now);
    }
  }
  private make(a: Arg): V {
    if (a === null || typeof a !== 'object') return a;
    if ('page' in a) {
      const r = this.thing(a.page, a.call, a.use), e = this.things.get(r.id)!;
      // 键先放几个：for (k in 参数) 走得进去
      if (a.use && a.keys) { const h = this.base.get(r.id)!; h.props = new Map(a.keys.map((k): [string, V] => [k, this.thing(e.path + '.' + k, true, (a.use!.item ??= new Use()))])); e.keys = new Set(a.keys); }
      return r;
    }
    if ('obj' in a) return this.object(this.st, a.obj.map(([k, v]) => [k, this.make(v)]));
    const r = this.array(this.st, a.list.map((x) => this.make(x)));
    if (a.kind) this.w(this.st, r).kind = a.kind;
    return r;
  }

  // ---- 执行 ----
  /** 执行脚本的函数，等它做完：从外面调用的、内置函数里调用的都经过这里 */
  private inside(f: () => Got): V {
    const st = this.st, kept = st.frames;
    st.frames = [];
    this.depth++;
    try { const g = f(); return g === PUSHED ? this.drive() : g; } finally { st.frames = kept; this.depth--; }
  }
  private drive(): V {
    const st = this.st;
    for (;;) {
      let s: ReturnType<Machine['run']>;
      try { s = this.run(st); } catch (e) { if (!(e instanceof Thrown)) throw e; this.raise(st, e.v); continue; }
      if (s.k === 'loop') { if (this.depth === 1 && st.heap.size > this.sweepAt) this.sweep(); continue; }
      if (s.k === 'ret') return s.v;
      if (s.k === 'throw') throw new Thrown(s.v);
      throw new Fail('碰到了算不出来的条件');
    }
  }
  /** 攒多了，把够不着的扔掉 */
  private sweep(): void {
    const st = this.st.own(), live = new Set<number>(), go: number[] = [];
    const id = (n: number): void => { if (n && !live.has(n)) { live.add(n); go.push(n); } }, see = (v: unknown): void => { if (v instanceof Ref) id(v.id); };
    for (const f of st.frames as Frame[]) { id(f.env); f.st.forEach(see); [f.self, f.args, f.callee, f.made, f.give?.v].forEach(see); f.tries.forEach((x) => id(x.env)); }
    for (const k of st.heap.keys()) if (this.base.has(k)) id(k);
    this.pinned.forEach(see); this.sideMemo.globals.forEach((v) => { see(v instanceof Getter ? v.f : v); }); this.sideMemo.objs.forEach(see);
    for (const x of this.sideMemo.fns) { see(x.f); see(x.home); }
    this.sideMemo.born.forEach(see);
    while (go.length) {
      const n = go.pop()!, h = st.heap.get(n) ?? this.base.get(n);
      if (!h) continue;
      h.props?.forEach(see); h.list?.forEach(see); h.acc?.forEach((a) => { see(a.get); see(a.set); }); h.map?.forEach((p) => p.forEach(see)); h.from?.forEach(see);
      if (h.bound) { see(h.bound.fn); see(h.bound.self); h.bound.args.forEach(see); }
      see(h.proto); see(h.self); id(h.env);
      if (h.cls === 'env') id(h.up);
    }
    for (const k of [...st.heap.keys()]) if (!live.has(k)) st.heap.delete(k);
    this.sweepAt = Math.max(60_000, st.heap.size * 2);
  }

  // ---- 记下对外做的事 ----
  does(what: string): void {
    const i = this.log.push(what) - 1, o = this.expect;
    if (!o) return;
    if (i >= o.length) throw new Differ(this.where(), '翻出来的多做了一件事：' + cut(plain(what), 0));
    if (o[i] !== what) throw new Differ(this.where(), unlike(o[i], what));
  }
  /** 正在翻出来的哪个函数里 */
  where(): number | null {
    for (const f of [...this.st.frames].reverse()) if (t.isFunction(f.code.node) && typeof f.code.node.start === 'number') return f.code.node.start;
    return this.calling?.start ?? null;
  }
  /** 值写成文字，两边一样的写出来一样。脚本自己造的按露面的先后编号（同一个东西还是同一个号），内容也写上 */
  text(v: V, looked: Set<number> = new Set()): string {
    const seen = new Set<number>();
    let left = 2500;
    const go = (x: V, home: Ref | null): string => {
      if (!(x instanceof Ref)) return x instanceof Res ? '?' : typeof x === 'string' ? (x.length > 300 ? JSON.stringify(x.slice(0, 200)) + '…' + x.length + ':' + hash(x) : JSON.stringify(x)) : typeof x === 'bigint' ? x + 'n' : Object.is(x, -0) ? '-0' : String(x);
      const e = this.things.get(x.id);
      if (e) return e.path;
      const h = this.h(this.st, x);
      looked.add(x.id);
      if (h.cls === 'glob') return 'window';
      if (h.cls === 'nat') return h.nat;
      const fn = h.cls === 'fn' || h.cls === 'bound', n = this.number(x, fn, home);
      if (fn) {
        const p = h.props?.get('prototype');
        if (!(p instanceof Ref) || seen.has(x.id) || this.things.has(p.id)) return 'ƒ' + n;
        seen.add(x.id);
        looked.add(p.id);
        const q = this.h(this.st, p), ks = [...(q.props ?? [])].filter(([k]) => !q.hidden?.has(k));
        return 'ƒ' + n + (ks.length ? '{prototype: {' + ks.map(([k, y]) => k + ': ' + go(y, p)).join(', ') + '}}' : '');
      }
      if (seen.has(x.id)) return '#' + n;
      seen.add(x.id);
      if (--left < 0) return '…';
      const own = [...(h.props ?? [])].filter(([k]) => !h.hidden?.has(k)).map(([k, y]) => k + ': ' + go(y, x));
      for (const [k, a] of h.acc ?? []) own.push((a.get ? 'get ' : 'set ') + k);
      if (h.cls === 'arr') {
        const len = this.lengthOf(h), out: string[] = [];
        for (let i = 0; i < len && left > 0; i++, left--) out.push(go(this.at(h, i), x));
        return '#' + n + (h.kind || '') + '[' + [...out, ...own].join(', ') + (left > 0 ? '' : '…' + len) + ']';
      }
      if (h.cls === 'map') return '#' + n + h.kind + '(' + h.map!.map(([a, b]) => go(a, null) + ': ' + go(b, null)).join(', ') + ')';
      if (h.re) return String(h.re);
      if (h.kind === 'Date') return 'Date(' + h.props!.get('\0t') + ')';
      // 引擎自己抛的错误，文字写法不同就不同：只看是哪一种
      if (h.kind) { const m = h.props?.get('message'); return h.kind + (h.kind === 'Error' && m !== undefined ? '(' + go(m, null) + ')' : ''); }
      const up = h.proto instanceof Ref && !this.things.has(h.proto.id) ? this.h(this.st, h.proto) : null;
      if (up) looked.add((h.proto as Ref).id);
      return '#' + n + '{' + own.join(', ') + '}' + (up && up.cls === 'obj' && !seen.has((h.proto as Ref).id) ? '^' + go(h.proto as Ref, x) : '');
    };
    return go(v, null);
  }
  number(r: Ref, fn: boolean, home: Ref | null): number {
    const m = this.sideMemo;
    let n = m.order.get(r.id);
    if (n === undefined) { m.order.set(r.id, n = m.order.size + 1); if (fn) m.fns.push({ f: r, home }); else m.objs.push(r); }
    return n;
  }

  // ---- 网页 ----
  private chance(what: string): number { return hash(this.seed + '|' + what) / 4294967296; }
  thing(path: string, call: boolean, use: Use | null = null, by = 0): Ref {
    let r = this.byPath.get(path);
    if (r) return r;
    const h = this.blank('nat'), dot = Math.max(path.lastIndexOf('.'), path.lastIndexOf('['));
    h.nat = path;
    // for (x of 网页的东西)：给两个
    h.kind = 'Set'; h.map = [3, 'ab'].map((x) => [x, x]);
    r = this.newBase(h);
    this.byPath.set(path, r);
    this.things.set(r.id, { path, name: path.slice(dot + 1).replace(/\W+$/, ''), of: dot > 0 ? path.slice(0, dot) : '', call, use, by });
    return r;
  }
  /** 读网页的东西的属性 */
  private look(o: Ref, e: Thing, k: string): V {
    const h = this.h(this.st, o);
    if (h.props?.has(k)) { if (e.use && e.keys?.has(k)) e.use.each++; return h.props.get(k); }
    const c = h.acc?.get(k);
    if (c) return c.get === undefined ? undefined : this.inside(() => this.call(this.st, c.get!, o, [], null));
    if (h.hidden?.has('\0' + k) || this.badges.has(k)) return undefined;
    if (e.call && (k === 'call' || k === 'apply' || k === 'bind')) return this.native('Function.prototype.' + k);
    if (k === 'hasOwnProperty' || k === 'propertyIsEnumerable') return this.native('Object.prototype.' + k);
    const u = e.use, path = e.path + (/^\d+$/.test(k) ? '[' + k + ']' : '.' + k);
    if (u) {
      if (k === 'length') { u.both++; return 1 + Math.floor(this.chance(path) * 4); }
      if (/^\d+$/.test(k)) { u.both++; return this.thing(path, true, u.item ??= new Use()); }
      if (ON_TEXT.has(k)) u.text++; else if (ON_LIST.has(k)) u.list++; else if (ON_BOTH.has(k)) u.both++;
      if (givesOf(k)) return this.thing(path, true);
      return this.thing(path, true, u.key(k));
    }
    return this.guess(path, k);
  }
  /** 没见过的东西是什么 */
  private guess(path: string, k: string): V {
    if (Object.hasOwn(KNOWN, path)) return KNOWN[path];
    if (/^on[a-z]+$/.test(k)) return null;
    if (PLAIN.has(k)) return this.thing(path, false);
    if (givesOf(k) && !TEXTS.test(k)) return this.thing(path, true);
    // 有的值会变：前面对外做过几件事不一样，得到的就不一样
    const r = this.chance(path), now = r * 7 % 1 < 0.35 ? path + '@' + this.log.length : path;
    if (NUMBERS.test(k)) return this.amount(now, k);
    if (FLAGS.test(k)) return this.chance(now) < 0.5;
    if (TEXTS.test(k)) return this.letters(now);
    // 第一轮都给能用的东西，先走得远一点；之后才有别的
    if (/^[A-Z]/.test(k) || !this.round || r < 0.7) return this.thing(path, true);
    return r < 0.78 ? this.letters(now) : r < 0.86 ? this.amount(now, k) : r < 0.92 ? undefined : r < 0.95 ? null : this.thing(path, false);
  }
  private amount(seed: string, k: string): number { const r = this.chance(seed + '#'); return k === 'length' || k === 'size' || k === 'count' ? Math.floor(r * 6) : /^\d+$/.test(k) ? Math.floor(r * 256) : Math.floor(r * 1500); }
  private letters(seed: string): string { const d = new Dice(this.seed + '|' + seed); return Array.from({ length: 1 + d.int(14) }, () => d.pick('abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMN0123456789-_=&/%'.split(''))).join(''); }

  /** 调用网页的函数 */
  /** 原型一层层连到 window 的：解释器的作用域，程序自己的对象不会这样 */
  private scopeLike(o: Ref): boolean { for (let x = this.h(this.st, o); x.proto instanceof Ref; x = this.h(this.st, x.proto)) if (x.proto.id === this.globalRef.id) return true; return false; }
  private ask(e: Thing, self: V, a: V[], isNew: boolean): V {
    const owner = self instanceof Ref ? (this.things.get(self.id)?.path ?? (self.id === this.globalRef.id || (this.scopeThis && this.scopeLike(self)) ? '' : null)) : self === undefined || self === null ? '' : null;
    if (e.use) e.use.fn++;
    this.does((isNew ? 'new ' : '') + e.path + '(' + a.map((x) => this.text(x)).join(', ') + ')' + (isNew || owner === '' || owner === e.of ? '' : '，this 是 ' + this.text(self)));
    const path = e.path + '()@' + this.log.length, r = this.chance(path), name = e.name;
    // 有时候网页的函数会抛错：try 包的范围对不对，只有这样看得出来
    if (this.chance(path + '!') < this.rough) throw new Thrown(this.error('Error', '网页的函数出错了'));
    if (isNew) return this.thing(path, false, null, this.byPath.get(e.path)!.id);
    if (name === 'getRandomValues' && a[0] instanceof Ref && this.h(this.st, a[0]).cls === 'arr') { const n = this.lengthOf(this.h(this.st, a[0])); for (let i = 0; i < n; i++) this.set(this.st, a[0], i, hash(this.seed + path + i), null); return a[0]; }
    if (name === 'now') return this.now() % 1e7;
    switch (givesOf(name)) {
      // 真没有结果的，脚本不会用它；用了就是名字猜错了，给点东西
      case 'nothing': if (this.chance(path + '?') < 0.45) return undefined; break;
      case 'number': return Math.floor(this.chance(path + '#') * 200);
      case 'text': return name === 'getItem' && r < 0.3 ? null : this.letters(path);
      case 'flag': return r < 0.52;
      case 'list': return this.array(this.st, Array.from({ length: Math.floor(r * 4) }, (_x, i) => this.letters(path + i)));
      default:
    }
    return r < 0.45 ? this.thing(path, true) : r < 0.62 ? this.letters(path) : r < 0.76 ? this.amount(path, name) : r < 0.84 ? undefined : r < 0.88 ? null : r < 0.92 ? true : this.array(this.st, Array.from({ length: 4 }, (_x, i) => Math.floor(this.chance(path + i) * 256)));
  }
  /** 时钟：一直问不做别的事的（等时间到）也会往前走 */
  private now(): number { this.sideMemo.ticks++; return 1_790_000_000_000 + (hash('t' + this.seed) % 1e9) + this.log.length * 13 + Math.floor(this.sideMemo.ticks / 500) * 700; }
  private error(kind: string, message: string): Ref { const h = this.blank('obj'); h.kind = kind; h.props = new Map<string, V>([['message', message], ['name', kind]]); h.hidden = new Set(['name']); return this.alloc(this.st, h); }

  // ---- 机器问到的 ----
  override toRes(_st: State, v: V): Prim | Res { return v as Prim; }
  override fail(st: State, name: string, _message: string): typeof PUSHED { return super.fail(st, name, '（' + name + '）'); }

  override globalVar(st: State, name: string, n: t.Node | null, quiet = false): V {
    if (name === MARK) return this.markRef;
    if (name === GIVEN) return this.givenRef;
    if (this.held?.has(name)) return this.freeze(this.held.get(name));
    const g = this.sideMemo.globals.get(name), bare = t.isIdentifier(n);
    if (g !== undefined || this.sideMemo.globals.has(name)) { if (g instanceof Getter) return this.inside(() => this.call(st, g.f, this.globalRef, [], null)); if (g !== GONE) return g; if (bare && !quiet) throw new Thrown(this.error('ReferenceError', '（ReferenceError）')); return undefined; }
    // 脚本最外层声明的，也是 window 上的
    if (!bare) { const s = this.code.scopeOf(this.code.ast.program), slot = s.names.get(name); if (slot !== undefined) return this.h(st, this.program).list![slot]; }
    this.soft = quiet || !bare;
    return super.globalVar(st, name, n, quiet);
  }
  private page(name: string): V {
    const soft = this.soft;
    // window 从 Object.prototype 继承来的，不是网页自己的全局变量：作用域一路连到 window 的解释器，拿它看作用域里有没有这个名字
    if (name === 'hasOwnProperty') return this.native('Object.prototype.hasOwnProperty');
    this.asked.add(name);
    // 多半是漏了声明的变量
    if (this.fair && !this.fair.has(name)) throw new Differ(this.where(), '翻出来的用了全局变量 ' + name + '，原来的没有用过');
    if (Object.hasOwn(KNOWN, name)) return KNOWN[name];
    if (name === 'eval') return this.native(name);
    const native = BROWSER.has(name) || INTERFACE.test(name), miss = native ? 0 : this.bare.has(name) ? 0 : this.round ? 0.6 : 1;
    // 网页里本来没有的：脚本没有先问 typeof、直接就用的（module.exports = …），当它是在有的地方执行的
    if ((ABSENT.has(name) && !(this.bare.has(name) && !this.code.asks(name))) || (miss && (this.round || miss === 1) && this.chance('global ' + name) < miss)) { if (soft) return undefined; throw new Thrown(this.error('ReferenceError', '（ReferenceError）')); }
    return NUMBERS.test(name) && name.length > 1 ? this.amount(name, name) : this.thing(name, !PLAIN.has(name));
  }
  private answer(op: string, a: V[], x: any, n: t.Node | null): V {
    const st = this.st;
    switch (op) {
      case 'glob': return this.page(x);
      case 'setglob': return this.assign(String(x), a[0]);
      case 'get': return this.isPage(a[0]) ? this.globalVar(st, String(a[1]), null) : this.beyond(a[0], String(a[1]));
      case 'set': if (this.isPage(a[0])) return this.assign(String(a[1]), a[2]); this.does(this.text(a[0]) + '.' + String(a[1]) + ' = ' + this.text(a[2])); return undefined;
      case 'delete': return this.remove(a[0], a[1]);
      case 'in': return false;
      case 'bin': return calc(x, this.prim(a[0]), this.prim(a[1]));
      case 'call': case 'new': {
        const h = a[0] instanceof Ref ? this.h(st, a[0]) : null;
        if (!h || h.cls !== 'nat') throw new Thrown(this.error('TypeError', '（TypeError）'));
        return this.other(h, a.slice(1), op === 'new');
      }
      default: throw new Fail('核对时碰到了 ' + op, n);
    }
  }
  /** 在 window、内置对象、网页的东西上 defineProperty */
  private define(o: Ref, k: string, d: V): void {
    const q = d instanceof Ref ? this.h(this.st, d).props : null, get = q?.get('get'), set = q?.get('set'), at = this.isPage(o) ? '' : this.text(o) + '.';
    this.does('定义 ' + at + k + (get !== undefined || set !== undefined ? '：读 ' + this.text(get) + '，写 ' + this.text(set) : ' = ' + this.text(q?.get('value'))));
    if (q && !q.has('value') && get === undefined && set === undefined) return;
    if (this.isPage(o)) { this.sideMemo.globals.set(k, get === undefined ? q?.get('value') : new Getter(get)); return; }
    const w = this.w(this.st, o);
    w.hidden?.delete('\0' + k);
    if (get !== undefined || set !== undefined) { w.props?.delete(k); (w.acc ??= new Map()).set(k, { ...(get !== undefined ? { get } : {}), ...(set !== undefined ? { set } : {}) }); } else { w.acc?.delete(k); (w.props ??= new Map()).set(k, q?.get('value')); if (!this.known(this.st, q?.get('enumerable'))) (w.hidden ??= new Set()).add(k); }
    if (this.h(this.st, o).nat.endsWith('.prototype')) this.sideMemo.patched = true;
  }
  private isPage(o: V): boolean { return o instanceof Ref && o.id === this.globalRef.id; }
  /** 写全局变量：x = v、window.x = v 一样 */
  private assign(name: string, v: V): undefined { this.does(name + ' = ' + this.text(v)); this.sideMemo.globals.set(name, v); return undefined; }
  /** 内置对象上没有列出来的 */
  private beyond(o: V, k: string): V {
    if (!(o instanceof Ref)) return undefined;
    const h = this.h(this.st, o);
    if (h.props?.has(k)) return h.props.get(k);
    if (h.cls === 'arr') return this.native('Array.prototype.' + k);
    // 符号写成 @@ 开头的字符串
    if (h.nat === 'Symbol' && typeof (Symbol as any)[k] === 'symbol') return '@@' + k;
    if (h.cls !== 'nat') return undefined;
    let real: any = globalThis;
    for (const p of [...h.nat.split('.'), k]) { try { real = real?.[p]; } catch { real = undefined; } }
    return real === undefined ? undefined : typeof real === 'function' ? this.native(h.nat + '.' + k) : typeof real === 'object' && real ? this.thing(h.nat + '.' + k, false) : real;
  }
  private remove(o: V, k: V): boolean {
    if (o === null || o === undefined) throw new Thrown(this.error('TypeError', '（TypeError）'));
    if (!(o instanceof Ref)) return true;
    const key = this.key(k), e = this.things.get(o.id), h = this.h(this.st, o);
    if (h.cls === 'glob') { this.does('delete ' + key); this.sideMemo.globals.set(key, GONE); return true; }
    const w = this.w(this.st, o);
    if (e || h.cls === 'nat') { this.does('delete ' + this.text(o) + '.' + key); (w.hidden ??= new Set()).add('\0' + key); }
    if (w.cls === 'arr' && /^\d+$/.test(key)) { if (Number(key) < this.lengthOf(w)) this.set(this.st, o, Number(key), undefined, null); } else { w.props?.delete(key); w.acc?.delete(key); }
    return true;
  }
  private key(k: V): string { return String(k instanceof Ref ? this.prim(k, 'string') : k); }

  private source(v: V): string { const h = v instanceof Ref ? this.h(this.st, v) : null; return (h?.cls === 'fn' ? this.code.textOf(h.code!.node) : null) ?? 'function () { [native code] }'; }
  private readonly joining = new Set<number>();
  /** 照 JS 的规则变成基本类型 */
  prim(v: V, want: 'number' | 'string' | 'default' = 'default'): Prim {
    if (!(v instanceof Ref)) return v as Prim;
    const e = this.things.get(v.id), st = this.st;
    if (e) { if (e.use) { if (want === 'number') e.use.num++; else e.use.prim++; } return '[object ' + e.path + ']'; }
    const h = this.h(st, v);
    if (h.cls === 'glob') return '[object Window]';
    if (h.kind === 'Date') { const at = h.props!.get('\0t') as number; return want === 'number' ? at : String(new Date(at)); }
    for (const m of want === 'string' ? ['toString', 'valueOf'] : ['valueOf', 'toString']) {
      const f = this.inside(() => this.get(st, v, m, false, null)), g = f instanceof Ref ? this.h(st, f) : null;
      if (g && (g.cls === 'fn' || g.cls === 'bound' || this.things.has((f as Ref).id))) { const r = this.inside(() => this.call(st, f, v, [], null)); if (isPrim(r)) return r; }
    }
    if (h.cls === 'fn' || h.cls === 'bound' || h.cls === 'nat') return this.source(v);
    if (h.re) return String(h.re);
    if (h.cls === 'arr') {
      // 自己装着自己的：里面那个当成空的
      if (this.joining.has(v.id)) return '';
      this.joining.add(v.id);
      try { return this.itemsOf(h).map((x) => (x === null || x === undefined ? '' : String(this.prim(x, 'string')))).join(','); } finally { this.joining.delete(v.id); }
    }
    if (h.kind) { const m = this.prim(h.props?.get('message') as V, 'string'); return h.kind + (m === undefined || m === '' ? '' : ': ' + String(m)); }
    return '[object Object]';
  }

  override get(st: State, o: V, k: V, lit: boolean, n: t.Node | null): Got {
    if (o === null || o === undefined) return this.fail(st, 'TypeError', '');
    if (!isPrim(k)) k = this.key(k);
    if (this.sideMemo.patched) { const v = this.patch(o, String(k)); if (v !== NO) return v; }
    if (!(o instanceof Ref)) {
      if (this.zeroThis && typeof o === 'string' && (k === 'apply' || k === 'call')) throw new Fail('解释器把数字 0 当成没有对象');
      // ''.slice.call('abc', 1)：是谁的方法看调用时的 this，不看从哪个字符串上取的
      const r = super.get(st, o, k, lit, n), from = r instanceof Ref ? this.h(st, r) : null;
      return from?.from ? this.native(from.nat) : r;
    }
    const e = this.things.get(o.id), name = String(k);
    if (e) return this.look(o, e, name);
    if (o.id === this.globalRef.id) return this.globalVar(st, name, n);
    const h = this.h(st, o);
    if (h.re) { if (name === 'lastIndex') return h.props?.get(name) ?? 0; if (name === 'source' || name === 'flags' || name === 'global' || name === 'ignoreCase' || name === 'multiline' || name === 'sticky') return h.re[name]; }
    if (h.kind === 'Date' && !h.props!.has(name) && name in Date.prototype && name !== 'constructor') return this.native('Date.prototype.' + name);
    // 函数叫什么、有几个参数、写成文字什么样：翻出来的和解释器包的一层本来就不同，两边都给一样的
    if ((h.cls === 'fn' || h.cls === 'bound') && (name === 'name' || name === 'length') && !h.props?.has(name) && !h.acc?.has(name)) return name === 'name' ? 'f' : 1;
    if (h.kind && name === 'stack' && !h.props?.has('stack') && h.cls === 'obj') return h.kind + '\n    at f (https://www.example.com/a.js:1:100)\n    at g (https://www.example.com/a.js:1:200)';
    // 作用域用原型连着外层、最外面连着 window 的：一路没有，就是全局变量
    for (let x = h; x.proto instanceof Ref && !x.props?.has(name) && !x.acc?.has(name);) { if (x.proto.id === this.globalRef.id) return this.globalVar(st, name, n); x = this.h(st, x.proto); }
    return super.get(st, o, k, lit, n);
  }
  /** 脚本自己加在 Array.prototype 这些上面的（补齐老浏览器没有的方法） */
  private patch(o: V, k: string): Got | typeof NO {
    const st = this.st, h = o instanceof Ref ? this.h(st, o) : null;
    if (o instanceof Ref && (this.things.has(o.id) || h!.cls === 'glob')) return NO;
    // 函数、数组、字符串自己一定有的：不会去问 prototype
    if (h?.cls === 'arr' && (k === 'length' || (/^\d+$/.test(k) && Number(k) < this.lengthOf(h)))) return NO;
    if (k === 'length' && !h) return NO;
    if ((k === 'prototype' || k === 'name' || k === 'length') && (h?.cls === 'fn' || h?.cls === 'bound' || h?.cls === 'nat')) return NO;
    for (let x = h; x; x = x.proto instanceof Ref ? this.h(st, x.proto) : null) if (x.props?.has(k) || x.acc?.has(k)) return NO;
    const kinds = !h ? [typeof o === 'string' ? 'String' : typeof o === 'number' ? 'Number' : 'Boolean'] : h.cls === 'arr' ? [h.kind || 'Array'] : h.cls === 'fn' || h.cls === 'bound' || (h.cls === 'nat' && !h.nat.endsWith('.prototype')) ? ['Function'] : h.cls === 'map' ? [h.kind] : h.re ? ['RegExp'] : h.kind ? [h.kind, 'Error'] : [];
    for (const kind of [...kinds, 'Object']) {
      const q = this.h(st, this.native(kind + '.prototype'));
      if (q.props?.has(k)) return q.props.get(k);
      const c = q.acc?.get(k);
      if (c) return c.get === undefined ? undefined : this.call(st, c.get, o, [], null);
    }
    return NO;
  }
  override set(st: State, o: V, k: V, v: V, n: t.Node | null): Got {
    if (o === null || o === undefined) return this.fail(st, 'TypeError', '');
    if (!(o instanceof Ref)) return undefined;
    if (!isPrim(k)) k = this.key(k);
    const e = this.things.get(o.id), h = this.h(st, o);
    if (e || h.cls === 'nat') {
      const name = String(k), w = this.w(st, o);
      this.does((e?.path ?? h.nat) + '.' + name + ' = ' + this.text(v));
      (w.props ??= new Map()).set(name, v);
      w.hidden?.delete('\0' + name);
      if (!e && h.nat.endsWith('.prototype')) this.sideMemo.patched = true;
      return undefined;
    }
    if (h.cls === 'fn' || h.cls === 'bound') this.put.add(String(k));
    if (h.cls === 'arr' && h.kind && v instanceof Ref) v = Number(this.prim(v, 'number'));
    if (h.re && k === 'lastIndex') { const w = this.w(st, o); (w.props ??= new Map()).set('lastIndex', v); (w.hidden ??= new Set()).add('lastIndex'); return undefined; }
    return super.set(st, o, k, v, n);
  }

  override bin(st: State, op: string, x: V, y: V, n: t.Node | null): V {
    if (op === 'in') {
      if (!(y instanceof Ref)) throw new Thrown(this.error('TypeError', '（TypeError）'));
      const k = this.key(x), h = this.h(st, y);
      if (this.things.has(y.id)) return this.look(y, this.things.get(y.id)!, k) !== undefined;
      if (h.cls === 'glob') return this.globalVar(st, k, null, true) !== undefined;
      return super.bin(st, op, k, y, n);
    }
    if (op === 'instanceof') {
      if (!(y instanceof Ref)) throw new Thrown(this.error('TypeError', '（TypeError）'));
      if (!(x instanceof Ref)) return isSymbol(x) && this.h(st, y).nat === 'Symbol';
      const e = this.things.get(x.id), hx = this.h(st, x), hy = this.h(st, y);
      if (this.things.has(y.id)) return !!e && e.by === y.id;
      if (hy.cls === 'nat' && (e || !['Array', 'Function', 'Error', 'TypeError', 'RangeError'].includes(hy.nat))) return hy.nat === 'Object' || (e ? hy.nat === 'Function' && e.call : hy.nat === (hx.re ? 'RegExp' : hx.kind));
      return super.bin(st, op, x, y, n);
    }
    if (x instanceof Ref || y instanceof Ref) {
      const ex = x instanceof Ref ? this.things.get(x.id) : undefined, ey = y instanceof Ref ? this.things.get(y.id) : undefined;
      if (op === '===' || op === '!==' || op === '==' || op === '!=') {
        if (ex?.use && isPrim(y)) ex.use.same.add(y);
        if (ey?.use && isPrim(x)) ey.use.same.add(x);
        const yes = op === '===' || op === '==';
        if (x instanceof Ref && y instanceof Ref) { const hx = this.h(st, x), hy = this.h(st, y); return (x.id === y.id || (hx.cls === 'nat' && hy.cls === 'nat' && hx.nat === hy.nat && !hx.from && !hy.from)) === yes; }
        if (op.length === 3 || x === null || x === undefined || y === null || y === undefined) return !yes;
        return calc(op, this.prim(x), this.prim(y));
      }
      const want = op === '+' ? 'default' : 'number';
      return calc(op, this.prim(x, want), this.prim(y, want));
    }
    if (typeof x === 'string' && typeof y === 'string' && op.charCodeAt(1) === 61 && this.met.size < 300 && x.length < 40 && y.length < 40) { this.met.add(x); this.met.add(y); }
    return super.bin(st, op, x, y, n);
  }
  override un(st: State, op: string, v: V, n: t.Node | null): V {
    if (op === 'typeof' && isSymbol(v)) return 'symbol';
    if (op === NUM) { const x = this.prim(v, 'number'); return typeof x === 'bigint' ? x : Number(x); }
    if (v instanceof Ref) {
      const e = this.things.get(v.id);
      if (op === 'typeof' && e) return e.call ? 'function' : 'object';
      if (op === '-' || op === '+' || op === '~') return super.un(st, op, this.prim(v, 'number'), n);
    }
    return super.un(st, op, v, n);
  }

  override call(st: State, fn: V, self: V, args: V[], n: t.Node | null): Got {
    // 展开一个不知道有几项的：当成没有
    const a = args.filter((x) => !(x instanceof Res));
    if (!(fn instanceof Ref)) return this.fail(st, 'TypeError', '');
    if (fn.id === this.markRef.id) { this.hits.add(a[0] as number); return undefined; }
    if (fn.id === this.givenRef.id) return this.freeze(this.given[a[0] as string]);
    const e = this.things.get(fn.id), h = this.h(st, fn);
    if (e) return e.call ? this.ask(e, self, a, false) : this.fail(st, 'TypeError', '');
    if (h.cls === 'nat') { const r = this.mine(h, self, a, false); if (r !== NO) return r; } else if (h.cls === 'fn') { const r = this.shut(h, self, a); if (r !== NO) return r; } else if (h.cls !== 'bound') return this.fail(st, 'TypeError', '');
    return super.call(st, fn, self, a, n);
  }
  override construct(st: State, fn: V, args: V[], n: t.Node | null): Got {
    const a = args.filter((x) => !(x instanceof Res));
    if (!(fn instanceof Ref)) return this.fail(st, 'TypeError', '');
    const e = this.things.get(fn.id), h = this.h(st, fn);
    if (e) return e.call ? this.ask(e, undefined, a, true) : this.fail(st, 'TypeError', '');
    if (h.cls === 'nat') { const r = this.mine(h, undefined, a, true); if (r !== NO) return r; } else if (h.cls === 'fn') { const r = this.shut(h, undefined, a); if (r !== NO) return r; }
    return super.construct(st, fn, a, n);
  }
  /** 机器编不了的函数 */
  private shut(h: H, self: V, a: V[]): V | typeof NO {
    if (!this.code.closed.has(h.code!)) return NO;
    return this.ask(this.things.get(this.thing('（' + this.code.closed.get(h.code!) + '）', true).id)!, self, a, false);
  }

  // ---- 内置函数：机器不算的、要看时间和运气的、参数里有对象的 ----
  private mine(h: H, self: V, a: V[], isNew: boolean): Got | typeof NO {
    const st = this.st, name = h.nat, s: V = self, refs = a.some((x) => x instanceof Ref), text = (v: V): string => String(this.prim(v, 'string'));
    const one = s instanceof Ref ? this.h(st, s) : null, thing = s instanceof Ref ? this.things.get(s.id) : undefined;
    switch (name) {
      case 'Math.random': return hash(this.seed + 'r' + this.sideMemo.rolls++) / 4294967296;
      case 'Date.now': return this.now();
      case 'Date': return isNew ? this.date(a) : String(new Date(this.now()));
      case 'Date.parse': case 'Date.UTC': return name === 'Date.parse' ? Date.parse(text(a[0])) : Date.UTC(...(a.map((x) => Number(this.prim(x, 'number'))) as [number]));
      // new Object('z')、Object('z')：还当成那个基本类型
      case 'Object': return a.length && isPrim(a[0]) && a[0] !== null && a[0] !== undefined ? a[0] : NO;
      case 'Symbol': return '@@' + (a[0] === undefined ? '' : text(a[0])) + ':' + ++this.sideMemo.made;
      case 'Symbol.for': return '@@' + text(a[0]);
      case 'Function.prototype.toString': return this.source(self);
      case 'Function.prototype.call': return this.call(st, self, a[0], a.slice(1), null);
      case 'Function.prototype.apply': if (a[1] instanceof Ref && this.things.has(a[1].id)) return this.call(st, self, a[0], [], null); return NO;
      case 'Object.prototype.toString': return thing ? (thing.call ? '[object Function]' : '[object Object]') : one?.kind === 'Date' ? '[object Date]' : one?.cls === 'glob' ? '[object Window]' : NO;
      case 'Object.prototype.hasOwnProperty': case 'Array.prototype.hasOwnProperty': case 'Object.prototype.propertyIsEnumerable': case 'Object.hasOwn': {
        const o = name === 'Object.hasOwn' ? a[0] : self, k = this.key(name === 'Object.hasOwn' ? a[1] : a[0]);
        if (o === null || o === undefined) return this.fail(st, 'TypeError', '');
        if (!(o instanceof Ref)) return Object.prototype.hasOwnProperty.call(o, k);
        const e = this.things.get(o.id), q = this.h(st, o);
        return e ? this.look(o, e, k) !== undefined : q.cls === 'glob' ? this.globalVar(st, k, null, true) !== undefined : name.endsWith('hasOwnProperty') && !a.some((x) => x instanceof Ref) ? (q.cls === 'nat' ? !!q.props?.has(k) || this.beyond(o, k) !== undefined : q.cls === 'bound' ? !!q.props?.has(k) : NO) : !!(q.props?.has(k) || q.acc?.has(k));
      }
      case 'RegExp': { try { return this.regex(a[0] instanceof Ref && this.h(st, a[0]).re ? new RegExp(this.h(st, a[0]).re!, a[1] === undefined ? this.h(st, a[0]).re!.flags : text(a[1])) : new RegExp(a[0] === undefined ? '' : text(a[0]), a[1] === undefined ? '' : text(a[1]))); } catch { return this.fail(st, 'SyntaxError', ''); } }
      case 'RegExp.prototype.exec': case 'RegExp.prototype.test': { if (!one?.re) return this.fail(st, 'TypeError', ''); const m = this.match(s as Ref, one, text(a[0])); return name.endsWith('test') ? !!m : m ? this.found(m) : null; }
      case 'String.prototype.match': case 'String.prototype.matchAll': case 'String.prototype.replace': case 'String.prototype.replaceAll': case 'String.prototype.search': case 'String.prototype.split': {
        if (s === null || s === undefined) return this.fail(st, 'TypeError', '');
        return this.onText(name.slice(17), text(s), a);
      }
      case 'String': return !isNew && a[0] instanceof Ref ? text(a[0]) : NO;
      case 'Number': return !isNew && a[0] instanceof Ref ? Number(this.prim(a[0], 'number')) : NO;
      case 'JSON.stringify': { if (!refs) return NO; const v = this.json(a[0], 0); return v === undefined ? undefined : JSON.stringify(v, null, isPrim(a[2]) ? (a[2] as any) : undefined); }
      case 'Array.prototype.join': return one?.cls === 'arr' && this.itemsOf(one).some((x) => x instanceof Ref) ? this.itemsOf(one).map((x) => (x === null || x === undefined ? '' : text(x))).join(a[0] === undefined ? ',' : text(a[0])) : NO;
      case 'Array.prototype.toString': return one?.cls === 'arr' ? text(s) : NO;
      case 'Object.getOwnPropertyDescriptor': case 'Reflect.getOwnPropertyDescriptor': {
        if (!(a[0] instanceof Ref)) return undefined;
        const q = this.h(st, a[0]), k = this.key(a[1]), c = q.acc?.get(k), no = !!q.hidden?.has(k), i = q.cls === 'arr' && /^\d+$/.test(k) ? Number(k) : -1;
        if (q.cls === 'arr' && k === 'length') return this.object(st, [['value', this.lengthOf(q)], ['writable', true], ['enumerable', false], ['configurable', false]]);
        if (c) return this.object(st, [['get', c.get], ['set', c.set], ['enumerable', true], ['configurable', true]]);
        return i >= 0 ? (i < this.lengthOf(q) ? this.object(st, [['value', this.at(q, i)], ['writable', true], ['enumerable', true], ['configurable', true]]) : undefined) : q.props?.has(k) ? this.object(st, [['value', q.props.get(k)], ['writable', true], ['enumerable', !no], ['configurable', true]]) : undefined;
      }
      case 'Object.defineProperties': { if (a[1] instanceof Ref) for (const [k, d] of this.h(st, a[1]).props ?? []) this.inside(() => this.call(st, this.native('Object.defineProperty'), undefined, [a[0], k, d], null)); return a[0]; }
      case 'Object.keys': case 'Object.values': case 'Object.entries': case 'Object.getOwnPropertyNames': case 'Reflect.ownKeys': {
        if (!(a[0] instanceof Ref)) return a[0] === null || a[0] === undefined ? this.fail(st, 'TypeError', '') : this.array(st, typeof a[0] === 'string' ? [...a[0]].map((c, i) => (name.endsWith('values') ? c : name.endsWith('entries') ? this.array(st, [String(i), c]) : String(i))) : []);
        const q = this.h(st, a[0]);
        if ((q.cls === 'obj' || q.cls === 'arr') && !q.acc) return NO;
        const ks = [...(q.props ?? [])].filter(([k]) => !q.hidden?.has(k));
        for (const [k] of q.acc ?? []) if (!q.hidden?.has(k)) ks.push([k, name.endsWith('s') && !name.endsWith('keys') && !name.endsWith('Keys') ? this.inside(() => this.get(st, a[0], k, false, null)) : undefined]);
        return this.array(st, ks.map(([k, v]) => (name.endsWith('values') ? v : name.endsWith('entries') ? this.array(st, [k, v]) : k)));
      }
      case 'Object.create': {
        if (!(a[1] instanceof Ref)) return NO;
        const o = this.inside(() => this.call(st, this.native(name), undefined, [a[0]], null));
        return this.call(st, this.native('Object.defineProperties'), undefined, [o, a[1]], null);
      }
      case 'Object.fromEntries': {
        const list = a[0] instanceof Ref ? this.h(st, a[0]) : null, o = this.object(st);
        for (const x of list?.cls === 'arr' ? this.itemsOf(list) : list?.map ? list.map.map((q) => this.array(st, q)) : []) { const q = x instanceof Ref ? this.h(st, x) : null; if (q?.cls === 'arr') this.set(st, o, this.key(this.at(q, 0)), this.at(q, 1), null); }
        return o;
      }
      case 'Set': case 'Map': case 'WeakSet': case 'WeakMap': {
        const q = a[0] instanceof Ref ? this.h(st, a[0]) : null, from: V[] | null = typeof a[0] === 'string' ? [...a[0]] : q?.cls === 'arr' ? this.itemsOf(q) : q?.cls === 'map' ? q.map!.map(([x, y]) => (q.kind.endsWith('Set') ? x : this.array(st, [x, y]))) : null;
        if (!isNew || !from) return NO;
        // 一个个放进去：重复的只留一个
        const m = this.inside(() => this.construct(st, this.native(name), [], null));
        for (const x of from) { const e = x instanceof Ref ? this.h(st, x) : null; this.inside(() => this.call(st, this.native(name + '.prototype.' + (name.endsWith('Set') ? 'add' : 'set')), m, name.endsWith('Set') ? [x] : e?.cls === 'arr' ? [this.at(e, 0), this.at(e, 1)] : [], null)); }
        return m;
      }
      case 'Object.getOwnPropertySymbols': return this.array(st, []);
      case 'Object.defineProperty': case 'Reflect.defineProperty': case 'Object.assign': {
        if (!(a[0] instanceof Ref)) return NO;
        const c = this.h(st, a[0]).cls;
        if (name !== 'Object.assign' && (c === 'glob' || c === 'nat')) { this.define(a[0], this.key(a[1]), a[2]); return name === 'Object.defineProperty' ? a[0] : true; }
        if (name === 'Object.assign' && (c === 'glob' || c === 'nat')) { for (const x of a.slice(1)) if (x instanceof Ref) for (const [k, v] of this.h(st, x).props ?? []) this.set(st, a[0], k, v, null); return a[0]; }
        if (c === 'fn' || c === 'bound') { if (name !== 'Object.assign') this.put.add(this.key(a[1])); else for (const x of a.slice(1)) if (x instanceof Ref) for (const k of this.h(st, x).props?.keys() ?? []) this.put.add(k); }
        // 读写器：机器没有记能不能列出来
        const d = name !== 'Object.assign' && a[2] instanceof Ref ? this.h(st, a[2]).props : null;
        if (d && (d.get('get') !== undefined || d.get('set') !== undefined)) { const w = this.w(st, a[0]), k = this.key(a[1]), had = w.acc?.get(k); w.props?.delete(k); (w.acc ??= new Map()).set(k, { ...had, ...(d.has('get') ? { get: d.get('get') } : {}), ...(d.has('set') ? { set: d.get('set') } : {}) }); if (!this.known(st, d.get('enumerable'))) (w.hidden ??= new Set()).add(k); return name === 'Object.defineProperty' ? a[0] : true; }
        // 只改标志、没有给值的（{ writable: false }）：原来的值还在
        if (d && !d.has('value')) {
          const k = this.key(a[1]), own = c === 'fn' && k === 'prototype' && this.inside(() => this.get(st, a[0], k, false, null)) instanceof Ref, w = this.w(st, a[0]);
          if (own || w.props?.has(k) || w.acc?.has(k) || (c === 'arr' && /^\d+$/.test(k) && Number(k) < this.lengthOf(w))) { if (d.has('enumerable')) { if (this.known(st, d.get('enumerable'))) w.hidden?.delete(k); else (w.hidden ??= new Set()).add(k); } return name === 'Object.defineProperty' ? a[0] : true; }
        }
        if (d) this.w(st, a[0]).acc?.delete(this.key(a[1]));
        return name === 'Object.defineProperty' && a[1] instanceof Ref ? this.call(st, this.native(name), undefined, [a[0], this.key(a[1]), a[2]], null) : NO;
      }
      case 'Object.isFrozen': return false;
      case 'Object.is': return a[0] instanceof Ref && a[1] instanceof Ref ? a[0].id === a[1].id : Object.is(a[0], a[1]);
      case 'Reflect.deleteProperty': return this.remove(a[0], a[1]);
      case 'Promise': {
        const p = this.thing('Promise@' + ++this.sideMemo.made, false);
        const path = this.things.get(p.id)!.path;
        try { this.inside(() => this.call(st, a[0], undefined, [this.thing(path + '.resolve', true), this.thing(path + '.reject', true)], null)); } catch (e) { if (!(e instanceof Thrown)) throw e; this.does(path + '.reject(' + this.text(e.v) + ')'); }
        return p;
      }
      case 'Function': {
        if (a.length === 1 && typeof a[0] === 'string' && /^\s*return\s+(?:this|globalThis|window|self)\s*;?\s*$/.test(a[0])) return NO;
        return this.compile(a.map(text));
      }
      case 'eval': {
        if (typeof a[0] !== 'string') return a[0];
        if (/^\s*this\s*;?\s*$/.test(a[0])) return this.globalRef;
        let free: Set<string> | null = null;
        try { const ast = parseCode(a[0]) as t.File; if (ast.program.body.length === 1 && t.isExpressionStatement(ast.program.body[0])) free = freeOf(new Unit(ast)); } catch { return this.fail(st, 'SyntaxError', ''); }
        // 用到了外面的变量、有好几句的：不知道它在哪个作用域里
        if (!free || [...free].some((k) => !(k in globalThis))) throw new Fail('用了 eval');
        return this.call(st, this.compile(['return (' + a[0].replace(/;\s*$/, '') + ')']), undefined, [], null);
      }
      case 'Proxy': throw new Fail('用了 Proxy');
      default:
    }
    if (/^(?:\w*Error)$/.test(name)) {
      if (typeof a[0] === 'string' && a[0].startsWith(CANNOT)) throw new Fail('调用了没翻出来的函数');
      return a[0] instanceof Ref ? this.error(name, text(a[0])) : NO;
    }
    if (name.startsWith('Date.prototype.')) return this.onDate(name.slice(15), s, a);
    // 基本类型的方法、Math 这些，参数里有对象：先变成基本类型
    if (PURE_CALLS.has(name) && !isNew && (refs || (name.includes('.prototype.') && s instanceof Ref))) {
      const method = name.includes('.prototype.'), want = method && name.startsWith('String') ? 'string' : 'number';
      let f: any = globalThis;
      for (const p of name.split('.')) f = f?.[p];
      if (typeof f !== 'function') return NO;
      try { return f.apply(method ? this.prim(s, want) : undefined, a.map((x) => this.prim(x, /^(?:Math|Number)\b/.test(name) ? 'number' : 'string'))) as Prim; } catch (e: any) { if (signal(e)) throw e; return this.fail(st, e?.name ?? 'Error', ''); }
    }
    return NO;
  }
  /** 别的内置函数：当成网页的函数，只比调用 */
  private other(h: H, rest: V[], isNew: boolean): V {
    if (['Proxy', 'ArrayBuffer', 'DataView', 'SharedArrayBuffer'].includes(h.nat)) throw new Fail('用了 ' + h.nat);
    const e: Thing = { path: h.nat, name: h.nat.slice(h.nat.lastIndexOf('.') + 1), of: '', call: true, use: null, by: 0 };
    this.byPath.set(h.nat, this.byPath.get(h.nat) ?? this.native(h.nat));
    return isNew ? this.ask(e, undefined, rest, true) : this.ask(e, rest[0], rest.slice(1), false);
  }
  /** Function(参数……, 代码)：真的编出来 */
  private compile(parts: string[]): V {
    const body = parts.pop() ?? '';
    let fn: t.Function;
    try { fn = ((parseCode('(function (' + parts.join(',') + '\n) {' + body + '\n})') as t.File).program.body[0] as t.ExpressionStatement).expression as t.FunctionExpression; } catch { throw new Thrown(this.error('SyntaxError', '（SyntaxError）')); }
    fn.start = null;
    this.code.adopt(fn, this.code.ast.program);
    const h = this.blank('fn');
    h.code = this.code.codeOf(fn); h.env = this.program;
    return this.alloc(this.st, h);
  }
  private regex(re: RegExp): Ref { const h = this.blank('obj'); h.re = re; return this.alloc(this.st, h); }
  /** 带 g、y 的正则记着上次找到哪 */
  private match(r: Ref, h: H, s: string): RegExpExecArray | null {
    const re = new RegExp(h.re!.source, h.re!.flags), keep = re.global || re.sticky;
    if (keep) re.lastIndex = Number(h.props?.get('lastIndex') ?? 0);
    const m = re.exec(s);
    if (keep) this.set(this.st, r, 'lastIndex', re.lastIndex, null);
    return m;
  }
  private found(m: RegExpExecArray | RegExpMatchArray): Ref {
    const r = this.array(this.st, [...m]), w = this.w(this.st, r);
    w.props = new Map<string, V>([['index', m.index ?? 0], ['input', m.input ?? '']]);
    if (m.groups) w.props.set('groups', this.freeze({ ...m.groups }));
    w.hidden = new Set(w.props.keys());
    return r;
  }
  private onText(m: string, s: string, a: V[]): Got {
    const st = this.st, re = a[0] instanceof Ref ? this.h(st, a[0]).re : null, by: string | RegExp = re ? new RegExp(re.source, re.flags) : String(this.prim(a[0], 'string'));
    try {
      if (m === 'split') return this.array(st, a[0] === undefined ? [s] : s.split(by as string, a[1] === undefined ? undefined : Number(this.prim(a[1], 'number'))));
      if (m === 'search') return s.search(by);
      if (m === 'match') { const r = s.match(a[0] === undefined ? '' : by); return r ? (re?.global ? this.array(st, [...r]) : this.found(r)) : null; }
      if (m === 'matchAll') return this.array(st, [...s.matchAll(re ? (by as RegExp) : new RegExp(by, 'g'))].map((r) => this.found(r)));
      const f = a[1], fn = f instanceof Ref && (this.things.get(f.id)?.call || ['fn', 'bound', 'nat'].includes(this.h(st, f).cls)), to: any = fn ? (...x: unknown[]): string => String(this.prim(this.inside(() => this.call(st, f, undefined, x.filter((y) => y === undefined || isPrim(y as V)) as V[], null)), 'string')) : String(this.prim(f, 'string'));
      return m === 'replace' ? s.replace(by, to) : (s as any).replaceAll(by, to);
    } catch (e: any) { if (signal(e)) throw e; return this.fail(st, e?.name ?? 'Error', ''); }
  }
  private date(a: V[]): Ref {
    const x = a.map((v) => this.prim(v)), h = this.blank('obj');
    h.kind = 'Date'; h.hidden = new Set(['\0t']);
    h.props = new Map<string, V>([['\0t', x.length ? +new (Date as any)(...x) : this.now()]]);
    return this.alloc(this.st, h);
  }
  private onDate(m: string, s: V, a: V[]): Got {
    const h = s instanceof Ref ? this.h(this.st, s) : null;
    if (h?.kind !== 'Date') return this.fail(this.st, 'TypeError', '');
    const d = new Date(h.props!.get('\0t') as number), f = (d as any)[m];
    if (typeof f !== 'function') return this.fail(this.st, 'TypeError', '');
    let r: any;
    try { r = f.apply(d, a.map((x) => this.prim(x))); } catch (e: any) { if (signal(e)) throw e; return this.fail(this.st, e?.name ?? 'Error', ''); }
    if (m.startsWith('set')) this.w(this.st, s as Ref).props!.set('\0t', +d);
    return r as Prim;
  }
  /** JSON.stringify 要的样子 */
  private json(v: V, deep: number): unknown {
    if (!(v instanceof Ref)) return v;
    if (deep > 40) throw new Thrown(this.error('TypeError', '（TypeError）'));
    const st = this.st, e = this.things.get(v.id), h = this.h(st, v);
    if (e?.call || h.cls === 'fn' || h.cls === 'bound' || (h.cls === 'nat' && !e)) return undefined;
    const own = h.props?.get('toJSON');
    if (own instanceof Ref && this.h(st, own).cls === 'fn') return this.json(this.inside(() => this.call(st, own, v, [''], null)), deep + 1);
    if (h.kind === 'Date') return new Date(h.props!.get('\0t') as number).toJSON();
    if (h.cls === 'arr' && !h.kind) return this.itemsOf(h).map((x) => this.json(x, deep + 1) ?? null);
    const out: Record<string, unknown> = e ? { '网页': e.path } : {};
    if (h.cls === 'arr') this.itemsOf(h).forEach((x, i) => { out[i] = x; });
    for (const k of [...(h.props?.keys() ?? []), ...(h.acc?.keys() ?? [])]) if (!h.hidden?.has(k)) { const x = this.json(h.acc?.has(k) ? this.inside(() => this.get(st, v, k, false, null)) : h.props!.get(k), deep + 1); if (x !== undefined) out[k] = x; }
    return out;
  }
}

// ── 岔路口 ──
/** 在翻出来的代码里每个岔路口放一个记号：执行到了就记下。没走到的不能算核对过。给出每个函数有哪几个记号 */
function plant(ast: t.File): Map<number, number[]> {
  const out = new Map<number, number[]>();
  let ids = 0;
  const call = (fn: number): t.Expression => { const id = ids++; (out.get(fn) ?? out.set(fn, []).get(fn)!).push(id); return t.callExpression(t.identifier(MARK), [t.numericLiteral(id)]); };
  const block = (s: t.Statement | null | undefined, fn: number): t.BlockStatement => { const b = t.isBlockStatement(s) ? s : t.blockStatement(s ? [s] : []); b.body.unshift(t.expressionStatement(call(fn))); return b; };
  const expr = (e: t.Expression, fn: number): t.Expression => t.sequenceExpression([call(fn), e]);
  const go = (n: any, fn: number): void => {
    if (!n || typeof n.type !== 'string') return;
    if (t.isFunction(n)) fn = n.start ?? -1;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach((x) => go(x, fn)); else go(v, fn); }
    if (t.isFunction(n)) { if (t.isBlockStatement(n.body)) block(n.body, fn); else n.body = expr(n.body as t.Expression, fn); return; }
    if (fn < 0) return;
    if (t.isIfStatement(n)) { n.consequent = block(n.consequent, fn); n.alternate = block(n.alternate, fn); } else if (t.isLoop(n)) n.body = block(n.body, fn);
    else if (t.isConditionalExpression(n)) { n.consequent = expr(n.consequent, fn); n.alternate = expr(n.alternate, fn); } else if (t.isLogicalExpression(n)) n.right = expr(n.right, fn);
    else if (t.isSwitchCase(n)) n.consequent.unshift(t.expressionStatement(call(fn))); else if (t.isCatchClause(n)) block(n.body, fn);
  };
  go(ast.program, -1);
  return out;
}
/** 代码里写死的字符串、数：拿来当参数，if (type === 'sign') 才走得到 */
function literals(ast: t.File): Prim[] {
  const out = new Set<Prim>(), go = (n: any): void => { if (!n || typeof n.type !== 'string' || out.size > 400) return; if (t.isStringLiteral(n) && n.value.length < 40) out.add(n.value); else if (t.isNumericLiteral(n)) out.add(n.value); for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); } };
  go(ast.program);
  return [...out];
}
/** 直接写名字用、脚本里又没有声明的变量。有 typeof x 的不算：那是在问有没有 */
function freeOf(u: Unit): Set<string> {
  const out = new Set<string>(), maybe = new Set<string>(), go = (n: any, p: any, k: string): void => {
    if (!n || typeof n.type !== 'string') return;
    if (t.isIdentifier(n) && t.isUnaryExpression(p, { operator: 'typeof' })) { maybe.add(n.name); return; }
    if (t.isIdentifier(n)) { if (!(t.isMemberExpression(p) && k === 'property' && !p.computed) && !((t.isObjectProperty(p) || t.isMethod(p)) && k === 'key' && !p.computed) && !t.isFunction(p) && !t.isVariableDeclarator(p, { id: n }) && !t.isLabeledStatement(p) && !t.isBreakStatement(p) && !t.isContinueStatement(p) && !out.has(n.name) && !u.resolve(u.scopeAround(n), n.name)) out.add(n.name); return; }
    for (const q of t.VISITOR_KEYS[n.type] ?? []) { const v = n[q]; if (Array.isArray(v)) v.forEach((x) => go(x, n, q)); else go(v, n, q); }
  };
  go(u.ast.program, null, '');
  for (const k of maybe) out.delete(k);
  return out;
}
/** 源码里看得出来的：往装着函数的变量上放的属性名 */
function badgesOf(ast: t.File): Set<string> {
  const fns = new Set<string>(), found: [string, string][] = [], go = (n: any): void => {
    if (!n || typeof n.type !== 'string') return;
    if (t.isVariableDeclarator(n) && t.isIdentifier(n.id) && t.isFunction(n.init)) fns.add(n.id.name);
    if (t.isFunctionDeclaration(n) && n.id) fns.add(n.id.name);
    if (t.isAssignmentExpression(n)) {
      if (t.isIdentifier(n.left) && t.isFunction(n.right)) fns.add(n.left.name);
      if (t.isMemberExpression(n.left) && t.isIdentifier(n.left.object)) { const k = n.left.property; if (t.isStringLiteral(k)) found.push([n.left.object.name, k.value]); else if (!n.left.computed && t.isIdentifier(k)) found.push([n.left.object.name, k.name]); }
    }
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
  };
  go(ast.program);
  return new Set(found.filter(([x, k]) => fns.has(x) && !USUAL.has(k)).map(([, k]) => k));
}
/** 用了 arguments、又改了参数的函数（不严格的时候两个连着变，机器里不连）：这里说一样，浏览器里不一定 */
function unsure(fn: t.Function): boolean {
  const names = new Set<string>(fn.params.flatMap((p) => Object.keys(t.getBindingIdentifiers(p as any))));
  let args = false, writes = false;
  const go = (n: any): void => {
    if (!n || typeof n.type !== 'string' || (t.isFunction(n) && !t.isArrowFunctionExpression(n) && n !== fn)) return;
    if (t.isIdentifier(n, { name: 'arguments' })) args = true;
    if (t.isAssignmentExpression(n) && Object.keys(t.getBindingIdentifiers(n.left as any)).some((k) => names.has(k))) writes = true;
    if (t.isUpdateExpression(n) && t.isIdentifier(n.argument) && names.has(n.argument.name)) writes = true;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(go); else go(v); }
  };
  go(fn.body);
  return args && writes;
}
/** 字节码是从网页读来的：读那个变量的地方，都换成读到的值 */
function give(ast: t.File, values: Record<string, unknown>, at: number | undefined): void {
  const unit = new Unit(ast), names = new Set(Object.keys(values));
  let here: t.Node = ast.program;
  for (let n: t.Node | null = at === undefined ? null : ast.program; n;) { const kids: t.Node[] = (t.VISITOR_KEYS[n.type] ?? []).flatMap((k) => (n as any)[k] ?? []); here = n; n = kids.find((k) => k && typeof k.start === 'number' && k.start <= at! && at! < k.end!) ?? null; }
  const from = unit.scopeAround(here), want = new Map<string, string>();
  for (const k of names) { const r = unit.resolve(from, k); if (r) want.set(k, r.scope.layout.id + ':' + r.slot); }
  const todo: (() => void)[] = [];
  const go = (n: any): void => {
    if (!n || typeof n.type !== 'string') return;
    for (const k of t.VISITOR_KEYS[n.type] ?? []) {
      const v = n[k], each = (x: any, put: (y: t.Expression) => void): void => {
        if (!t.isIdentifier(x) || !names.has(x.name)) { go(x); return; }
        // 声明、赋给它、属性名：不是读
        if ((t.isMemberExpression(n) && k === 'property' && !n.computed) || ((t.isObjectProperty(n) || t.isObjectMethod(n) || t.isClassMethod(n)) && k === 'key' && !n.computed) || (t.isVariableDeclarator(n) && k === 'id') || (t.isAssignmentExpression(n) && k === 'left') || t.isUpdateExpression(n) || (t.isFunction(n) && k !== 'body') || t.isCatchClause(n) || t.isLabeledStatement(n) || t.isBreakStatement(n) || t.isContinueStatement(n) || t.isClass(n)) return;
        const r = unit.resolve(unit.scopeAround(x), x.name);
        if (r && want.get(x.name) === r.scope.layout.id + ':' + r.slot) todo.push(() => { if (t.isObjectProperty(n)) n.shorthand = false; put(t.callExpression(t.identifier(GIVEN), [t.stringLiteral(x.name)])); });
      };
      if (Array.isArray(v)) v.forEach((x, i) => each(x, (y) => { v[i] = y; })); else each(v, (y) => { n[k] = y; });
    }
  };
  go(ast.program);
  for (const f of todo) f();
}

// ── 两边一起走 ──
const CHARS = ['abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', '0123456789', '0123456789abcdef', 'a=1&b=2&c=%20x/?:', ' ,.;{}"\\\n\t<>', '中文字é€😀'];
/** 照着用法造一个参数。small：这个函数跑得太久过几次，越多给得越小 */
function typed(u: Use | null, d: Dice, lits: Prim[], small: number, deep = 0): Arg {
  const any = (): Arg => d.pick<() => Arg>([() => undefined, () => null, () => true, () => false, () => 0, () => 1, () => d.int(20), () => -1 - d.int(300), () => d.int(small ? 50 : 2 ** 31), () => d.next() * 100, () => NaN, () => '', str, str, str, () => ({ list: [] }), () => ({ list: Array.from({ length: 1 + d.int(5) }, () => d.int(256)) }), () => ({ list: [str(), str()] }), () => ({ obj: [['a', d.int(9)], ['b', str()], ['id', d.int(99)]] }), () => (lits.length ? d.pick(lits) : 7), () => ({ page: 'obj@' + d.int(1e6), use: null, call: false }), () => ({ page: 'fn@' + d.int(1e6), use: null, call: true })])();
  const str = (): string => { if (lits.length && d.chance(0.15)) { const l = lits.filter((x) => typeof x === 'string'); if (l.length) return d.pick(l) as string; } const c = [...(d.chance(0.3) ? CHARS.join('') : d.pick(CHARS))]; return Array.from({ length: small ? d.int(small > 1 ? 4 : 7) : d.chance(0.1) ? 60 + d.int(80) : d.int(24) }, () => d.pick(c)).join(''); };
  const num = (): number => (small ? d.int([20, 12, 7, 4][Math.min(3, small)]) : d.chance(0.6) ? d.int(20) : d.chance(0.5) ? d.int(256) : d.chance(0.5) ? d.int(2 ** 32) : d.chance(0.6) ? -d.int(1000) : d.next() * 1000);
  if (!u || d.chance(0.1)) return any();
  if (u.same.size && d.chance([...u.same].every((x) => x === null || x === undefined) ? 0.25 : 0.5)) return d.pick([...u.same]);
  if (u.fn && !u.keys.size) return { page: 'fn@' + d.int(1e6), use: null, call: true };
  const list = (): Arg => { const item = u.item, n = d.int(small > 1 ? 3 : small ? 5 : 9); return item && (item.keys.size || item.text || item.list || item.both) && deep < 4 ? { list: Array.from({ length: n }, () => typed(item, d, lits, small, deep + 1)) } : d.chance(0.25) ? { list: Array.from({ length: n }, () => d.int(256)), kind: 'Uint8Array' } : { list: Array.from({ length: n }, () => (d.chance(0.8) ? d.int(256) : any())) }; };
  const names = (): string[] => Array.from(new Set(Array.from({ length: d.int(6) }, () => { const l = lits.filter((x) => typeof x === 'string' && x); return l.length && d.chance(0.5) ? String(d.pick(l)) : 'k' + d.int(9); }))), word = (): Arg => (lits.length && d.chance(0.4) ? d.pick(lits) : typed(u.item, d, lits, small, deep + 1));
  const kinds: [number, () => Arg][] = [[u.each * 4, () => ({ obj: names().map((k): [string, Arg] => [k, word()]) })], [u.text * 3, str], [u.list * 3, list], [u.both, () => (u.text > u.list ? str() : u.list > u.text ? list() : d.chance(0.5) ? str() : list())], [u.num * 3, num], [u.prim, () => (d.chance(0.5) ? str() : num())], [u.keys.size * 2, () => (deep > 4 ? {} as never : { obj: [...u.keys].filter(() => d.chance(0.92)).map(([k, v]): [string, Arg] => [k, typed(v, d, lits, small, deep + 1)]) })]];
  const all = kinds.reduce((s, [w]) => s + w, 0);
  if (!all) return any();
  let at = d.next() * all;
  for (const [w, f] of kinds) { at -= w; if (at < 0) return f(); }
  return any();
}

/** 参数写成代码 */
function shown(a: Arg): string {
  if (a === null || typeof a !== 'object') return typeof a === 'string' ? JSON.stringify(a) : typeof a === 'bigint' ? a + 'n' : Object.is(a, -0) ? '-0' : String(a);
  if ('page' in a) return '《' + a.page.replace(/@.*/, '') + '》';
  if ('obj' in a) return '{' + a.obj.map(([k, v]) => JSON.stringify(k) + ': ' + shown(v)).join(', ') + '}';
  return a.kind ? 'new ' + a.kind + '([' + a.list.map(shown).join(', ') + '])' : '[' + a.list.map(shown).join(', ') + ']';
}
function nameOf(u: Unit, fn: t.Node): string {
  if ((t.isFunctionExpression(fn) || t.isFunctionDeclaration(fn)) && fn.id) return fn.id.name;
  const p = u.parentOf(fn);
  return t.isVariableDeclarator(p) && t.isIdentifier(p.id) ? p.id.name : t.isObjectProperty(p) && t.isIdentifier(p.key) ? p.key.name : t.isAssignmentExpression(p) && t.isIdentifier(p.left) ? p.left.name : t.isAssignmentExpression(p) && t.isMemberExpression(p.left) && t.isIdentifier(p.left.property) ? p.left.property.name : 'f';
}

export function verifyVm(original: string, translated: string, opts: VerifyOptions = {}): VerifyResult {
  const end = Date.now() + (opts.ms ?? 4000), out: VerifyResult = { ran: new Map(), cover: new Map(), diff: null, rounds: 0, stuck: '' };
  const a0 = parseCode(original) as t.File, b0 = parseCode(translated) as t.File;
  const held = opts.values && Object.keys(opts.values).every((k) => k.includes('@')) ? plantValues(a0, opts.values).given : null;
  if (opts.values && !held) give(a0, opts.values, opts.at);
  const lits = literals(b0), fns = new Map<t.Node, number>(), doubt = new Set<t.Node>(), marks = plant(b0), ua = new SafeUnit(a0, original), ub = new SafeUnit(b0, translated), owner = new Map<number, number>();
  const list = (n: any): void => { if (!n || typeof n.type !== 'string') return; if (t.isFunction(n) && typeof n.start === 'number') { fns.set(n, n.start); if (unsure(n)) doubt.add(n); } for (const k of t.VISITOR_KEYS[n.type] ?? []) { const v = n[k]; if (Array.isArray(v)) v.forEach(list); else list(v); } };
  list(b0.program);
  for (const [fn, ids] of marks) { out.cover.set(fn, { hit: 0, all: ids.length }); for (const id of ids) owner.set(id, fn); }
  const focus = opts.focus ? new Set(opts.focus) : null, reached = new Set<number>(), uses = new Map<number, Use[]>(), slow = new Map<number, number>(), badges = badgesOf(a0), bare = new Set([...freeOf(ua), ...freeOf(ub)]);
  ua.twin = ub; ub.twin = ua;
  const words = new Set<Prim>(lits);
  let again = 0, doing = '';
  const open = (): boolean => [...(focus ?? marks.keys())].some((fn) => (out.ran.get(fn) ?? 0) < 2 || out.cover.get(fn)!.hit < out.cover.get(fn)!.all);
  /** 一共做多少步：同一份脚本每次核对到的一样多，机器忙不忙都一样；时间只是保底 */
  let budget = (opts.ms ?? 4000) * 5000;
  /** 从头执行另算，不占调用的：京东一次要两千多万步 */
  let starts = budget;
  // 函数少的用不着那么多：新的地方多半在前一半就走到了
  if (focus) budget = Math.min(budget, 60_000_000, 20_000_000 + 400_000 * focus.size);
  /** 停不下来的调用一共花掉的；调用了多少次没有走到新的地方 */
  let wasted = 0, quiet = 0;
  /** 又调用了这么多次还没有走到新的地方：剩下的岔路多半走不到，不再耗下去 */
  /**
   * 这一次最多做多少步。多数函数已经走过的：停不下来的早点放手。走过的还很少的：里面的函数要等它执行完才造得出来
   * （阿里云：调用一次 runStreamCodec 要把整段字节码执行一遍），多给些
   */
  const most = (id: number): number => {
    const few = !!focus && [...focus].filter((x) => out.ran.has(x)).length < focus.size / 2, n = slow.get(id) ?? 0;
    if (wasted > full * (few ? 0.8 : 0.3)) return Math.min(budget, 300_000);
    return Math.min(budget, out.ran.get(id) ? (few ? 4_000_000 : 1_200_000) : few ? Math.max(800_000, Math.min(budget / 2, 800_000 * 5 ** n)) : 800_000 * 2 ** Math.min(2, n));
  };
  const tired = (): boolean => !!focus && quiet > 260 + 2 * focus.size;

  let A!: Side, B!: Side;
  /** 两边各走一步。都走完、一样：算数；走不下去：都退回去 */
  const step = (limit: number, run: (s: Side) => void, node: t.Node | null, rough = 0): boolean => {
    const ka = A.keep(), kb = B.keep();
    A.rough = B.rough = rough;
    B.expect = A.log; B.calling = node; B.entered.clear(); B.hits.clear();
    let used = 0;
    try {
      A.fuel = limit; A.deadline = B.deadline = end;
      run(A);
      used = limit - A.fuel;
      const most = B.fuel = used * 3 + 200_000;
      try { run(B); } catch (e) { if (e instanceof Fail && (e.what === '执行的步数太多' || e.what === '函数套得太深')) throw new Differ(B.where(), '原来的执行完了，翻出来的停不下来'); throw e; }
      used += most - B.fuel;
      if (B.log.length < A.log.length) throw new Differ(B.where(), '翻出来的少做了一件事：' + cut(plain(A.log[B.log.length]), 0));
    } catch (e) {
      if (!(e instanceof Fail || e instanceof Unsupported || e instanceof RangeError)) throw e;
      budget -= limit - Math.max(0, A.fuel); wasted += limit - Math.max(0, A.fuel); quiet++;
      A.back(ka); B.back(kb);
      out.stuck ||= e instanceof Fail ? e.what : e instanceof Unsupported ? e.message : '套得太深';
      return false;
    }
    budget -= used; quiet++;
    for (const w of A.met) if (!words.has(w) && lits.length < 700) { words.add(w); lits.push(w); }
    for (const [n, k] of B.entered) { const fn = fns.get(n); if (fn !== undefined && !doubt.has(n)) out.ran.set(fn, (out.ran.get(fn) ?? 0) + k); }
    for (const id of B.hits) if (!reached.has(id)) { reached.add(id); const fn = owner.get(id)!; out.cover.get(fn)!.hit++; news = true; quiet = 0; }
    return true;
  };
  let news = false;
  /** 最外层声明的名字两边都有的（网页里就是全局变量）：函数配成一对，之后也调用；对象看它里面的 */
  const pair = (x: V, y: V, homes: [Ref | null, Ref | null], deep: number): void => {
    if (!(x instanceof Ref) || !(y instanceof Ref) || deep > 3 || A.sideMemo.order.has(x.id) || B.sideMemo.order.has(y.id)) return;
    const p = A.h(A.st, x), q = B.h(B.st, y), f = p.cls === 'fn' || p.cls === 'bound';
    if (f !== (q.cls === 'fn' || q.cls === 'bound') || (!f && (p.cls !== 'obj' || q.cls !== 'obj'))) return;
    if (f) { A.number(x, true, homes[0]); B.number(y, true, homes[1]); }
    for (const [k, v] of p.props ?? []) if (q.props?.has(k) && k !== 'constructor') pair(v, q.props.get(k), [x, y], deep + 1);
  };
  /**
   * 在源码同一处造的，凭哪个值分得开：每个函数都有、又各不相同的才行。有好几个的，造好以后还会变的（解释器自己的局部变量、调用次数）
   * 到时候对不上，所以等造出来了再挑对得上最多的那个
   */
  const births = new Map<number, { all: Origin[]; keys: { i: number | string; by: Map<Prim, number> }[] }>();
  for (const at of new Set((opts.inner ?? []).map((x) => x.at))) {
    const all = opts.inner!.filter((x) => x.at === at), kinds = new Map<number | string, Map<Prim, number>>();
    for (const x of all) for (const [i, v] of x.slots) (kinds.get(i) ?? kinds.set(i, new Map()).get(i)!).set(v, x.fn);
    births.set(at, { all, keys: [...kinds].filter(([, by]) => by.size === all.length).map(([i, by]) => ({ i, by })) });
  }
  const homes = new Set((opts.inner ?? []).map((x) => x.fn));
  /** 原来那边造过的函数，各是翻出来的哪一个；说不准的不算 */
  const known = (): Map<number, Ref[]> => {
    const out2 = new Map<number, Ref[]>(), by = new Map<number, Ref[]>(), put = (fn: number | undefined, r: Ref): void => { if (fn !== undefined) (out2.get(fn) ?? out2.set(fn, []).get(fn)!).push(r); };
    for (const r of A.sideMemo.born) { const at = A.h(A.st, r).code!.node.start!; (by.get(at) ?? by.set(at, []).get(at)!).push(r); }
    const read = (r: Ref, i: number | string): V => { const h = A.h(A.st, r); return typeof i === 'string' ? h.props?.get(i) : h.env ? A.h(A.st, h.env).list?.[i] : undefined; };
    for (const [at, refs] of by) {
      const b = births.get(at);
      if (!b) continue;
      if (b.all.length === 1) { for (const r of refs) put(b.all[0].fn, r); continue; }
      const best = b.keys.map((k) => ({ k, n: new Set(refs.map((r) => k.by.get(read(r, k.i) as Prim)).filter((x) => x !== undefined)).size })).sort((x, y) => y.n - x.n)[0];
      if (best?.n) { for (const r of refs) put(best.k.by.get(read(r, best.k.i) as Prim), r); continue; }
      // 没有一个值单独分得开：几个值都对得上、又只有一个这样的
      for (const r of refs) { const fit = b.all.filter((x) => x.slots.every(([i, v]) => Object.is(read(r, i), v))), most = Math.max(...fit.map((x) => x.slots.length)), same = fit.filter((x) => x.slots.length === most); if (same.length === 1) put(same[0].fn, r); }
    }
    return out2;
  };
  /** 里面的函数也拿来调用：两边造过的次数一样多的，头一个、最后一个配成一对 */
  const adopt = (): void => {
    const x = known(), y = new Map<number, Ref[]>();
    for (const r of B.sideMemo.born) { const fn = B.h(B.st, r).code!.node.start!; (y.get(fn) ?? y.set(fn, []).get(fn)!).push(r); }
    for (const [fn, list] of y) {
      const other = x.get(fn), c = out.cover.get(fn);
      if (!other || other.length !== list.length || ((out.ran.get(fn) ?? 0) > 1 && c && c.hit === c.all)) continue;
      for (const i of new Set([0, list.length - 1])) if (!A.sideMemo.order.has(other[i].id) && !B.sideMemo.order.has(list[i].id)) { A.number(other[i], true, null); B.number(list[i], true, null); }
    }
  };
  /**
   * 脚本从头执行完的样子：从头执行很费的（解释器解开几十万格字节码），后面几轮不再从头来，接着这里用别的种子调用。
   * 每一轮的网页不一样，有的缺东西，脚本半路就抛错了：留下走得最远的那一次
   */
  let ready: { A: Side; B: Side; a: Shot; b: Shot; cost: number; far: number; whole: boolean } | null = null;
  const full = budget;
  for (let idle = 0; idle < (budget > full * 0.7 ? 7 : 3) && out.rounds < (opts.rounds ?? 100) && budget > 0 && Date.now() < end && !tired() && (out.rounds < 2 || (out.rounds < 5 && budget > full * 0.6) || open()); out.rounds++) {
    try {
      const seed = (opts.seed ?? 1) * 1000 + out.rounds;
      news = false;
      doing = '';
      if (ready && (ready.cost > starts || (ready.cost > full * 0.03 && (ready.whole || out.rounds > 1)))) {
        ({ A, B } = ready);
        A.restore(ready.a); B.restore(ready.b);
        A.seed = B.seed = seed;
      } else {
        A = new Side(ua, seed, out.rounds, badges, bare); B = new Side(ub, seed, out.rounds, badges, bare); B.fair = A.asked;
        if (held) A.held = B.held = held; else if (opts.values) A.given = opts.values;
        A.scopeThis = !!opts.scopeThis; A.zeroThis = !!opts.zeroThis;
        if (births.size) { A.watch = new Set(births.keys()); B.watch = homes; }
        const had = budget, done = step(starts, (s) => s.top(), null), cost = had - budget;
        budget = had; starts -= cost;
        if (!done) { idle++; continue; }
        const far = A.sideMemo.born.length * 50 + A.log.length;
        if (!ready || far > ready.far) ready = { A, B, a: A.shot(), b: B.shot(), cost, far, whole: !A.log.some((x) => x.startsWith('脚本抛出')) };
      }
      const sa = ua.scopeOf(a0.program), sb = ub.scopeOf(b0.program), names = (s: Side, u: SafeUnit, k: string): V => s.h(s.st, s.outerEnv(u.scopeOf(u.ast.program).layout)).list![u.scopeOf(u.ast.program).names.get(k)!];
      for (const k of sa.names.keys()) if (sb.names.has(k)) pair(names(A, ua, k), names(B, ub, k), [null, null], 0);
      // 交出去的函数一遍遍调用。同一段代码造出来的很多个，只挑几个
      const turns: number[] = [], same = new Map<t.Node, number>();
      for (let pass = 0; pass < 7 && budget > 0 && Date.now() < end && !tired(); pass++) {
        if (pass && births.size) adopt();
        for (let i = 0; i < B.sideMemo.fns.length && i < 3000 && budget > 0 && Date.now() < end && !tired(); i++) {
          const ref = B.sideMemo.fns[i].f, h = B.h(B.st, ref), node: t.Node | null = h.code?.node ?? null, fn = node ? fns.get(node) : undefined, turn = turns[i] ?? 0;
          if (focus && fn !== undefined && !focus.has(fn) && (pass > 1 || !open())) continue;
          if (turn > pass || (node && (same.get(node) ?? 0) > 12)) continue;
          turns[i] = turn + 1;
          if (node) same.set(node, (same.get(node) ?? 0) + 1);
          opts.onStep?.(focus ? [...out.ran.keys()].filter((x) => focus.has(x)).length : out.ran.size);
          const params = h.code?.params ?? 2, d = new Dice([seed, fn, i, turn].join()), id = fn ?? -1, known = uses.get(id) ?? [];
          uses.set(id, known);
          while (known.length < params) known.push(new Use());
          // 第一次：什么都能问的假对象；之后照用法造
          const probe = turn === 0 || (turn === 3 && d.chance(0.5)), tag = '@' + out.rounds + '_' + i + '_' + turn;
          const args: Arg[] = Array.from({ length: params + (d.chance(0.2) ? 1 : 0) }, (_x, k) => (probe ? { page: '参数' + (k + 1) + tag, use: known[k] ?? null, call: true, keys: lits.length ? [...new Set(Array.from({ length: 3 }, () => String(d.pick(lits))))] : ['k1', 'k2'] } : typed(known[k] ?? null, d, lits, slow.get(id) ?? 0)));
          if (!probe && args.length > 1 && d.chance(0.15)) args[1 + d.int(args.length - 1)] = args[0];
          if (!probe && d.chance(0.12)) args.pop();
          const how = B.sideMemo.fns[i].home && d.chance(0.6) ? 'method' : probe ? 'page' : d.chance(0.2) ? 'new' : d.chance(0.3) ? 'page' : 'plain';
          doing = (how === 'new' ? 'new ' : '') + (node ? nameOf(ub, node) : 'f') + '(' + args.map(shown).join(', ') + ')';
          // 一次也没走完过的：多给些步数再试
          if (!step(most(id), (s) => s.invoke(i, args, how, { page: 'this' + tag, use: null, call: false }), node, turn < 2 ? 0 : d.chance(0.3) ? 0.4 : 0.02)) slow.set(id, (slow.get(id) ?? 0) + 1);
        }
      }
      idle = news ? 0 : idle + 1;
      for (const k of [...A.put, ...B.put]) if (!USUAL.has(k)) badges.add(k);
      if (opts.log) opts.log.splice(0, opts.log.length, ...A.log);
    } catch (e) {
      if (!(e instanceof Differ)) throw e;
      // 刚知道还有别的记号：前面答错了，这一轮重来
      const more = [...A.put, ...B.put].filter((k) => !USUAL.has(k) && !badges.has(k));
      if (!more.length || again++ > 2) { out.diff = { fn: e.fn, why: e.why, call: doing }; if (opts.log) opts.log.splice(0, opts.log.length, ...A.log.slice(0, B.log.length + 1)); break; }
      for (const k of more) badges.add(k);
    }
  }
  return out;
}

/**
 * 混淆器的取字符串函数返回什么。它第一次调用时把自己换掉，字符串表还要先转到位，只看源码算不出来：只执行它用得到的那几句
 * （声明、转表的立即执行函数），再调用它。fn：这个函数的声明在源码里的开头
 */
export function decoded(original: string, asks: readonly { fn: number; args: Prim[] }[]): (string | null)[] {
  const ast = parseCode(original) as t.File, unit = new SafeUnit(ast, original), out: (string | null)[] = asks.map(() => null), fns = new Map<number, t.FunctionDeclaration>(), none = new Set<string>();
  const each = (n: any, f: (n: any) => void): void => { if (!n || typeof n.type !== 'string') return; f(n); for (const k of t.VISITOR_KEYS[n.type] ?? []) { const q = n[k]; if (Array.isArray(q)) q.forEach((x) => each(x, f)); else each(q, f); } };
  each(ast.program, (n) => { if (t.isFunctionDeclaration(n) && n.id) fns.set(n.start!, n); });
  // 真的取字符串函数问得最多，先来；别的（拿写死的数调用的普通函数）只试一小会儿
  const often = new Map<number, number>();
  for (const x of asks) often.set(x.fn, (often.get(x.fn) ?? 0) + 1);
  for (const [turn, [at]] of [...often].sort((a, b) => b[1] - a[1]).slice(0, 12).entries()) {
    const f = fns.get(at), home = f && unit.parentOf(f), list = t.isProgram(home) ? home.body : t.isBlockStatement(home) ? home.body : null;
    if (!f || !list) continue;
    const scope = unit.scopeAround(f), names = new Set([f.id!.name]), run = new Set<t.Statement>([f]);
    const uses = new Map(list.map((x) => { const u = new Set<string>(); if ((x.end ?? 0) - (x.start ?? 0) <= 60_000) each(x, (y) => { if (t.isIdentifier(y) && scope.names.has(y.name) && !u.has(y.name) && unit.resolve(unit.scopeAround(y), y.name)?.scope === scope) u.add(y.name); }); return [x, u] as const; }));
    // 它用到的、同一层声明的；再加上动那张表的语句（转表的）：只用着这些、又不是只调用了取字符串函数。别的是程序自己的代码，不执行
    for (let n = -1; n !== names.size;) {
      n = names.size;
      for (const x of list) { const made = t.isFunctionDeclaration(x) ? [x.id?.name] : t.isVariableDeclaration(x) ? x.declarations.flatMap((d) => Object.keys(t.getBindingIdentifiers(d.id))) : []; if (run.has(x) || made.some((y) => y && names.has(y))) { run.add(x); for (const y of uses.get(x)!) names.add(y); } }
    }
    for (const x of list) { const u = uses.get(x)!; if (t.isExpressionStatement(x) && [...u].every((y) => names.has(y)) && [...u].some((y) => y !== f.id!.name)) run.add(x); }
    const order = [...list.filter((s) => run.has(s) && t.isFunctionDeclaration(s)), ...list.filter((s) => run.has(s) && !t.isFunctionDeclaration(s))], A = new Side(unit, 7919, 0, none, new Set());
    A.fuel = turn ? 200_000 : 12_000_000;
    try {
      A.some(scope, order, f.id!.name);
      for (const [k, x] of asks.entries()) {
        if (x.fn !== at) continue;
        const r = A.askFn(A.some(scope, [], f.id!.name), x.args);
        // 问过网页（环境、时间、随机数）、对外做过事的：真的网页里不一定是这个，不给
        if (A.asked.size || A.log.length || A.sideMemo.rolls || A.sideMemo.ticks) break;
        if (typeof r === 'string') out[k] = r;
      }
    } catch (e) { if (!(e instanceof Fail || e instanceof Unsupported || e instanceof Thrown || e instanceof RangeError)) throw e; }
  }
  return out;
}
