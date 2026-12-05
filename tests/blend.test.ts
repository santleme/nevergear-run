import { describe, expect, it } from 'vitest';
import { blendWeights, clipTime, strideFrequency, STRIDES } from '../src/game/blend.ts';

describe('speed blend', () => {
  it('plays each clip alone at its anchor', () => {
    expect(blendWeights(0)).toEqual({ idle: 1, walk: 0, sprint: 0 });
    expect(blendWeights(1.8).walk).toBe(1);
    expect(blendWeights(9).sprint).toBe(1);
  });

  it('mixes only neighbours, always adding to one, without jumps', () => {
    let previous = blendWeights(0);
    for (let v = 0.01; v <= 7; v += 0.01) {
      const weights = blendWeights(v);
      const values = Object.values(weights);
      expect(values.reduce((a, b) => a + b)).toBeCloseTo(1, 9);
      expect(values.filter((w) => w > 0).length).toBeLessThanOrEqual(2);
      for (const key of ['idle', 'walk', 'sprint'] as const)
        expect(Math.abs(weights[key] - previous[key])).toBeLessThan(0.02);
      previous = weights;
    }
  });

  it('steps faster as the speed rises within a clip', () => {
    expect(strideFrequency(1.4)).toBeGreaterThan(strideFrequency(0.8));
    expect(strideFrequency(5)).toBeGreaterThan(strideFrequency(4.5));
    expect(strideFrequency(0)).toBe(0);
  });

  it('keeps every clip at the same point of the stride', () => {
    for (const name of ['walk', 'sprint'] as const) {
      const normalized = clipTime(name, 0.3) / STRIDES[name].duration;
      expect((normalized - STRIDES[name].offset + 1) % 1).toBeCloseTo(0.3, 9);
    }
  });

  it('wraps negative phases inside the clip duration', () => {
    for (const name of ['walk', 'sprint'] as const) {
      const time = clipTime(name, -0.4);
      expect(time).toBeGreaterThanOrEqual(0);
      expect(time).toBeLessThan(STRIDES[name].duration);
      expect(time).toBeCloseTo(clipTime(name, 0.6), 9);
    }
  });
});
