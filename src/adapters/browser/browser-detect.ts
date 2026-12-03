interface BraveNavigator {
  brave?: { isBrave?: () => Promise<boolean> };
}

/**
 * Brave — and only Brave — exposes `navigator.brave.isBrave()`. The
 * viewer asks once per load because the SR enhancement pass renders
 * as a black frame in Brave (owner report, 2026-12-03): there the top
 * quality tier is not offered and an 'sr' request runs as 'sharpen'.
 * Detection is best-effort — any failure reads as "not Brave", which
 * keeps the standard behaviour.
 */
export async function detectBrave(): Promise<boolean> {
  const brave = (navigator as BraveNavigator).brave;
  if (!brave?.isBrave) return false;
  try {
    return await brave.isBrave();
  } catch {
    return false;
  }
}
