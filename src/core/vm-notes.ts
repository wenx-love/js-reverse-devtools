/**
 * 2027-01-01 JSVMP 升级第 5 步：从字节码翻出来的代码里认加密算法：特征常量和还原视图同一套（crypto-detect.ts），RC4 按写法找、用固定的输入核对（rc4-shape.ts）。
 * 说明写在那一行末尾，复制出去也带着。认不出的不写。
 */
import { parseCode } from './parser.js';
import { type CryptoFinding, detectCryptoConstants, findingNote, isAltered } from './crypto-detect.js';
import { rc4In } from './rc4-shape.js';

/** 认出的一处。line 从 1 数，at 是写上说明以后的代码里的位置；label：短的说法；text：写在行尾的；fn：在哪个函数里 */
export interface VmNote { line: number; at: number; label: string; text: string; fn: string }

const shortOf = (f: CryptoFinding): string => f.algo + ' 的' + f.part + (f.loose ? '（数值相同，先后不同）' : f.order ? '（先后和标准不同）' : f.status === 'standard' && isAltered(f) ? '（改过）' : f.status === 'standard' && f.total > 1 && !/与标准/.test(f.part) ? '（' + f.matched + '/' + f.total + ' 与标准相同）' : f.status === 'modified' && !/与标准/.test(f.part) ? '（改过）' : f.status === 'partial' ? '（只找到一部分）' : '');

export function noteCrypto(code: string): { code: string; notes: VmNote[] } {
  const found: { anchor: number; label: string; text: string; fn: string }[] = [];
  try {
    const ast = parseCode(code) as any;
    for (const f of detectCryptoConstants(ast)) found.push({ anchor: f.anchor, label: shortOf(f), text: findingNote(f), fn: f.fn?.name ?? '' });
    for (const r of rc4In(ast)) found.push({ anchor: r.start, label: r.standard ? 'RC4（标准的）' : '像 RC4，' + (/改过/.test(r.text) ? '改过' : '没能核对'), text: '识别：' + r.text, fn: r.name });
  } catch { return { code, notes: [] }; }
  /** 行尾 → 写在那里的几句 */
  const ends = new Map<number, string[]>(), notes: VmNote[] = [];
  for (const f of found.sort((a, b) => a.anchor - b.anchor)) {
    const end = code.indexOf('\n', f.anchor), to = end < 0 ? code.length : end;
    // 这一行里有模板字符串的，行尾可能还在字符串里：只列出来，不写进代码
    if (!code.slice(code.lastIndexOf('\n', f.anchor - 1) + 1, to).includes('`')) { const had = ends.get(to); if (!had) ends.set(to, [f.text]); else if (!had.includes(f.text)) had.push(f.text); }
    notes.push({ line: 0, at: f.anchor, label: f.label, text: f.text, fn: f.fn });
  }
  const parts: string[] = [], order = [...ends.keys()].sort((a, b) => a - b);
  let from = 0, added = 0, line = 1, k = 0, seen = 0;
  const upTo = (to: number): void => { for (; k < notes.length && notes[k].at <= to; k++) { for (let i = code.indexOf('\n', seen); i >= 0 && i < notes[k].at; i = code.indexOf('\n', i + 1)) { line++; seen = i + 1; } notes[k].line = line; notes[k].at += added; } };
  for (const to of order) {
    upTo(to);
    const tail = ' // ' + ends.get(to)!.join('；');
    parts.push(code.slice(from, to), tail);
    added += tail.length;
    from = to;
  }
  upTo(code.length);
  return { code: order.length ? parts.join('') + code.slice(from) : code, notes };
}
