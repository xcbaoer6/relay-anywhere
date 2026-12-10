// Display formatting: honest values only (measured, never invented).
import { tr } from './i18n.js';

export function relativeTime(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 5) return tr('刚刚');
  if (seconds < 60) return tr('{n} 秒前', { n: seconds });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return tr('{n} 分钟前', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return tr('{n} 小时前', { n: hours });
  return tr('{n} 天前', { n: Math.floor(hours / 24) });
}

export function countdownText(expiresAt: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((expiresAt - now) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return tr('{h} 小时 {m} 分', { h, m });
  if (m > 0) return tr('{m} 分 {s} 秒', { m, s });
  return tr('{s} 秒', { s });
}
