/**
 * 很长的一行分段画（2026-12-29）。
 *
 * 真实 Chrome 实测：一行 70 万字，全是英文字母时画一次 0.3 秒；带假名、符号（浏览器要逐段换字体）时面板 20 秒以上没有答复。
 * 分块（code-chunk）只能跳过屏幕外的行，管不了一行里屏幕外的部分。
 *
 * 这里把一行切成每段几百字的小段，段是 inline-block 加 content-visibility: auto（见 panel-layout.css 的 .lseg）：
 * 屏幕外的段浏览器不排版、不画，只按字数占着宽度。只多包一层标签，文字逐字不变，
 * 所以搜索、选中、复制、断点行定位都照旧（它们按文字节点或按代码里的位置算）。
 */

/** 一行的写法超过这么长就分段 */
export const LONG_LINE_CHARS = 2000;
/** 每段多少字符：比一屏能看到的宽一些 */
const SEG_CHARS = 500;
/** 收起成省略号的长字符串，开头这么多字不包进段里：浏览器只在普通文字上画省略号，段是一整个盒子，会被直接裁掉 */
const HEAD_CHARS = 100;

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unesc = (s: string): string => (s.includes('&') ? s.replace(/&(amp|lt|gt);/g, (_, k: string) => (k === 'amp' ? '&' : k === 'lt' ? '<' : '>')) : s);

/** 一段文字在等宽字体里占几列：汉字、全角的 2 列，半角片假名 1 列，制表符按 2 列对齐 */
export function columnsOf(text: string, from = 0): number {
  let cols = from;
  for (let k = 0; k < text.length; k++) {
    const c = text.charCodeAt(k);
    cols += c === 9 ? 2 - (cols % 2) : c > 0x2e7f && !(c >= 0xff61 && c <= 0xffdc) ? 2 : 1;
  }
  return cols - from;
}

const isWord = (c: number): boolean => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
/**
 * 从 at 起最多取 want 个字符，切在哪里。尽量不切在一个词中间（选中一个词标出同名的，是按文字节点找的）；
 * 不能把一个字符的前后两半、附加在前一个字符上的符号切开
 */
function cutAt(text: string, at: number, want: number): number {
  const max = at + want;
  if (max >= text.length) return text.length;
  for (let k = max; k > at && k > max - 40; k--) if (text.charCodeAt(k) < 0x80 && !(isWord(text.charCodeAt(k - 1)) && isWord(text.charCodeAt(k)))) return k;
  let k = max;
  while (k > at + 1 && /[\udc00-\udfff\u0300-\u036f\u200d\ufe00-\ufe0f\uff9e\uff9f]/.test(text[k])) k--;
  return k;
}

/** 代码格里的 HTML（highlight.ts 的写法：文字，外面最多一层 span）。不长的原样返回 */
export function cellHtml(html: string): string {
  if (html.length <= LONG_LINE_CHARS || html.replace(/<[^>]*>/g, '').length <= LONG_LINE_CHARS) return html;
  let out = '', seg = '', n = 0, cols = 0;
  const wrap = (inner: string, width: number): string => `<span class="lseg" style="contain-intrinsic-width:auto ${width}ch">${inner}</span>`;
  const flush = (): void => { if (seg) out += wrap(seg, cols); seg = ''; n = 0; cols = 0; };
  const add = (markup: string, text: string): void => { seg += markup; n += text.length; cols += columnsOf(text, cols); };
  const plain = (text: string): void => {
    for (let i = 0; i < text.length;) {
      if (n >= SEG_CHARS) flush();
      const end = cutAt(text, i, SEG_CHARS - n), piece = text.slice(i, end);
      add(esc(piece), piece);
      if (end < text.length) flush();
      i = end;
    }
  };
  for (let at = 0; at < html.length;) {
    const lt = html.indexOf('<', at);
    if (lt !== at) plain(unesc(html.slice(at, lt < 0 ? html.length : lt)));
    if (lt < 0) break;
    const gt = html.indexOf('>', lt), close = html.indexOf('</span>', gt), text = unesc(html.slice(gt + 1, close));
    at = close + 7;
    if (text.length <= SEG_CHARS) {
      if (n && n + text.length > SEG_CHARS) flush();
      add(html.slice(lt, at), text);
      continue;
    }
    // 一个字符串、一段注释自己就很长：颜色和收起的那层标签仍是一个，在它里面分段
    flush();
    const tag = html.slice(lt, gt + 1), head = tag.includes('tk-long') ? cutAt(text, 0, HEAD_CHARS) : 0, kept = out;
    out = '';
    plain(text.slice(head));
    flush();
    out = kept + tag + esc(text.slice(0, head)) + out + '</span>';
  }
  flush();
  return out;
}
