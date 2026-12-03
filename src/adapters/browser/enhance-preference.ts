import type { EnhancePreference } from '../../ports/enhance-preference.js';
import type { EnhanceTier } from '../../ports/frame-enhancer.js';

const key = 'ra.enhance-tier';

export const browserEnhancePreference: EnhancePreference = {
  read() {
    // Default tier is 'sr' (sharpen + super-resolution): the common
    // case is a mostly-still desktop, and the scheduling policy
    // degrades automatically when frame costs run over budget.
    const value = localStorage.getItem(key);
    return value === 'off' || value === 'sharpen' ? value : 'sr';
  },
  write(tier: EnhanceTier) {
    localStorage.setItem(key, tier);
  },
};
