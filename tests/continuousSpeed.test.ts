import { describe, expect, it } from 'vitest';
import type { CadenceMeasurementSource } from '../src/detector/cadenceTracker.ts';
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
  corroborated?: { cadenceSpm: number; confidence01: number; source?: CadenceMeasurementSource },
) {
  let reading = estimator.update(undefined, 0);
  for (let ms = 0; ms <= seconds * 1000; ms += 33) {
    const timeS = ms / 1000;
    const input = frame(timeS);
    const frequency = input.frequencyHz ?? 0;
    const verticalSw = (input.verticalSw ?? 0) * Math.sin(2 * Math.PI * frequency * timeS);
    const armSw = (input.armSw ?? 0) * Math.sin(2 * Math.PI * frequency * timeS);
    reading = estimator.update(torsoSample(ms, verticalSw, armSw), ms, { corroborated });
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

  it('does not fabricate sprint periodicity from phase-wandering wobble at 10 fps', () => {
    const estimator = new ContinuousSpeedEstimator();
    let reading = estimator.update(undefined, 0);
    for (let ms = 0; ms <= 8000; ms += 100) {
      const t = ms / 1000;
      // Beating, phase-wandering motion: no single sinusoid repeats over the 1.5 s window, but
      // linear interpolation onto the 25 ms ACF grid used to peak near 3.2 Hz (~3.1 m/s).
      const phase = 2 * Math.PI * (2.8 * t + 0.25 * Math.sin(2 * Math.PI * 0.6 * t));
      const wobble = 0.012 * (0.6 * Math.sin(phase) + 0.4 * Math.sin(2 * Math.PI * 3.3 * t + 0.7));
      const arm = 0.024 * Math.sin(2 * Math.PI * 1.3 * t);
      reading = estimator.update(torsoSample(ms, wobble, arm), ms);
      expect(reading.smoothedSpeedMps).toBeLessThan(2);
    }
    expect(reading.cadenceSpm).toBeLessThan(180);
  });

  it('does not fabricate sprint periodicity from phase-wandering wobble at 15 fps', () => {
    const estimator = new ContinuousSpeedEstimator();
    let maxSpeed = 0;
    for (let start = 0; start <= 6000; start += 250) {
      estimator.reset();
      for (let ms = start; ms <= start + 5000; ms += 67) {
        const t = ms / 1000;
        const phase = 2 * Math.PI * (3.1 * t + 0.25 * Math.sin(2 * Math.PI * 0.6 * t));
        const wobble = 0.012 * (0.6 * Math.sin(phase) + 0.4 * Math.sin(2 * Math.PI * 3.7 * t + 0.7));
        const reading = estimator.update(torsoSample(ms, wobble, 0), ms);
        if (ms >= start + 1500) maxSpeed = Math.max(maxSpeed, reading.speedMps);
      }
    }
    expect(maxSpeed).toBe(0);
  });

  it('does not halve an above-band 6.2 Hz oscillation at 15 fps into a 3.1 Hz sprint', () => {
    const estimator = new ContinuousSpeedEstimator();
    let reading = estimator.update(undefined, 0);
    for (let ms = 0; ms <= 6000; ms += 67) {
      const t = ms / 1000;
      reading = estimator.update(torsoSample(ms, 0.015 * Math.sin(2 * Math.PI * 6.2 * t), 0), ms);
    }
    expect(reading.cadenceSpm).toBe(0);
    expect(reading.speedMps).toBe(0);
  });

  it.each([3, 3.2, 3.6])('still measures a steady %f Hz sprint at 10 fps in any phase', (hz) => {
    for (let phase = 0; phase < 8; phase += 1) {
      const estimator = new ContinuousSpeedEstimator();
      let reading = estimator.update(undefined, 0);
      let minSpeed = Infinity;
      for (let ms = 0; ms <= 6000; ms += 100) {
        const t = ms / 1000;
        const angle = 2 * Math.PI * hz * t + (phase * Math.PI) / 4;
        reading = estimator.update(torsoSample(ms, 0.018 * Math.sin(angle), 0.05 * Math.sin(angle)), ms);
        if (ms >= 3000) {
          minSpeed = Math.min(minSpeed, reading.smoothedSpeedMps);
          expect(Math.abs(reading.cadenceSpm - hz * 60)).toBeLessThan(6);
        }
      }
      expect(minSpeed).toBeGreaterThan(3);
    }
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

  it('ranks a fast low-bouncing runner above a slow high-bouncing one', () => {
    // Regression: step length used to grow linearly with bounce amplitude, so the 90 spm
    // high bouncer (2.57 m/s) out-scored the 180 spm runner (1.00 m/s) by 2.6×.
    const slowHighBounce = drive(new ContinuousSpeedEstimator(), 5, () => ({
      frequencyHz: 1.5,
      verticalSw: 0.04,
      armSw: 0.08,
    }));
    const fastLowBounce = drive(new ContinuousSpeedEstimator(), 5, () => ({
      frequencyHz: 3,
      verticalSw: 0.006,
      armSw: 0.01,
    }));

    expect(fastLowBounce.cadenceSpm).toBeGreaterThan(slowHighBounce.cadenceSpm * 1.8);
    expect(fastLowBounce.smoothedSpeedMps).toBeGreaterThan(slowHighBounce.smoothedSpeedMps);
  });

  it('ranks a small-bounce sprint above a big-bounce slower sprint', () => {
    const sprintBigBounce = drive(new ContinuousSpeedEstimator(), 5, () => ({
      frequencyHz: 3.5,
      verticalSw: 0.03,
      armSw: 0.08,
    }));
    const sprintSmallBounce = drive(new ContinuousSpeedEstimator(), 5, () => ({
      frequencyHz: 5,
      verticalSw: 0.015,
      armSw: 0.04,
    }));

    expect(sprintSmallBounce.smoothedSpeedMps).toBeGreaterThan(sprintBigBounce.smoothedSpeedMps);
  });

  it('rewards harder effort at the same cadence, without letting it dominate', () => {
    const lazy = drive(new ContinuousSpeedEstimator(), 5, () => ({ frequencyHz: 2.5, verticalSw: 0.006, armSw: 0.01 }));
    const hard = drive(new ContinuousSpeedEstimator(), 5, () => ({ frequencyHz: 2.5, verticalSw: 0.03, armSw: 0.08 }));

    expect(hard.smoothedSpeedMps).toBeGreaterThan(lazy.smoothedSpeedMps);
    expect(hard.smoothedSpeedMps).toBeLessThan(lazy.smoothedSpeedMps * 2);
    expect(hard.effort01).toBeGreaterThan(lazy.effort01);
  });

  it('exposes a step length that reproduces the speed from cadence and confidence', () => {
    const reading = drive(new ContinuousSpeedEstimator(), 5, () => ({
      frequencyHz: 2.5,
      verticalSw: 0.018,
      armSw: 0.05,
    }));

    expect(reading.stepLengthM).toBeGreaterThan(0.8);
    expect(reading.stepLengthM).toBeLessThan(1.3);
    expect(reading.speedMps).toBeCloseTo(reading.confidence01 * (reading.cadenceSpm / 60) * reading.stepLengthM, 6);
  });

  it('measures speed for a gait admitted only through corroborated cadence', () => {
    // A knee-only run or a sway walk has no shoulder bounce at all: the locomotion analyzer's
    // measurement stands in for the missing frequency instead of reading 0 m/s.
    const reading = drive(
      new ContinuousSpeedEstimator(),
      6,
      () => ({}),
      { cadenceSpm: 150, confidence01: 0.8 },
    );

    expect(reading.cadenceSpm).toBeCloseTo(150, 0);
    expect(reading.smoothedSpeedMps).toBeGreaterThan(1);
    expect(reading.smoothedSpeedMps).toBeLessThan(3);
  });

  it('keeps a corroborated light-bounce sprint above a slower full-confidence run', () => {
    // The displacement gate used to multiply into speed: 288 spm at ~0.06 confidence read ~0.5 m/s,
    // below a 144 spm run at 2.5 m/s. Corroborated cadence now supplies the confidence, so light
    // bounce only discounts speed through the bounded effort term.
    const slow = drive(
      new ContinuousSpeedEstimator(),
      6,
      () => ({ frequencyHz: 2.4, verticalSw: 0.02, armSw: 0.05 }),
      { cadenceSpm: 144, confidence01: 0.8 },
    );
    const fast = drive(
      new ContinuousSpeedEstimator(),
      6,
      () => ({ frequencyHz: 4.8, verticalSw: 0.003, armSw: 0.02 }),
      { cadenceSpm: 288, confidence01: 0.8 },
    );

    expect(fast.cadenceSpm).toBeGreaterThan(slow.cadenceSpm * 1.8);
    expect(fast.confidence01).toBeGreaterThan(0.5);
    expect(fast.smoothedSpeedMps).toBeGreaterThan(slow.smoothedSpeedMps);
  });

  it('lets a weak disagreeing shoulder fit stand aside for a corroborated cadence', () => {
    // Faint shoulder sway can fit one cycle per step pair: a real knee cadence supplies the
    // speed instead of being vetoed by a fit that cannot clear the displacement gate itself.
    const reading = drive(
      new ContinuousSpeedEstimator(),
      6,
      () => ({ frequencyHz: 1.25, verticalSw: 0.004 }),
      { cadenceSpm: 150, confidence01: 0.8, source: 'knee' },
    );

    expect(reading.cadenceSpm).toBeCloseTo(150, -1);
    expect(reading.smoothedSpeedMps).toBeGreaterThan(1);
  });

  it('does not treat the assumed bridge pace as a measurement', () => {
    const reading = drive(
      new ContinuousSpeedEstimator(),
      6,
      () => ({}),
      { cadenceSpm: 150, confidence01: 0.2, source: 'assumed' },
    );

    expect(reading.cadenceSpm).toBe(0);
    expect(reading.speedMps).toBe(0);
  });

  it('still gates motion on shoulder displacement when cadence evidence is absent or disagrees', () => {
    const alone = drive(new ContinuousSpeedEstimator(), 6, () => ({
      frequencyHz: 4.8,
      verticalSw: 0.003,
      armSw: 0.02,
    }));
    // A disagreeing cadence cannot overrule meaningful shoulder motion: the channel's own
    // verdict stands and reports its measured pace.
    const disagreeing = drive(
      new ContinuousSpeedEstimator(),
      6,
      () => ({ frequencyHz: 4.8, verticalSw: 0.01, armSw: 0.02 }),
      { cadenceSpm: 100, confidence01: 0.9, source: 'stride' },
    );

    expect(alone.confidence01).toBeLessThan(0.3);
    expect(disagreeing.cadenceSpm).toBeGreaterThan(240);
    expect(disagreeing.confidence01).toBeGreaterThan(0.5);
  });

  it('does not inflate effort or speed from a rejected off-cadence shoulder sway', () => {
    const flat = drive(
      new ContinuousSpeedEstimator(),
      6,
      () => ({}),
      { cadenceSpm: 300, confidence01: 0.8, source: 'knee' },
    );
    const swayed = drive(
      new ContinuousSpeedEstimator(),
      6,
      () => ({ frequencyHz: 2.7, verticalSw: 0.005 }),
      { cadenceSpm: 300, confidence01: 0.8, source: 'knee' },
    );

    expect(swayed.cadenceSpm).toBeCloseTo(300, -1);
    expect(swayed.effort01).toBeLessThanOrEqual(flat.effort01 + 0.08);
    expect(swayed.speedMps).toBeLessThanOrEqual(flat.speedMps + 0.35);
  });

});
