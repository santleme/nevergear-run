import { describe, expect, it } from 'vitest';
import { ContinuousSpeedEstimator } from '../src/detector/continuousSpeed.ts';
import type { TorsoVerticalSample } from '../src/detector/torsoVertical.ts';

const WIDTH = 0.14;

function torsoSample(timestampMs: number, verticalSw: number, armAlternatingSw = 0, width = WIDTH): TorsoVerticalSample {
  const vertical = 0.4 + verticalSw * width;
  const arm = armAlternatingSw * width;
  return {
    timestampMs,
    shoulders: {
      left: vertical,
      right: vertical,
      width,
      head: Number.NaN,
      x: 0.5,
      leftWrist: vertical + arm / 2,
      rightWrist: vertical - arm / 2,
      leftElbow: Number.NaN,
      rightElbow: Number.NaN,
      hips: Number.NaN,
      kneeDelta: Number.NaN,
    },
  };
}

function drive(
  estimator: ContinuousSpeedEstimator,
  seconds: number,
  frame: (timeS: number) => { frequencyHz?: number; verticalSw?: number; armSw?: number },
) {
  let reading = estimator.update(undefined, 0);
  for (let ms = 0; ms <= seconds * 1000; ms += 33) {
    const timeS = ms / 1000;
    const input = frame(timeS);
    const frequency = input.frequencyHz ?? 0;
    const verticalSw = (input.verticalSw ?? 0) * Math.sin(2 * Math.PI * frequency * timeS);
    const armSw = (input.armSw ?? 0) * Math.sin(2 * Math.PI * frequency * timeS);
    reading = estimator.update(torsoSample(ms, verticalSw, armSw), ms);
  }
  return reading;
}

describe('ContinuousSpeedEstimator', () => {
  it('measures cadence and virtual speed from rhythmic torso motion', () => {
    const estimator = new ContinuousSpeedEstimator();
    const reading = drive(estimator, 4, () => ({ frequencyHz: 2, verticalSw: 0.015, armSw: 0.04 }));

    expect(reading.periodicity01).toBeGreaterThan(0.55);
    expect(reading.cadenceSpm).toBeGreaterThan(110);
    expect(reading.cadenceSpm).toBeLessThan(130);
    expect(reading.speedMps).toBeGreaterThan(0.5);
    expect(reading.smoothedSpeedMps).toBeGreaterThan(0.3);
    expect(reading.accelerationRms).toBeGreaterThan(0.5);
    expect(reading.intensity01).toBeGreaterThan(0);
    expect(reading.intensity01).toBeLessThanOrEqual(1);
  });

  it('reports cadence independently of the speed confidence gate', () => {
    const estimator = new ContinuousSpeedEstimator();
    const reading = drive(estimator, 5, () => ({ frequencyHz: 1.2, verticalSw: 0.006, armSw: 0.01 }));

    expect(reading.cadenceSpm).toBeGreaterThan(66);
    expect(reading.cadenceSpm).toBeLessThan(78);
    expect(reading.confidence01).toBeLessThan(1);
  });

  it('maps low effort, jogging and sprinting to an increasing game-speed range', () => {
    const low = drive(new ContinuousSpeedEstimator(), 5, () => ({ frequencyHz: 1.2, verticalSw: 0.006, armSw: 0.01 }));
    const jog = drive(new ContinuousSpeedEstimator(), 5, () => ({ frequencyHz: 2.5, verticalSw: 0.018, armSw: 0.05 }));
    const sprint = drive(new ContinuousSpeedEstimator(), 5, () => ({ frequencyHz: 3.5, verticalSw: 0.03, armSw: 0.08 }));

    expect(low.smoothedSpeedMps).toBeLessThan(1.2);
    expect(jog.smoothedSpeedMps).toBeGreaterThan(low.smoothedSpeedMps);
    expect(jog.smoothedSpeedMps).toBeGreaterThan(2.4);
    expect(sprint.smoothedSpeedMps).toBeGreaterThan(jog.smoothedSpeedMps);
    expect(sprint.smoothedSpeedMps).toBeGreaterThan(5);
  });

  it('brakes quickly when rhythmic motion stops', () => {
    const estimator = new ContinuousSpeedEstimator();
    for (let ms = 0; ms <= 4000; ms += 33) {
      const timeS = ms / 1000;
      estimator.update(
        torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * timeS), 0.05 * Math.sin(2 * Math.PI * 2.5 * timeS)),
        ms,
      );
    }

    const stopAt = 4033;
    let rawZeroAt: number | undefined;
    let stoppedAt: number | undefined;
    for (let ms = stopAt; ms <= stopAt + 1500; ms += 33) {
      const reading = estimator.update(torsoSample(ms, 0, 0), ms);
      if (reading.speedMps === 0) rawZeroAt ??= ms;
      if (reading.smoothedSpeedMps < 0.1) stoppedAt ??= ms;
    }

    expect(rawZeroAt).toBeDefined();
    expect(rawZeroAt! - stopAt).toBeLessThanOrEqual(450);
    expect(stoppedAt).toBeDefined();
    expect(stoppedAt! - stopAt).toBeLessThanOrEqual(900);
  });

  it('does not move when only the arms oscillate and the torso stays still', () => {
    const reading = drive(new ContinuousSpeedEstimator(), 4, () => ({ frequencyHz: 2.5, verticalSw: 0, armSw: 0.08 }));

    expect(reading.verticalVelocityRms).toBeLessThan(0.015);
    expect(reading.speedMps).toBe(0);
    expect(reading.smoothedSpeedMps).toBe(0);
  });

  it('keeps aperiodic vertical noise near zero even when its energy is high', () => {
    const estimator = new ContinuousSpeedEstimator();
    let reading = estimator.update(undefined, 0);
    for (let ms = 0; ms <= 5000; ms += 33) {
      // Deterministic broadband wobble: energetic, but without a stable stride period.
      const t = ms / 1000;
      const wobble =
        0.011 * Math.sin(2 * Math.PI * 1.13 * t) +
        0.008 * Math.sin(2 * Math.PI * 1.71 * t + 1.3) +
        0.006 * Math.sin(2 * Math.PI * 2.87 * t + 0.4);
      reading = estimator.update(torsoSample(ms, wobble, 0), ms);
    }

    expect(reading.verticalVelocityRms).toBeGreaterThan(0.045);
    expect(reading.periodicity01).toBeLessThan(0.55);
    expect(reading.speedMps).toBeLessThan(0.25);
  });

  it('is invariant to camera scale when amplitude scales with shoulder width', () => {
    const measure = (width: number) => {
      const estimator = new ContinuousSpeedEstimator();
      let reading = estimator.update(undefined, 0);
      for (let ms = 0; ms <= 4500; ms += 33) {
        const t = ms / 1000;
        reading = estimator.update(
          torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * t), 0.05 * Math.sin(2 * Math.PI * 2.5 * t), width),
          ms,
        );
      }
      return reading;
    };

    const near = measure(0.09);
    const far = measure(0.2);
    expect(near.cadenceSpm).toBeCloseTo(far.cadenceSpm, 1);
    expect(Math.abs(near.speedMps - far.speedMps) / far.speedMps).toBeLessThan(0.1);
  });

  it('keeps the cadence measurement with uneven frame intervals', () => {
    const estimator = new ContinuousSpeedEstimator();
    let reading = estimator.update(undefined, 0);
    let ms = 0;
    let frame = 0;
    while (ms <= 5000) {
      const t = ms / 1000;
      reading = estimator.update(
        torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * t), 0.05 * Math.sin(2 * Math.PI * 2.5 * t)),
        ms,
      );
      ms += [24, 33, 41, 35, 28][frame % 5]!;
      frame += 1;
    }

    expect(reading.periodicity01).toBeGreaterThan(0.55);
    expect(reading.cadenceSpm).toBeGreaterThan(140);
    expect(reading.cadenceSpm).toBeLessThan(160);
  });

  it('brakes despite high-frequency torso jitter after motion stops', () => {
    const estimator = new ContinuousSpeedEstimator();
    for (let ms = 0; ms <= 4000; ms += 33) {
      const t = ms / 1000;
      estimator.update(
        torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * t), 0.05 * Math.sin(2 * Math.PI * 2.5 * t)),
        ms,
      );
    }

    let reading = estimator.update(undefined, 0);
    let rawHalfAt: number | undefined;
    let stoppedAt: number | undefined;
    const stopAt = 4033;
    for (let ms = stopAt, frame = 0; ms <= 5200; ms += 33, frame += 1) {
      // Deterministic sub-pixel-like jitter: high-frequency, aperiodic at the sampling grid.
      const jitter = 0.0015 * Math.sin(frame * 12.9898) * Math.sin(frame * 78.233);
      reading = estimator.update(torsoSample(ms, jitter, 0), ms);
      if (rawHalfAt === undefined && reading.speedMps < 0.5) rawHalfAt = ms;
      if (stoppedAt === undefined && reading.smoothedSpeedMps < 0.1) stoppedAt = ms;
    }

    expect(rawHalfAt).toBeDefined();
    expect(rawHalfAt! - stopAt).toBeLessThanOrEqual(450);
    expect(stoppedAt).toBeDefined();
    expect(stoppedAt! - stopAt).toBeLessThanOrEqual(900);
  });


  it('keeps intensity tied to the coherent stride component rather than broadband jitter', () => {
    const estimator = new ContinuousSpeedEstimator();
    for (let ms = 0; ms <= 4000; ms += 33) {
      const t = ms / 1000;
      estimator.update(
        torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * t), 0.05 * Math.sin(2 * Math.PI * 2.5 * t)),
        ms,
      );
    }

    let reading = estimator.update(undefined, 0);
    for (let ms = 4033, frame = 0; ms <= 4600; ms += 33, frame += 1) {
      const jitter = 0.0015 * Math.sin(frame * 12.9898) * Math.sin(frame * 78.233);
      reading = estimator.update(torsoSample(ms, jitter, 0), ms);
    }

    expect(reading.verticalVelocityRms).toBeGreaterThan(reading.coherentVerticalVelocityRms);
    expect(reading.accelerationRms).toBeLessThan(0.25);
  });


  it('keeps sprint cadence above 270 spm instead of aliasing to half cadence', () => {
    const reading = drive(new ContinuousSpeedEstimator(), 4, () => ({ frequencyHz: 5, verticalSw: 0.015, armSw: 0.04 }));

    expect(reading.periodicity01).toBeGreaterThan(0.55);
    expect(reading.cadenceSpm).toBeGreaterThan(285);
    expect(reading.cadenceSpm).toBeLessThan(315);
    expect(reading.speedMps).toBeGreaterThan(4.8);
  });


  it('measures a resolvable jog cadence at a steady 10 fps', () => {
    const estimator = new ContinuousSpeedEstimator();
    let reading = estimator.update(undefined, 0);
    for (let ms = 0; ms <= 5000; ms += 100) {
      const t = ms / 1000;
      reading = estimator.update(
        torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * t), 0.05 * Math.sin(2 * Math.PI * 2.5 * t)),
        ms,
      );
    }

    expect(reading.periodicity01).toBeGreaterThan(0.55);
    expect(reading.cadenceSpm).toBeGreaterThan(140);
    expect(reading.cadenceSpm).toBeLessThan(160);
    expect(reading.smoothedSpeedMps).toBeGreaterThan(1.5);
  });

  it('measures a resolvable cadence across uneven 10–18 fps CPU frame intervals', () => {
    const estimator = new ContinuousSpeedEstimator();
    const steps = [56, 74, 100, 88, 62];
    let reading = estimator.update(undefined, 0);
    let ms = 0;
    let frame = 0;
    while (ms <= 6000) {
      const t = ms / 1000;
      reading = estimator.update(
        torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * t), 0.05 * Math.sin(2 * Math.PI * 2.5 * t)),
        ms,
      );
      ms += steps[frame % steps.length]!;
      frame += 1;
    }

    expect(reading.periodicity01).toBeGreaterThan(0.55);
    expect(reading.cadenceSpm).toBeGreaterThan(140);
    expect(reading.cadenceSpm).toBeLessThan(160);
    expect(reading.smoothedSpeedMps).toBeGreaterThan(1.5);
  });

  it('keeps measuring through recurring 160 ms camera gaps', () => {
    const estimator = new ContinuousSpeedEstimator();
    let reading = estimator.update(undefined, 0);
    let ms = 0;
    let frame = 0;
    while (ms <= 6000) {
      const t = ms / 1000;
      reading = estimator.update(
        torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * t), 0.05 * Math.sin(2 * Math.PI * 2.5 * t)),
        ms,
      );
      frame += 1;
      ms += frame % 8 === 0 ? 160 : 33;
    }

    expect(reading.periodicity01).toBeGreaterThan(0.55);
    expect(reading.cadenceSpm).toBeGreaterThan(140);
    expect(reading.cadenceSpm).toBeLessThan(160);
    expect(reading.smoothedSpeedMps).toBeGreaterThan(1);
  });

  it('does not report cadence or speed for oscillation faster than the supported band', () => {
    const reading = drive(new ContinuousSpeedEstimator(), 4, () => ({ frequencyHz: 6.5, verticalSw: 0.012, armSw: 0.03 }));

    expect(reading.cadenceSpm).toBe(0);
    expect(reading.periodicity01).toBe(0);
    expect(reading.speedMps).toBe(0);
  });

  it('does not treat changing shoulder width while standing as vertical motion', () => {
    const estimator = new ContinuousSpeedEstimator();
    let maxSpeed = 0;
    let maxSmoothedSpeed = 0;
    for (let ms = 0; ms <= 2500; ms += 33) {
      const width = ms < 1000 ? WIDTH : ms < 1150 ? WIDTH * (1 - 0.25 * ((ms - 1000) / 150)) : WIDTH * 0.75;
      const reading = estimator.update(torsoSample(ms, 0, 0, width), ms);
      maxSpeed = Math.max(maxSpeed, reading.speedMps);
      maxSmoothedSpeed = Math.max(maxSmoothedSpeed, reading.smoothedSpeedMps);
    }

    expect(maxSpeed).toBeLessThan(0.1);
    expect(maxSmoothedSpeed).toBeLessThan(0.1);
  });

  it.each([
    [33, 120],
    [33, 179],
    [33, 240],
    [100, 120],
    [100, 179],
    [100, 240],
  ])('brakes on broadband image jitter at %i ms intervals and a %i px shoulder width', (intervalMs, widthPx) => {
    const estimator = new ContinuousSpeedEstimator();
    const width = widthPx / 1280;
    for (let ms = 0; ms <= 4000; ms += intervalMs) {
      const t = ms / 1000;
      estimator.update(
        torsoSample(ms, 0.018 * Math.sin(2 * Math.PI * 2.5 * t), 0.05 * Math.sin(2 * Math.PI * 2.5 * t), width),
        ms,
      );
    }

    const stopAt = 4000 + intervalMs;
    let rawHalfAt: number | undefined;
    let stoppedAt: number | undefined;
    let maxSpeedAfterStop = 0;
    for (let ms = stopAt, frame = 0; ms <= stopAt + 1200; ms += intervalMs, frame += 1) {
      const jitterSw = (1.4 / widthPx) * Math.sin(frame * 12.9898) * Math.sin(frame * 78.233);
      const reading = estimator.update(torsoSample(ms, jitterSw, 0, width), ms);
      if (rawHalfAt === undefined && reading.speedMps < 0.5) rawHalfAt = ms;
      if (stoppedAt === undefined && reading.smoothedSpeedMps < 0.1) stoppedAt = ms;
      if (ms >= stopAt + 450) maxSpeedAfterStop = Math.max(maxSpeedAfterStop, reading.speedMps);
    }

    expect(rawHalfAt).toBeDefined();
    expect(rawHalfAt! - stopAt).toBeLessThanOrEqual(450);
    expect(stoppedAt).toBeDefined();
    expect(stoppedAt! - stopAt).toBeLessThanOrEqual(900);
    expect(maxSpeedAfterStop).toBeLessThan(1);
  });

  it('keeps intensity stable across stride phase at a steady slow march', () => {
    const estimator = new ContinuousSpeedEstimator();
    const readings = [];
    for (let ms = 0; ms <= 6000; ms += 33) {
      const t = ms / 1000;
      readings.push(
        estimator.update(
          torsoSample(ms, 0.012 * Math.sin(2 * Math.PI * 1.5 * t), 0.02 * Math.sin(2 * Math.PI * 1.5 * t)),
          ms,
        ),
      );
    }

    const tail = readings.slice(-25).map((reading) => reading.intensity01);
    expect(Math.max(...tail) - Math.min(...tail)).toBeLessThan(0.05);
  });

  it.each([0.006, 0.012, 0.02])(
    'rejects standing arm swings that hoist shoulders by %f sw under a steady head',
    (hoistSw) => {
      const estimator = new ContinuousSpeedEstimator();
      let maxSpeed = 0;
      for (let ms = 0; ms <= 4500; ms += 33) {
        const t = ms / 1000;
        const s = Math.sin(2 * Math.PI * 2.5 * t);
        const sample = torsoSample(ms, hoistSw * s, 0.12 * s);
        // Steady visible head (small 0.3x sympathetic drift, matching real arm-only recordings).
        sample.shoulders.head = 0.25 + hoistSw * 0.3 * s * WIDTH;
        const reading = estimator.update(sample, ms);
        maxSpeed = Math.max(maxSpeed, reading.smoothedSpeedMps);
      }
      expect(maxSpeed).toBeLessThan(0.05);
    },
  );

  it('allows running with a gaze-stabilized head when visible hips bounce in phase', () => {
    const estimator = new ContinuousSpeedEstimator();
    let reading = estimator.update(undefined, 0);
    for (let ms = 0; ms <= 4500; ms += 33) {
      const t = ms / 1000;
      const s = Math.sin(2 * Math.PI * 2.5 * t);
      const sample = torsoSample(ms, 0.018 * s, 0.05 * s);
      sample.shoulders.head = 0.25 + 0.003 * s * WIDTH;
      sample.shoulders.hips = 0.65 + 0.018 * s * WIDTH;
      reading = estimator.update(sample, ms);
    }
    expect(reading.smoothedSpeedMps).toBeGreaterThan(2.4);
  });

  it('rejects single-shoulder waving when neither head nor hips are visible', () => {
    const estimator = new ContinuousSpeedEstimator();
    let maxSpeed = 0;
    for (let ms = 0; ms <= 4500; ms += 33) {
      const t = ms / 1000;
      const s = Math.sin(2 * Math.PI * 2.4 * t);
      const sample = torsoSample(ms, 0, 0.08 * s);
      sample.shoulders.left = 0.4 + 0.03 * s * WIDTH;
      sample.shoulders.right = 0.4;
      const reading = estimator.update(sample, ms);
      maxSpeed = Math.max(maxSpeed, reading.smoothedSpeedMps);
    }
    expect(maxSpeed).toBeLessThan(0.05);
  });
});
