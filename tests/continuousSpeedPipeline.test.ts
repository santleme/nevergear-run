import { describe, expect, it } from 'vitest';
import { RunPipeline } from '../src/pipeline.ts';
import { pose, poseWithHipBounce } from './fixtures/syntheticPose.ts';

function runningFrame(t: number) {
  return poseWithHipBounce(t, 0.016 * Math.sin((2 * Math.PI * 2.5 * t) / 1000));
}

describe('continuous speed in the run pipeline', () => {
  it('exposes cadence and smoothed virtual speed synchronized with pose frames', () => {
    const pipeline = new RunPipeline();
    let result = pipeline.update(runningFrame(0));
    for (let t = 33; t <= 4200; t += 33) result = pipeline.update(runningFrame(t));

    expect(result.continuous.measuredAtMs).toBe(4191);
    expect(result.continuous.periodicity01).toBeGreaterThan(0.55);
    expect(result.continuous.cadenceSpm).toBeGreaterThan(140);
    expect(result.continuous.cadenceSpm).toBeLessThan(160);
    expect(result.continuous.smoothedSpeedMps).toBeGreaterThan(0.8);
  });

  it('keeps braking through missing pose samples instead of treating them as strides', () => {
    const pipeline = new RunPipeline();
    for (let t = 0; t <= 4000; t += 33) pipeline.update(runningFrame(t));
    let result = pipeline.update(runningFrame(4033));
    for (let t = 4066; t <= 4700; t += 33) {
      const frame = runningFrame(t);
      result = pipeline.update({ ...frame, landmarks: [], worldLandmarks: [] });
    }

    expect(result.continuous.speedMps).toBe(0);
    expect(result.continuous.smoothedSpeedMps).toBeLessThan(0.5);
  });

  it('reports continuous speed end-to-end at a steady 10 fps', () => {
    const pipeline = new RunPipeline();
    let result = pipeline.update(runningFrame(0));
    for (let t = 100; t <= 5000; t += 100) result = pipeline.update(runningFrame(t));

    expect(result.continuous.periodicity01).toBeGreaterThan(0.55);
    expect(result.continuous.cadenceSpm).toBeGreaterThan(140);
    expect(result.continuous.cadenceSpm).toBeLessThan(160);
    expect(result.continuous.smoothedSpeedMps).toBeGreaterThan(1.5);
  });

  it('reports continuous speed end-to-end across uneven 10–18 fps intervals', () => {
    const pipeline = new RunPipeline();
    const steps = [56, 74, 100, 88, 62];
    let result = pipeline.update(runningFrame(0));
    let frame = 0;
    let t = steps[0]!;
    frame += 1;
    while (t <= 6000) {
      result = pipeline.update(runningFrame(t));
      t += steps[frame % steps.length]!;
      frame += 1;
    }

    expect(result.continuous.periodicity01).toBeGreaterThan(0.55);
    expect(result.continuous.cadenceSpm).toBeGreaterThan(140);
    expect(result.continuous.cadenceSpm).toBeLessThan(160);
    expect(result.continuous.smoothedSpeedMps).toBeGreaterThan(1.5);
  });

  it('keeps continuous speed through recurring 160 ms camera gaps', () => {
    const pipeline = new RunPipeline();
    let result = pipeline.update(runningFrame(0));
    let frame = 1;
    let t = 33;
    while (t <= 6000) {
      result = pipeline.update(runningFrame(t));
      frame += 1;
      t += frame % 8 === 0 ? 160 : 33;
    }

    expect(result.continuous.periodicity01).toBeGreaterThan(0.55);
    expect(result.continuous.cadenceSpm).toBeGreaterThan(140);
    expect(result.continuous.cadenceSpm).toBeLessThan(160);
    expect(result.continuous.smoothedSpeedMps).toBeGreaterThan(1);
  });

  it('does not treat narrowing shoulders at a fixed height as forward speed', () => {
    const pipeline = new RunPipeline();
    let maxSpeed = 0;
    let maxSmoothedSpeed = 0;
    for (let t = 0; t <= 2500; t += 33) {
      const factor = t < 1000 ? 1 : t < 1150 ? 1 - 0.25 * ((t - 1000) / 150) : 0.75;
      const frame = runningFrame(0);
      const narrowed = {
        ...frame,
        timestampMs: t,
        landmarks: frame.landmarks.map((point, index) =>
          index === 11 || index === 12 ? { ...point, x: 0.5 + (point.x - 0.5) * factor } : point,
        ),
      };
      const result = pipeline.update(narrowed);
      maxSpeed = Math.max(maxSpeed, result.continuous.speedMps);
      maxSmoothedSpeed = Math.max(maxSmoothedSpeed, result.continuous.smoothedSpeedMps);
    }

    expect(maxSpeed).toBeLessThan(0.1);
    expect(maxSmoothedSpeed).toBeLessThan(0.1);
  });

  it.each([
    [160, 3],
    [160, 5],
    [260, 15],
  ])('keeps continuous speed when every few frames a %i ms gap recurs (one in %i)', (gapMs, every) => {
    const pipeline = new RunPipeline();
    const speeds: number[] = [];
    for (let t = 0, frame = 1; t <= 9000; t += frame++ % every === 0 ? gapMs : 33) {
      const result = pipeline.update(runningFrame(t));
      if (t >= 3000) speeds.push(result.continuous.smoothedSpeedMps);
    }

    expect(Math.min(...speeds)).toBeGreaterThan(2);
  });

  it.each([200, 260])('keeps continuous speed through a single %i ms camera hitch', (gapMs) => {
    const pipeline = new RunPipeline();
    const speeds: number[] = [];
    for (let t = 0; t <= 8000; t += t === 4983 ? gapMs : 33) {
      const result = pipeline.update(runningFrame(t));
      if (t >= 3000) speeds.push(result.continuous.smoothedSpeedMps);
    }

    expect(Math.min(...speeds)).toBeGreaterThan(2);
  });

  it.each([160, 260, 340])('still stops promptly when a %i ms camera hitch hides the end of a run', (gapMs) => {
    const pipeline = new RunPipeline();
    let stoppedAt: number | undefined;
    for (let t = 0; t <= 7000; t += t === 4983 ? gapMs : 33) {
      const result = pipeline.update(t <= 4983 ? runningFrame(t) : poseWithHipBounce(t, 0));
      if (t > 4983 && result.continuous.smoothedSpeedMps < 0.1) stoppedAt ??= t;
    }

    expect(stoppedAt! - 4983).toBeLessThanOrEqual(1100);
  });

  it.each([3.6, 4, 4.2, 4.4])('measures a %f Hz sprint at 10 fps in any phase', (hz) => {
    for (let phase = 0; phase < 8; phase += 1) {
      const pipeline = new RunPipeline();
      const readings = [];
      for (let t = 0; t <= 6000; t += 100) {
        const bounce = 0.015 * Math.sin((2 * Math.PI * hz * t) / 1000 + (phase * Math.PI) / 4);
        const { continuous } = pipeline.update(poseWithHipBounce(t, bounce));
        if (t >= 3000) readings.push(continuous);
      }
      expect(Math.min(...readings.map((r) => r.smoothedSpeedMps))).toBeGreaterThan(3);
      for (const r of readings) expect(Math.abs(r.cadenceSpm - hz * 60)).toBeLessThan(6);
    }
  });

  it('measures a non-sinusoidal 3.2 Hz sprint at 15 fps end-to-end', () => {
    for (let phase = 0; phase < 4; phase += 1) {
      const pipeline = new RunPipeline();
      let minSpeed = Infinity;
      for (let t = 0; t <= 9000; t += 67) {
        const angle = 2 * Math.PI * 3.2 * (t / 1000) + (phase * Math.PI) / 4;
        // Asymmetric contact/flight bounce: single-sinusoid R2 tops out at ~0.874 (< 0.90).
        const bounce = 0.006 * (Math.sin(angle) + 0.38 * Math.sin(2 * angle));
        const { continuous } = pipeline.update(poseWithHipBounce(t, bounce));
        if (t >= 3000) {
          minSpeed = Math.min(minSpeed, continuous.smoothedSpeedMps);
          expect(Math.abs(continuous.cadenceSpm - 192)).toBeLessThan(6);
        }
      }
      expect(minSpeed).toBeGreaterThan(3);
    }
  });

  it('keeps measuring a strong-harmonic sprint across irregular sparse frame intervals', () => {
    const steps = [60, 66, 66, 100, 100];
    const hz = 3.408;
    for (const [initPhase, relPhase] of [
      [0, 0],
      [Math.PI / 4, Math.PI / 2],
    ]) {
      const pipeline = new RunPipeline();
      let t = 0;
      let frame = 0;
      let minSpeed = Infinity;
      while (t <= 30000) {
        const angle = 2 * Math.PI * hz * (t / 1000) + initPhase;
        // On irregular timestamps the two harmonics are non-orthogonal: single-sine projection can
        // cancel below 0.40 R2 even when the joint two-harmonic fit exceeds 0.99 R2.
        const bounce = 0.006 * (Math.sin(angle) + 0.97 * Math.sin(2 * angle + relPhase));
        const { continuous } = pipeline.update(poseWithHipBounce(t, bounce));
        if (t >= 3000) {
          minSpeed = Math.min(minSpeed, continuous.smoothedSpeedMps);
          expect(Math.abs(continuous.cadenceSpm - hz * 60)).toBeLessThan(3);
        }
        t += steps[frame % steps.length]!;
        frame += 1;
      }
      expect(minSpeed).toBeGreaterThan(3);
    }
  });

  it.each([0.25, 0.3, 0.35])(
    'keeps 180 spm steady with a %f second harmonic near the single-sine threshold',
    (harmonicRatio) => {
      const pipeline = new RunPipeline();
      for (let t = 0; t <= 15000; t += 63) {
        const angle = 2 * Math.PI * 3 * (t / 1000) + Math.PI / 4;
        const bounce = 0.006 * (Math.sin(angle) + harmonicRatio * Math.sin(2 * angle));
        const { continuous } = pipeline.update(poseWithHipBounce(t, bounce));
        if (t >= 3000) {
          expect(Math.abs(continuous.cadenceSpm - 180)).toBeLessThan(2);
          expect(continuous.smoothedSpeedMps).toBeGreaterThan(3);
        }
      }
    },
  );

  it('keeps measuring a sparse sinusoidal sprint with 10 to 14 samples per window', () => {
    // 362 ms per 3-frame cycle leaves 12–13 samples in the 1500 ms history: below the 15-sample
    // two-harmonic minimum, while the 66 ms median still resolves 2 * 3.2 Hz.
    const steps = [66, 66, 230];
    for (const initPhase of [0, Math.PI / 2]) {
      const pipeline = new RunPipeline();
      let t = 0;
      let frame = 0;
      while (t <= 30000) {
        const bounce = 0.012 * Math.sin(2 * Math.PI * 3.2 * (t / 1000) + initPhase);
        const { continuous } = pipeline.update(poseWithHipBounce(t, bounce));
        if (t >= 3000) {
          expect(Math.abs(continuous.cadenceSpm - 192)).toBeLessThan(2);
          expect(continuous.smoothedSpeedMps).toBeGreaterThan(4.8);
        }
        t += steps[frame % steps.length]!;
        frame += 1;
      }
    }
  });

  it.each([
    [0, 0],
    [Math.PI / 4, Math.PI],
  ])('keeps a 240 spm sprint steady at 10 fps when the 2nd harmonic is unresolvable (%f, %f)', (initPhase, relPhase) => {
    const pipeline = new RunPipeline();
    for (let t = 0; t <= 30000; t += 100) {
      const angle = 2 * Math.PI * 4 * (t / 1000) + initPhase;
      // Single-sine raw R2 sits just above 0.90; penalizing it before admission drops the fit.
      const bounce = 0.012 * (Math.sin(angle) + 0.3 * Math.sin(2 * angle + relPhase));
      const { continuous } = pipeline.update(poseWithHipBounce(t, bounce));
      if (t >= 4000) {
        expect(Math.abs(continuous.cadenceSpm - 240)).toBeLessThan(2);
        expect(continuous.smoothedSpeedMps).toBeGreaterThan(3);
      }
    }
  });

  it('does not read aperiodic wobble at 10 fps as sprinting', () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const pipeline = new RunPipeline();
      let state = seed;
      for (let t = 0; t <= 10000; t += 100) {
        state = (state * 48271) % 2147483647;
        const { continuous } = pipeline.update(poseWithHipBounce(t, 0.006 * (state / 2147483647 - 0.5)));
        expect(continuous.smoothedSpeedMps).toBeLessThan(2);
      }
    }
  });

  it('drops speed promptly when a shoulder-only runner jumps and lands still', () => {
    const pipeline = new RunPipeline();
    const width = 0.14 * (1280 / 720);
    const hiddenLegs = [25, 26, 27, 28];
    let jumpedAt: number | undefined;
    const readings: { t: number; speedMps: number; cadenceSpm: number }[] = [];

    for (let t = 0; t <= 6000; t += 33) {
      const offset =
        t < 4000
          ? 0.012 * width * Math.sin((2 * Math.PI * 4 * t) / 1000)
          : t < 4500
            ? -0.7 * width * Math.sin((Math.PI * (t - 4000)) / 500)
            : 0;
      const base = pose(t, { hiddenLandmarks: hiddenLegs });
      const frame = {
        ...base,
        landmarks: base.landmarks.map((p, i) => ([0, 11, 12, 23, 24].includes(i) ? { ...p, y: p.y + 0.15 + offset } : p)),
      };
      const result = pipeline.update(frame);
      if (result.events.some((e) => e.type === 'jump')) jumpedAt ??= t;
      readings.push({ t, speedMps: result.continuous.speedMps, cadenceSpm: result.locomotion.cadenceSpm });
    }

    expect(jumpedAt).toBeDefined();
    expect(readings.every((r) => r.cadenceSpm === 0)).toBe(true);
    const preJump = readings.find((r) => r.t >= 3900)!;
    expect(preJump.speedMps).toBeGreaterThan(4);
    const postFlight = readings.find((r) => r.t >= jumpedAt! + 700)!;
    expect(postFlight.speedMps).toBe(0);
  });

  it('preserves speed when a shoulder-only runner jumps and resumes 4 Hz oscillation on landing', () => {
    const pipeline = new RunPipeline();
    const width = 0.14 * (1280 / 720);
    const hiddenLegs = [25, 26, 27, 28];
    let jumpedAt: number | undefined;
    const readings: { t: number; speedMps: number; smoothedSpeedMps: number; cadenceSpm: number }[] = [];

    for (let t = 0; t <= 7000; t += 33) {
      const offset =
        t >= 4000 && t < 4500
          ? -0.7 * width * Math.sin((Math.PI * (t - 4000)) / 500)
          : 0.012 * width * Math.sin((2 * Math.PI * 4 * t) / 1000);
      const base = pose(t, { hiddenLandmarks: hiddenLegs });
      const frame = {
        ...base,
        landmarks: base.landmarks.map((p, i) => ([0, 11, 12, 23, 24].includes(i) ? { ...p, y: p.y + 0.15 + offset } : p)),
      };
      const result = pipeline.update(frame);
      if (result.events.some((e) => e.type === 'jump')) jumpedAt ??= t;
      readings.push({
        t,
        speedMps: result.continuous.speedMps,
        smoothedSpeedMps: result.continuous.smoothedSpeedMps,
        cadenceSpm: result.locomotion.cadenceSpm,
      });
    }

    expect(jumpedAt).toBeDefined();
    expect(readings.every((r) => r.cadenceSpm === 0)).toBe(true);
    const landingAndResume = readings.filter((r) => r.t >= 4500 && r.t <= 6500);
    expect(Math.min(...landingAndResume.map((r) => r.smoothedSpeedMps))).toBeGreaterThan(3);
    const postSuspension = readings.filter((r) => r.t >= 4950 && r.t <= 6500);
    expect(Math.min(...postSuspension.map((r) => r.speedMps))).toBeGreaterThan(4);
  });
});
