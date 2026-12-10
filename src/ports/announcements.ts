// In-app announcements: an operator-published feed the portal shows
// in its header. The feed is a static JSON document served next to
// the portal (same origin), so a self-hosted deployment controls its
// own announcements and nothing phones home to a vendor.

export interface Announcement {
  id: string;
  /** ISO date (YYYY-MM-DD) the announcement was published. */
  date: string;
  title: string;
  /** Markdown body (small subset: headings, bold, lists, links). */
  body: string;
}

export interface AnnouncementSource {
  /** Fetch and parse the feed; resolves to [] when there is no feed
   *  or it cannot be read — announcements must never break the portal. */
  fetchFeed(): Promise<Announcement[]>;
  /** Ids the user has already seen, persisted across visits. */
  readSeen(): string[];
  markSeen(ids: string[]): void;
}
