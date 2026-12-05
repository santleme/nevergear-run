import { describe, expect, it } from 'vitest';
import { speedFromCadence } from '../src/detector/cadenceTracker.ts';
import { baseStepLengthM, virtualSpeedMps } from '../src/detector/continuousSpeed.ts';

describe('baseStepLengthM', () => {
  it('matches the calibrated anchors and clamps outside the measured band', () => {
    expect(baseStepLengthM(0)).toBe(0.5);
    expect(baseStepLengthM(1)).toBeCloseTo(0.55, 6);
    expect(baseStepLengthM(5 / 3)).toBeCloseTo(0.78, 6);
    expect(baseStepLengthM(2.5)).toBeCloseTo(1.08, 6);
    expect(baseStepLengthM(3)).toBeCloseTo(1.32, 6);
    expect(baseStepLengthM(4)).toBeCloseTo(1.75, 6);
    expect(baseStepLengthM(5)).toBeCloseTo(1.95, 6);
    expect(baseStepLengthM(6)).toBeCloseTo(1.95, 6);
    expect(baseStepLengthM(-2)).toBe(0.5);
  });

  it('never shrinks as cadence rises', () => {
    let previous = 0;
    for (let hz = 0; hz <= 6; hz += 0.05) {
      const step = baseStepLengthM(hz);
      expect(step).toBeGreaterThanOrEqual(previous);
      previous = step;
    }
  });
});

describe('virtualSpeedMps', () => {
  it('is exactly confidence × frequency × step length', () => {
    const reading = virtualSpeedMps({
      frequencyHz: 2.5,
      coherentVerticalVelocitySwPerS: 0.2,
      armAmplitudeRmsSw: 0.035,
      confidence01: 0.9,
    });
    expect(reading.speedMps).toBeCloseTo(0.9 * 2.5 * reading.stepLengthM, 9);
    expect(reading.effort01).toBeGreaterThan(0);
    expect(reading.effort01).toBeLessThan(1);
  });

  it('rises strictly with cadence at fixed effort, so running more always reads faster', () => {
    let previous = -1;
    for (let hz = 0.8; hz <= 5.2; hz += 0.2) {
      const { speedMps } = virtualSpeedMps({
        frequencyHz: hz,
        coherentVerticalVelocitySwPerS: 0.15,
        armAmplitudeRmsSw: 0.02,
        confidence01: 1,
      });
      expect(speedMps).toBeGreaterThan(previous);
      previous = speedMps;
    }
  });

  it('bounds effort to ±20% of the step length, so bounce style cannot invert a 2× cadence gap', () => {
    const slowMaxEffort = virtualSpeedMps({
      frequencyHz: 1.5,
      coherentVerticalVelocitySwPerS: 5,
      armAmplitudeRmsSw: 5,
      confidence01: 1,
    });
    const fastMinEffort = virtualSpeedMps({
      frequencyHz: 3,
      coherentVerticalVelocitySwPerS: 0,
      armAmplitudeRmsSw: 0,
      confidence01: 1,
    });
    expect(slowMaxEffort.effort01).toBe(1);
    expect(fastMinEffort.effort01).toBe(0);
    expect(fastMinEffort.speedMps).toBeGreaterThan(slowMaxEffort.speedMps);
  });

  it('rewards harder effort at the same cadence, by at most the ±20% bound', () => {
    const lazy = virtualSpeedMps({
      frequencyHz: 2.5,
      coherentVerticalVelocitySwPerS: 0,
      armAmplitudeRmsSw: 0,
      confidence01: 1,
    });
    const hard = virtualSpeedMps({
      frequencyHz: 2.5,
      coherentVerticalVelocitySwPerS: 5,
      armAmplitudeRmsSw: 5,
      confidence01: 1,
    });
    expect(hard.speedMps).toBeGreaterThan(lazy.speedMps);
    expect(hard.speedMps / lazy.speedMps).toBeLessThanOrEqual(1.5 + 1e-9);
  });

  it('caps speed through the step length, keeping the identity exact at the cap', () => {
    const reading = virtualSpeedMps({
      frequencyHz: 5.7,
      coherentVerticalVelocitySwPerS: 5,
      armAmplitudeRmsSw: 5,
      confidence01: 1,
    });
    expect(reading.speedMps).toBeLessThanOrEqual(10);
    expect(reading.speedMps).toBeCloseTo(reading.stepLengthM * 5.7, 9);
  });

  it('caps the reported speed at 10 m/s, independent of confidence', () => {
    // Capping the unscaled step length made the ceiling confidence-dependent: at 60% confidence
    // the estimate could never exceed 6 m/s. The cap now binds the final product instead.
    const input = { frequencyHz: 5, coherentVerticalVelocitySwPerS: 5, armAmplitudeRmsSw: 5 };
    const full = virtualSpeedMps({ ...input, confidence01: 1 });
    const partial = virtualSpeedMps({ ...input, confidence01: 0.6 });

    expect(full.speedMps).toBe(10);
    expect(partial.speedMps).toBeGreaterThan(6);
    expect(partial.speedMps).toBeLessThanOrEqual(10);
    expect(partial.speedMps).toBeCloseTo(0.6 * 5 * partial.stepLengthM, 9);
  });

  it('reads zero without a measured cadence', () => {
    const reading = virtualSpeedMps({
      frequencyHz: 0,
      coherentVerticalVelocitySwPerS: 1,
      armAmplitudeRmsSw: 1,
      confidence01: 1,
    });
    expect(reading.speedMps).toBe(0);
    expect(reading.stepLengthM).toBe(0);
  });
});

describe('speedFromCadence', () => {
  it('keeps the walk/run anchors the game thresholds were tuned on', () => {
    expect(speedFromCadence(0)).toBe(0);
    expect(speedFromCadence(40)).toBeCloseTo(0.1, 6);
    expect(speedFromCadence(100)).toBeCloseTo(0.3, 6);
    expect(speedFromCadence(137.5)).toBeCloseTo(0.55, 6);
  });

  it('keeps differentiating sprint cadences instead of saturating at 200 spm', () => {
    expect(speedFromCadence(320)).toBe(1);
    expect(speedFromCadence(200)).toBeLessThan(speedFromCadence(240));
    expect(speedFromCadence(240)).toBeLessThan(speedFromCadence(300));
    expect(speedFromCadence(300)).toBeLessThan(1);
    expect(speedFromCadence(400)).toBe(1);
  });

  it('never decreases as cadence rises and stays within 0–1', () => {
    let previous = 0;
    for (let spm = 0; spm <= 340; spm += 5) {
      const speed = speedFromCadence(spm);
      expect(speed).toBeGreaterThanOrEqual(previous);
      expect(speed).toBeGreaterThanOrEqual(0);
      expect(speed).toBeLessThanOrEqual(1);
      previous = speed;
    }
  });
});
