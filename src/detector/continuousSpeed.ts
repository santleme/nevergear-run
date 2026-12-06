import type { CadenceMeasurementSource } from './cadenceTracker.ts';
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
  /** Effective virtual step length in metres, after the effort modulation: speed = confidence × cadence × stepLength. */
  stepLengthM: number;
  /** Coherent vertical-velocity/arm-swing effort, 0–1. It only modulates step length by ±20%. */
  effort01: number;
}

const HISTORY_MS = 1500;
const VELOCITY_WINDOW_MS = 300;
const MIN_PERIOD_MS = 175;
const MAX_PERIOD_MS = 1200;
const PERIODICITY_GATE_START = 0.3;
const PERIODICITY_GATE_FULL = 0.55;
const DISPLACEMENT_GATE_START = 0.0025;
/**
 * Fully open once the coherent bounce clears landmark jitter (~0.001 sw RMS) by a wide margin.
 * The amplitude is the harmonic component at the measured cadence, so broadband jitter energy
 * does not open it; keeping this low is what lets a fast, low-bouncing runner register at all.
 */
const DISPLACEMENT_GATE_FULL = 0.0045;
/** Raw vertical RMS above which unperiodic shoulder motion (hops, jolts) vetoes corroboration. */
const APERIODIC_VETO_RMS_SW = 0.02;
/**
 * Independent cadence evidence (strides, alternating knees, weight transfer) corroborates a
 * shoulder measurement when the two cadences agree within this ratio. Shoulder bounce reads one
 * rise per step and locomotion reads steps/min too, so a genuine agreement sits near 1; a 2x
 * stride/step harmonic or plain disagreement stays on the displacement guard alone.
 */
const CORROBORATION_MAX_RATIO = 1.35;
/**
 * Virtual step length (m/step) as a function of step frequency alone, piecewise-linear in Hz.
 * Overground, step length grows with speed (≈0.75 m at a 100 spm brisk walk, ≈1.3 m at 180 spm,
 * ≈1.75 m at 240 spm), so speed = frequency × stepLength is superlinear in cadence — the
 * quadratic cadence→speed mapping the walking-in-place literature uses. Cadence carries the
 * speed signal because it is the quantity the player actually chooses and the one a webcam
 * measures robustly; vertical bounce amplitude is not a function of speed (efficient runners
 * bounce less as cadence rises) and is further compressed by the pose tracker's smoothing at
 * small, fast oscillations. Anchoring step length to amplitude therefore inverted the ranking:
 * a slow, high bouncer out-scored a fast, low one. Amplitude now enters only through the
 * bounded effort factor in `virtualSpeedMps`.
 */
const STEP_LENGTH_ANCHORS_HZ_M: readonly (readonly [number, number])[] = [
  [0, 0.5],
  [1, 0.55],
  [5 / 3, 0.78],
  [2.5, 1.08],
  [3, 1.32],
  [3.5, 1.55],
  [4, 1.75],
  [5, 1.95],
];
/** Coherent vertical velocity (shoulder widths/s) at which effort reads empty/full. */
const EFFORT_VELOCITY_EMPTY_SW_S = 0.06;
const EFFORT_VELOCITY_FULL_SW_S = 0.35;
/** Alternating arm-swing displacement (shoulder widths RMS) at which effort reads empty/full. */
const EFFORT_ARM_EMPTY_SW = 0.01;
const EFFORT_ARM_FULL_SW = 0.06;
/** Effort may move the virtual step length by ±20% around the cadence-only value — never more. */
const EFFORT_FACTOR_MIN = 0.8;
const EFFORT_FACTOR_SPAN = 0.4;
const MAX_VIRTUAL_SPEED_MPS = 10;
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
/**
 * Base life of a post-jump speed hold: the airborne window plus enough grounded time for the
 * first real strides to show. Grounded strides counted since the jump re-arm it every frame,
 * so a landing that resumes running keeps its speed until fresh cadence returns — while a
 * landing that turns out to be a stop or a follow-up hop lapses on schedule.
 */
const MAX_JUMP_HOLD_MS = 1200;
/** Minimum grounded time after landing before a quiet shoulder channel ends a shoulder-only hold. */
const POST_LANDING_SETTLE_MS = 95;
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
/** Fundamental share of fitted wave energy: a pure 2f oscillation must not lock as f/2. */
const SPRINT_MIN_FUNDAMENTAL_SHARE = 0.5;
/** Out-of-sample R2 each half of the history must reach from coefficients fitted on the other half. */
const SPRINT_MIN_CROSS_HALF_R2 = 0.88;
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
  stepLengthM: number;
  effort01: number;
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

/** Cadence-only virtual step length in metres; see STEP_LENGTH_ANCHORS_HZ_M. Clamped at both ends. */
export function baseStepLengthM(frequencyHz: number): number {
  const f = Math.max(0, frequencyHz);
  let [fromHz, fromM]: readonly [number, number] = STEP_LENGTH_ANCHORS_HZ_M[0]!;
  for (const [toHz, toM] of STEP_LENGTH_ANCHORS_HZ_M) {
    if (f <= toHz)
      return toHz === fromHz ? toM : fromM + ((toM - fromM) * (f - fromHz)) / (toHz - fromHz);
    [fromHz, fromM] = [toHz, toM];
  }
  return fromM;
}

export interface VirtualSpeedInput {
  frequencyHz: number;
  /** RMS velocity of the bounce component at the measured cadence, in shoulder widths/s (ω × amplitude). */
  coherentVerticalVelocitySwPerS: number;
  /** Alternating arm-swing displacement RMS in shoulder widths. */
  armAmplitudeRmsSw: number;
  /** Periodicity × displacement confidence gate, 0–1. */
  confidence01: number;
}

/**
 * A cadence measured by another channel (strides, alternating knees, weight transfer), in
 * steps/min with its own quality score. It corroborates a matching shoulder measurement — or
 * stands in for one when the shoulders show no bounce at all (a sway walk, a knee-only run).
 * An 'assumed' source is the tracker's post-jump bridge prediction, not a measurement: it keeps
 * a run's speed hold alive but never corroborates nor supplies a cadence itself.
 */
export interface CorroboratedCadence {
  cadenceSpm: number;
  confidence01: number;
  source?: CadenceMeasurementSource;
}

/**
 * The velocity identity: speed = confidence × frequency × stepLength, where stepLength is the
 * cadence-only length scaled by a bounded effort factor. Effort is read from coherent vertical
 * *velocity* (ω·A), not displacement: two runners with the same bounce height but different
 * cadences are not working equally hard, and velocity is the quantity that grows with both.
 * The ±20% bound is the monotonicity guarantee: bounce style can reorder runners at similar
 * cadence, but can never let a slow cadence out-score a cadence twice as fast.
 */
export function virtualSpeedMps(input: VirtualSpeedInput): {
  speedMps: number;
  stepLengthM: number;
  effort01: number;
} {
  const verticalEffort = smoothstep(
    EFFORT_VELOCITY_EMPTY_SW_S,
    EFFORT_VELOCITY_FULL_SW_S,
    Math.max(0, input.coherentVerticalVelocitySwPerS),
  );
  const armEffort = smoothstep(EFFORT_ARM_EMPTY_SW, EFFORT_ARM_FULL_SW, Math.max(0, input.armAmplitudeRmsSw));
  const effort01 = clamp01(0.7 * verticalEffort + 0.3 * armEffort);
  const uncappedStepM = baseStepLengthM(input.frequencyHz) * (EFFORT_FACTOR_MIN + EFFORT_FACTOR_SPAN * effort01);
  const confidence01 = clamp01(input.confidence01);
  // The ceiling bounds the reported speed, so the largest step that honors it is
  // MAX / (confidence × frequency). Capping the unscaled step instead would shrink the top
  // speed with confidence: at 60% confidence the estimate could never pass 6 m/s.
  const stepCapM =
    confidence01 > 0 ? MAX_VIRTUAL_SPEED_MPS / (confidence01 * input.frequencyHz) : Number.POSITIVE_INFINITY;
  const stepLengthM = input.frequencyHz > 0 ? Math.min(uncappedStepM, stepCapM) : 0;
  const speedMps = confidence01 * input.frequencyHz * stepLengthM;
  return { speedMps, stepLengthM, effort01 };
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

function isSparseCamera(entries: readonly TimedValue[]): boolean {
  if (entries.length < 2) return false;
  const intervals = entries.slice(1).map((entry, i) => entry.t - entries[i]!.t);
  return median(intervals) > SPARSE_INTERVAL_MS;
}

/** Least-squares `[1, cos ωt, sin ωt, cos 2ωt, sin 2ωt]` coefficients on `[start, end)` at observed timestamps. */
function fitTwoHarmonics(
  entries: readonly TimedValue[],
  start: number,
  end: number,
  omega: number,
  originMs: number,
): Float64Array | undefined {
  const n = end - start;
  if (n < 7) return undefined;
  const aug = Array.from({ length: 5 }, () => new Float64Array(6));
  const basis = new Float64Array(5);
  for (let i = start; i < end; i += 1) {
    const entry = entries[i]!;
    const phase = omega * (entry.t - originMs);
    basis[0] = 1;
    basis[1] = Math.cos(phase);
    basis[2] = Math.sin(phase);
    basis[3] = Math.cos(2 * phase);
    basis[4] = Math.sin(2 * phase);
    const value = entry.value;
    for (let r = 0; r < 5; r += 1) {
      const row = aug[r]!;
      const br = basis[r]!;
      for (let c = r; c < 5; c += 1) row[c]! += br * basis[c]!;
      row[5]! += br * value;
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
      for (let k = col; k < 6; k += 1) target[k]! -= factor * pivotRow[k]!;
    }
  }
  const beta = new Float64Array(5);
  for (let r = 0; r < 5; r += 1) beta[r] = aug[r]![5]! / aug[r]![r]!;
  return beta;
}

function twoHarmonicError(
  entries: readonly TimedValue[],
  start: number,
  end: number,
  omega: number,
  originMs: number,
  beta: Float64Array,
): { ssRes: number; ssTot: number } {
  let mean = 0;
  for (let i = start; i < end; i += 1) mean += entries[i]!.value;
  mean /= end - start;
  let ssRes = 0;
  let ssTot = 0;
  for (let i = start; i < end; i += 1) {
    const entry = entries[i]!;
    const phase = omega * (entry.t - originMs);
    const predicted =
      beta[0]! +
      beta[1]! * Math.cos(phase) +
      beta[2]! * Math.sin(phase) +
      beta[3]! * Math.cos(2 * phase) +
      beta[4]! * Math.sin(2 * phase);
    ssRes += (entry.value - predicted) ** 2;
    ssTot += (entry.value - mean) ** 2;
  }
  return { ssRes, ssTot };
}

/**
 * A sprint on a slow camera, fitted to the observed timestamps: a periodic waveform — a sinusoid,
 * plus its second harmonic when the frame rate resolves it — has to explain the whole history, so
 * every cycle in it repeats. Both models compete on adjusted R2 so neither extra parameters nor a
 * model switch mid-scan can shift the winning cadence. Silent on faster cameras.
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
  const aliasMaxHz = (MAX_CYCLES_PER_FRAME * 1000) / typicalMs;
  const maxHz = Math.min(1000 / MIN_PERIOD_MS, aliasMaxHz);
  if (maxHz < MIN_SPRINT_HZ) return undefined;

  const n = entries.length;
  const originMs = (entries[0]!.t + entries[n - 1]!.t) / 2;
  let split = 0;
  while (split < n - 1 && entries[split]!.t <= originMs) split += 1;
  const singleDofScale = n > 3 ? (n - 1) / (n - 3) : 1;
  const twoDofScale = n > 5 ? (n - 1) / (n - 5) : 1;

  const twoHarmonicProbe = (hz: number) => {
    if (n < 15) return undefined;
    const omega = (2 * Math.PI * hz) / 1000;
    const beta = fitTwoHarmonics(entries, 0, n, omega, originMs);
    if (!beta) return undefined;
    const { ssRes, ssTot } = twoHarmonicError(entries, 0, n, omega, originMs, beta);
    if (ssTot <= 1e-12) return undefined;
    const fundamental = beta[1]! ** 2 + beta[2]! ** 2;
    const wave = fundamental + beta[3]! ** 2 + beta[4]! ** 2;
    const r2 = 1 - ssRes / ssTot;
    return {
      omega,
      r2,
      adjustedR2: 1 - (1 - r2) * twoDofScale,
      fundamentalLeads: wave > 1e-18 && fundamental / wave >= SPRINT_MIN_FUNDAMENTAL_SHARE,
    };
  };

  /** Each half must predict the other out of sample before a 2nd harmonic counts as repetition. */
  const repeatsAcrossHalves = (omega: number): boolean => {
    const first = fitTwoHarmonics(entries, 0, split, omega, originMs);
    const second = fitTwoHarmonics(entries, split, n, omega, originMs);
    if (!first || !second) return false;
    const forward = twoHarmonicError(entries, split, n, omega, originMs, first);
    const backward = twoHarmonicError(entries, 0, split, omega, originMs, second);
    const crossR2 = Math.min(
      forward.ssTot > 1e-12 ? 1 - forward.ssRes / forward.ssTot : 0,
      backward.ssTot > 1e-12 ? 1 - backward.ssRes / backward.ssTot : 0,
    );
    return crossR2 >= SPRINT_MIN_CROSS_HALF_R2;
  };

  let best: { frequencyHz: number; r2: number } | undefined;
  const refine = (lowHz: number, highHz: number) => {
    const startHz = Math.max(MIN_SPRINT_HZ, lowHz);
    const endHz = Math.min(maxHz, highHz);
    for (let hz = startHz; hz <= endHz + 1e-9; hz += SPRINT_SEARCH_STEP_HZ) {
      const singleR2 = harmonicFit(entries, 0, hz)?.r2 ?? 0;
      // Admit the sinusoid on raw R2; adjusted R2 only ranks accepted models, so the dof penalty
      // cannot reject a borderline 0.90 fit when no 2nd harmonic is resolvable.
      let score = singleR2 >= MIN_SPRINT_FIT_R2 ? 1 - (1 - singleR2) * singleDofScale : 0;
      if (2 * hz <= aliasMaxHz) {
        const two = twoHarmonicProbe(hz);
        // Pay for cross-half validation only when the richer model can actually win here.
        if (
          two &&
          two.fundamentalLeads &&
          two.adjustedR2 >= MIN_SPRINT_FIT_R2 &&
          two.adjustedR2 > Math.max(score, best?.r2 ?? 0) &&
          repeatsAcrossHalves(two.omega)
        ) {
          score = two.adjustedR2;
        }
      }
      // Both admission gates already ran: score > 0 only for an accepted model (n >= 10 keeps even
      // a 0.90 single-sine adjusted score above 0.87), so do not re-apply the raw bar to the score.
      if (score > (best?.r2 ?? 0)) best = { frequencyHz: hz, r2: score };
    }
  };

  // Coarse scan finds candidate main lobes (width ~1/spanMs > 0.65 Hz) before fine refinement.
  // On irregular timestamps harmonics are non-orthogonal, so screen with the richest resolvable
  // model: the two-harmonic basis nests the single sinusoid and never projects below it. When two
  // harmonics cannot be fitted yet (< 15 samples) or are rank-deficient, screen with the sinusoid.
  let refinedUntil = MIN_SPRINT_HZ - SPRINT_SEARCH_STEP_HZ;
  for (let hz = MIN_SPRINT_HZ; hz <= maxHz + 1e-9; hz += SPRINT_COARSE_STEP_HZ) {
    const probe = Math.min(hz, maxHz);
    const two = 2 * probe <= aliasMaxHz ? twoHarmonicProbe(probe) : undefined;
    const r2 = two?.r2 ?? harmonicFit(entries, 0, probe)?.r2 ?? 0;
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
  stepLengthM: 0,
  effort01: 0,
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
  private lastKneeCorroborated?: { atMs: number; frequencyHz: number; periodicity01: number };
  private jumpHold?: { evidence: Evidence; untilMs: number; lastStrideAtMs: number; landedAtMs?: number };
  private kneeJumpBridge?: { afterMs: number; untilMs: number };
  private frequencyMemory?: { frequencyHz: number; periodicity01: number; notAfterMs: number };
  private smoothedSpeedMps = 0;

  update(
    sample: TorsoVerticalSample | undefined,
    nowMs: number,
    options: {
      suspend?: boolean;
      corroborated?: CorroboratedCadence;
      bridgeWithdrawn?: boolean;
      groundedSteps?: boolean;
      groundedStrideAtMs?: number;
    } = {},
  ): ContinuousSpeedReading {
    if (sample && !options.suspend) this.ingest(sample, nowMs);

    let evidence: Evidence;
    if (options.suspend) {
      this.suspensionStartedAtMs ??= nowMs;
      // A bridge that collapses in flight ends the hold with it: the tracker saw the follow-up
      // hop's edge (or ran out of grounded support) and withdrew the assumed pace, so the
      // remembered speed stops pretending the run continues. Only act when a hold or suspension
      // is already active so dropping a non-bridged walk cadence on the first jump frame does
      // not cancel a fresh jump hold.
      if (options.bridgeWithdrawn && (this.suspendedEvidence !== undefined || this.jumpHold !== undefined)) {
        this.jumpHold = undefined;
        this.kneeJumpBridge = undefined;
        this.suspendedEvidence = ZERO_EVIDENCE;
        this.frequencyMemory = undefined;
      }
      if (!this.suspendedEvidence) {
        const fresh =
          this.lastRun && nowMs - this.lastRun.atMs <= JUMP_RECOGNITION_MS ? this.lastRun.evidence : undefined;
        // Only a fresh measurement starts a hold, so follow-up hops cannot extend one.
        if (fresh) {
          this.jumpHold = {
            evidence: fresh,
            untilMs: nowMs + MAX_JUMP_HOLD_MS,
            lastStrideAtMs: options.groundedStrideAtMs ?? Number.NEGATIVE_INFINITY,
          };
        } else if (this.jumpHold && nowMs > this.jumpHold.untilMs) this.jumpHold = undefined;
        const freshKnees =
          fresh !== undefined &&
          fresh.speedMps > 0 &&
          this.lastKneeCorroborated !== undefined &&
          nowMs - this.lastKneeCorroborated.atMs <= KNEE_JUMP_RECOGNITION_MS;
        this.kneeJumpBridge = freshKnees ? { afterMs: nowMs, untilMs: nowMs + MAX_KNEE_JUMP_HOLD_MS } : undefined;
        this.suspendedEvidence = fresh ?? this.jumpHold?.evidence ?? ZERO_EVIDENCE;
        // During takeoff ascent, a whole-body lift can overwrite `lastRun` with a slightly skewed
        // cadence before the jump is recognized. Keep the last directly knee-corroborated rhythm
        // in `frequencyMemory` so post-landing knee bridging does not stall near the 120 spm edge.
        const memorySource = freshKnees ? this.lastKneeCorroborated! : this.suspendedEvidence;
        if (memorySource.frequencyHz > 0) {
          this.frequencyMemory = {
            frequencyHz: memorySource.frequencyHz,
            periodicity01: memorySource.periodicity01,
            notAfterMs: nowMs + FREQUENCY_MEMORY_MS,
          };
        } else {
          this.frequencyMemory = undefined;
        }
      } else {
        if (this.frequencyMemory) {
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
      // A cadence the tracker republishes while it has counted no grounded strides since the
      // jump is the bridge's stale pace, not a fresh measurement — but only while a hold is
      // alive to care; without one it is just an ordinary cadence.
      const staleBridgeCadence = this.jumpHold !== undefined && options.groundedSteps !== true;
      const measured = this.measure(nowMs, options.corroborated, !staleBridgeCadence);
      if (measured.covered && measured.frequencyMeasured && !measured.kneeBridged) {
        this.lastRun = { evidence: measured, atMs: nowMs };
        if (measured.kneeCorroborated && measured.frequencyHz > 0) {
          this.lastKneeCorroborated = {
            atMs: nowMs,
            frequencyHz: measured.frequencyHz,
            periodicity01: measured.periodicity01,
          };
        }
      }
      // While the tracker bridges a landed run it publishes its assumed pace, not a measurement —
      // that presence only keeps the pre-landing speed standing. The hold ends when fresh cadence
      // returns: a real measurement from this channel, or a measured (never 'assumed') cadence
      // backed by grounded strides counted since the jump — the remembered frequency alone is
      // just the hold's own echo, and the tracker's republished pre-jump intervals are just as
      // stale. Those same strides re-arm the bounded timeout while the knee window refills; a
      // landing that turns out to be a stop, or a follow-up hop, simply lets it lapse.
      const freshCadenceOffered =
        measured.covered &&
        ((measured.frequencyMeasured && !measured.kneeBridged && measured.confidence01 > 0) ||
          (options.groundedSteps === true &&
            options.corroborated !== undefined &&
            options.corroborated.source !== 'assumed' &&
            options.corroborated.cadenceSpm > 0 &&
            options.corroborated.confidence01 > 0));
      if (this.jumpHold) {
        this.jumpHold.landedAtMs ??= nowMs;
        const nominalQuiet = rms(this.verticalHistory, nowMs, POST_LANDING_SETTLE_MS, true) < DISPLACEMENT_GATE_START;
        const memoryCycleMs =
          this.frequencyMemory && this.frequencyMemory.frequencyHz > 0
            ? 2000 / this.frequencyMemory.frequencyHz
            : KNEE_MAX_CYCLE_MS;
        const activeKneeResume =
          measured.kneeCorroborated ||
          measured.kneeBridged ||
          (this.kneeJumpBridge !== undefined && this.canBridgeKneeGap(nowMs, memoryCycleMs));
        const postLandingQuiet =
          !options.corroborated &&
          nowMs - this.jumpHold.landedAtMs >= POST_LANDING_SETTLE_MS &&
          nominalQuiet &&
          !activeKneeResume;
        if (freshCadenceOffered || options.bridgeWithdrawn || postLandingQuiet || nowMs > this.jumpHold.untilMs) {
          this.jumpHold = undefined;
          if (postLandingQuiet && this.kneeJumpBridge) {
            this.kneeJumpBridge = undefined;
            this.frequencyMemory = undefined;
          }
        } else if (
          options.groundedStrideAtMs !== undefined &&
          options.groundedStrideAtMs > this.jumpHold.lastStrideAtMs
        ) {
          this.jumpHold.lastStrideAtMs = options.groundedStrideAtMs;
          this.jumpHold.untilMs = nowMs + MAX_JUMP_HOLD_MS;
        }
      }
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
      stepLengthM: evidence.stepLengthM,
      effort01: evidence.effort01,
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

  private measure(nowMs: number, corroborated?: CorroboratedCadence, cadenceBackedBySteps = true): Measurement {
    trim(this.verticalHistory, nowMs, HISTORY_MS);
    trim(this.tiltHistory, nowMs, HISTORY_MS);
    trim(this.headHistory, nowMs, HISTORY_MS);
    trim(this.hipHistory, nowMs, HISTORY_MS);
    trim(this.kneeHistory, nowMs, KNEE_WINDOW_MS);
    trim(this.verticalVelocityHistory, nowMs, VELOCITY_WINDOW_MS);
    trim(this.armHistory, nowMs, HISTORY_MS);

    const memoryForGap = this.frequencyMemory && nowMs <= this.frequencyMemory.notAfterMs ? this.frequencyMemory : undefined;
    // On sparse cameras (> 60 ms/frame), linear interpolation in analyzePeriodicity fabricates
    // sprint-band periodicity on noise; sparseSprint owns >= MIN_SPRINT_HZ there.
    const minPeriodMs = isSparseCamera(this.verticalHistory)
      ? Math.ceil(1000 / MIN_SPRINT_HZ)
      : MIN_PERIOD_MS;
    const periodicity = analyzePeriodicity(this.verticalHistory, minPeriodMs, MAX_PERIOD_MS, {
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
      // Relaxed from 0.58/0.55 for noisy webcam runs, kept high enough that 10 fps aperiodic wobble stays < 2 m/s.
      minR2: 0.48,
      minHalf: 0.48,
      checkStationarity: true,
    });
    const sprint = sparseSprint(this.verticalHistory);
    const measuredFrequencyHz =
      sprint?.frequencyHz ?? (periodicity.periodic && periodicity.periodMs > 0 ? 1000 / periodicity.periodMs : 0);
    const memory = memoryForGap;
    const shoulderFrequencyHz = measuredFrequencyHz || memory?.frequencyHz || 0;
    // Gaits the shoulders cannot see (a flat-torso sway walk, a knee-only run) arrive through the
    // corroborated cadence. An 'assumed' source is a bridge prediction, never a measurement — and
    // neither is a cadence republished while the tracker has counted no grounded steps since the
    // jump: its stride intervals are the same pre-jump pace the bridge is already assuming.
    const corroboratedHz =
      corroborated &&
      corroborated.cadenceSpm > 0 &&
      corroborated.confidence01 > 0 &&
      corroborated.source !== 'assumed' &&
      cadenceBackedBySteps
        ? corroborated.cadenceSpm / 60
        : 0;
    const cadenceAgrees =
      corroboratedHz > 0 &&
      shoulderFrequencyHz > 0 &&
      Math.max(shoulderFrequencyHz, corroboratedHz) / Math.min(shoulderFrequencyHz, corroboratedHz) <=
        CORROBORATION_MAX_RATIO;
    const fitFrequencyHz = shoulderFrequencyHz || corroboratedHz;

    // Independent stride/sway/knee evidence admits the motion the displacement gate cannot see —
    // a light-bouncing runner keeps full confidence, and a flat-shouldered gait still reads as
    // movement — while uncorroborated motion still faces the shoulder-amplitude guard. Shoulder
    // evidence only vetoes that corroboration when it is strong enough to be its own verdict:
    // a disagreeing frequency needs real raw energy (faint fits read one cycle per step-pair and
    // veto nothing), and a missing frequency needs a quiet channel — loud motion it could not
    // lock to (repeated hops, jolts) means "rejected", not "absent".
    const energyWindowMs =
      fitFrequencyHz > 0
        ? Math.max(MIN_HARMONIC_WINDOW_MS, Math.min(MAX_HARMONIC_WINDOW_MS, 1000 / fitFrequencyHz))
        : MIN_HARMONIC_WINDOW_MS;
    const verticalEnergyRms = rms(this.verticalHistory, nowMs, Math.min(energyWindowMs, 1000), true);
    const shoulderQuiet = verticalEnergyRms < DISPLACEMENT_GATE_FULL;
    const shoulderAperiodicVeto = verticalEnergyRms >= APERIODIC_VETO_RMS_SW;
    const hasCorroboratedCadence =
      corroboratedHz > 0 && (shoulderFrequencyHz > 0 ? cadenceAgrees || shoulderQuiet : !shoulderAperiodicVeto);
    // When corroboration wins over a faint disagreeing fit, the corroborated cadence — not the
    // subharmonic artifact — is the step rate.
    const shoulderAdopted = shoulderFrequencyHz > 0 && (!hasCorroboratedCadence || cadenceAgrees);
    const frequencyHz = shoulderAdopted ? shoulderFrequencyHz : hasCorroboratedCadence ? corroboratedHz : 0;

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
    const torso =
      shoulderAdopted && shoulderFit
        ? this.corroborateBounce(shoulderFit, nowMs, harmonicWindowMs, frequencyHz, reachMs, originMs)
        : NO_KNEE_CORROBORATION;
    const armAmplitudeRms = rms(this.armHistory, nowMs, Math.max(harmonicWindowMs, 600), true);
    const corroboratedConfidence = hasCorroboratedCadence ? (corroborated?.confidence01 ?? 0) : 0;
    const periodicity01 = shoulderAdopted
      ? measuredFrequencyHz
        ? clamp01(sprint?.r2 ?? periodicity.regularity)
        : clamp01(memory?.periodicity01 ?? 0)
      : corroboratedConfidence;
    const displacementGate = shoulderAdopted
      ? smoothstep(DISPLACEMENT_GATE_START, DISPLACEMENT_GATE_FULL, verticalAmplitudeRms) * torso.factor
      : 0;
    const effectiveCorroboration =
      shoulderAdopted && shoulderFit && !shoulderQuiet ? corroboratedConfidence * torso.factor : corroboratedConfidence;
    const gate =
      smoothstep(PERIODICITY_GATE_START, PERIODICITY_GATE_FULL, periodicity01) *
      Math.max(displacementGate, effectiveCorroboration);
    const coherentVerticalVelocityRms =
      shoulderAdopted && frequencyHz > 0 ? 2 * Math.PI * frequencyHz * verticalAmplitudeRms : 0;
    const { speedMps, stepLengthM, effort01 } = virtualSpeedMps({
      frequencyHz,
      coherentVerticalVelocitySwPerS: coherentVerticalVelocityRms,
      armAmplitudeRmsSw: armAmplitudeRms,
      confidence01: gate,
    });
    const accelerationRms = frequencyHz > 0 ? 2 * Math.PI * frequencyHz * coherentVerticalVelocityRms : 0;

    // A corroboration-supplied cadence is still a real measurement: it seeds jump holds so a
    // knee-only run keeps its speed through the flight, exactly like a shoulder-measured one —
    // even when the remembered frequency is echoing the same cadence back.
    const fromCorroboration = hasCorroboratedCadence && !shoulderAdopted;
    const kneeBridged = torso.kneeBridged && displacementGate > effectiveCorroboration;
    return {
      frequencyHz,
      frequencyMeasured: measuredFrequencyHz > 0 || hasCorroboratedCadence,
      periodicity01,
      verticalVelocityRms,
      coherentVerticalVelocityRms,
      accelerationRms,
      intensity01: clamp01(accelerationRms / INTENSITY_FULL_ACCELERATION),
      movementAmplitudeRms: shoulderAdopted
        ? verticalAmplitudeRms *
          (shoulderFit && !shoulderQuiet ? torso.factor : Math.max(torso.factor, corroboratedConfidence))
        : 0,
      speedMps,
      stepLengthM,
      effort01,
      confidence01: gate,
      covered: shoulderFit !== undefined || fromCorroboration,
      kneeCorroborated: torso.kneeCorroborated,
      kneeBridged,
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
    this.lastKneeCorroborated = undefined;
    this.jumpHold = undefined;
    this.kneeJumpBridge = undefined;
    this.frequencyMemory = undefined;
    this.smoothedSpeedMps = 0;
  }
}
