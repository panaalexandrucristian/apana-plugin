// A model's window as OpenCode lists it, and the size at which OpenCode compacts it by itself.

// OpenCode's own compaction ceiling: window - max(15% of the window, 16k when the window is at least 32k) (source of 2.3.0 and a measured bracket).
const RESERVE_SHARE = 0.15;
const RESERVE_MIN = 16_000;

/** The window a model really has: the smaller of `input` and `context` when both are set, else whichever is. */
export function windowOf(limit) {
  if (!limit) return null;
  const window = limit.input && limit.context ? Math.min(limit.input, limit.context) : limit.input || limit.context;
  return Number.isFinite(window) && window > 0 ? window : null;
}

export const ceilingOf = (window) => window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0);
