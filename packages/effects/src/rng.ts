export interface RngSource {
  /**
   * Returns a pseudo-random floating-point number in the half-open interval [0, 1).
   */
  next(): number;
}

/**
 * Deterministic Mulberry32 PRNG for repeatable tests and reproducible effect runs.
 */
export function createSeededRng(seed: number): RngSource {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
    },
  };
}

/**
 * Default runtime RNG using Web Crypto when available.
 */
export const defaultRngSource: RngSource = {
  next(): number {
    if (globalThis.crypto?.getRandomValues) {
      const buf = new Uint32Array(1);
      globalThis.crypto.getRandomValues(buf);
      return buf[0] / 0x100000000;
    }
    return Math.random();
  },
};

/**
 * Selects one element from a non-empty allowlist using the supplied RNG.
 * Rejects non-finite RNG output and clamps out-of-range values into [0, length - 1].
 */
export function pickFromAllowlist<T>(
  items: readonly T[],
  rng: RngSource = defaultRngSource,
): T {
  if (items.length === 0) {
    throw new Error("Cannot pick a random item from an empty allowlist.");
  }
  const raw = rng.next();
  if (!Number.isFinite(raw)) {
    throw new Error(`RNG returned a non-finite value: ${String(raw)}`);
  }
  const clamped = Math.min(Math.max(raw, 0), 1 - Number.EPSILON);
  const index = Math.min(Math.floor(clamped * items.length), items.length - 1);
  return items[index];
}
