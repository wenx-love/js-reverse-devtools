/**
 * 用浏览器的身份取一个文件（source map 用）：和 DevTools 自己取 source map 走同一个接口，不进页面的请求记录，页面看不到。
 * 内容边读边交出去：一条消息装不下几十 MB
 */
export type LoadSend = (method: string, params: Record<string, unknown>) => Promise<any>;
/** 取多大为止 */
export const LOAD_MAX_BYTES = 80_000_000;
const PART_BYTES = 1_000_000;

/** 返回 null：取完了；不然是原因。frame：主页面、iframe 的要给，Worker 的没有 */
export async function loadResource(send: LoadSend, url: string, frame: string | null, onPart: (text: string) => void, max = LOAD_MAX_BYTES): Promise<string | null> {
  let r: any;
  try {
    r = (await send('Network.loadNetworkResource', { ...(frame ? { frameId: frame } : {}), url, options: { disableCache: false, includeCredentials: true } }))?.resource;
  } catch (e: any) {
    const m = String(e?.message ?? e);
    // 要账号密码的（401 带 WWW-Authenticate），Chrome 一直不给结果
    return /timed out/.test(m) ? '等了 30 秒没有回应：网站太慢，或者要登录才给这个文件' : '取不到：' + m;
  }
  const handle = r?.stream;
  if (!r?.success || !handle) {
    if (handle) void send('IO.close', { handle }).catch(() => undefined);
    const code = Number(r?.httpStatusCode ?? 0);
    return code === 404 || code === 410 ? '网站上没有这个文件（' + code + '）' : code >= 300 ? '网站不给这个文件（' + code + '）' : '取不到（' + String(r?.netErrorName ?? '没有说原因') + '）';
  }
  const dec = new TextDecoder();
  let size = 0;
  try {
    for (;;) {
      const p = await send('IO.read', { handle, size: PART_BYTES });
      const data = String(p?.data ?? '');
      if (p?.base64Encoded) {
        const bin = atob(data), bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        size += bytes.length;
        // 一个字可能被切在两段里
        const text = dec.decode(bytes, { stream: true });
        if (text) onPart(text);
      } else if (data) { size += data.length; onPart(data); }
      if (size > max) return '太大（超过 ' + Math.round(max / 1_000_000) + ' MB），没有取完';
      if (p?.eof || !data) break;
    }
    const rest = dec.decode();
    if (rest) onPart(rest);
    return null;
  } catch (e: any) {
    return '读到一半断了：' + String(e?.message ?? e);
  } finally { void send('IO.close', { handle }).catch(() => undefined); }
}
