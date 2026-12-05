import { median } from './math.ts';
import type { Point3 } from './types.ts';

const LEFT_SHOULDER = 11;
const RIGHT_SHOULDER = 12;
const LEFT_ELBOW = 13;
const RIGHT_ELBOW = 14;
const LEFT_KNEE = 25;
const RIGHT_KNEE = 26;
const LEFT_ANKLE = 27;
const RIGHT_ANKLE = 28;

const MIN_CONFIDENCE = 0.4;
const MIN_SHOULDER_WIDTH = 0.04;
/** Alternating difference (in shoulder widths) needed to register a step half-cycle. */
const LEG_THRESHOLD_SW = 0.05;
/** Upper-arm (shoulder -> elbow) 2D swing threshold in shoulder widths. */
const ARM_THRESHOLD_SW = 0.055;
/** Forward/back upper-arm swing threshold in world meters (shoulder -> elbow Z difference). */
const ARM_DEPTH_THRESHOLD_M = 0.08;
const BASELINE_TAU_MS = 1200;
const MIN_STEP_GAP_MS = 220;
const MAX_STEP_GAP_MS = 1400;
const MIN_STEPS = 2;
const PACE_WINDOW = 5;

export type WalkChannel = 'legs' | 'arm-depth' | 'arm-width' | 'arm-height' | 'none';

export interface KneeWalkReading {
  walking: boolean;
  cadenceSpm: number;
  channel: WalkChannel;
  visiblePoints: {
    shoulders: boolean;
    elbows: boolean;
    knees: boolean;
    ankles: boolean;
  };
}

function visible(point: Point3 | undefined): point is Point3 {
  return Boolean(point) && (point!.visibility ?? 1) >= MIN_CONFIDENCE;
}

/** Tracks alternating positive/negative half-cycles of a single normalized biomechanical signal. */
class AlternationChannel {
  private readonly threshold: number;
  private baseline?: number;
  private lastSampleAt?: number;
  private lastSign: -1 | 0 | 1 = 0;
  private lastStepAt?: number;
  private gaps: number[] = [];

  constructor(threshold: number) {
    this.threshold = threshold;
  }

  update(diff: number | undefined, nowMs: number): { walking: boolean; cadenceSpm: number } {
    if (diff !== undefined) {
      if (this.baseline === undefined || this.lastSampleAt === undefined) {
        this.baseline = diff;
      } else {
        const dt = Math.max(0, Math.min(500, nowMs - this.lastSampleAt));
        const alpha = 1 - Math.exp(-dt / BASELINE_TAU_MS);
        this.baseline += (diff - this.baseline) * alpha;
      }
      this.lastSampleAt = nowMs;

      const centered = diff - this.baseline;
      const sign: -1 | 0 | 1 = centered >= this.threshold ? 1 : centered <= -this.threshold ? -1 : 0;
      if (sign !== 0 && sign !== this.lastSign) {
        if (this.lastSign !== 0 && this.lastStepAt !== undefined) {
          const gap = nowMs - this.lastStepAt;
          if (gap >= MIN_STEP_GAP_MS && gap <= MAX_STEP_GAP_MS) {
            this.gaps = [...this.gaps, gap].slice(-PACE_WINDOW);
            this.lastStepAt = nowMs;
          } else if (gap > MAX_STEP_GAP_MS) {
            this.gaps = [];
            this.lastStepAt = nowMs;
          }
        } else {
          this.lastStepAt = nowMs;
        }
        this.lastSign = sign;
      }
    }
    return this.stale(nowMs);
  }

  private stale(nowMs: number): { walking: boolean; cadenceSpm: number } {
    if (this.lastStepAt === undefined || nowMs - this.lastStepAt > MAX_STEP_GAP_MS || this.gaps.length < MIN_STEPS) {
      if (this.lastStepAt !== undefined && nowMs - this.lastStepAt > MAX_STEP_GAP_MS) {
        this.lastSign = 0;
        this.lastStepAt = undefined;
        this.gaps = [];
      }
      return { walking: false, cadenceSpm: 0 };
    }
    return { walking: true, cadenceSpm: 60_000 / median(this.gaps) };
  }

  reset(): void {
    this.baseline = undefined;
    this.lastSampleAt = undefined;
    this.lastSign = 0;
    this.lastStepAt = undefined;
    this.gaps = [];
  }
}

/**
 * Detects walking in place from alternating lower-body lift (ankles/knees) OR
 * alternating upper-arm swing measured from shoulder to elbow (forward/back depth, width, & height).
 */
export class KneeWalkDetector {
  private readonly legs = new AlternationChannel(LEG_THRESHOLD_SW);
  private readonly armDepth = new AlternationChannel(ARM_DEPTH_THRESHOLD_M);
  private readonly armWidth = new AlternationChannel(ARM_THRESHOLD_SW);
  private readonly armHeight = new AlternationChannel(ARM_THRESHOLD_SW);

  update(
    landmarks: readonly Point3[],
    nowMs: number,
    worldLandmarks: readonly Point3[] = [],
    aspect = 1,
  ): KneeWalkReading {
    const scaleY = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
    const ls = landmarks[LEFT_SHOULDER];
    const rs = landmarks[RIGHT_SHOULDER];
    const width = ls && rs ? Math.hypot(rs.x - ls.x, (rs.y - ls.y) * scaleY) : 0;
    const shouldersOk = visible(ls) && visible(rs) && width >= MIN_SHOULDER_WIDTH;

    const la = landmarks[LEFT_ANKLE];
    const ra = landmarks[RIGHT_ANKLE];
    const lk = landmarks[LEFT_KNEE];
    const rk = landmarks[RIGHT_KNEE];
    const le = landmarks[LEFT_ELBOW];
    const re = landmarks[RIGHT_ELBOW];

    const visiblePoints = {
      shoulders: shouldersOk,
      elbows: visible(le) && visible(re),
      knees: visible(lk) && visible(rk),
      ankles: visible(la) && visible(ra),
    };

    let legDiff: number | undefined;
    let armDepthDiff: number | undefined;
    let armWidthDiff: number | undefined;
    let armHeightDiff: number | undefined;

    if (shouldersOk && ls && rs) {
      if (visiblePoints.ankles && la && ra) legDiff = ((la.y - ra.y) * scaleY) / width;
      else if (visiblePoints.knees && lk && rk) legDiff = ((lk.y - rk.y) * scaleY) / width;

      if (visiblePoints.elbows && le && re) {
        // Upper-arm (shoulder -> elbow) asymmetry in width (x) and vertical projection (y).
        armWidthDiff = (le.x - ls.x + (re.x - rs.x)) / width;
        armHeightDiff = ((le.y - ls.y - (re.y - rs.y)) * scaleY) / width;

        const wls = worldLandmarks[LEFT_SHOULDER];
        const wrs = worldLandmarks[RIGHT_SHOULDER];
        const wle = worldLandmarks[LEFT_ELBOW];
        const wre = worldLandmarks[RIGHT_ELBOW];
        if (wls && wrs && wle && wre) {
          armDepthDiff = wle.z - wls.z - (wre.z - wrs.z);
        }
      }
    }

    const legReading = this.legs.update(legDiff, nowMs);
    const armDepthReading = this.armDepth.update(armDepthDiff, nowMs);
    const armWidthReading = this.armWidth.update(armWidthDiff, nowMs);
    const armHeightReading = this.armHeight.update(armHeightDiff, nowMs);

    if (legReading.walking) return { ...legReading, channel: 'legs', visiblePoints };
    if (armDepthReading.walking) return { ...armDepthReading, channel: 'arm-depth', visiblePoints };
    if (armWidthReading.walking) return { ...armWidthReading, channel: 'arm-width', visiblePoints };
    if (armHeightReading.walking) return { ...armHeightReading, channel: 'arm-height', visiblePoints };
    return { walking: false, cadenceSpm: 0, channel: 'none', visiblePoints };
  }

  reset(): void {
    this.legs.reset();
    this.armDepth.reset();
    this.armWidth.reset();
    this.armHeight.reset();
  }
}

/** Maps a walking cadence (steps/min) to a virtual m/s centered on the 1.8 m/s walk animation anchor. */
export function walkSpeedFromCadence(cadenceSpm: number): number {
  if (cadenceSpm <= 0) return 0;
  return Math.min(2.2, Math.max(1.1, (cadenceSpm / 100) * 1.8));
}
