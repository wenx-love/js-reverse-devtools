/**
 * 2027-01-01 JSVMP 升级第 3 步：停在取指语句时，把字节码、常量表、函数表照原样抄成一份数据。这里是在页面里求值的表达式（只读，
 * throwOnSideEffect 下求值）、计划和结果的格式、读回来以后的解码。不依赖 Babel：后台（service worker）也用它。
 * 停下、撤断点、继续见 extension/debugger/vm-reader.ts。
 *
 * 抄的时候页面停着，所以那时只做一件事：把值写成一段文字，放在一个临时对象里，只把它的编号交给调试器，马上继续；文字再分段取走。
 *
 * V8 的只读求值（2027-01-01 实测，Node 22、Chrome 159）：
 *   - 慢在调用：每调用一次函数（页面的、自带的都算）8～12 微秒，循环里的一步不到 0.1 微秒。逐个值调几个函数的写法，六万条 [操作码, a, b] 要停 7 秒。
 *     所以先用不调用函数的循环看一遍，JSON 写不了的记下来，整份交给一次 JSON.stringify（快的那份，FAST）；
 *   - 拒绝时整条求值作废，表达式里接不住。拒绝的有：对类型化数组用 Array.from、Object.prototype.toString（它的类型标签是个 getter），
 *     symbol.description，带回调的 replace。还有两种按整个函数的字节码判断，那一句没有执行到也算：写外面两层变量的；
 *     for (k in v) 里读 v[k] 的（Chrome 159 拒绝，Node 22 不拒绝：新的 V8 给它单独一条字节码，先写 h = k 再读 v[h] 也认得出），所以先把键收进数组。
 *     快的那份被拒绝时结果还是对的，只是慢十几倍，单元测试看不出来：改了这里要跑 scripts/p57-vm-read-check.ts；
 *   - 有副作用的 getter 也会让整条作废：这时换仔细的那份再来（CAREFUL，用描述符读属性，不碰 getter）。有环的也用它。
 */

// ── 计划和结果 ──

/**
 * 要抄的一样东西。
 *   expr：页面里的写法，在停下的那一帧里只读求值；
 *   name、skip：停下那一帧的作用域链上叫这个名字的变量，从里往外数，跳过前 skip 个有这个名字的作用域（抖音的循环里有个局部变量 z，
 *   盖住了外面的函数表 z）。没有那么多就报「没找到」，不拿别的作用域的顶替
 */
export type VmReadTarget = ({ key: string; expr: string } | { key: string; name: string; skip: number }) & { /** 读不到也算读成了 */ extra?: boolean };

export interface VmReadLimits { /** 一项最多抄多少个值 */ nodes: number; /** 最多几层 */ depth: number; /** 一项的 JSON 文字最多多长 */ chars: number }
export const VM_READ_LIMITS: VmReadLimits = { nodes: 4_000_000, depth: 14, chars: 20_000_000 };

export interface VmReadPlan {
  /** 取指语句，CDP 坐标 */
  at: { scriptId: string; lineNumber: number; columnNumber: number };
  condition?: string;
  items: VmReadTarget[];
  /** 最多等多久，它还没有执行到取指语句就算了 */
  maxMs: number;
  /** 页面最多停多久；到时还没抄的写明没有读，不猜 */
  maxPauseMs: number;
  limits?: VmReadLimits;
}

/**
 * 后台交给面板的：文字还没有解开（扩展的端口只传 JSON，undefined、NaN、bigint 传不过去）。面板用 decodeVmRead 解开
 */
export interface VmReadRaw { ok: boolean; reason?: string; /** 页面停了多久（毫秒） */ pausedMs: number; items: Record<string, { text?: string; error?: string }> }

/** cut：太深、太多，没有抄完的第一处（路径，如 "[3].code"） */
export interface VmReadItem { value?: VmValue; error?: string; cut?: string }
export interface VmReadResult { ok: boolean; reason?: string; pausedMs: number; values: Record<string, VmReadItem> }

/** 普通数据照原样（数组的空位是 undefined，类型化数组是普通数组）；写不成数据的是 VmSpecial */
export type VmValue = number | string | boolean | null | undefined | bigint | VmValue[] | { [k: string]: VmValue } | VmSpecial;
export class VmSpecial {
  constructor(
    /** object：浏览器自带的对象，或类的实例（带 fields）；ref：环，里面又是外面的那个对象；cut：太深、太多，没有抄 */
    readonly kind: 'function' | 'symbol' | 'getter' | 'object' | 'ref' | 'cut',
    /** 函数名、类名；ref 是外面那个对象的路径，最外层是 "" */
    readonly name: string,
    /** 类的实例自己的属性 */
    readonly fields?: { [k: string]: VmValue },
  ) {}
}

// ── 页面里的抄写 ──

/** 一个值：能直接写成 JSON 的过；对象排进队里；写不了的记下来（在哪个容器、哪个键、是什么）。k 是键的写法 */
const each = (k: string): string => `x=v[${k}];t=typeof x;
      if(t==="number"){if(x-x!==0||x===0&&1/x<0){m[w++]=q;m[w++]=${k};m[w++]="n";m[w++]=x===0?"-0":""+x}}
      else if(t==="string")C+=x.length;
      else if(t==="object"){if(x!==null){Q[n]=x;U[n]=q;Y[n]=${k};n++}}
      else if(t!=="boolean"){
        m[w++]=q;m[w++]=${k};
        if(t==="undefined"){m[w++]="u";m[w++]=0}
        else if(t==="function"){if(${k}==="toJSON")return null;m[w++]="function";m[w++]=typeof x.name==="string"?x.name:""}
        else if(t==="bigint"){m[w++]="g";m[w++]=""+x;e[z++]=q;e[z++]=${k}}
        else{m[w++]="symbol";m[w++]=String(x).slice(7,-1)}
      }`;

/**
 * 快的那份：V → { s: 文字 }；办不到的（有环、太大、有 toJSON）返回 null，换仔细的。
 * Q 是排着队的容器（数组、对象），U、Y 是它在哪个容器的哪个键里；m 是记下来的；e 是不能让 JSON.stringify 碰到的位置（浏览器自带的对象、bigint、
 * 类型化数组），写之前把它外面几层各复制一份，那个位置换成 null。别的网站框架里来的数组、对象，构造函数不是这里的：认出一个就记住（AC、OC）
 */
const fast = (l: VmReadLimits): string => `function(V){
  var J=JSON.stringify,O=Object,A=Array,H=O.prototype,L=A.prototype.slice,k;
  if(H.toJSON!==undefined||A.prototype.toJSON!==undefined)return null;
  for(k in H)return null;
  var Q=[[V]],U=[-1],Y=[0],q=0,n=1,level=1,depth=-1,N=0,C=0,m=[],w=0,e=[],z=0,AC=A,OC=O,cp=[],v,x,t,i,c,a,h,arr,ks;
  while(q<n){
    if(q===level){level=n;if(++depth>${l.depth})return null}
    v=Q[q];c=v.constructor;arr=c===A||c===AC;ks=null;
    if(!arr&&c!==O&&c!==OC&&c!==undefined){
      if(A.isArray(v)){arr=true;AC=c}
      else{
        h=O.getPrototypeOf(v);
        if(h===null||O.getPrototypeOf(h)===null){if(h!==null&&h.constructor===c)OC=c}
        else{
          t=typeof c==="function"&&typeof c.name==="string"?c.name:"Object";
          m[w++]=U[q];m[w++]=Y[q];
          if(ArrayBuffer.isView(v)&&v.length!==undefined){
            x=L.call(v);N+=x.length;
            if(typeof x[0]==="bigint")for(i=0;i<x.length;i++)x[i]=""+x[i];
            m[w++]="t";m[w++]=[t,x];
          }else if(typeof c!=="function"||v.toJSON!==undefined||/\\{\\s*\\[native code\\]\\s*\\}\\s*$/.test(Function.prototype.toString.call(c))){m[w++]="object";m[w++]=t}
          else{m[w++]="i";m[w++]=t;ks=O.keys(v)}
          if(ks===null){e[z++]=U[q];e[z++]=Y[q];q++;continue}
        }
      }
    }
    if(arr){
      a=v.length;N+=a;
      if(N>${l.nodes})return null;
      for(i=0;i<a;i++){${each('i')}}
    }else{
      if(ks===null){ks=[];i=0;for(h in v)ks[i++]=h}
      for(i=0;i<ks.length;i++){k=ks[i];N++;${each('k')}}
    }
    if(N>${l.nodes}||C>${l.chars})return null;
    q++;
  }
  if(z){
    for(i=0;i<z;i+=2)for(a=e[i];a>=0&&cp[a]===undefined;a=U[a]){v=Q[a];if(A.isArray(v))x=L.call(v);else{x=O.create(null);ks=O.keys(v);for(c=0;c<ks.length;c++)x[ks[c]]=v[ks[c]]}cp[a]=x}
    for(a=n-1;a>0;a--)if(cp[a]!==undefined)cp[U[a]][Y[a]]=cp[a];
    for(i=0;i<z;i+=2)cp[e[i]][e[i+1]]=null;
  }
  x='{"v":'+J(z?cp[0]:Q[0])+(w?',"m":'+J([U,Y,m]):"")+"}";
  return{s:/[^ -~]/.test(x)?"e"+escape(x):"j"+x};
}`;

/**
 * 仔细的那份：W(v, 路径, 层数) 返回 JSON 文字；JSON 写不了的写成 {"$":种类,"v":…}。属性用描述符读，遇到 getter 只记一个「getter」，不去调用它。
 * 慢（一个值要调用几个函数），所以最多走 walk 个值，再多的写「没有抄」；整数数组整个交给 JSON.stringify，不算在里面。
 * N：走了多少个值，C：文字多长，M：外面几层对象 → 路径。W 里不能写用到它的变量的内层函数（那样 N++ 就成了写外面两层，V8 会拒绝）
 */
const careful = (l: VmReadLimits, walk: number): string => `function(V){
var N=0,C=0,M=new Map(),J=JSON.stringify,O=Object,A=Array.prototype.slice,G=Function.prototype.toString;
function D(o,k){return O.getOwnPropertyDescriptor(o,k)}
function K(r){C+=r.length;return r}
function S(v){var r=J(v);return K(/[^ -~]/.test(r)?T("e",'"'+escape(v)+'"'):r)}
function T(k,v){return'{"$":"'+k+'"'+(v===undefined?"":',"v":'+v)+"}"}
function B(h){var x=h&&D(h,"constructor"),f=x&&typeof x.value==="function"?x.value:null,n=f&&D(f,"name");return[n&&typeof n.value==="string"?n.value:"Object",!!f&&/\\{\\s*\\[native code\\]\\s*\\}\\s*$/.test(G.call(f))]}
function P(o,k,p,d){var y=D(o,k);return y?"value"in y?W(y.value,p,d):T("getter"):T("u")}
function W(v,p,d){
  var f;N++;
  switch(typeof v){
    case"number":return v===0?1/v<0?T("n",'"-0"'):"0":v-v===0?String(v):T("n",'"'+v+'"');
    case"string":return S(v);
    case"boolean":return String(v);
    case"undefined":return T("u");
    case"bigint":return T("g",'"'+v+'"');
    case"symbol":return T("symbol",S(String(v).slice(7,-1)));
    case"function":f=D(v,"name");return T("function",S(f&&typeof f.value==="string"?f.value:""));
  }
  if(v===null)return"null";
  if(M.has(v))return T("ref",S(M.get(v)));
  if(d>${l.depth}||N>${walk}||C>${l.chars})return T("cut");
  var i,n,o,c,h=O.getPrototypeOf(v),plain,has=0;
  if(ArrayBuffer.isView(v)){
    c=B(h)[0];
    if(v.length===undefined)return T("object","["+S(c)+"]");
    if(v.length>${l.nodes})return T("cut");
    o=A.call(v);
    if(typeof o[0]==="bigint")for(i=0;i<o.length;i++)o[i]=String(o[i]);
    return T("t","["+S(c)+","+K(J(o))+"]");
  }
  if(Array.isArray(v)){
    n=v.length;
    if(n>${l.nodes})return T("cut");
    for(i=0;i<n;i++){o=v[i];if(typeof o!=="number"||o!==(o|0)||(o===0&&1/o<0))break}
    if(i===n)return K(J(v));
    if(n>${walk}-N)return T("cut");
    M.set(v,p);
    o=[];
    for(i=0;i<n;i++)o.push(P(v,i,p+"["+i+"]",d+1));
    M.delete(v);
    return"["+o.join(",")+"]";
  }
  c=B(h);plain=h===null||(c[0]==="Object"&&O.getPrototypeOf(h)===null);
  if(!plain&&c[1])return T("object","["+S(c[0])+"]");
  M.set(v,p);
  n=O.keys(v);o=[];
  for(i=0;i<n.length;i++){f=n[i];if(f==="$"||/[^ -~]/.test(f))has=1;o.push(S(f),P(v,f,p+(/^[A-Za-z_$][\\w$]*$/.test(f)?"."+f:"["+J(f)+"]"),d+1))}
  M.delete(v);
  if(has)o=T("p","["+o.join(",")+"]");
  else{for(n=[],i=0;i<o.length;i+=2)n.push(o[i]+":"+o[i+1]);o="{"+n.join(",")+"}"}
  return plain?o:T("object","["+S(c[0])+","+o+"]");
}
return{s:"c"+W(V,"",0)}}`;

/** 仔细的那份一毫秒大约走多少个值（一个值十来次调用） */
const WALK_PER_MS = 10;
/** 给一个值 → 临时对象。only：快的那份被拒绝过，直接用仔细的 */
function writer(limits: VmReadLimits, maxMs: number, only: boolean): string {
  const slow = careful(limits, Math.max(200, Math.min(limits.nodes, maxMs * WALK_PER_MS)));
  return only ? slow : 'function(V){return(' + fast(limits) + ')(V)||(' + slow + ')(V)}';
}

/** 在停下的那一帧里求值，得到临时对象 { s: 文字 }。箭头函数：表达式里的 this、arguments 还是那一帧的。maxMs：页面最多再停多久 */
export function snapshotExpression(expr: string, limits: VmReadLimits = VM_READ_LIMITS, maxMs = 3000, only = false): string {
  return '(function(F){return(' + writer(limits, maxMs, only) + ')(F())})(()=>(' + expr + '\n))';
}
/** 抄作用域对象里的一个变量；以那个作用域对象为 this 调用，得到的和 snapshotExpression 一样 */
export const scopeSnapshotFn = (limits: VmReadLimits = VM_READ_LIMITS, maxMs = 3000, only = false): string => 'function(k){return(' + writer(limits, maxMs, only) + ')(this[k])}';
/** 作用域对象里有没有这个名字；以那个作用域对象为 this 调用 */
export const HAS_FN = 'function(k){return Object.prototype.hasOwnProperty.call(this,k)}';
/** 文字有多长、取其中一段；以那个临时对象为 this 调用 */
export const SIZE_FN = 'function(){return this.s.length}';
export const CHUNK_FN = 'function(i,n){return this.s.slice(i,i+n)}';

// ── 解开 ──

/** 和页面里的 escape 配对；自带的比用正则换快得多（几百万个字符） */
const unescaped = (s: string): string => unescape(s);
/** 用定义而不是赋值：键可能是 __proto__ */
const put = (o: any, k: string | number, value: VmValue): void => { if (k === '__proto__') Object.defineProperty(o, k, { value, enumerable: true, writable: true, configurable: true }); else o[k] = value; };
/** 类型化数组：大整数写成了字符串；浮点数里的 NaN、正负无穷，JSON.stringify 都写成 null，分不出来，按 NaN */
const typed = (name: string, list: (string | number | null)[]): VmValue[] => (/^Big/.test(name) ? list.map((y) => BigInt(y as string)) : list.map((y) => y ?? NaN));

/** 快的那份：v 是外面多套了一层数组的值，m 是 [每个容器在哪个容器里, 在哪个键里, 记下来的] */
function decodeFast(json: string): VmReadItem {
  const { v, m } = JSON.parse(json) as { v: any[]; m?: [number[], (string | number)[], any[]] };
  if (!m) return { value: v[0] };
  const [up, key, marks] = m, at: any[] = [v];
  for (let q = 1; q < up.length; q++) at.push(at[up[q]]?.[key[q]] ?? null);
  for (let i = 0; i < marks.length; i += 4) {
    const o = at[marks[i]], k = marks[i + 1], kind = marks[i + 2], x = marks[i + 3];
    put(o, k, kind === 'u' ? undefined : kind === 'n' ? Number(x) : kind === 'g' ? BigInt(x) : kind === 't' ? typed(x[0], x[1]) : kind === 'i' ? new VmSpecial('object', x, o[k]) : new VmSpecial(kind, x));
  }
  return { value: v[0] };
}

/** 仔细的那份 */
function decodeCareful(json: string): VmReadItem {
  let cut: string | undefined;
  /** 名字、路径：里面有别的字符时写成了 { $: 'e' } */
  const text = (x: any): string => (typeof x === 'string' ? x : x?.$ === 'e' ? unescaped(x.v) : '');
  const fields = (pairs: (readonly [string, unknown])[], path: string): { [k: string]: VmValue } => {
    const out: { [k: string]: VmValue } = {};
    for (const [k, v] of pairs) put(out, k, back(v, path + '.' + k));
    return out;
  };
  const back = (x: any, path: string): VmValue => {
    if (typeof x !== 'object' || x === null) return x;
    if (Array.isArray(x)) {
      for (let i = 0; i < x.length; i++) if (typeof x[i] === 'object' && x[i] !== null) x[i] = back(x[i], path + '[' + i + ']');
      return x;
    }
    if (!Object.prototype.hasOwnProperty.call(x, '$')) return fields(Object.entries(x), path);
    switch (x.$) {
      case 'u': return undefined;
      case 'n': return Number(x.v);
      case 'g': return BigInt(x.v);
      case 'e': return unescaped(x.v);
      // 有个键就叫 $，或者键里有别的字符：键、值、键、值……
      case 'p': return fields(Array.from({ length: x.v.length / 2 }, (_, i) => [text(x.v[2 * i]), x.v[2 * i + 1]] as const), path);
      case 't': return typed(text(x.v[0]), x.v[1]);
      case 'object': return new VmSpecial('object', text(x.v[0]), x.v[1] ? back(x.v[1], path) as { [k: string]: VmValue } : undefined);
      case 'cut': cut ??= path || '最外层'; return new VmSpecial('cut', '');
      default: return new VmSpecial(x.$, text(x.v));
    }
  };
  const value = back(JSON.parse(json), '');
  return { value, ...(cut === undefined ? {} : { cut }) };
}

/** 第一个字符：j 快的那份，e 同上、整个用 escape 写过，c 仔细的那份。文字里只有 ASCII：单独的半个代理对、不是字符的编码经过扩展接口会变 */
const decodeText = (s: string): VmReadItem => (s[0] === 'c' ? decodeCareful(s.slice(1)) : decodeFast(s[0] === 'e' ? unescaped(s.slice(1)) : s.slice(1)));

/** 面板：把后台交来的结果解开 */
export function decodeVmRead(raw: VmReadRaw): VmReadResult {
  const values: Record<string, VmReadItem> = {};
  for (const [k, x] of Object.entries(raw.items)) values[k] = x.text === undefined ? { error: x.error ?? '没有读到' } : decodeText(x.text);
  return { ok: raw.ok, ...(raw.reason === undefined ? {} : { reason: raw.reason }), pausedMs: raw.pausedMs, values };
}
