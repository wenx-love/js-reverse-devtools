/**
 * 命令行用的沙箱：在单独的 Node 进程里、一个空的 vm 环境里运行切出的解码代码。
 *
 * 2026-12-26：原来把 Node 自己的 Object、Array 这些放进 vm 环境，文件里的代码顺着 Object.constructor 就能拿到 process。
 * 命令行处理的是来路不明的文件，所以：
 *   - 环境里不放任何外面的对象：Object、String、JSON 用 vm 环境自带的那一套，atob / btoa 在环境里面用 JS 写；
 *   - 单独的进程，Node 支持权限开关时带上（不能读写文件、开子进程、开线程），进程里能拿到别的模块的入口先去掉；
 *   - 到时间、内存超了就结束进程。
 */
import { spawn } from 'node:child_process';
import process from 'node:process';

/** 环境里的 atob / btoa：和浏览器一样（atob 跳过空白、长度不对报错；btoa 遇到大于 255 的字符报错） */
const PRELUDE = `(function (g) {
  var T = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  var bad = function (m) { var e = new Error(m); e.name = 'InvalidCharacterError'; return e; };
  var def = function (name, fn) { Object.defineProperty(g, name, { value: fn, writable: true, enumerable: true, configurable: true }); };
  def('atob', function atob(x) {
    var s = String(x).replace(/[\\t\\n\\f\\r ]+/g, ''), o = '', b = 0, n = 0;
    if (s.length % 4 === 0) s = s.replace(/==?$/, '');
    if (s.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(s)) throw bad('The string to be decoded is not correctly encoded.');
    for (var i = 0; i < s.length; i++) { b = (b << 6) | T.indexOf(s.charAt(i)); n += 6; if (n >= 8) { n -= 8; o += String.fromCharCode((b >> n) & 255); b &= (1 << n) - 1; } }
    return o;
  });
  def('btoa', function btoa(x) {
    var s = String(x), o = '';
    for (var i = 0; i < s.length; i += 3) {
      var a = s.charCodeAt(i), c = s.charCodeAt(i + 1), d = s.charCodeAt(i + 2);
      if (a > 255 || c > 255 || d > 255) throw bad('The string to be encoded contains characters outside of the Latin1 range.');
      o += T.charAt(a >> 2) + T.charAt(((a & 3) << 4) | (c >> 4)) + (i + 1 < s.length ? T.charAt(((c & 15) << 2) | (d >> 6)) : '=') + (i + 2 < s.length ? T.charAt(d & 63) : '=');
    }
    return o;
  });
})(globalThis);`;

/** 子进程里跑的程序：从标准输入收 { prelude, code, ms }，把结果（只收字符串）写到标准输出 */
const CHILD = `
const vm = require('node:vm'), fs = require('node:fs');
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { text += d; });
process.stdin.on('end', () => {
  const job = JSON.parse(text);
  const write = (o) => { const b = Buffer.from(JSON.stringify(o)); for (let i = 0; i < b.length;) { try { i += fs.writeSync(1, b, i); } catch (e) { if (e.code !== 'EAGAIN') throw e; } } };
  const exit = process.reallyExit.bind(process);
  for (const k of ['getBuiltinModule', 'binding', '_linkedBinding', 'dlopen', 'mainModule', 'kill']) { try { Object.defineProperty(process, k, { value: undefined }); } catch {} }
  for (const k of ['require', 'module', 'fetch', 'WebSocket', 'EventSource']) { try { delete globalThis[k]; } catch {} }
  let out;
  try {
    const ctx = vm.createContext(Object.create(null), { codeGeneration: { strings: true, wasm: false }, microtaskMode: 'afterEvaluate' });
    vm.runInContext(job.prelude, ctx);
    const v = vm.runInContext(job.code, ctx, { timeout: job.ms });
    out = typeof v === 'string' ? { ok: true, value: v } : { ok: false, error: '没有交回文字' };
  } catch (e) {
    let m = '出错';
    try { m = typeof e === 'object' && e !== null && typeof e.message === 'string' ? e.message : typeof e === 'string' ? e : m; } catch {}
    out = { ok: false, error: m.slice(0, 500) };
  }
  write(out);
  exit(0);
});`;

/** 这个 Node 认得哪个权限开关（22.13 起是 --permission，20 起是 --experimental-permission）；都不认的给空 */
const PERMISSION = ['--permission', '--experimental-permission'].find((f) => process.allowedNodeEnvironmentFlags.has(f));

/** 执行一段代码，交回它最后的值（必须是字符串）。超过 ms 毫秒、出错都会抛异常 */
export function runInNodeSandbox(code: string, ms = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...(PERMISSION ? [PERMISSION] : []), '--no-warnings', '--max-old-space-size=1024', '-e', CHILD], { stdio: ['pipe', 'pipe', 'pipe'], env: {}, windowsHide: true });
    const out: Buffer[] = [];
    let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('超过 ' + ms / 1000 + ' 秒')); }, ms + 3000);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => { err += String(d).slice(0, 2000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      let r: any = null;
      try { r = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { /* 进程中途没了 */ }
      if (r?.ok) resolve(r.value);
      else reject(new Error(r ? r.error : '沙箱进程中途结束了' + (err ? '：' + err.trim().split('\n')[0] : '')));
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify({ prelude: PRELUDE, code, ms }));
  });
}
