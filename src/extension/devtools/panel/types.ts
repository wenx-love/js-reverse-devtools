/**
 * 共享状态用到的数据形状（只有类型，没有代码）
 */
import type { PackedChanges } from '../../../core/panel-view.js';
import type { VmNote } from '../../../core/vm-notes.js';
import type { CallRecordFound, DebuggerPausedInfo, DiscoveredScript } from '../../debugger/types.js';

export interface Script {
  url: string;
  source: string;
  size: number;
  recovered?: string;
  transforms?: PackedChanges;
  stats?: any;
  // Phase 4: 位置级替换需要的字段
  scriptId?: string;
  startLine?: number;
  startColumn?: number;
  /** 在「文件」列表里写的名字（内联脚本写着从第几行起）；没有的写地址里的文件名 */
  label?: string;
  /** 网页运行中自己插进来的内联脚本（几份共用网页的地址）、blob 地址的（每次的地址都不一样）：断点按内容的哈希下，不按地址 */
  byHash?: true;
  /** 这份代码是从哪个脚本的字节码翻出来的（vm-bytecode.ts 造的）：不在文件列表里，也不在页面里；它的位置在右栏的「字节码还原」里 */
  vmOf?: Script;
}
/** 右栏盖着「原始源码」时别的模块要问的（mapped-view.ts 填上）。行从 0 数，offset 是脚本原文里的位置，没有对应的给 -1 */
export interface MappedPane {
  showing(sc: Script): boolean;
  /** turn：在别的文件里时翻到那个文件 */
  lineOf(offset: number, turn: boolean): number;
  offsetOf(line: number, column: number): number;
  /** 跳到了脚本原文里的一处：原始源码也到那一处 */
  follow(sc: Script, offset: number, sticky: boolean): void;
  /** 接着要看这个脚本的原始源码（现在选中的就是它时马上打开） */
  want(sc: Script, offset: number): void;
  /** 右栏要给别的用了：收起来，也不再自己打开 */
  close(): void;
}
/** 右栏的「字节码还原」，别的模块要告诉它的（vm-bytecode.ts 填上） */
export interface BytecodePane {
  /** 用户在列表里点了这个脚本（或者它下面的「字节码还原」）。true：它正选中着，换一下右栏就行，不用重新选 */
  picked(sc: Script): boolean;
  /** 选中的脚本换了；null：页面刷新，列表清空了 */
  selected(sc: Script | null): void;
  /** 这个脚本进了列表、还原视图好了：有解释器的，它下面加上「字节码还原」，没有的去掉 */
  listed(sc: Script): void;
  /** 要看底下的还原后代码（跳转、断点停下）：让开 */
  uncover(): void;
  /** 调试器报来一份脚本：刷新之前在等它执行的，接着等 */
  discovered(d: DiscoveredScript): void;
  /** 后台读完了 */
  onRead(msg: any): void;
  /** 调试器连上、断开了 */
  linkChanged(): void;
  /** 「清理这个网站的缓存」：读到的、翻出来的都不要了 */
  forget(): void;
  /** 这个脚本的字节码翻出来的代码，当成一份脚本；还没翻、翻不出来的 null */
  translated(sc: Script): Script | null;
  /** 翻出来的代码里认出的加密算法（sc：translated 给的） */
  notes(sc: Script): VmNote[];
  /** 在后台翻（不打开右栏）；做到哪里告诉 say。翻不出来的给原因 */
  translate(sc: Script, say: (text: string) => void): Promise<{ sc: Script } | { why: string }>;
  /** 打开「字节码还原」。sc 是翻出来的代码（translated 给的）时到它的 offset 那一行；是原来的脚本时只打开 */
  reveal(sc: Script, offset?: number): void;
  /** 右栏盖着的翻出来的代码，第 ln 行（从 0 数）：有没有断点，下断点、放开 */
  hasStop(ln: number): boolean;
  setStop(ln: number): Promise<void>;
  removeStop(ln: number): Promise<void>;
  /** 网页停下了。停在翻出来的代码的断点上：自己打开、显示，返回停在哪；不是的返回空字符串 */
  paused(info: DebuggerPausedInfo): string;
  /** 继续了 */
  resumed(): void;
  /** 「回到断点」：停在翻出来的代码上的，打开它、滚到那一行 */
  toStop(): boolean;
  /** 插件的断点都没了（停收脚本通知时 Debugger 关了） */
  stopsLost(): void;
}
// 2026-11-28（L1 j-20261128-04）：onNavigated 在同一文档内的地址变化（history.pushState、hash）也会触发，
// 而 qccqcc 的「下一页」正是 pushState。文档和脚本都没变，旧代码却清空了列表和选中，运行器因此在面板内预检之前停止。
// 现在先读被检查页面的文档身份（performance.timeOrigin 与 location.href）。只有读取成功、location.href 等于 onNavigated 报告的新地址、
// 并且 timeOrigin 等于记录值时，才算同一文档、保留列表；其余情况（读不到、读到旧文档、timeOrigin 不同）一律按新文档清空。
// 只在初始化与导航时更新身份，避免旧文档的响应回调把新文档身份提前写进旧列表。
// 判定是异步的：判定完成之前到达的脚本先排在 navGate 之后，免得新文档的同 URL 脚本被当作旧列表里的重复项丢掉。
export interface DocIdentity { timeOrigin: number; href: string }
export type LoadRec = { h: string; loads: string[]; differs: boolean };
/**
 * 页面的 HTML 文档：主页面和内嵌的页面，最多 4 个，按加载时的原文。用 DevTools 的资源接口读，不在页面里执行代码。
 * live：原文读不到，用的是页面现在的 HTML（DOM 序列化的结果）。行号对不上原文，页面脚本也可能改过 DOM，所以只认 liveHtmlHit 里的那几处。
 */
export interface PageDoc { url: string; content: string; live?: boolean }
/** 往里追的起点：最近看的那个字段的写入位置（原文里的范围）。没找到按名字的写入时（名字是算出来的请求头），在 scan 的脚本里找名字是运行时算的请求头写入 */
/** pre：2026-12-06 同花顺，不用暂停就在它的闭包里求出来的、它调用的函数（开始记录时直接加进来，第一次请求就记得到） */
export interface TraceSeed { sc: Script; start: number; end: number; pre?: CallRecordFound[]; chain?: ChainArm[] }
/** 值一路返回出来的一个函数（key：记录加密调用时它的那个点）和它调用的、在闭包里求出了定义位置的函数：记录时直接加进来 */
export interface ChainArm { key: string; callees: CallRecordFound[] }
