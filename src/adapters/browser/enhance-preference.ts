import type { EnhancePreference } from '../../ports/enhance-preference.js';
import type { EnhanceTier } from '../../ports/frame-enhancer.js';

const key = 'ra.enhance-tier';

export const browserEnhancePreference: EnhancePreference = {
  read() {
    // Only 'off' （流畅） is offered now (owner decision 2026-12-04):
    // 'sharpen' and 'sr' are disabled in every browser. A stored legacy
    // value ('sharpen' / 'sr', or the old 'sr' default for a fresh
    // browser) converges to 'off' here instead of engaging the
    // enhancement pipeline, which black-screens on sr and stalls.
    const value = localStorage.getItem(key);
    if (value !== 'off') localStorage.setItem(key, 'off');
    return 'off';
  },
  write(tier: EnhanceTier) {
    // The menu only ever writes 'off'; coerce anything else so a stale
    // caller can never re-arm a disabled tier through storage.
    localStorage.setItem(key, tier === 'off' ? tier : 'off');
  },
};
