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
const SPRINT_SEARCH_STEP_HZ = 0.02;
const MIN_SPRINT_FIT_R2 = 0.9;
const MIN_SPRINT_SAMPLES = 10;
const MIN_SPRINT_SPAN_MS = 1200;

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

function rms(entries: readonly TimedValue[], nowMs: number, maxAgeMs: number, centered: boolean): number {
  const values = entries.filter((entry) => nowMs - entry.t <= maxAgeMs).map((entry) => entry.value);
  if (values.length < 2) return 0;
  const mean = centered ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
}

function solve3(matrix: readonly (readonly number[])[], rhs: readonly number[]): number[] | undefined {
  const rows = matrix.map((row, index) => [row[0]!, row[1]!, row[2]!, rhs[index]!]);
  for (let column = 0; column < 3; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < 3; row += 1) {
      if (Math.abs(rows[row]![column]!) > Math.abs(rows[pivot]![column]!)) pivot = row;
    }
    if (Math.abs(rows[pivot]![column]!) < 1e-10) return undefined;
    if (pivot !== column) {
      const temporary = rows[column]!;
      rows[column] = rows[pivot]!;
      rows[pivot] = temporary;
    }
    for (let row = 0; row < 3; row += 1) {
      if (row === column) continue;
      const factor = rows[row]![column]! / rows[column]![column]!;
      for (let index = column; index < 4; index += 1) rows[row]![index]! -= factor * rows[column]![index]!;
    }
  }
  return rows.map((row, index) => row[3]! / row[index]!);
}

function frobeniusCondition3(matrix: readonly (readonly number[])[]): number | undefined {
  const columns = [
    solve3(matrix, [1, 0, 0]),
    solve3(matrix, [0, 1, 0]),
    solve3(matrix, [0, 0, 1]),
  ];
  if (columns.some((column) => column === undefined)) return undefined;
  const norm = (values: readonly number[]) => Math.sqrt(values.reduce((sum, value) => sum + value * value, 0));
  const matrixNorm = norm(matrix.flat());
  const inverseNorm = norm(columns.flatMap((column) => column!));
  return matrixNorm * inverseNorm;
}

/** Least-squares sinusoid at one frequency; the intercept keeps posture out of the fit. */
function harmonicFit(window: readonly TimedValue[], frequencyHz: number): { rms: number; r2: number } | undefined {
  const originMs = (window[0]!.t + window[window.length - 1]!.t) / 2;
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
  for (const entry of window) {
    const phase = (2 * Math.PI * frequencyHz * (entry.t - originMs)) / 1000;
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
  const normal = [
    [n, sumC, sumS],
    [sumC, sumCC, sumCS],
    [sumS, sumCS, sumSS],
  ];
  const condition = frobeniusCondition3(normal);
  if (condition === undefined || condition > MAX_HARMONIC_CONDITION) return undefined;
  const fit = solve3(normal, [sumY, sumCY, sumSY]);
  if (!fit) return undefined;
  const total = sumYY - (sumY * sumY) / n;
  const residual = sumYY - fit[0]! * sumY - fit[1]! * sumCY - fit[2]! * sumSY;
  return { rms: Math.hypot(fit[1]!, fit[2]!) / Math.SQRT2, r2: total > 1e-12 ? 1 - residual / total : 0 };
}

/** Displacement RMS over the recent window, or undefined when it holds too little to tell. */
function harmonicRms(
  entries: readonly TimedValue[],
  nowMs: number,
  windowMs: number,
  frequencyHz: number,
): number | undefined {
  // A camera hitch holds no evidence, so the window reaches back past the longest one inside it.
  let hitchMs = 0;
  for (let i = entries.length - 1; i > 0 && nowMs - entries[i]!.t <= windowMs; i -= 1) {
    const gapMs = entries[i]!.t - entries[i - 1]!.t;
    if (gapMs > MAX_DERIVATIVE_GAP_MS && gapMs <= MAX_CAMERA_HITCH_MS) hitchMs = Math.max(hitchMs, gapMs);
  }
  const reachMs = windowMs + hitchMs;
  const window = entries.filter((entry) => nowMs - entry.t <= reachMs);
  if (window.length < MIN_HARMONIC_SAMPLES || frequencyHz <= 0) return undefined;
  const periodMs = 1000 / frequencyHz;
  const spanMs = window[window.length - 1]!.t - window[0]!.t;
  if (spanMs < Math.min(windowMs * 0.65, periodMs * 0.7)) return undefined;
  return harmonicFit(window, frequencyHz)?.rms;
}

function isSparseCamera(entries: readonly TimedValue[]): boolean {
  if (entries.length < 2) return false;
  const intervals = entries.slice(1).map((entry, i) => entry.t - entries[i]!.t);
  return median(intervals) > SPARSE_INTERVAL_MS;
}

/**
 * A sprint on a slow camera, fitted to the observed timestamps: a single sinusoid has to explain
 * the whole history, so every cycle in it repeats. Silent on faster cameras.
 */
function sparseSprint(entries: readonly TimedValue[]): { frequencyHz: number; r2: number } | undefined {
  if (entries.length < MIN_SPRINT_SAMPLES) return undefined;
  const intervals = entries.slice(1).map((entry, i) => entry.t - entries[i]!.t);
  const spanMs = entries[entries.length - 1]!.t - entries[0]!.t;
  const typicalMs = median(intervals);
  if (spanMs < MIN_SPRINT_SPAN_MS || typicalMs <= SPARSE_INTERVAL_MS) return undefined;
  if (Math.max(...intervals) > MAX_CAMERA_HITCH_MS) return undefined;
  const maxHz = Math.min(1000 / MIN_PERIOD_MS, (MAX_CYCLES_PER_FRAME * 1000) / typicalMs);
  let best: { frequencyHz: number; r2: number } | undefined;
  for (let frequencyHz = MIN_SPRINT_HZ; frequencyHz <= maxHz; frequencyHz += SPRINT_SEARCH_STEP_HZ) {
    const r2 = harmonicFit(entries, frequencyHz)?.r2 ?? 0;
    if (r2 >= MIN_SPRINT_FIT_R2 && r2 > (best?.r2 ?? 0)) best = { frequencyHz, r2 };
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
  private verticalVelocityHistory: TimedValue[] = [];
  private armHistory: TimedValue[] = [];
  private verticalBaseline?: number;
  private previousVertical?: number;
  private lastSampleAt?: number;
  private lastOutputAt?: number;
  private suspendedEvidence?: Evidence;
  private suspensionStartedAtMs?: number;
  private lastRun?: { evidence: Evidence; atMs: number };
  private jumpHold?: { evidence: Evidence; untilMs: number; lastStrideAtMs: number; landedAtMs?: number };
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
      // remembered speed stops pretending the run continues.
      if (options.bridgeWithdrawn) {
        this.jumpHold = undefined;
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
      } else if (this.frequencyMemory && this.suspendedEvidence.frequencyHz > 0) {
        this.frequencyMemory.notAfterMs = nowMs + FREQUENCY_MEMORY_MS;
      }
      const bridging =
        nowMs - this.suspensionStartedAtMs <= MAX_JUMP_BRIDGE_MS && (!this.jumpHold || nowMs <= this.jumpHold.untilMs);
      if (!bridging) this.frequencyMemory = undefined;
      evidence = bridging ? this.suspendedEvidence : ZERO_EVIDENCE;
    } else {
      this.suspendedEvidence = undefined;
      this.suspensionStartedAtMs = undefined;
      // A cadence the tracker republishes while it has counted no grounded strides since the
      // jump is the bridge's stale pace, not a fresh measurement — but only while a hold is
      // alive to care; without one it is just an ordinary cadence.
      const staleBridgeCadence = this.jumpHold !== undefined && options.groundedSteps !== true;
      const measured = this.measure(nowMs, options.corroborated, !staleBridgeCadence);
      if (measured.covered && measured.frequencyMeasured) this.lastRun = { evidence: measured, atMs: nowMs };
      // While the tracker bridges a landed run it publishes its assumed pace, not a measurement —
      // that presence only keeps the pre-landing speed standing. The hold ends when fresh cadence
      // returns: a real measurement from this channel, or a measured (never 'assumed') cadence
      // backed by grounded strides counted since the jump — the remembered frequency alone is
      // just the hold's own echo, and the tracker's republished pre-jump intervals are just as
      // stale. Those same strides re-arm the bounded timeout while the knee window refills; a
      // landing that turns out to be a stop, or a follow-up hop, simply lets it lapse.
      const freshCadenceOffered =
        (measured.covered && measured.frequencyMeasured && measured.confidence01 > 0) ||
        (options.groundedSteps === true &&
          options.corroborated !== undefined &&
          options.corroborated.source !== 'assumed' &&
          options.corroborated.cadenceSpm > 0 &&
          options.corroborated.confidence01 > 0);
      if (this.jumpHold) {
        this.jumpHold.landedAtMs ??= nowMs;
        const postLandingQuiet =
          !options.corroborated &&
          nowMs - this.jumpHold.landedAtMs >= POST_LANDING_SETTLE_MS &&
          rms(this.verticalHistory, nowMs, POST_LANDING_SETTLE_MS, true) < DISPLACEMENT_GATE_START;
        if (freshCadenceOffered || options.bridgeWithdrawn || postLandingQuiet || nowMs > this.jumpHold.untilMs)
          this.jumpHold = undefined;
        else if (
          options.groundedStrideAtMs !== undefined &&
          options.groundedStrideAtMs > this.jumpHold.lastStrideAtMs
        ) {
          this.jumpHold.lastStrideAtMs = options.groundedStrideAtMs;
          this.jumpHold.untilMs = nowMs + MAX_JUMP_HOLD_MS;
        }
      }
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
    this.verticalVelocityHistory = this.verticalVelocityHistory.filter((entry) => entry.t < startMs);
    this.armHistory = this.armHistory.filter((entry) => entry.t < startMs);
  }

  private ingest(sample: TorsoVerticalSample, nowMs: number): void {
    const width = Math.max(sample.shoulders.width, 1e-6);
    const midpoint = (sample.shoulders.left + sample.shoulders.right) / 2;
    const baseline = this.verticalBaseline ?? midpoint;
    const vertical = (midpoint - baseline) / width;
    const dtMs = this.lastSampleAt === undefined ? 0 : nowMs - this.lastSampleAt;

    if (this.verticalBaseline === undefined) this.verticalBaseline = midpoint;
    else if (dtMs > 0) {
      const baselineDtS = Math.min(dtMs, MAX_BASELINE_STEP_MS) / 1000;
      const follow = 1 - Math.exp(-baselineDtS / BASELINE_TAU_S);
      this.verticalBaseline += (midpoint - this.verticalBaseline) * follow;
    }

    this.verticalHistory.push({ t: nowMs, value: vertical });
    if (this.previousVertical !== undefined && dtMs > 0 && dtMs <= MAX_DERIVATIVE_GAP_MS) {
      this.verticalVelocityHistory.push({ t: nowMs, value: (vertical - this.previousVertical) / (dtMs / 1000) });
    }
    this.previousVertical = vertical;

    const arm =
      Number.isFinite(sample.shoulders.leftWrist) && Number.isFinite(sample.shoulders.rightWrist)
        ? (sample.shoulders.leftWrist - sample.shoulders.rightWrist) / width
        : Number.NaN;
    if (Number.isFinite(arm)) this.armHistory.push({ t: nowMs, value: arm });
    this.lastSampleAt = nowMs;
  }

  private measure(nowMs: number, corroborated?: CorroboratedCadence, cadenceBackedBySteps = true): Measurement {
    trim(this.verticalHistory, nowMs, HISTORY_MS);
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
      minR2: 0.38,
      minHalf: 0.38,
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
    const corroboration =
      corroboratedHz > 0 && (shoulderFrequencyHz > 0 ? cadenceAgrees || shoulderQuiet : !shoulderAperiodicVeto);
    // When corroboration wins over a faint disagreeing fit, the corroborated cadence — not the
    // subharmonic artifact — is the step rate.
    const shoulderAdopted = shoulderFrequencyHz > 0 && (!corroboration || cadenceAgrees);
    const frequencyHz = shoulderAdopted ? shoulderFrequencyHz : corroboration ? corroboratedHz : 0;

    const verticalVelocityRms = rms(this.verticalVelocityHistory, nowMs, VELOCITY_WINDOW_MS, false);
    const harmonicWindowMs =
      frequencyHz > 0
        ? Math.max(MIN_HARMONIC_WINDOW_MS, Math.min(MAX_HARMONIC_WINDOW_MS, 1000 / frequencyHz))
        : MIN_HARMONIC_WINDOW_MS;
    const amplitudeRms = harmonicRms(this.verticalHistory, nowMs, harmonicWindowMs, frequencyHz);
    const verticalAmplitudeRms = amplitudeRms ?? 0;
    const armAmplitudeRms = rms(this.armHistory, nowMs, Math.max(harmonicWindowMs, 600), true);
    const periodicity01 = shoulderAdopted
      ? measuredFrequencyHz
        ? clamp01(sprint?.r2 ?? periodicity.regularity)
        : clamp01(memory?.periodicity01 ?? 0)
      : corroboration
        ? (corroborated?.confidence01 ?? 0)
        : 0;
    const displacementGate = shoulderAdopted
      ? smoothstep(DISPLACEMENT_GATE_START, DISPLACEMENT_GATE_FULL, verticalAmplitudeRms)
      : 0;
    const gate =
      smoothstep(PERIODICITY_GATE_START, PERIODICITY_GATE_FULL, periodicity01) *
      Math.max(displacementGate, corroboration ? (corroborated?.confidence01 ?? 0) : 0);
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
    const fromCorroboration = corroboration && !shoulderAdopted;
    return {
      frequencyHz,
      frequencyMeasured: measuredFrequencyHz > 0 || corroboration,
      periodicity01,
      verticalVelocityRms,
      coherentVerticalVelocityRms,
      accelerationRms,
      intensity01: clamp01(accelerationRms / INTENSITY_FULL_ACCELERATION),
      movementAmplitudeRms: verticalAmplitudeRms,
      speedMps,
      stepLengthM,
      effort01,
      confidence01: gate,
      covered: amplitudeRms !== undefined || fromCorroboration,
    };
  }

  reset(): void {
    this.verticalHistory = [];
    this.verticalVelocityHistory = [];
    this.armHistory = [];
    this.verticalBaseline = undefined;
    this.previousVertical = undefined;
    this.lastSampleAt = undefined;
    this.lastOutputAt = undefined;
    this.suspendedEvidence = undefined;
    this.suspensionStartedAtMs = undefined;
    this.lastRun = undefined;
    this.jumpHold = undefined;
    this.frequencyMemory = undefined;
    this.smoothedSpeedMps = 0;
  }
}
