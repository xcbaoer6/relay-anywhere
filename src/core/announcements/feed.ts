// Announcement feed parsing: the feed is operator-published JSON, so
// it is untrusted input — validate every field, drop malformed
// entries, cap the counts, and never throw. Pure logic.
import type { Announcement } from '../../ports/announcements.js';

const MAX_ANNOUNCEMENTS = 50;
const MAX_TITLE = 200;
const MAX_BODY = 8000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** Parse a fetched feed body into clean announcements, newest first. */
export function parseAnnouncementFeed(body: unknown): Announcement[] {
  if (!isRecord(body) || !Array.isArray(body.announcements)) return [];
  const seen = new Set<string>();
  const out: Announcement[] = [];
  for (const entry of body.announcements) {
    if (!isRecord(entry)) continue;
    const { id, date, title, body: text } = entry;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    if (!validDate(date)) continue;
    if (typeof title !== 'string' || !title.trim() || typeof text !== 'string') continue;
    seen.add(id);
    out.push({
      id,
      date,
      title: title.slice(0, MAX_TITLE),
      body: text.slice(0, MAX_BODY),
    });
    if (out.length >= MAX_ANNOUNCEMENTS) break;
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** Announcements the user has not seen yet, in feed order. */
export function unreadAnnouncements(
  feed: readonly Announcement[],
  seenIds: readonly string[],
): Announcement[] {
  const seen = new Set(seenIds);
  return feed.filter((announcement) => !seen.has(announcement.id));
}
