import { describe, expect, it } from 'vitest';
import { ContinuousSpeedEstimator } from '../src/detector/continuousSpeed.ts';
import type { TorsoVerticalSample } from '../src/detector/torsoVertical.ts';
import { RunPipeline } from '../src/pipeline.ts';
import { pose } from './fixtures/syntheticPose.ts';

const WIDTH = 0.14;

function torsoSample(
  timestampMs: number,
  leftSw: number,
  rightSw: number,
  options: { armSw?: number; head?: number; hips?: number } = {},
): TorsoVerticalSample {
  const arm = (options.armSw ?? 0) * WIDTH;
  const mid = 0.4 + ((leftSw + rightSw) / 2) * WIDTH;
  return {
    timestampMs,
    shoulders: {
      left: 0.4 + leftSw * WIDTH,
      right: 0.4 + rightSw * WIDTH,
      width: WIDTH,
      head: options.head ?? Number.NaN,
      x: 0.5,
      leftWrist: mid + arm / 2,
      rightWrist: mid - arm / 2,
      leftElbow: Number.NaN,
      rightElbow: Number.NaN,
      hips: options.hips ?? Number.NaN,
      kneeDelta: Number.NaN,
    },
  };
}

describe('ContinuousSpeedEstimator torso corroboration', () => {
  it.each([0.006, 0.012, 0.02])(
    'rejects standing arm swings that hoist shoulders by %f sw under a steady head',
    (hoistSw) => {
      const estimator = new ContinuousSpeedEstimator();
      let maxSpeed = 0;
      for (let ms = 0; ms <= 4500; ms += 33) {
        const t = ms / 1000;
        const s = Math.sin(2 * Math.PI * 2.5 * t);
        const reading = estimator.update(
          torsoSample(ms, hoistSw * s, hoistSw * s, {
            armSw: 0.12 * s,
            // Steady visible head with small 0.3x sympathetic drift matching real arm-only recordings.
            head: 0.25 + hoistSw * 0.3 * s * WIDTH,
          }),
          ms,
        );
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
      reading = estimator.update(
        torsoSample(ms, 0.018 * s, 0.018 * s, {
          armSw: 0.05 * s,
          head: 0.25 + 0.003 * s * WIDTH,
          hips: 0.65 + 0.018 * s * WIDTH,
        }),
        ms,
      );
    }
    expect(reading.smoothedSpeedMps).toBeGreaterThan(2.4);
  });

  it('rejects single-shoulder waving when neither head nor hips are visible', () => {
    const estimator = new ContinuousSpeedEstimator();
    let maxSpeed = 0;
    for (let ms = 0; ms <= 4500; ms += 33) {
      const t = ms / 1000;
      const s = Math.sin(2 * Math.PI * 2.4 * t);
      const reading = estimator.update(torsoSample(ms, 0.03 * s, 0, { armSw: 0.08 * s }), ms);
      maxSpeed = Math.max(maxSpeed, reading.smoothedSpeedMps);
    }
    expect(maxSpeed).toBeLessThan(0.05);
  });

  it('rejects single-shoulder waving on a slow 6 fps camera when the stride fit lacks samples', () => {
    const pipeline = new RunPipeline();
    let maxRaw = 0;
    let maxSmoothed = 0;
    for (let frame = 0; frame <= 36; frame += 1) {
      const ms = Math.round((frame * 1000) / 6);
      const t = ms / 1000;
      const wave = 0.012 * Math.sin(2 * Math.PI * 2.4 * t);
      const base = pose(ms, { hiddenLandmarks: [0, 23, 24] });
      const landmarks = base.landmarks.map((point, index) =>
        index === 11 ? { ...point, y: point.y + wave } : point,
      );
      const { continuous } = pipeline.update({ ...base, landmarks });
      maxRaw = Math.max(maxRaw, continuous.speedMps);
      maxSmoothed = Math.max(maxSmoothed, continuous.smoothedSpeedMps);
    }
    expect(maxRaw).toBe(0);
    expect(maxSmoothed).toBe(0);
  });

  it('still rejects single-shoulder waving when combined with opposing half-frequency tilt', () => {
    const estimator = new ContinuousSpeedEstimator();
    let maxSpeed = 0;
    for (let ms = 0; ms <= 5000; ms += 33) {
      const t = ms / 1000;
      const wave = 0.03 * Math.sin(2 * Math.PI * 2.5 * t);
      const tilt = 0.06 * Math.sin(Math.PI * 2.5 * t + 0.7);
      const reading = estimator.update(torsoSample(ms, wave + tilt, -tilt, { armSw: 0.08 * Math.sin(2 * Math.PI * 2.5 * t) }), ms);
      maxSpeed = Math.max(maxSpeed, reading.smoothedSpeedMps);
    }
    expect(maxSpeed).toBeLessThan(0.05);
  });

  it('keeps steady speed in RunPipeline with shared bounce and opposing half-frequency shoulder tilt', () => {
    const pipeline = new RunPipeline();
    const rawSpeeds: number[] = [];
    const smoothedSpeeds: number[] = [];
    const frequencyHz = 2.5; // 150 steps/min
    for (let ms = 0; ms <= 6000; ms += 33) {
      const t = ms / 1000;
      const bounce = 0.009 * Math.sin(2 * Math.PI * frequencyHz * t);
      const tilt = 0.02 * Math.sin(Math.PI * frequencyHz * t);
      const base = pose(ms, { hiddenLandmarks: [0, 23, 24] });
      const landmarks = base.landmarks.map((point, index) => {
        if (index === 11) return { ...point, y: point.y + bounce + tilt };
        if (index === 12) return { ...point, y: point.y + bounce - tilt };
        return point;
      });
      const { continuous } = pipeline.update({ ...base, landmarks });
      if (ms >= 3000) {
        rawSpeeds.push(continuous.speedMps);
        smoothedSpeeds.push(continuous.smoothedSpeedMps);
      }
    }
    expect(Math.min(...rawSpeeds)).toBeGreaterThan(3.0);
    expect(Math.min(...smoothedSpeeds)).toBeGreaterThan(3.2);
    expect(Math.max(...smoothedSpeeds) - Math.min(...smoothedSpeeds)).toBeLessThan(0.15);
  });

  it.each([
    [1.5, 0],
    [2.367, Math.PI / 4],
    [2.5, Math.PI / 2],
    [3.333, (3 * Math.PI) / 4],
    [4.0, Math.PI / 3],
  ])('stays steady at %f Hz (tilt phase %f rad) with strong opposing stride tilt', (frequencyHz, phaseRad) => {
    const plain = new ContinuousSpeedEstimator();
    const tilted = new ContinuousSpeedEstimator();
    let maxGap = 0;
    for (let ms = 0; ms <= 5500; ms += 33) {
      const t = ms / 1000;
      const bounceSw = 0.02 * Math.sin(2 * Math.PI * frequencyHz * t);
      const tiltSw = 0.08 * Math.sin(Math.PI * frequencyHz * t + phaseRad);
      const armSw = 0.04 * Math.sin(2 * Math.PI * frequencyHz * t);
      const baseReading = plain.update(torsoSample(ms, bounceSw, bounceSw, { armSw }), ms);
      const tiltReading = tilted.update(torsoSample(ms, bounceSw + tiltSw, bounceSw - tiltSw, { armSw }), ms);
      if (ms >= 3000) {
        maxGap = Math.max(maxGap, Math.abs(baseReading.smoothedSpeedMps - tiltReading.smoothedSpeedMps));
      }
    }
    expect(maxGap).toBeLessThan(0.1);
  });

  it('stays steady with opposing stride tilt across uneven 10–18 fps intervals', () => {
    const steps = [56, 74, 100, 88, 62];
    const plain = new ContinuousSpeedEstimator();
    const tilted = new ContinuousSpeedEstimator();
    let maxGap = 0;
    let ms = 0;
    let frame = 0;
    while (ms <= 6000) {
      const t = ms / 1000;
      const bounceSw = 0.02 * Math.sin(2 * Math.PI * 2.5 * t);
      const tiltSw = 0.08 * Math.sin(Math.PI * 2.5 * t + 0.5);
      const armSw = 0.05 * Math.sin(2 * Math.PI * 2.5 * t);
      const baseReading = plain.update(torsoSample(ms, bounceSw, bounceSw, { armSw }), ms);
      const tiltReading = tilted.update(torsoSample(ms, bounceSw + tiltSw, bounceSw - tiltSw, { armSw }), ms);
      if (ms >= 3500) {
        maxGap = Math.max(maxGap, Math.abs(baseReading.smoothedSpeedMps - tiltReading.smoothedSpeedMps));
      }
      ms += steps[frame % steps.length]!;
      frame += 1;
    }
    expect(maxGap).toBeLessThan(0.1);
  });

  it('corroborates low-bounce running in RunPipeline when alternating knees match shoulder cadence', () => {
    const pipeline = new RunPipeline();
    const frequencyHz = 2.5; // 150 steps/min (800 ms full L-R knee cycle)
    const speeds: number[] = [];
    let finalGait = 'still';
    for (let ms = 0; ms <= 5000; ms += 33) {
      const t = ms / 1000;
      const bounce = 0.012 * Math.sin(2 * Math.PI * frequencyHz * t);
      const lift = 0.12 * Math.sin(Math.PI * frequencyHz * t);
      const base = pose(ms, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
      const landmarks = base.landmarks.map((point, index) => {
        if (index === 11 || index === 12) return { ...point, y: point.y + bounce };
        if (index === 0) return { ...point, y: point.y + bounce * 0.4 };
        if (index === 23 || index === 24) return { ...point, y: point.y + bounce * 0.33 };
        return point;
      });
      const result = pipeline.update({ ...base, landmarks });
      finalGait = result.locomotion.gait;
      if (ms >= 3000) speeds.push(result.continuous.smoothedSpeedMps);
    }
    expect(finalGait).toBe('run');
    expect(Math.min(...speeds)).toBeGreaterThan(3.5);
  });

  it('rejects arm-only shoulder hoisting when alternating knee cadence does not match', () => {
    const pipeline = new RunPipeline();
    let maxSmoothed = 0;
    for (let ms = 0; ms <= 5000; ms += 33) {
      const t = ms / 1000;
      // Shoulders hoisted at 3.5 Hz (210 spm) while knees alternate slowly at 2.0 Hz (120 spm).
      const shoulderHoist = 0.008 * Math.sin(2 * Math.PI * 3.5 * t);
      const lift = 0.12 * Math.sin(Math.PI * 2.0 * t);
      const base = pose(ms, { kneeLeft: Math.max(0, lift), kneeRight: Math.max(0, -lift) });
      const landmarks = base.landmarks.map((point, index) => {
        if (index === 11 || index === 12) return { ...point, y: point.y + shoulderHoist };
        if (index === 0) return { ...point, y: point.y + shoulderHoist * 0.25 };
        if (index === 23 || index === 24) return { ...point, y: point.y + shoulderHoist * 0.2 };
        return point;
      });
      const { continuous } = pipeline.update({ ...base, landmarks });
      maxSmoothed = Math.max(maxSmoothed, continuous.smoothedSpeedMps);
    }
    expect(maxSmoothed).toBeLessThan(0.05);
  });

  it('rejects arm-only shoulder hoisting in full-body view when knees stay still', () => {
    const pipeline = new RunPipeline();
    let maxSmoothed = 0;
    for (let ms = 0; ms <= 5000; ms += 33) {
      const t = ms / 1000;
      const shoulderHoist = 0.008 * Math.sin(2 * Math.PI * 2.5 * t);
      const base = pose(ms);
      const landmarks = base.landmarks.map((point, index) => {
        if (index === 11 || index === 12) return { ...point, y: point.y + shoulderHoist };
        if (index === 0) return { ...point, y: point.y + shoulderHoist * 0.3 };
        if (index === 23 || index === 24) return { ...point, y: point.y + shoulderHoist * 0.2 };
        return point;
      });
      const { continuous } = pipeline.update({ ...base, landmarks });
      maxSmoothed = Math.max(maxSmoothed, continuous.smoothedSpeedMps);
    }
    expect(maxSmoothed).toBeLessThan(0.05);
  });
});
