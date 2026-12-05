// Continuous 1D blend from speed (m/s) to locomotion weights and one shared stride phase.

export const LOCOMOTION = ['walk', 'run', 'sprint'] as const;
export type Locomotion = (typeof LOCOMOTION)[number];
export type Weights = Record<'idle' | Locomotion, number>;

/** Speed at which each clip plays alone; speeds in between mix the two neighbours. */
const ANCHORS = [
  ['idle', 0.1],
  ['walk', 1.8],
  ['run', 3.5],
  ['sprint', 6],
] as const;

/**
 * Measured on the clips: `speed` is how fast the planted foot travels backwards at rate 1 on a
 * 1.72 m body, `offset` is the point of the cycle where the left foot is furthest forward.
 * The rate limits trade a little foot slide for a stride that never looks like slow motion.
 */
export const STRIDES: Record<Locomotion, { duration: number; speed: number; offset: number; min: number; max: number }> = {
  walk: { duration: 4 / 3, speed: 0.9, offset: 0, min: 0.6, max: 1.8 },
  run: { duration: 14 / 15, speed: 4.96, offset: 0.95, min: 0.8, max: 1.4 },
  sprint: { duration: 2 / 3, speed: 7.3, offset: 0.85, min: 0.8, max: 1.3 },
};

export function blendWeights(speed: number): Weights {
  const weights: Weights = { idle: 0, walk: 0, run: 0, sprint: 0 };
  const v = Math.abs(speed);
  const upper = ANCHORS.findIndex(([, at]) => v <= at);
  if (upper === 0) weights.idle = 1;
  else if (upper < 0) weights.sprint = 1;
  else {
    const [low, from] = ANCHORS[upper - 1]!;
    const [high, to] = ANCHORS[upper]!;
    const t = (v - from) / (to - from);
    weights[low] = 1 - t;
    weights[high] = t;
  }
  return weights;
}

/** Stride cycles per second of the mix: one rhythm for both clips, so their feet stay together. */
export function strideFrequency(speed: number, weights = blendWeights(speed)): number {
  let sum = 0;
  let total = 0;
  for (const name of LOCOMOTION) {
    const stride = STRIDES[name];
    const rate = Math.min(stride.max, Math.max(stride.min, Math.abs(speed) / stride.speed));
    sum += weights[name] * (rate / stride.duration);
    total += weights[name];
  }
  return total > 0 ? sum / total : 0;
}

export const clipTime = (name: Locomotion, phase: number) =>
  ((phase + STRIDES[name].offset) % 1) * STRIDES[name].duration;
