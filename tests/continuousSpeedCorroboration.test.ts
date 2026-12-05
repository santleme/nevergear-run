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
    // 2.5 Hz (150 spm) sits at ~2.91 m/s under the cadence-led virtualSpeedMps curve.
    expect(Math.min(...rawSpeeds)).toBeGreaterThan(2.7);
    expect(Math.min(...smoothedSpeeds)).toBeGreaterThan(2.8);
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
    expect(Math.min(...speeds)).toBeGreaterThan(2.7);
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

  it.each([120, 122, 126, 130])(
    'keeps steady speed near the lower knee-corroboration cadence limit (%i spm)',
    (spm) => {
      const pipeline = new RunPipeline();
      const frequencyHz = spm / 60;
      const speeds: number[] = [];
      for (let ms = 0; ms <= 6000; ms += 33) {
        const result = pipeline.update(lowBounceKneePose(ms, frequencyHz));
        if (ms >= 3000) speeds.push(result.continuous.smoothedSpeedMps);
      }
      // Cadence-led virtualSpeedMps places 120–130 spm in ~1.94–2.25 m/s.
      expect(Math.min(...speeds)).toBeGreaterThan(1.8);
      expect(Math.max(...speeds) - Math.min(...speeds)).toBeLessThan(0.1);
    },
  );

  it.each([120, 126])('keeps steady low-cadence knee corroboration (%i spm) at uneven 10–18 fps', (spm) => {
    const steps = [56, 74, 100, 88, 62];
    const pipeline = new RunPipeline();
    const frequencyHz = spm / 60;
    const speeds: number[] = [];
    let ms = 0;
    let frame = 0;
    while (ms <= 7000) {
      const result = pipeline.update(lowBounceKneePose(ms, frequencyHz));
      if (ms >= 3500) speeds.push(result.continuous.smoothedSpeedMps);
      ms += steps[frame % steps.length]!;
      frame += 1;
    }
    expect(Math.min(...speeds)).toBeGreaterThan(1.8);
    expect(Math.max(...speeds) - Math.min(...speeds)).toBeLessThan(0.1);
  });

  it.each([
    [126, 100],
    [126, 180],
    [100, 100],
  ])('rejects incompatible or sub-band knee cadence (%i spm shoulders / %i spm knees)', (shoulderSpm, kneeSpm) => {
    const pipeline = new RunPipeline();
    let maxSmoothed = 0;
    for (let ms = 0; ms <= 6000; ms += 33) {
      const { continuous } = pipeline.update(
        lowBounceKneePose(ms, shoulderSpm / 60, { kneeFrequencyHz: kneeSpm / 60 }),
      );
      maxSmoothed = Math.max(maxSmoothed, continuous.smoothedSpeedMps);
    }
    expect(maxSmoothed).toBeLessThan(0.05);
  });

  it.each([126, 150])(
    'bridges continuous speed after a mid-run jump during a low-bounce %i spm knee-corroborated run',
    (spm) => {
      const pipeline = new RunPipeline();
      const frequencyHz = spm / 60;
      const jumps: number[] = [];
      let minAfterJump = Number.POSITIVE_INFINITY;
      let sawRunAfterJump = false;
      for (let ms = 0; ms <= 8500; ms += 33) {
        const airborne = ms > 5000 && ms < 5500;
        const result = pipeline.update(
          lowBounceKneePose(ms, frequencyHz, {
            riseSw: airborne ? hopSw(ms, 5000) : 0,
            bounceOn: !airborne,
            kneeOn: !airborne,
          }),
        );
        if (result.events.some((event) => event.type === 'jump')) jumps.push(ms);
        if (jumps.length > 0) {
          minAfterJump = Math.min(minAfterJump, result.continuous.smoothedSpeedMps);
          if (result.locomotion.gait === 'run') sawRunAfterJump = true;
        }
      }
      expect(jumps).toHaveLength(1);
      expect(minAfterJump).toBeGreaterThan(spm >= 150 ? 2.6 : 1.9);
      if (spm >= 150) expect(sawRunAfterJump).toBe(true);
    },
  );

  it('keeps speed after a 120 spm jump at uneven 10–18 fps when ascent shifts shoulder cadence', () => {
    const steps = [56, 74, 100, 88, 62];
    const resume = new RunPipeline();
    const jumps: number[] = [];
    let minRaw = Infinity;
    let minSmoothed = Infinity;
    let ms = 0;
    let frame = 0;
    while (ms <= 9000) {
      const airborne = ms > 5400 && ms < 5900;
      const result = resume.update(
        lowBounceKneePose(ms, 2.0, {
          riseSw: airborne ? hopSw(ms, 5400) : 0,
          bounceOn: !airborne,
          kneeOn: !airborne,
        }),
      );
      if (result.events.some((event) => event.type === 'jump')) jumps.push(ms);
      if (jumps.length > 0) {
        minRaw = Math.min(minRaw, result.continuous.speedMps);
        minSmoothed = Math.min(minSmoothed, result.continuous.smoothedSpeedMps);
      }
      ms += steps[frame % steps.length]!;
      frame += 1;
    }
    expect(jumps).toHaveLength(1);
    expect(minRaw).toBeGreaterThan(1.6);
    expect(minSmoothed).toBeGreaterThan(1.6);

    const stop = new RunPipeline();
    let maxSettled = 0;
    ms = 0;
    frame = 0;
    while (ms <= 9000) {
      const preJump = ms <= 5400;
      const airborne = ms > 5400 && ms < 5900;
      const result = stop.update(
        lowBounceKneePose(ms, 2.0, {
          riseSw: airborne ? hopSw(ms, 5400) : 0,
          bounceOn: preJump,
          kneeOn: preJump,
        }),
      );
      if (ms >= 7000) maxSettled = Math.max(maxSettled, result.continuous.smoothedSpeedMps);
      ms += steps[frame % steps.length]!;
      frame += 1;
    }
    expect(maxSettled).toBeLessThan(0.1);
  });

  it('drops speed at 10 fps on a single post-jump crouch and straighten without steps, while keeping speed on resume', () => {
    const hz = 126 / 60;
    const settle = new RunPipeline();
    const postLandingRaw: number[] = [];
    for (let ms = 0; ms <= 7500; ms += 100) {
      const preJump = ms <= 5000;
      const airborne = ms > 5000 && ms < 5500;
      const crouch = ms >= 5700 && ms <= 6100 ? 0.06 * Math.sin((Math.PI * (ms - 5700)) / 400) : 0;
      const frame = lowBounceKneePose(ms, hz, {
        riseSw: airborne ? hopSw(ms, 5000) : -crouch,
        bounceOn: preJump,
        kneeOn: preJump,
      });
      const { continuous } = settle.update(frame);
      if (ms >= 5900 && ms <= 6600) postLandingRaw.push(continuous.speedMps);
    }
    expect(Math.max(...postLandingRaw)).toBe(0);

    const resume = new RunPipeline();
    const jumps: number[] = [];
    let minRaw = Infinity;
    for (let ms = 0; ms <= 9000; ms += 100) {
      const airborne = ms > 5000 && ms < 5500;
      const result = resume.update(
        lowBounceKneePose(ms, hz, {
          riseSw: airborne ? hopSw(ms, 5000) : 0,
          bounceOn: !airborne,
          kneeOn: !airborne,
        }),
      );
      if (result.events.some((event) => event.type === 'jump')) jumps.push(ms);
      if (jumps.length > 0) minRaw = Math.min(minRaw, result.continuous.speedMps);
    }
    expect(jumps).toHaveLength(1);
    expect(minRaw).toBeGreaterThan(1.9);
  });

  it('brakes quickly after a jump in a knee-corroborated run when the player stops on landing', () => {
    const pipeline = new RunPipeline();
    const jumps: number[] = [];
    const settled: number[] = [];
    for (let ms = 0; ms <= 8000; ms += 33) {
      const preJump = ms <= 5000;
      const airborne = ms > 5000 && ms < 5500;
      const result = pipeline.update(
        lowBounceKneePose(ms, 2.5, {
          riseSw: airborne ? hopSw(ms, 5000) : 0,
          bounceOn: preJump,
          kneeOn: preJump,
        }),
      );
      if (result.events.some((event) => event.type === 'jump')) jumps.push(ms);
      if (ms >= 6800) settled.push(result.continuous.smoothedSpeedMps);
    }
    expect(jumps).toHaveLength(1);
    expect(Math.max(...settled)).toBeLessThan(0.1);
  });

  it('does not sustain the post-jump knee bridge on arm-only shoulder hoisting or follow-up hops', () => {
    const armOnly = new RunPipeline();
    let maxArmOnly = 0;
    for (let ms = 0; ms <= 8000; ms += 33) {
      const airborne = ms > 5000 && ms < 5500;
      const result = armOnly.update(
        lowBounceKneePose(ms, 2.5, {
          riseSw: airborne ? hopSw(ms, 5000) : 0,
          bounceOn: !airborne,
          kneeOn: ms <= 5000,
        }),
      );
      if (ms >= 6800) maxArmOnly = Math.max(maxArmOnly, result.continuous.smoothedSpeedMps);
    }
    expect(maxArmOnly).toBeLessThan(0.1);

    const hopping = new RunPipeline();
    let maxHopping = 0;
    for (let ms = 0; ms <= 9500; ms += 33) {
      const preJump = ms <= 5000;
      const since = (ms - 5000) % 700;
      const riseSw = !preJump && since < 400 ? 0.7 * Math.sin((Math.PI * since) / 400) : 0;
      const result = hopping.update(
        lowBounceKneePose(ms, 2.5, { riseSw, bounceOn: preJump, kneeOn: preJump }),
      );
      if (ms >= 7000) maxHopping = Math.max(maxHopping, result.continuous.smoothedSpeedMps);
    }
    expect(maxHopping).toBeLessThan(0.1);
  });

  it('does not bridge a plain knee tracking dropout as if it were a jump', () => {
    const pipeline = new RunPipeline();
    let maxRawWhileRefilling = 0;
    for (let ms = 0; ms <= 7000; ms += 33) {
      const kneesHidden = ms >= 4000 && ms < 4500;
      const { continuous } = pipeline.update(
        lowBounceKneePose(ms, 2.5, { hiddenLandmarks: kneesHidden ? [25, 26] : [] }),
      );
      if (ms >= 4500 && ms <= 5300) maxRawWhileRefilling = Math.max(maxRawWhileRefilling, continuous.speedMps);
    }
    expect(maxRawWhileRefilling).toBe(0);
  });
});

const IMAGE_WIDTH_SW = WIDTH * (1280 / 720);

function hopSw(ms: number, startMs: number, heightSw = 0.7): number {
  return ms > startMs && ms < startMs + 500 ? heightSw * Math.sin((Math.PI * (ms - startMs)) / 500) : 0;
}

function lowBounceKneePose(
  ms: number,
  frequencyHz: number,
  options: {
    riseSw?: number;
    bounceOn?: boolean;
    kneeOn?: boolean;
    kneeFrequencyHz?: number;
    hiddenLandmarks?: number[];
  } = {},
) {
  const t = ms / 1000;
  const bounce = (options.bounceOn ?? true) ? 0.012 * Math.sin(2 * Math.PI * frequencyHz * t) : 0;
  const kneeHz = options.kneeFrequencyHz ?? frequencyHz;
  const lift = (options.kneeOn ?? true) ? 0.12 * Math.sin(Math.PI * kneeHz * t) : 0;
  const shiftY = 0.15 - (options.riseSw ?? 0) * IMAGE_WIDTH_SW;
  const base = pose(ms, {
    kneeLeft: Math.max(0, lift),
    kneeRight: Math.max(0, -lift),
    hiddenLandmarks: options.hiddenLandmarks,
  });
  const landmarks = base.landmarks.map((point, index) => {
    if (index === 11 || index === 12) return { ...point, y: point.y + shiftY + bounce };
    if (index === 0) return { ...point, y: point.y + shiftY + bounce * 0.4 };
    if (index === 23 || index === 24) return { ...point, y: point.y + shiftY + bounce * 0.33 };
    return { ...point, y: point.y + shiftY };
  });
  return { ...base, landmarks };
}
