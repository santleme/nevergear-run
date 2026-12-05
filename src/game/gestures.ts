import { isFinitePoint, landmarkConfidence } from '../detector/math.ts';
import type { Point3 } from '../detector/types.ts';

const HOLD_MS = 600;
const VISIBLE = 0.6;
const NOSE = 0;
const WRISTS = [15, 16] as const;

/** Both wrists above the head, held for a moment: the player asks for the dance. */
export class ArmsUp {
  private since?: number;

  update(landmarks: readonly Point3[], now: number): boolean {
    const nose = landmarks[NOSE];
    const up =
      isFinitePoint(nose) &&
      landmarkConfidence(nose) >= VISIBLE &&
      WRISTS.every((i) => {
        const wrist = landmarks[i];
        return isFinitePoint(wrist) && landmarkConfidence(wrist) >= VISIBLE && wrist.y < nose.y;
      });
    this.since = up ? (this.since ?? now) : undefined;
    return this.since !== undefined && now - this.since >= HOLD_MS;
  }

  reset(): void {
    this.since = undefined;
  }
}
