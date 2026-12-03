import type { EnhanceTier } from './frame-enhancer.js';

/** Client-side quality-tier preference, persisted per browser. */
export interface EnhancePreference {
  read(): EnhanceTier;
  write(tier: EnhanceTier): void;
}
