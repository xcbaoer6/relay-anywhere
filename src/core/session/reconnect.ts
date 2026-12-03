// Reconnect backoff policy (pure): exponential with full jitter, injected RNG.

export function backoffDelayMs(
  attempt: number,
  random: () => number = Math.random,
  baseMs = 500,
  capMs = 8000,
): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * ceiling);
}
