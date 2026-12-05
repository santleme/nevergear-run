import { describe, expect, it } from 'vitest';
import { KneeWalkDetector, walkSpeedFromCadence } from '../src/detector/kneeWalk.ts';
import type { Point3 } from '../src/detector/types.ts';

function pose(leftAnkleY: number, rightAnkleY: number, confidence = 0.9): Point3[] {
  const landmarks: Point3[] = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0.9 }));
  landmarks[11] = { x: 0.4, y: 0.3, z: 0, visibility: 0.9 };
  landmarks[12] = { x: 0.6, y: 0.3, z: 0, visibility: 0.9 };
  landmarks[25] = { x: 0.45, y: 0.65, z: 0, visibility: confidence };
  landmarks[26] = { x: 0.55, y: 0.65, z: 0, visibility: confidence };
  landmarks[27] = { x: 0.45, y: leftAnkleY, z: 0, visibility: confidence };
  landmarks[28] = { x: 0.55, y: rightAnkleY, z: 0, visibility: confidence };
  return landmarks;
}

describe('KneeWalkDetector', () => {
  it('detects walking in place from alternating ankle lift with still shoulders', () => {
    const detector = new KneeWalkDetector();
    let last = { walking: false, cadenceSpm: 0 };
    // 100 spm = 600 ms per step -> 1.2 s half-period = 0.833 Hz
    for (let t = 0; t <= 2400; t += 33) {
      const lift = 0.04 * Math.sin((2 * Math.PI * t) / 1200);
      last = detector.update(pose(0.85 - lift, 0.85 + lift), t);
    }
    expect(last.walking).toBe(true);
    expect(last.cadenceSpm).toBeGreaterThan(85);
    expect(last.cadenceSpm).toBeLessThan(115);
  });

  it('stays idle when standing still or when both ankles move together', () => {
    const detector = new KneeWalkDetector();
    for (let t = 0; t <= 2000; t += 33) {
      const symmetric = 0.04 * Math.sin((2 * Math.PI * t) / 1000);
      const reading = detector.update(pose(0.85 + symmetric, 0.85 + symmetric), t);
      expect(reading.walking).toBe(false);
      expect(reading.cadenceSpm).toBe(0);
    }
  });

  it('stops walking after stepping pauses past the step timeout', () => {
    const detector = new KneeWalkDetector();
    for (let t = 0; t <= 2000; t += 33) {
      const lift = 0.04 * Math.sin((2 * Math.PI * t) / 1200);
      detector.update(pose(0.85 - lift, 0.85 + lift), t);
    }
    const stopped = detector.update(pose(0.85, 0.85), 3500);
    expect(stopped.walking).toBe(false);
    expect(stopped.cadenceSpm).toBe(0);
  });

  it('maps 100 spm walking cadence to the 1.8 m/s walk animation anchor', () => {
    expect(walkSpeedFromCadence(0)).toBe(0);
    expect(walkSpeedFromCadence(100)).toBeCloseTo(1.8, 2);
  });

  it('detects walking from shoulder-to-elbow width swing even when legs are hidden', () => {
    const detector = new KneeWalkDetector();
    let last = { walking: false, cadenceSpm: 0 };
    for (let t = 0; t <= 2400; t += 33) {
      const swing = 0.03 * Math.sin((2 * Math.PI * t) / 1200);
      const landmarks = pose(0.85, 0.85, 0);
      landmarks[13] = { x: 0.36 + swing, y: 0.45, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.64 + swing, y: 0.45, z: 0, visibility: 0.9 };
      last = detector.update(landmarks, t);
    }
    expect(last.walking).toBe(true);
    expect(last.cadenceSpm).toBeGreaterThan(85);
    expect(last.cadenceSpm).toBeLessThan(115);
  });

  it('stays idle when both upper arms move symmetrically together', () => {
    const detector = new KneeWalkDetector();
    for (let t = 0; t <= 2000; t += 33) {
      const symmetric = 0.04 * Math.sin((2 * Math.PI * t) / 1000);
      const landmarks = pose(0.85, 0.85, 0);
      landmarks[13] = { x: 0.36 - symmetric, y: 0.45 + symmetric, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.64 + symmetric, y: 0.45 + symmetric, z: 0, visibility: 0.9 };
      const reading = detector.update(landmarks, t);
      expect(reading.walking).toBe(false);
    }
  });

  it('keeps detecting arm-width walking even with a static posture offset', () => {
    const detector = new KneeWalkDetector();
    let last = { walking: false, cadenceSpm: 0, channel: 'none' };
    for (let t = 0; t <= 2600; t += 33) {
      const swing = 0.025 * Math.sin((2 * Math.PI * t) / 1200);
      const landmarks = pose(0.85, 0.85, 0);
      // Both elbows shifted right by +0.04 (static asymmetry) while swinging
      landmarks[13] = { x: 0.4 + swing, y: 0.45, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.68 + swing, y: 0.45, z: 0, visibility: 0.9 };
      last = detector.update(landmarks, t);
    }
    expect(last.walking).toBe(true);
    expect(last.channel).toBe('arm-width');
  });

  it('stays idle on small sitting jitter or low-confidence occluded legs', () => {
    const detector = new KneeWalkDetector();
    for (let t = 0; t <= 3000; t += 33) {
      // Occluded legs (visibility 0.35 < 0.5) + tiny sitting elbow jitter (<= 0.005)
      const jitter = 0.005 * Math.sin((2 * Math.PI * t) / 900);
      const landmarks = pose(0.85 - 0.05 * Math.sin(t / 300), 0.85 + 0.05 * Math.sin(t / 300), 0.35);
      landmarks[13] = { x: 0.36 + jitter, y: 0.45, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.64 + jitter, y: 0.45, z: 0, visibility: 0.9 };
      const reading = detector.update(landmarks, t);
      expect(reading.walking).toBe(false);
    }
  });

  it('detects walking from forward-back upper-arm swing (world Z) even when 2D X/Y barely move', () => {
    const detector = new KneeWalkDetector();
    let last = { walking: false, cadenceSpm: 0, channel: 'none' };
    for (let t = 0; t <= 2400; t += 33) {
      const zSwing = 0.12 * Math.sin((2 * Math.PI * t) / 1200);
      const landmarks = pose(0.85, 0.85, 0);
      landmarks[13] = { x: 0.38, y: 0.45, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.62, y: 0.45, z: 0, visibility: 0.9 };
      const world = pose(0.85, 0.85, 0.9);
      world[11] = { x: -0.15, y: -0.2, z: 0, visibility: 0.9 };
      world[12] = { x: 0.15, y: -0.2, z: 0, visibility: 0.9 };
      world[13] = { x: -0.18, y: 0.05, z: zSwing, visibility: 0.9 };
      world[14] = { x: 0.18, y: 0.05, z: -zSwing, visibility: 0.9 };
      last = detector.update(landmarks, t, world);
    }
    expect(last.walking).toBe(true);
    expect(last.channel).toBe('arm-depth');
  });

  it('does not trigger walking when shoulders have low confidence (< 0.4) even if legs and elbows oscillate', () => {
    const detector = new KneeWalkDetector();
    for (let t = 0; t <= 2400; t += 33) {
      const lift = 0.04 * Math.sin((2 * Math.PI * t) / 1200);
      const landmarks = pose(0.85 - lift, 0.85 + lift, 0.9);
      landmarks[11] = { x: 0.4, y: 0.3, z: 0, visibility: 0.35 };
      landmarks[12] = { x: 0.6, y: 0.3, z: 0, visibility: 0.35 };
      landmarks[13] = { x: 0.36 + lift, y: 0.45 - lift, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.64 + lift, y: 0.45 + lift, z: 0, visibility: 0.9 };
      const reading = detector.update(landmarks, t);
      expect(reading.walking).toBe(false);
      expect(reading.visiblePoints.shoulders).toBe(false);
    }
  });

  it('scales vertical ankle and arm-height differences by aspect ratio (9/16 vs 1)', () => {
    // At width = 0.2 and LEG_THRESHOLD_SW = 0.05, a vertical amplitude of 0.014 yields
    // diff = 2 * 0.014 / 0.2 = 0.14 (>= 0.05) at aspect = 1,
    // but diff = 2 * 0.014 * (9 / 16) / 0.2 = 0.07875 -> let's pick 0.007 amplitude:
    // At aspect = 1: diff = 2 * 0.007 / 0.2 = 0.07 >= 0.05 (triggers walking).
    // At aspect = 9/16: diff = 2 * 0.007 * (9/16) / 0.2 = 0.039375 < 0.05 (stays idle).
    const squareDetector = new KneeWalkDetector();
    const wideDetector = new KneeWalkDetector();
    let squareLast = { walking: false, channel: 'none' };
    let wideLast = { walking: false, channel: 'none' };

    for (let t = 0; t <= 2400; t += 33) {
      const lift = 0.007 * Math.sin((2 * Math.PI * t) / 1200);
      const landmarks = pose(0.85 - lift, 0.85 + lift);
      squareLast = squareDetector.update(landmarks, t, [], 1);
      wideLast = wideDetector.update(landmarks, t, [], 9 / 16);
    }

    expect(squareLast.walking).toBe(true);
    expect(squareLast.channel).toBe('legs');
    expect(wideLast.walking).toBe(false);

    // Same check for arm-height (ARM_THRESHOLD_SW = 0.055):
    // Amplitude 0.0075 -> at aspect = 1: diff = 2 * 0.0075 / 0.2 = 0.075 >= 0.055 (triggers).
    // At aspect = 9/16: diff = 2 * 0.0075 * (9/16) / 0.2 = 0.0421875 < 0.055 (stays idle).
    const squareArm = new KneeWalkDetector();
    const wideArm = new KneeWalkDetector();
    let squareArmLast = { walking: false, channel: 'none' };
    let wideArmLast = { walking: false, channel: 'none' };

    for (let t = 0; t <= 2400; t += 33) {
      const swing = 0.0075 * Math.sin((2 * Math.PI * t) / 1200);
      const landmarks = pose(0.85, 0.85, 0);
      landmarks[13] = { x: 0.38, y: 0.45 - swing, z: 0, visibility: 0.9 };
      landmarks[14] = { x: 0.62, y: 0.45 + swing, z: 0, visibility: 0.9 };
      squareArmLast = squareArm.update(landmarks, t, [], 1);
      wideArmLast = wideArm.update(landmarks, t, [], 9 / 16);
    }

    expect(squareArmLast.walking).toBe(true);
    expect(squareArmLast.channel).toBe('arm-height');
    expect(wideArmLast.walking).toBe(false);
  });
});
