/**
 * 面板下方的日志和状态文字
 */
import { rtLogEl, statusEl } from './dom.js';
import { esc } from './text.js';

export function setStatus(text: string): void {
  // 2026-11-29 用户要求：工具栏状态前面不要对号
  statusEl.textContent = text.replace(/^✅\s*/, '');
}
/**
 * 2027-01-02：没人接住的错写进日志（以前悄悄没了，用户只看到停在「正在…」）。同一句一分钟只写一次；最多写 20 句，免得刷屏
 */
const told = new Map<string, number>();
export function noteUncaught(what: string, e: unknown): void {
  const x = e as { message?: unknown; stack?: unknown } | undefined, text = String(x?.message ?? e).slice(0, 200), at = /(?:panel|chunks\/[\w.-]+|assets\/[\w.-]+)\.js:\d+:\d+/.exec(String(x?.stack ?? ''))?.[0] ?? '';
  const now = Date.now(), key = text + at;
  if (told.size >= 20 || now - (told.get(key) ?? -60_000) < 60_000) return;
  told.set(key, now);
  rtLog('warn', what + '：' + text + (at ? '（' + at + '）' : ''));
}
export function rtLog(level: 'info' | 'warn' | 'error' | 'paused' | 'event', message: string): void {
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2, '0')}:` +
               `${String(now.getMinutes()).padStart(2, '0')}:` +
               `${String(now.getSeconds()).padStart(2, '0')}`;

  const entry = document.createElement('div');
  entry.className = `rt-log-entry ${level}`;
  entry.innerHTML =
    `<span class="rt-time">${time}</span>` +
    `<span class="rt-msg">${esc(message)}</span>`;

  rtLogEl.appendChild(entry);

  // 保留最多 300 条
  while (rtLogEl.children.length > 300) {
    rtLogEl.removeChild(rtLogEl.firstChild!);
  }

  // 滚动到底部
  rtLogEl.scrollTop = rtLogEl.scrollHeight;
}
