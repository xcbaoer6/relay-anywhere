// Portal announcements: the header bell, its unread badge, and the
// popover listing. The feed is operator-published (see the
// AnnouncementSource port); seen state persists in the adapter, so
// the badge only counts announcements the user has not opened yet.
import type { Announcement, AnnouncementSource } from '../../ports/announcements.js';
import { unreadAnnouncements } from '../../core/announcements/feed.js';
import { all, esc, find } from '../shared/dom.js';
import { tr } from '../shared/i18n.js';
import { renderMarkdown } from '../shared/markdown.js';

export class PortalAnnouncements {
  private feed: Announcement[] = [];

  constructor(
    private readonly root: HTMLElement,
    private readonly source: AnnouncementSource,
  ) {
    find(root, '[data-ann-read]').addEventListener('click', () => this.markAllSeen());
    find(root, '#annPop').addEventListener('toggle', (event) => {
      if (event.newState === 'open') this.renderList();
    });
  }

  /** Fetch the feed and refresh the badge. Never throws. */
  async load(): Promise<void> {
    this.feed = await this.source.fetchFeed();
    this.renderBadge();
  }

  /** Re-render after a locale change. */
  refresh(): void {
    this.renderBadge();
    const popover = find(this.root, '#annPop');
    if (popover.matches(':popover-open')) this.renderList();
  }

  private renderBadge(): void {
    const unread = unreadAnnouncements(this.feed, this.source.readSeen()).length;
    const badge = find(this.root, '[data-ann-badge]');
    badge.hidden = unread === 0;
    badge.textContent = String(unread);
  }

  private renderList(): void {
    const list = find(this.root, '[data-ann-list]');
    if (!this.feed.length) {
      list.innerHTML = `<p class="announce-zone__empty">${esc(tr('暂无公告'))}</p>`;
    } else {
      list.innerHTML = this.feed
        .map(
          (announcement) => `<article class="announce">
            <div class="announce__meta num">${esc(announcement.date)}</div>
            <h4 class="announce__title">${esc(announcement.title)}</h4>
            <div class="announce__body">${renderMarkdown(announcement.body)}</div>
          </article>`,
        )
        .join('');
    }
    // Opening the popover counts as seeing what is in it.
    this.source.markSeen(this.feed.map(({ id }) => id));
    this.renderBadge();
  }

  private markAllSeen(): void {
    this.source.markSeen(this.feed.map(({ id }) => id));
    this.renderBadge();
    for (const popover of all(this.root, '#annPop')) popover.hidePopover();
  }
}
