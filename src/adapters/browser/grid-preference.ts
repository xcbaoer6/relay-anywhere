import { MAX_GRID_CELLS } from '../../core/portal/grid-layout.js';
import type { GridPreference } from '../../ports/grid-preference.js';

const key = 'ra.grid';

export const browserGrid: GridPreference = {
  read() {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((id) => typeof id === 'string').slice(0, MAX_GRID_CELLS);
    } catch {
      return [];
    }
  },
  write(sessionIds: string[]) {
    try {
      localStorage.setItem(key, JSON.stringify(sessionIds.slice(0, MAX_GRID_CELLS)));
    } catch {
      // Storage full/blocked: the grid simply starts empty next visit.
    }
  },
};
