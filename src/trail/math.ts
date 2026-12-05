/** The lap, in metres: the map is built to it. */
export const TRAIL_LENGTH = 1300;

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Exponential approach: the same result whatever the frame rate. */
export const approach = (value: number, target: number, dt: number, tau: number) =>
  value + (target - value) * (1 - Math.exp(-dt / tau));

export const wrap = (distance: number, length: number) => ((distance % length) + length) % length;

/** Shortest signed way from `from` to `to` around a closed lap. */
export const lapDelta = (from: number, to: number, length: number) =>
  wrap(to - from + length / 2, length) - length / 2;

/** Small seeded generator (mulberry32): the same seed gives the same race. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
