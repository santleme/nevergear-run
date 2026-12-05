import { describe, expect, it } from 'vitest';
import { ArmsUp } from '../src/game/gestures.ts';
import { metsAt, SessionStats } from '../src/game/session.ts';

const run = (stats: SessionStats, seconds: number, speed: number, cadenceSpm: number, simulated = false) => {
  for (let i = 0; i < seconds * 10; i += 1) stats.update(0.1, { speed, cadenceSpm, simulated });
};

describe('session summary', () => {
  it('counts only the time spent moving', () => {
    const stats = new SessionStats();
    run(stats, 60, 3.5, 165);
    run(stats, 30, 0, 0);
    const result = stats.summary();
    expect(result.activeS).toBeCloseTo(60, 6);
    expect(result.distanceM).toBeCloseTo(210, 6);
    expect(result.meanCadenceSpm).toBeCloseTo(165, 6);
    expect(result.consistency).toBeCloseTo(100, 4);
    // 9 MET × 3.5 × 70 kg / 200 = 11.0 kcal per minute.
    expect(result.kcal).toBeCloseTo(11.025, 3);
    expect(result.simulated).toBe(false);
    // The weight chosen at the end applies to the whole run.
    expect(stats.summary(90).kcal).toBeCloseTo((11.025 * 90) / 70, 3);
  });

  it('scores an uneven rhythm lower and ignores a single spike for the peak', () => {
    const stats = new SessionStats();
    for (let i = 0; i < 20; i += 1) run(stats, 1, 3, i % 2 ? 130 : 170);
    stats.update(0.03, { speed: 3, cadenceSpm: 400, simulated: true });
    const result = stats.summary();
    expect(result.consistency).toBeLessThan(90);
    expect(result.peakCadenceSpm).toBeLessThan(180);
    expect(result.simulated).toBe(true);
  });

  it('has nothing to claim for a run that never started', () => {
    expect(new SessionStats().summary()).toMatchObject({ activeS: 0, kcal: 0, consistency: undefined });
    expect(metsAt(0)).toBe(1);
    expect(metsAt(20)).toBe(12.8);
  });
});

describe('arms up', () => {
  const pose = (wristY: number) => {
    const marks = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 1 }));
    marks[0]!.y = 0.3;
    marks[15]!.y = marks[16]!.y = wristY;
    return marks;
  };

  it('asks for the dance only after both arms stay above the head', () => {
    const arms = new ArmsUp();
    expect(arms.update(pose(0.1), 0)).toBe(false);
    expect(arms.update(pose(0.1), 700)).toBe(true);
    expect(arms.update(pose(0.6), 800)).toBe(false);
    expect(arms.update([], 900)).toBe(false);
  });
});
