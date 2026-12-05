import { median } from './math.ts';
import { analyzePeriodicity, type TimedValue } from './periodicity.ts';
import type { TorsoVerticalSample } from './torsoVertical.ts';

export interface ContinuousSpeedReading {
  measuredAtMs: number;
  cadenceSpm: number;
  periodicity01: number;
  verticalVelocityRms: number;
  coherentVerticalVelocityRms: number;
  accelerationRms: number;
  intensity01: number;
  speedMps: number;
  smoothedSpeedMps: number;
  confidence01: number;
}

const HISTORY_MS = 1500;
const VELOCITY_WINDOW_MS = 300;
const MIN_PERIOD_MS = 175;
const MAX_PERIOD_MS = 1200;
const PERIODICITY_GATE_START = 0.3;
const PERIODICITY_GATE_FULL = 0.55;
const DISPLACEMENT_GATE_START = 0.0025;
const DISPLACEMENT_GATE_FULL = 0.006;
const MIN_EFFECTIVE_STEP_M = 0.45;
const VERTICAL_STEP_GAIN_M = 35;
const ARM_STEP_GAIN_M = 8;
const MAX_EFFECTIVE_STEP_M = 1.7;
const TAU_UP_S = 0.25;
const TAU_DOWN_S = 0.5;
const TAU_STOP_S = 0.15;
const INTENSITY_FULL_ACCELERATION = 5;
const BASELINE_TAU_S = 2.5;
const MAX_BASELINE_STEP_MS = 250;
const MAX_DERIVATIVE_GAP_MS = 150;
/** Longest camera hitch masked out of the history; a longer one starts the measurement over. */
const MAX_CAMERA_HITCH_MS = 280;
/** Longest frame interval still bridged by a straight line, enough for a camera at 6 fps. */
const MAX_INTERP_GAP_MS = 180;
const MIN_HARMONIC_WINDOW_MS = 350;
const MAX_HARMONIC_WINDOW_MS = 1200;
const MIN_HARMONIC_SAMPLES = 4;
const MAX_HARMONIC_CONDITION = 50;
const PERIODICITY_MIN_OBSERVED_COVERAGE = 0.5;
const PERIODICITY_MIN_PAIR_COVERAGE = 0.25;
const FREQUENCY_MEMORY_MS = 1500;
const MAX_JUMP_BRIDGE_MS = 700;
/** From takeoff: the longest the pre-jump speed stands in while the history refills after a landing. */
const MAX_JUMP_HOLD_MS = 1100;
/** A jump is recognized after takeoff, when the ascent may already have spoilt the measurement. */
const JUMP_RECOGNITION_MS = 250;
/** Above this frame interval, straight chords between samples start to bend a sprint's period. */
const SPARSE_INTERVAL_MS = 60;
const MIN_SPRINT_HZ = 3;
/** Cycles per frame beyond which a sampled oscillation cannot be told apart from its alias. */
const MAX_CYCLES_PER_FRAME = 0.47;
const SPRINT_COARSE_STEP_HZ = 0.1;
const SPRINT_COARSE_MIN_R2 = 0.55;
const SPRINT_SEARCH_STEP_HZ = 0.02;
const MIN_SPRINT_FIT_R2 = 0.9;
const MIN_SPRINT_SAMPLES = 10;
const MIN_SPRINT_SPAN_MS = 1200;
/** In-phase head or hip fraction matching BounceDetector: arm-only recordings stay under 0.45, running starts at 0.71. */
const CORROBORATION_GATE_START = 0.42;
const CORROBORATION_GATE_FULL = 0.62;
const CORROBORATION_MIN_COS_PHASE = 0.5;
const SHOULDER_BALANCE_START = 0.25;
const SHOULDER_BALANCE_FULL = 0.5;
const MIN_STRIDE_FIT_SAMPLES = 6;
const MIN_STRIDE_WINDOW_MS = 800;
const MIN_STRIDE_PIVOT_RATIO = 0.01;
/** Alternating-knee corroboration thresholds aligned with CadenceTracker. */
const KNEE_WINDOW_MS = 2000;
const KNEE_MIN_SPAN_MS = 950;
const KNEE_RECENT_MS = 450;
const KNEE_DROPOUT_MS = 350;
const KNEE_MIN_SPREAD_SW = 0.1;
const KNEE_QUIET_SPREAD_SW = 0.04;
const KNEE_MIN_CYCLE_MS = MIN_PERIOD_MS * 2;
const KNEE_MAX_CYCLE_MS = 1000;
/** Smooth roll-off just past KNEE_MAX_CYCLE_MS so minor shoulder-period jitter at 120 spm does not flutter. */
const KNEE_CYCLE_GATE_END_MS = 1060;
/** Maximum relative step-frequency gap between alternating knees and shoulder bounce. */
const KNEE_CADENCE_TOLERANCE = 0.18;
/** Wider peak-search band so linear-detrending drift near the cycle edges cannot drop a matching peak. */
const KNEE_SEARCH_MIN_CYCLE_MS = Math.floor(KNEE_MIN_CYCLE_MS / (1 + KNEE_CADENCE_TOLERANCE));
const KNEE_SEARCH_MAX_CYCLE_MS = Math.ceil(KNEE_CYCLE_GATE_END_MS / (1 - KNEE_CADENCE_TOLERANCE));
/** Lookback to recognize that a pre-jump run relied on knees even if takeoff ascent briefly lifts the head. */
const KNEE_JUMP_RECOGNITION_MS = JUMP_RECOGNITION_MS + 150;
/** From jump recognition: longest time the post-jump knee bridge may stand in while knee history refills. */
const MAX_KNEE_JUMP_HOLD_MS = MAX_JUMP_BRIDGE_MS + 1600;

interface HarmonicFit {
  cos: number;
  sin: number;
  rms: number;
  r2: number;
}

interface Corroboration {
  factor: number;
  kneeCorroborated: boolean;
  kneeBridged: boolean;
}

const NO_KNEE_CORROBORATION: Corroboration = { factor: 0, kneeCorroborated: false, kneeBridged: false };

interface Evidence {
  frequencyHz: number;
  frequencyMeasured: boolean;
  periodicity01: number;
  verticalVelocityRms: number;
  coherentVerticalVelocityRms: number;
  accelerationRms: number;
  intensity01: number;
  movementAmplitudeRms: number;
  speedMps: number;
  confidence01: number;
}

interface Measurement extends Evidence {
  /** Whether the recent samples sufficed to measure an amplitude at all. */
  covered: boolean;
  /** Whether alternating knees directly confirmed this frame's bounce via periodicity. */
  kneeCorroborated: boolean;
  /** Whether this frame relied on the post-jump knee refill bridge. */
  kneeBridged: boolean;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const x = clamp01((value - edge0) / (edge1 - edge0));
  return x * x * (3 - 2 * x);
}

function trim(entries: TimedValue[], nowMs: number, maxAgeMs: number): void {
  let retained = 0;
  for (const entry of entries) {
    if (nowMs - entry.t <= maxAgeMs) {
      entries[retained] = entry;
      retained += 1;
    }
  }
  entries.length = retained;
}

function rms(
  entries: readonly TimedValue[],
  nowMs: number,
  maxAgeMs: number,
  centered: boolean,
  afterMs = Number.NEGATIVE_INFINITY,
): number {
  let count = 0;
  let sum = 0;
  for (let i = entries.length - 1; i >= 0 && nowMs - entries[i]!.t <= maxAgeMs && entries[i]!.t > afterMs; i -= 1) {
    sum += entries[i]!.value;
    count += 1;
  }
  if (count < 2) return 0;
  const mean = centered ? sum / count : 0;
  let sumSq = 0;
  for (let i = entries.length - 1; i >= 0 && nowMs - entries[i]!.t <= maxAgeMs && entries[i]!.t > afterMs; i -= 1) {
    const delta = entries[i]!.value - mean;
    sumSq += delta * delta;
  }
  return Math.sqrt(sumSq / count);
}

/** Least-squares sinusoid at one frequency; the intercept keeps posture out of the fit. */
function harmonicFit(
  entries: readonly TimedValue[],
  startIndex: number,
  frequencyHz: number,
  originMs = (entries[startIndex]!.t + entries[entries.length - 1]!.t) / 2,
): HarmonicFit | undefined {
  let n = 0;
  let sumC = 0;
  let sumS = 0;
  let sumCC = 0;
  let sumCS = 0;
  let sumSS = 0;
  let sumY = 0;
  let sumCY = 0;
  let sumSY = 0;
  let sumYY = 0;
  const omega = (2 * Math.PI * frequencyHz) / 1000;
  for (let i = startIndex; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const phase = omega * (entry.t - originMs);
    const cosine = Math.cos(phase);
    const sine = Math.sin(phase);
    const value = entry.value;
    n += 1;
    sumC += cosine;
    sumS += sine;
    sumCC += cosine * cosine;
    sumCS += cosine * sine;
    sumSS += sine * sine;
    sumY += value;
    sumCY += cosine * value;
    sumSY += sine * value;
    sumYY += value * value;
  }
  // Closed-form inverse of the symmetric 3x3 normal matrix to avoid per-call allocations.
  const c00 = sumCC * sumSS - sumCS * sumCS;
  const c01 = sumS * sumCS - sumC * sumSS;
  const c02 = sumC * sumCS - sumS * sumCC;
  const c11 = n * sumSS - sumS * sumS;
  const c12 = sumC * sumS - n * sumCS;
  const c22 = n * sumCC - sumC * sumC;
  const det = n * c00 + sumC * c01 + sumS * c02;
  if (Math.abs(det) < 1e-10) return undefined;
  const matrixNormSq = n * n + sumCC * sumCC + sumSS * sumSS + 2 * (sumC * sumC + sumS * sumS + sumCS * sumCS);
  const inverseNormSq =
    (c00 * c00 + c11 * c11 + c22 * c22 + 2 * (c01 * c01 + c02 * c02 + c12 * c12)) / (det * det);
  if (Math.sqrt(matrixNormSq * inverseNormSq) > MAX_HARMONIC_CONDITION) return undefined;
  const invDet = 1 / det;
  const intercept = (c00 * sumY + c01 * sumCY + c02 * sumSY) * invDet;
  const cos = (c01 * sumY + c11 * sumCY + c12 * sumSY) * invDet;
  const sin = (c02 * sumY + c12 * sumCY + c22 * sumSY) * invDet;
  const total = sumYY - (sumY * sumY) / n;
  const residual = sumYY - intercept * sumY - cos * sumCY - sin * sumSY;
  return { cos, sin, rms: Math.hypot(cos, sin) / Math.SQRT2, r2: total > 1e-12 ? 1 - residual / total : 0 };
}

function windowStartIndex(entries: readonly TimedValue[], nowMs: number, reachMs: number): number {
  let start = entries.length;
  while (start > 0 && nowMs - entries[start - 1]!.t <= reachMs) start -= 1;
  return start;
}

/** Harmonic fit over the recent window, or undefined when it holds too little to tell. */
function harmonicWindowFit(
  entries: readonly TimedValue[],
  nowMs: number,
  windowMs: number,
  frequencyHz: number,
  reachMsOverride?: number,
  originMs?: number,
): HarmonicFit | undefined {
  if (frequencyHz <= 0) return undefined;
  let reachMs = reachMsOverride;
  if (reachMs === undefined) {
    // A camera hitch holds no evidence, so the window reaches back past the longest one inside it.
    let hitchMs = 0;
    for (let i = entries.length - 1; i > 0 && nowMs - entries[i]!.t <= windowMs; i -= 1) {
      const gapMs = entries[i]!.t - entries[i - 1]!.t;
      if (gapMs > MAX_DERIVATIVE_GAP_MS && gapMs <= MAX_CAMERA_HITCH_MS) hitchMs = Math.max(hitchMs, gapMs);
    }
    reachMs = windowMs + hitchMs;
  }
  const start = windowStartIndex(entries, nowMs, reachMs);
  if (entries.length - start < MIN_HARMONIC_SAMPLES) return undefined;
  const periodMs = 1000 / frequencyHz;
  const spanMs = entries[entries.length - 1]!.t - entries[start]!.t;
  if (spanMs < Math.min(windowMs * 0.65, periodMs * 0.7)) return undefined;
  return harmonicFit(entries, start, frequencyHz, originMs);
}

/** Signed in-phase fraction of `ref` carried by `aux`; rejects quadrature and anti-phase motion. */
function inPhaseProjection(aux: HarmonicFit, ref: HarmonicFit): number {
  const refEnergy = ref.cos * ref.cos + ref.sin * ref.sin;
  const auxEnergy = aux.cos * aux.cos + aux.sin * aux.sin;
  if (refEnergy <= 1e-12 || auxEnergy <= 1e-12) return 0;
  const dot = aux.cos * ref.cos + aux.sin * ref.sin;
  if (dot / Math.sqrt(refEnergy * auxEnergy) < CORROBORATION_MIN_COS_PHASE) return 0;
  return dot / refEnergy;
}

/**
 * Fits `[1, cos(ωt), sin(ωt), cos(ωt/2), sin(ωt/2)]` jointly to shoulder midpoint and half-tilt
 * `(left - right) / 2` over a stride-length window so opposing half-frequency shoulder roll cannot
 * leak into the step-frequency bounce comparison, even with uneven camera timestamps.
 */
function fitStepWithoutStride(
  midEntries: readonly TimedValue[],
  tiltEntries: readonly TimedValue[],
  nowMs: number,
  frequencyHz: number,
): { mid: HarmonicFit; tilt: HarmonicFit } | undefined {
  if (frequencyHz <= 0 || midEntries.length !== tiltEntries.length) return undefined;
  const stridePeriodMs = 2000 / frequencyHz;
  const windowMs = Math.min(HISTORY_MS, Math.max(stridePeriodMs, MIN_STRIDE_WINDOW_MS));
  const start = windowStartIndex(midEntries, nowMs, windowMs);
  const n = midEntries.length - start;
  if (n < MIN_STRIDE_FIT_SAMPLES) return undefined;
  const spanMs = midEntries[midEntries.length - 1]!.t - midEntries[start]!.t;
  if (spanMs < Math.min(windowMs * 0.75, stridePeriodMs * 0.75)) return undefined;

  const originMs = (midEntries[start]!.t + midEntries[midEntries.length - 1]!.t) / 2;
  const omega = (2 * Math.PI * frequencyHz) / 1000;
  const halfOmega = omega * 0.5;
  const aug = Array.from({ length: 5 }, () => new Float64Array(7));
  const basis = new Float64Array(5);
  basis[0] = 1;
  for (let i = start; i < midEntries.length; i += 1) {
    const dt = midEntries[i]!.t - originMs;
    const stepPhase = omega * dt;
    const stridePhase = halfOmega * dt;
    basis[1] = Math.cos(stepPhase);
    basis[2] = Math.sin(stepPhase);
    basis[3] = Math.cos(stridePhase);
    basis[4] = Math.sin(stridePhase);
    const midVal = midEntries[i]!.value;
    const tiltVal = tiltEntries[i]!.value;
    for (let r = 0; r < 5; r += 1) {
      const row = aug[r]!;
      const br = basis[r]!;
      for (let c = r; c < 5; c += 1) row[c]! += br * basis[c]!;
      row[5]! += br * midVal;
      row[6]! += br * tiltVal;
    }
  }
  for (let r = 1; r < 5; r += 1) {
    for (let c = 0; c < r; c += 1) aug[r]![c] = aug[c]![r]!;
  }

  const minPivot = n * MIN_STRIDE_PIVOT_RATIO;
  for (let col = 0; col < 5; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < 5; row += 1) {
      if (Math.abs(aug[row]![col]!) > Math.abs(aug[pivot]![col]!)) pivot = row;
    }
    const pivotVal = aug[pivot]![col]!;
    if (Math.abs(pivotVal) < minPivot) return undefined;
    if (pivot !== col) {
      const swap = aug[col]!;
      aug[col] = aug[pivot]!;
      aug[pivot] = swap;
    }
    const pivotRow = aug[col]!;
    for (let row = 0; row < 5; row += 1) {
      if (row === col) continue;
      const target = aug[row]!;
      const factor = target[col]! / pivotVal;
      for (let k = col; k < 7; k += 1) target[k]! -= factor * pivotRow[k]!;
    }
  }

  const midCos = aug[1]![5]! / aug[1]![1]!;
  const midSin = aug[2]![5]! / aug[2]![2]!;
  const tiltCos = aug[1]![6]! / aug[1]![1]!;
  const tiltSin = aug[2]![6]! / aug[2]![2]!;
  return {
    mid: { cos: midCos, sin: midSin, rms: Math.hypot(midCos, midSin) / Math.SQRT2, r2: 0 },
    tilt: { cos: tiltCos, sin: tiltSin, rms: Math.hypot(tiltCos, tiltSin) / Math.SQRT2, r2: 0 },
  };
}

/**
 * A sprint on a slow camera, fitted to the observed timestamps: a single sinusoid has to explain
 * the whole history, so every cycle in it repeats. Silent on faster cameras.
 */
function sparseSprint(entries: readonly TimedValue[]): { frequencyHz: number; r2: number } | undefined {
  if (entries.length < MIN_SPRINT_SAMPLES) return undefined;
  const intervals: number[] = [];
  let maxInterval = 0;
  for (let i = 1; i < entries.length; i += 1) {
    const gap = entries[i]!.t - entries[i - 1]!.t;
    intervals.push(gap);
    if (gap > maxInterval) maxInterval = gap;
  }
  const spanMs = entries[entries.length - 1]!.t - entries[0]!.t;
  const typicalMs = median(intervals);
  if (spanMs < MIN_SPRINT_SPAN_MS || typicalMs <= SPARSE_INTERVAL_MS) return undefined;
  if (maxInterval > MAX_CAMERA_HITCH_MS) return undefined;
  const maxHz = Math.min(1000 / MIN_PERIOD_MS, (MAX_CYCLES_PER_FRAME * 1000) / typicalMs);
  if (maxHz < MIN_SPRINT_HZ) return undefined;

  let best: { frequencyHz: number; r2: number } | undefined;
  const refine = (lowHz: number, highHz: number) => {
    const startHz = Math.max(MIN_SPRINT_HZ, lowHz);
    const endHz = Math.min(maxHz, highHz);
    for (let hz = startHz; hz <= endHz + 1e-9; hz += SPRINT_SEARCH_STEP_HZ) {
      const r2 = harmonicFit(entries, 0, hz)?.r2 ?? 0;
      if (r2 >= MIN_SPRINT_FIT_R2 && r2 > (best?.r2 ?? 0)) best = { frequencyHz: hz, r2 };
    }
  };

  // Coarse scan finds candidate main lobes (width ~1/spanMs > 0.65 Hz) before fine refinement.
  let refinedUntil = MIN_SPRINT_HZ - SPRINT_SEARCH_STEP_HZ;
  for (let hz = MIN_SPRINT_HZ; hz <= maxHz + 1e-9; hz += SPRINT_COARSE_STEP_HZ) {
    const probe = Math.min(hz, maxHz);
    const r2 = harmonicFit(entries, 0, probe)?.r2 ?? 0;
    if (r2 >= SPRINT_COARSE_MIN_R2) {
      const low = Math.max(refinedUntil + SPRINT_SEARCH_STEP_HZ, probe - SPRINT_COARSE_STEP_HZ);
      const high = Math.min(maxHz, probe + SPRINT_COARSE_STEP_HZ);
      refine(low, high);
      refinedUntil = Math.max(refinedUntil, high);
    }
  }
  return best;
}

const ZERO_EVIDENCE: Evidence = {
  frequencyHz: 0,
  frequencyMeasured: false,
  periodicity01: 0,
  verticalVelocityRms: 0,
  coherentVerticalVelocityRms: 0,
  accelerationRms: 0,
  intensity01: 0,
  movementAmplitudeRms: 0,
  speedMps: 0,
  confidence01: 0,
};

/**
 * Continuous virtual-speed estimate for running in place. The output is a calibrated game signal,
 * not physical overground speed: horizontal displacement in the room is zero by definition.
 */
export class ContinuousSpeedEstimator {
  private verticalHistory: TimedValue[] = [];
  private tiltHistory: TimedValue[] = [];
  private headHistory: TimedValue[] = [];
  private hipHistory: TimedValue[] = [];
  private kneeHistory: TimedValue[] = [];
  private verticalVelocityHistory: TimedValue[] = [];
  private armHistory: TimedValue[] = [];
  private verticalBaseline?: number;
  private headBaseline?: number;
  private hipBaseline?: number;
  private previousVertical?: number;
  private lastSampleAt?: number;
  private lastOutputAt?: number;
  private suspendedEvidence?: Evidence;
  private suspensionStartedAtMs?: number;
  private lastRun?: { evidence: Evidence; atMs: number };
  private lastKneeCorroboratedAtMs?: number;
  private jumpHold?: { evidence: Evidence; untilMs: number };
  private kneeJumpBridge?: { afterMs: number; untilMs: number };
  private frequencyMemory?: { frequencyHz: number; periodicity01: number; notAfterMs: number };
  private smoothedSpeedMps = 0;

  update(
    sample: TorsoVerticalSample | undefined,
    nowMs: number,
    options: { suspend?: boolean } = {},
  ): ContinuousSpeedReading {
    if (sample && !options.suspend) this.ingest(sample, nowMs);

    let evidence: Evidence;
    if (options.suspend) {
      this.suspensionStartedAtMs ??= nowMs;
      if (!this.suspendedEvidence) {
        const fresh =
          this.lastRun && nowMs - this.lastRun.atMs <= JUMP_RECOGNITION_MS ? this.lastRun.evidence : undefined;
        // Only a fresh measurement starts a hold, so follow-up hops cannot extend one.
        if (fresh) this.jumpHold = { evidence: fresh, untilMs: nowMs + MAX_JUMP_HOLD_MS };
        else if (this.jumpHold && nowMs > this.jumpHold.untilMs) this.jumpHold = undefined;
        const freshKnees =
          fresh !== undefined &&
          fresh.speedMps > 0 &&
          this.lastKneeCorroboratedAtMs !== undefined &&
          nowMs - this.lastKneeCorroboratedAtMs <= KNEE_JUMP_RECOGNITION_MS;
        this.kneeJumpBridge = freshKnees ? { afterMs: nowMs, untilMs: nowMs + MAX_KNEE_JUMP_HOLD_MS } : undefined;
        this.suspendedEvidence = fresh ?? this.jumpHold?.evidence ?? ZERO_EVIDENCE;
        if (this.suspendedEvidence.frequencyHz > 0) {
          this.frequencyMemory = {
            frequencyHz: this.suspendedEvidence.frequencyHz,
            periodicity01: this.suspendedEvidence.periodicity01,
            notAfterMs: nowMs + FREQUENCY_MEMORY_MS,
          };
        } else {
          this.frequencyMemory = undefined;
        }
      } else {
        if (this.frequencyMemory && this.suspendedEvidence.frequencyHz > 0) {
          this.frequencyMemory.notAfterMs = nowMs + FREQUENCY_MEMORY_MS;
        }
        if (this.kneeJumpBridge) this.kneeJumpBridge.afterMs = nowMs;
      }
      const bridging =
        nowMs - this.suspensionStartedAtMs <= MAX_JUMP_BRIDGE_MS && (!this.jumpHold || nowMs <= this.jumpHold.untilMs);
      if (!bridging) {
        this.frequencyMemory = undefined;
        this.kneeJumpBridge = undefined;
      }
      evidence = bridging ? this.suspendedEvidence : ZERO_EVIDENCE;
    } else {
      this.suspendedEvidence = undefined;
      this.suspensionStartedAtMs = undefined;
      const measured = this.measure(nowMs);
      if (measured.covered && measured.frequencyMeasured && !measured.kneeBridged) {
        this.lastRun = { evidence: measured, atMs: nowMs };
        if (measured.kneeCorroborated) this.lastKneeCorroboratedAtMs = nowMs;
      }
      if (this.jumpHold && (measured.covered || nowMs > this.jumpHold.untilMs)) this.jumpHold = undefined;
      if (this.kneeJumpBridge && nowMs > this.kneeJumpBridge.untilMs) this.kneeJumpBridge = undefined;
      evidence = this.jumpHold?.evidence ?? measured;
    }

    const previousOutputAt = this.lastOutputAt;
    const dtS = previousOutputAt === undefined ? 0 : Math.min(0.5, Math.max(0, (nowMs - previousOutputAt) / 1000));
    const tau =
      evidence.speedMps > this.smoothedSpeedMps
        ? TAU_UP_S
        : evidence.movementAmplitudeRms < DISPLACEMENT_GATE_START
          ? TAU_STOP_S
          : TAU_DOWN_S;
    const alpha = dtS > 0 ? 1 - Math.exp(-dtS / tau) : 0;
    this.smoothedSpeedMps += (evidence.speedMps - this.smoothedSpeedMps) * alpha;
    if (evidence.speedMps === 0 && evidence.movementAmplitudeRms < DISPLACEMENT_GATE_START * 0.5 && this.smoothedSpeedMps < 0.01)
      this.smoothedSpeedMps = 0;
    this.lastOutputAt = nowMs;

    return {
      measuredAtMs: nowMs,
      cadenceSpm: evidence.frequencyHz * 60,
      periodicity01: evidence.periodicity01,
      verticalVelocityRms: evidence.verticalVelocityRms,
      coherentVerticalVelocityRms: evidence.coherentVerticalVelocityRms,
      accelerationRms: evidence.accelerationRms,
      intensity01: evidence.intensity01,
      speedMps: evidence.speedMps,
      smoothedSpeedMps: this.smoothedSpeedMps,
      confidence01: evidence.confidence01,
    };
  }

  /** Drops already-ingested ascent frames when a jump is recognized slightly after takeoff. */
  discardSince(startMs: number): void {
    this.verticalHistory = this.verticalHistory.filter((entry) => entry.t < startMs);
    this.tiltHistory = this.tiltHistory.filter((entry) => entry.t < startMs);
    this.headHistory = this.headHistory.filter((entry) => entry.t < startMs);
    this.hipHistory = this.hipHistory.filter((entry) => entry.t < startMs);
    this.kneeHistory = this.kneeHistory.filter((entry) => entry.t < startMs);
    this.verticalVelocityHistory = this.verticalVelocityHistory.filter((entry) => entry.t < startMs);
    this.armHistory = this.armHistory.filter((entry) => entry.t < startMs);
    const tail = this.verticalHistory[this.verticalHistory.length - 1];
    this.previousVertical = tail?.value;
    this.lastSampleAt = tail?.t;
  }

  private ingest(sample: TorsoVerticalSample, nowMs: number): void {
    const width = Math.max(sample.shoulders.width, 1e-6);
    const midpoint = (sample.shoulders.left + sample.shoulders.right) / 2;
    const baseline = this.verticalBaseline ?? midpoint;
    const vertical = (midpoint - baseline) / width;
    const dtMs = this.lastSampleAt === undefined ? 0 : nowMs - this.lastSampleAt;
    const follow =
      dtMs > 0 ? 1 - Math.exp(-Math.min(dtMs, MAX_BASELINE_STEP_MS) / 1000 / BASELINE_TAU_S) : 0;

    if (this.verticalBaseline === undefined) this.verticalBaseline = midpoint;
    else if (follow > 0) this.verticalBaseline += (midpoint - this.verticalBaseline) * follow;

    this.verticalHistory.push({ t: nowMs, value: vertical });
    this.tiltHistory.push({ t: nowMs, value: (sample.shoulders.left - sample.shoulders.right) / (2 * width) });
    if (this.previousVertical !== undefined && dtMs > 0 && dtMs <= MAX_DERIVATIVE_GAP_MS) {
      this.verticalVelocityHistory.push({ t: nowMs, value: (vertical - this.previousVertical) / (dtMs / 1000) });
    }
    this.previousVertical = vertical;

    if (Number.isFinite(sample.shoulders.head)) {
      const headBase = this.headBaseline ?? sample.shoulders.head;
      this.headHistory.push({ t: nowMs, value: (sample.shoulders.head - headBase) / width });
      if (this.headBaseline === undefined) this.headBaseline = sample.shoulders.head;
      else if (follow > 0) this.headBaseline += (sample.shoulders.head - this.headBaseline) * follow;
    }
    if (Number.isFinite(sample.shoulders.hips)) {
      const hipBase = this.hipBaseline ?? sample.shoulders.hips;
      this.hipHistory.push({ t: nowMs, value: (sample.shoulders.hips - hipBase) / width });
      if (this.hipBaseline === undefined) this.hipBaseline = sample.shoulders.hips;
      else if (follow > 0) this.hipBaseline += (sample.shoulders.hips - this.hipBaseline) * follow;
    }
    if (Number.isFinite(sample.shoulders.kneeDelta)) {
      this.kneeHistory.push({ t: nowMs, value: sample.shoulders.kneeDelta / width });
    }

    const arm =
      Number.isFinite(sample.shoulders.leftWrist) && Number.isFinite(sample.shoulders.rightWrist)
        ? (sample.shoulders.leftWrist - sample.shoulders.rightWrist) / width
        : Number.NaN;
    if (Number.isFinite(arm)) this.armHistory.push({ t: nowMs, value: arm });
    this.lastSampleAt = nowMs;
  }

  private measure(nowMs: number): Measurement {
    trim(this.verticalHistory, nowMs, HISTORY_MS);
    trim(this.tiltHistory, nowMs, HISTORY_MS);
    trim(this.headHistory, nowMs, HISTORY_MS);
    trim(this.hipHistory, nowMs, HISTORY_MS);
    trim(this.kneeHistory, nowMs, KNEE_WINDOW_MS);
    trim(this.verticalVelocityHistory, nowMs, VELOCITY_WINDOW_MS);
    trim(this.armHistory, nowMs, HISTORY_MS);

    const memoryForGap = this.frequencyMemory && nowMs <= this.frequencyMemory.notAfterMs ? this.frequencyMemory : undefined;
    const periodicity = analyzePeriodicity(this.verticalHistory, MIN_PERIOD_MS, MAX_PERIOD_MS, {
      windowMs: HISTORY_MS,
      minSpanMs: 1200,
      maxGapMs: memoryForGap ? 700 : MAX_CAMERA_HITCH_MS,
      minObservedCoverage: PERIODICITY_MIN_OBSERVED_COVERAGE,
      minPairCoverage: PERIODICITY_MIN_PAIR_COVERAGE,
      interpGapMs: MAX_INTERP_GAP_MS,
      stepMs: 25,
      maxLagMs: MAX_PERIOD_MS,
      minTrough: -0.2,
      minR1: 0.2,
      checkStationarity: true,
    });
    const sprint = sparseSprint(this.verticalHistory);
    const measuredFrequencyHz =
      sprint?.frequencyHz ?? (periodicity.periodic && periodicity.periodMs > 0 ? 1000 / periodicity.periodMs : 0);
    const memory = memoryForGap;
    const frequencyHz = measuredFrequencyHz || memory?.frequencyHz || 0;
    const periodicity01 = measuredFrequencyHz
      ? clamp01(sprint?.r2 ?? periodicity.regularity)
      : memory
        ? clamp01(memory.periodicity01)
        : 0;

    const verticalVelocityRms = rms(this.verticalVelocityHistory, nowMs, VELOCITY_WINDOW_MS, false);
    const harmonicWindowMs =
      frequencyHz > 0
        ? Math.max(MIN_HARMONIC_WINDOW_MS, Math.min(MAX_HARMONIC_WINDOW_MS, 1000 / frequencyHz))
        : MIN_HARMONIC_WINDOW_MS;
    let hitchMs = 0;
    for (let i = this.verticalHistory.length - 1; i > 0 && nowMs - this.verticalHistory[i]!.t <= harmonicWindowMs; i -= 1) {
      const gapMs = this.verticalHistory[i]!.t - this.verticalHistory[i - 1]!.t;
      if (gapMs > MAX_DERIVATIVE_GAP_MS && gapMs <= MAX_CAMERA_HITCH_MS) hitchMs = Math.max(hitchMs, gapMs);
    }
    const reachMs = harmonicWindowMs + hitchMs;
    const originMs = nowMs - reachMs / 2;
    const shoulderFit = harmonicWindowFit(this.verticalHistory, nowMs, harmonicWindowMs, frequencyHz, reachMs, originMs);
    const verticalAmplitudeRms = shoulderFit?.rms ?? 0;
    const corroboration = shoulderFit
      ? this.corroborateBounce(shoulderFit, nowMs, harmonicWindowMs, frequencyHz, reachMs, originMs)
      : NO_KNEE_CORROBORATION;
    const armAmplitudeRms = rms(this.armHistory, nowMs, Math.max(harmonicWindowMs, 600), true);
    const gate =
      smoothstep(PERIODICITY_GATE_START, PERIODICITY_GATE_FULL, periodicity01) *
      smoothstep(DISPLACEMENT_GATE_START, DISPLACEMENT_GATE_FULL, verticalAmplitudeRms) *
      corroboration.factor;
    const effectiveStepM = Math.min(
      MAX_EFFECTIVE_STEP_M,
      MIN_EFFECTIVE_STEP_M + VERTICAL_STEP_GAIN_M * verticalAmplitudeRms + ARM_STEP_GAIN_M * armAmplitudeRms,
    );
    const speedMps = gate * frequencyHz * effectiveStepM;
    const coherentVerticalVelocityRms = frequencyHz > 0 ? 2 * Math.PI * frequencyHz * verticalAmplitudeRms : 0;
    const accelerationRms = frequencyHz > 0 ? 2 * Math.PI * frequencyHz * coherentVerticalVelocityRms : 0;

    return {
      frequencyHz,
      frequencyMeasured: measuredFrequencyHz > 0,
      periodicity01,
      verticalVelocityRms,
      coherentVerticalVelocityRms,
      accelerationRms,
      intensity01: clamp01(accelerationRms / INTENSITY_FULL_ACCELERATION),
      movementAmplitudeRms: verticalAmplitudeRms * corroboration.factor,
      speedMps,
      confidence01: gate,
      covered: shoulderFit !== undefined,
      kneeCorroborated: corroboration.kneeCorroborated,
      kneeBridged: corroboration.kneeBridged,
    };
  }

  /**
   * Separates whole-torso bounce from standing arm swings that hoist the shoulders under a steady
   * head or hips. Accepts compatible alternating-knee running when head and hips stay quiet, and
   * falls back to left/right shoulder symmetry when neither auxiliary landmark is visible.
   */
  private corroborateBounce(
    shoulderFit: HarmonicFit,
    nowMs: number,
    windowMs: number,
    frequencyHz: number,
    reachMs: number,
    originMs: number,
  ): Corroboration {
    const headFit = harmonicWindowFit(this.headHistory, nowMs, windowMs, frequencyHz, reachMs, originMs);
    const hipFit = harmonicWindowFit(this.hipHistory, nowMs, windowMs, frequencyHz, reachMs, originMs);
    if (headFit || hipFit) {
      const best = Math.max(
        headFit ? inPhaseProjection(headFit, shoulderFit) : 0,
        hipFit ? inPhaseProjection(hipFit, shoulderFit) : 0,
      );
      const torsoFactor = smoothstep(CORROBORATION_GATE_START, CORROBORATION_GATE_FULL, best);
      if (torsoFactor >= 1) return { factor: 1, kneeCorroborated: false, kneeBridged: false };
      const knee = this.kneeCorroboration(nowMs, frequencyHz);
      if (knee.factor > torsoFactor) return knee;
      return { factor: torsoFactor, kneeCorroborated: false, kneeBridged: false };
    }
    const knee = this.kneeCorroboration(nowMs, frequencyHz);
    if (knee.factor > 0) return knee;
    const separated = fitStepWithoutStride(this.verticalHistory, this.tiltHistory, nowMs, frequencyHz);
    const fallbackTilt = separated
      ? undefined
      : harmonicWindowFit(this.tiltHistory, nowMs, windowMs, frequencyHz, reachMs, originMs);
    if (!separated && !fallbackTilt) return { factor: 1, kneeCorroborated: false, kneeBridged: false };
    const mid = separated ? separated.mid : shoulderFit;
    const tilt = separated ? separated.tilt : fallbackTilt!;
    const leftCos = mid.cos + tilt.cos;
    const leftSin = mid.sin + tilt.sin;
    const rightCos = mid.cos - tilt.cos;
    const rightSin = mid.sin - tilt.sin;
    const leftProj = inPhaseProjection({ cos: leftCos, sin: leftSin, rms: Math.hypot(leftCos, leftSin) / Math.SQRT2, r2: 0 }, mid);
    const rightProj = inPhaseProjection({ cos: rightCos, sin: rightSin, rms: Math.hypot(rightCos, rightSin) / Math.SQRT2, r2: 0 }, mid);
    const maxProj = Math.max(leftProj, rightProj);
    if (maxProj <= 1e-6) return NO_KNEE_CORROBORATION;
    return {
      factor: smoothstep(SHOULDER_BALANCE_START, SHOULDER_BALANCE_FULL, Math.min(leftProj, rightProj) / maxProj),
      kneeCorroborated: false,
      kneeBridged: false,
    };
  }

  private kneeCorroboration(nowMs: number, frequencyHz: number): Corroboration {
    if (frequencyHz <= 0) return NO_KNEE_CORROBORATION;
    const expectedCycleMs = 2000 / frequencyHz;
    if (expectedCycleMs < KNEE_MIN_CYCLE_MS - 1e-6 || expectedCycleMs > KNEE_CYCLE_GATE_END_MS) {
      return NO_KNEE_CORROBORATION;
    }
    const cycleGate = smoothstep(KNEE_CYCLE_GATE_END_MS, KNEE_MAX_CYCLE_MS, expectedCycleMs);
    const latest = this.kneeHistory[this.kneeHistory.length - 1];
    if (!latest || nowMs - latest.t > KNEE_DROPOUT_MS) {
      this.kneeJumpBridge = undefined;
      return NO_KNEE_CORROBORATION;
    }
    if (
      this.kneeHistory.length >= MIN_HARMONIC_SAMPLES &&
      rms(this.kneeHistory, nowMs, 1000, true) >= KNEE_MIN_SPREAD_SW &&
      rms(this.kneeHistory, nowMs, KNEE_RECENT_MS, true) >= KNEE_QUIET_SPREAD_SW
    ) {
      const period = analyzePeriodicity(this.kneeHistory, KNEE_SEARCH_MIN_CYCLE_MS, KNEE_SEARCH_MAX_CYCLE_MS, {
        windowMs: KNEE_WINDOW_MS,
        minSpanMs: KNEE_MIN_SPAN_MS,
        maxGapMs: KNEE_DROPOUT_MS,
        maxLagMs: KNEE_SEARCH_MAX_CYCLE_MS,
        minTrough: -0.35,
        minR1: 0.55,
        checkStationarity: false,
      });
      if (period.periodic && period.periodMs > 0) {
        const kneeStepHz = 2000 / period.periodMs;
        if (Math.abs(kneeStepHz - frequencyHz) / frequencyHz <= KNEE_CADENCE_TOLERANCE) {
          return { factor: cycleGate, kneeCorroborated: true, kneeBridged: false };
        }
        return NO_KNEE_CORROBORATION;
      }
    }
    if (this.canBridgeKneeGap(nowMs, expectedCycleMs)) {
      return { factor: cycleGate, kneeCorroborated: false, kneeBridged: true };
    }
    return NO_KNEE_CORROBORATION;
  }

  /** Bridges only the recognized jump suspension gap while post-landing knees stay active and refill. */
  private canBridgeKneeGap(nowMs: number, expectedCycleMs: number): boolean {
    const bridge = this.kneeJumpBridge;
    if (!bridge) return false;
    if (nowMs > bridge.untilMs) {
      this.kneeJumpBridge = undefined;
      return false;
    }
    const lastIndex = this.kneeHistory.length - 1;
    const latest = this.kneeHistory[lastIndex]!;
    if (latest.t <= bridge.afterMs) {
      if (nowMs - bridge.afterMs > KNEE_DROPOUT_MS) this.kneeJumpBridge = undefined;
      return false;
    }
    let first = lastIndex;
    while (first > 0 && this.kneeHistory[first - 1]!.t > bridge.afterMs) {
      if (this.kneeHistory[first]!.t - this.kneeHistory[first - 1]!.t > KNEE_DROPOUT_MS) {
        this.kneeJumpBridge = undefined;
        return false;
      }
      first -= 1;
    }
    const firstPost = this.kneeHistory[first]!;
    if (firstPost.t - bridge.afterMs > KNEE_DROPOUT_MS) {
      this.kneeJumpBridge = undefined;
      return false;
    }
    const postSpanMs = latest.t - firstPost.t;
    const requiredSpanMs = Math.min(KNEE_WINDOW_MS, Math.max(KNEE_MIN_SPAN_MS, expectedCycleMs * 1.55) + 100);
    if (postSpanMs >= requiredSpanMs) {
      this.kneeJumpBridge = undefined;
      return false;
    }
    if (lastIndex - first + 1 < 2) return false;
    const recentCentered = rms(this.kneeHistory, nowMs, KNEE_RECENT_MS, true, bridge.afterMs);
    if (postSpanMs < KNEE_RECENT_MS) {
      return (
        recentCentered >= KNEE_QUIET_SPREAD_SW ||
        rms(this.kneeHistory, nowMs, KNEE_RECENT_MS, false, bridge.afterMs) >= KNEE_MIN_SPREAD_SW
      );
    }
    if (recentCentered < KNEE_QUIET_SPREAD_SW) {
      this.kneeJumpBridge = undefined;
      return false;
    }
    if (postSpanMs >= 1000 && rms(this.kneeHistory, nowMs, 1000, true, bridge.afterMs) < KNEE_MIN_SPREAD_SW) {
      this.kneeJumpBridge = undefined;
      return false;
    }
    return true;
  }

  reset(): void {
    this.verticalHistory = [];
    this.tiltHistory = [];
    this.headHistory = [];
    this.hipHistory = [];
    this.kneeHistory = [];
    this.verticalVelocityHistory = [];
    this.armHistory = [];
    this.verticalBaseline = undefined;
    this.headBaseline = undefined;
    this.hipBaseline = undefined;
    this.previousVertical = undefined;
    this.lastSampleAt = undefined;
    this.lastOutputAt = undefined;
    this.suspendedEvidence = undefined;
    this.suspensionStartedAtMs = undefined;
    this.lastRun = undefined;
    this.lastKneeCorroboratedAtMs = undefined;
    this.jumpHold = undefined;
    this.kneeJumpBridge = undefined;
    this.frequencyMemory = undefined;
    this.smoothedSpeedMps = 0;
  }
}
