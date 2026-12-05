import { describe, expect, it } from 'vitest';
import type { Point3 } from '../src/detector/types.ts';
import { ArmsUp } from '../src/game/gestures.ts';

function landmarks(options: {
  noseY?: number;
  noseVisibility?: number;
  leftY?: number;
  rightY?: number;
  wristVisibility?: number;
} = {}): Point3[] {
  const points: Point3[] = Array.from({ length: 17 }, () => ({ x: 0.5, y: 0.5, z: 0, visibility: 0.9 }));
  points[0] = { x: 0.5, y: options.noseY ?? 0.3, z: 0, visibility: options.noseVisibility ?? 0.95 };
  points[15] = { x: 0.4, y: options.leftY ?? 0.15, z: 0, visibility: options.wristVisibility ?? 0.95 };
  points[16] = { x: 0.6, y: options.rightY ?? 0.15, z: 0, visibility: options.wristVisibility ?? 0.95 };
  return points;
}

describe('ArmsUp', () => {
  it('triggers only after both visible wrists stay above a visible nose for 600 ms', () => {
    const gesture = new ArmsUp();
    expect(gesture.update(landmarks(), 100)).toBe(false);
    expect(gesture.update(landmarks(), 699)).toBe(false);
    expect(gesture.update(landmarks(), 700)).toBe(true);
  });

  it('rejects an invisible or non-finite nose landmark', () => {
    const gesture = new ArmsUp();
    expect(gesture.update(landmarks({ noseVisibility: 0.2 }), 0)).toBe(false);
    expect(gesture.update(landmarks({ noseVisibility: 0.2 }), 1000)).toBe(false);
    expect(gesture.update(landmarks({ noseY: Number.NaN }), 2000)).toBe(false);
    expect(gesture.update(landmarks({ noseY: Number.NaN }), 3000)).toBe(false);
  });

  it('clears hold timing when dropped or explicitly reset', () => {
    const gesture = new ArmsUp();
    expect(gesture.update(landmarks(), 0)).toBe(false);
    expect(gesture.update(landmarks({ leftY: 0.45 }), 400)).toBe(false);
    expect(gesture.update(landmarks(), 500)).toBe(false);
    expect(gesture.update(landmarks(), 1099)).toBe(false);
    expect(gesture.update(landmarks(), 1100)).toBe(true);

    gesture.reset();
    expect(gesture.update(landmarks(), 1200)).toBe(false);
    expect(gesture.update(landmarks(), 1800)).toBe(true);
  });
});
