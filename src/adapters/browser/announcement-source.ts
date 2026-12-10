import { parseAnnouncementFeed } from '../../core/announcements/feed.js';
import type { AnnouncementSource } from '../../ports/announcements.js';

const SEEN_KEY = 'ra.announcements.seen';
const FEED_TIMEOUT_MS = 4000;

/**
 * Announcements from the static feed served next to the portal
 * (`announcements.json`, same origin — the deployment's operator
 * publishes it). Read state lives in localStorage. Any failure
 * resolves to "no announcements": the feature must never break or
 * block the portal.
 */
export const browserAnnouncements: AnnouncementSource = {
  async fetchFeed() {
    try {
      const response = await fetch('announcements.json', {
        signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
        cache: 'no-cache',
      });
      if (!response.ok) return [];
      return parseAnnouncementFeed(await response.json());
    } catch {
      return [];
    }
  },
  readSeen() {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]');
      return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
    } catch {
      return [];
    }
  },
  markSeen(ids: string[]) {
    try {
      const merged = new Set([...browserAnnouncements.readSeen(), ...ids]);
      localStorage.setItem(SEEN_KEY, JSON.stringify([...merged].slice(-200)));
    } catch {
      // Storage full/blocked: announcements simply reappear next visit.
    }
  },
};
