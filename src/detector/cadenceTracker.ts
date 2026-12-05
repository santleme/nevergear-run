import { BounceDetector } from './bounce.ts';
import { median } from './math.ts';
import { analyzePeriodicity, type TimedValue } from './periodicity.ts';
import type { TorsoVerticalSample } from './torsoVertical.ts';
import { WalkDetector } from './walk.ts';

/**
 * Running or marching in place keeps the body's weight moving sideways, even when the head and
 * shoulders barely bounce — a player watching the screen stabilizes their upper body, and the
 * movement is irregular drift as much as step-frequency sway. Waving the arms while standing
 * still keeps the weight centered: real clips measure 0.02-0.03 shoulder widths of lateral
 * spread for arm waving against 0.06-0.13 for running. The effort gate opens when vertical
 * bounce is corroborated — either by weight transfer or by rhythmic strides: even violent arm
 * swinging can bounce the torso, but it never shifts the body's weight nor keeps a step rhythm.
 * Once open, either channel holds the gate through flat stretches — but weight transfer alone
 * can only bridge a few seconds without fresh stride evidence, or a sideways shuffle would run
 * the race. The lateral channel never drives cadence speed, so sidesteps don't sprint.
 */
const LATERAL_WINDOW_MS = 1000;
const LATERAL_MIN_SPAN_MS = 500;
/** Between the highest arm-waving stretch (0.033) and the lowest running one (0.052). */
const LATERAL_ACTIVE_SW = 0.042;

interface CadenceEvidence {
  walking: boolean;
  periodic: boolean;
  knee: boolean;
  lateral: boolean;
  /** Whole-body run evidence in the current frame, before the held running admission verdict. */
  somatic: boolean;
  /** How long whole-body evidence has persisted, bridging only sub-stride evidence holes. */
  somaticForMs: number;
  /** Grounded strides measured since the last jump — the steps that keep a landing bridge alive. */
  stridesSinceJump: boolean;
  /** Timestamp of the most recent grounded stride evidence, independent of the `stridesSinceJump` latch. */
  lastGroundedStrideAtMs: number;
  lastStepAtMs: number;
  lastStrideAtMs: number;
}

export type CadenceMeasurementSource = 'none' | 'assumed' | 'stride' | 'periodic' | 'knee' | 'walk' | 'arm' | 'fused';

export interface CadenceResult {
  cadenceSpm: number;
  speed01: number;
  /** Source and quality of the pace measurement itself; `running` is the separate locomotion admission. */
  measurementSource: CadenceMeasurementSource;
  measurementConfidence01: number;
  step?: 'left' | 'right';
  running: boolean;
  evidence: CadenceEvidence;
}

/** Assumed pace until two steps have been timed: a relaxed run in place. */
const DEFAULT_SPM = 150;
const MAX_STEP_INTERVAL_MS = 900;
/** One missed or doubled rise must not swing the speed: the median of these decides. */
const STEPS_AVERAGED = 7;
const ESTABLISHED_RUN_MS = 1000;
/** Walking pace follows the weight shifts, held below the game's running threshold (137.5 steps/min). */
const MIN_WALK_SPM = 70;
const MAX_WALK_SPM = 130;
/**
 * Steps/min to game speed, interpolated. Anchors follow the CADENCE-Adults studies (100 steps/min is a
 * moderate walk; walking turns into running around 135-140). Those were measured moving forward, not in place.
 * The curve now runs to 320 spm — the fastest cadence this tracker can measure — instead of saturating
 * at 200 spm, so turning the feet over faster keeps reading as faster. The walk/run anchors are
 * unchanged; the sprint end is rescaled (200 spm reads 0.82, not a maximal 1.0) to leave headroom
 * for the sprint it previously tied with.
 */
/**
 * A jolt when the player starts moving their arms can fool the bounce verdict for a frame or two
 * (real clips: ~150 ms at 257 spm). Running is only trusted once the verdict persists this long;
 * the trust then holds without flapping through stride gaps.
 */
const RUN_TRUST_MS = 300;
/**
 * Once trusted, the verdict survives weak patches: real running is irregular, and dropping the
 * effort gate for a stride or two cuts the runner's speed mid-race. Closing waits this long
 * without bounce or weight transfer. Arm waving never opens the trust in the first place, and a still body
 * measures no effort even while the trust is open, so the long close only bridges strides.
 */
const RUN_TRUST_HOLD_MS = 2000;
/**
 * Weight transfer may bridge flat stretches between stride bursts, but not sustain the verdict
 * alone: a sideways shuffle is lateral motion too, and without a cap it would renew the trust
 * forever. Real flat jogging shows vertical stride evidence at least this often (the player's
 * own clips gap at most ~4.2 s), while pure shuffling never strides again.
 */
const LATERAL_BRIDGE_CAP_MS = 4500;
/**
 * Rhythm corroborates centered running: bouncing in place with both feet shifts no weight, so
 * the lateral channel stays quiet — but consecutive strides at running cadence are evidence
 * violent arm swinging never produces (one flicker in eight seconds of real clips). The
 * intervals must sit at running pace and near one another: a slow or irregular bob is not a
 * stride however long it persists. 150 spm is a relaxed run in place; the band is generous.
 */
const STRIDES_CORROBORATING = 3;
const STRIDE_MIN_SPM = 120;
const STRIDE_MAX_INTERVAL_MS = 60_000 / STRIDE_MIN_SPM;
/** Supports all-out fast-feet running in place up to 320 spm (previously capped at 260 spm). */
const STRIDE_MIN_INTERVAL_MS = 60_000 / 320;
/** Fastest-to-slowest ratio the corroborating strides may span — uneven bobbing is wider. */
const STRIDE_REGULARITY = 1.6;
/**
 * A short sequence can average a slower bob down into the band when timing noise lands in
 * its favor, so averaging alone earns nothing: either the latest strides each read in band, or
 * the longer window has to agree — its quantization error shrinks with every stride added.
 */
const STRIDES_EXTENDED = 5;
/**
 * Normalized autocorrelation corroborates running cadence across missed shallow crossings,
 * low/uneven CPU frame rates (10–18 fps), and fast-feet sprints up to ~324 spm, while strictly
 * rejecting slow bobs (>= 500 ms), irregular chirps, and single jolts.
 */
const VERTICAL_PERIODIC_WINDOW_MS = 2000;
const PERIODIC_MIN_MS = 185;
const PERIODIC_MAX_MS = 495;
const PERIODIC_SUSTAIN_MS = 250;
const PERIODIC_FALSE_GAP_MS = 220;
const PERIODIC_DROPOUT_MS = 350;
/** Gentle vertical bounce floor when corroborated by lateral sway and running periodicity (farther-from-camera runners). */
const GLIDING_MIN_SPREAD_SW = 0.022;
/** Shoulder spread floor for centered periodic running when gaze stabilization damps head bounce into [0.020, 0.035). */
const STABILIZED_MIN_SPREAD_SW = 0.03;
const WEAK_VERTICAL_SPREAD_SW = 0.018;
const RECENT_VERTICAL_FLOOR_SW = 0.012;
/**
 * Alternating knee lift (when hips and knees are clearly in frame): one full L-R cycle spans
 * two steps (370–1000 ms = 120–324 spm) with a deep negative half-cycle trough. Detects smooth
 * "gliding" runners even when their head and shoulders barely bounce, and never fires on arms.
 */
const KNEE_WINDOW_MS = 1600;
const KNEE_RECENT_MS = 450;
const KNEE_FALSE_GAP_MS = 250;
const KNEE_DROPOUT_MS = 350;
const KNEE_MIN_SPREAD_SW = 0.1;
const KNEE_QUIET_SPREAD_SW = 0.04;
const KNEE_MIN_CYCLE_MS = 370;
const KNEE_MAX_CYCLE_MS = 1000;
const KNEE_SUSTAIN_MS = 200;
const SPEED_BY_CADENCE = [
  [40, 0.1],
  [100, 0.3],
  [137.5, 0.55],
  [180, 0.75],
  [220, 0.88],
  [270, 0.96],
  [320, 1],
] as const;
/** After a jump the knee window needs about this long to show its rhythm again. */
const JUMP_BRIDGE_MS = 1600;
/**
 * Clear readings, with each knee leading at least once, that count as alternating. Hops 1.1 s apart
 * leave under 300 ms between the end of one flight and the next takeoff.
 */
const BRIDGE_KNEE_FRAMES = 3;
/** Short holes inside one stride do not reset the continuity clock used for measurement admission. */
const SOMATIC_CONTINUITY_GAP_MS = 300;

function trimWindow(entries: TimedValue[], nowMs: number, maxAgeMs: number): void {
  let retained = 0;
  for (const entry of entries) {
    if (nowMs - entry.t <= maxAgeMs) {
      entries[retained] = entry;
      retained += 1;
    }
  }
  entries.length = retained;
}

function rmsCentered(entries: readonly TimedValue[], nowMs: number, maxAgeMs: number): number {
  let count = 0;
  let sum = 0;
  for (const entry of entries) {
    if (nowMs - entry.t <= maxAgeMs) {
      sum += entry.value;
      count += 1;
    }
  }
  if (count < 2) return 0;
  const mean = sum / count;
  let sq = 0;
  for (const entry of entries) {
    if (nowMs - entry.t <= maxAgeMs) sq += (entry.value - mean) ** 2;
  }
  return Math.sqrt(sq / count);
}

export function speedFromCadence(spm: number): number {
  if (spm <= 0) return 0;
  let [fromSpm, fromSpeed]: readonly [number, number] = SPEED_BY_CADENCE[0];
  for (const [toSpm, toSpeed] of SPEED_BY_CADENCE) {
    if (spm <= toSpm)
      return toSpm === fromSpm
        ? toSpeed
        : fromSpeed + (toSpeed - fromSpeed) * Math.min(1, Math.max(0, (spm - fromSpm) / (toSpm - fromSpm)));
    [fromSpm, fromSpeed] = [toSpm, toSpeed];
  }
  return fromSpeed;
}

/**
 * Whether the player runs comes from the size of the bounce; how fast comes from the time between
 * rises. Step side cannot be told apart from torso motion, so left/right just alternate.
 */
export class CadenceTracker {
  private readonly bounce = new BounceDetector();
  private readonly walk = new WalkDetector();
  private walking = false;
  private walkSpm = MIN_WALK_SPM;
  private intervals: number[] = [];
  private lastStepAt = Number.NEGATIVE_INFINITY;
  private lastStepSide: 'left' | 'right' = 'right';
  private moving = false;
  private movingSince = Number.POSITIVE_INFINITY;
  private trusted = false;
  private lastMovingAt = Number.NEGATIVE_INFINITY;
  private lastStrideAt = Number.NEGATIVE_INFINITY;
  private lateralWindow: { t: number; x: number; width: number }[] = [];
  private lateralActive = false;
  private verticalWindow: TimedValue[] = [];
  private periodicSince?: number;
  private periodicAt = Number.NEGATIVE_INFINITY;
  private lastPeriodicSpm = 0;
  private kneeWindow: TimedValue[] = [];
  private kneeSince?: number;
  private kneeAt = Number.NEGATIVE_INFINITY;
  private somaticSince = Number.POSITIVE_INFINITY;
  private lastSomaticAt = Number.NEGATIVE_INFINITY;
  private suspended = false;
  private ranBeforeJump = false;
  private lastRunSpm = 0;
  private bridgeJump = false;
  /** Whether strides were measured since the last jump. */
  private stridesSinceJump = false;
  /** Timestamp of the most recent grounded stride evidence. */
  private lastGroundedStrideAt = Number.NEGATIVE_INFINITY;
  /** Frames since the last jump with one knee, or the other, clearly higher. */
  private kneeUp = 0;
  private kneeDown = 0;
  private bridgeUntil = Number.NEGATIVE_INFINITY;
  /** Stands in for the pace after a jump, until the strides can be measured again. */
  private paceBeforeJump = 0;
  /** Whether the last rise's time is trustworthy enough to measure an interval from. */
  private lastStepWitnessed = false;

  /** `suspend` (a jump in flight) holds the current verdict and ignores the airborne samples. */
  update(
    sample: TorsoVerticalSample | undefined,
    nowMs: number,
    suspend = false,
    grounded = !suspend,
    jumped = false,
  ): CadenceResult {
    let step: 'left' | 'right' | undefined;
    // A crouch before takeoff can look like running for a moment; only an established run carries
    // through the jump. Re-evaluated on every new jump edge, including rapid follow-up hops that
    // fire before the previous AIRBORNE_MS suppression window ends.
    if (jumped || (suspend && !this.suspended)) {
      // `movingSince` covers every source of a run: shoulder bounce, knees or gliding.
      // A run that only the previous jump carried here cannot be carried again: otherwise hopping
      // without a single stride would keep it alive forever.
      this.ranBeforeJump = this.stridesSinceJump && nowMs - this.movingSince >= ESTABLISHED_RUN_MS;
      this.stridesSinceJump = false;
      this.kneeUp = this.kneeDown = 0;
      if (!this.ranBeforeJump) this.bridgeUntil = Number.NEGATIVE_INFINITY;
      // A run the shoulders never showed has no bounce window to carry it over the landing.
      this.bridgeJump = this.ranBeforeJump && (!this.moving || nowMs < this.bridgeUntil);
      this.moving = this.ranBeforeJump;
      this.paceBeforeJump = this.ranBeforeJump ? this.lastRunSpm : 0;
    }
    this.suspended = suspend;
    let bounceCandidate = false;
    let weakVertical = false;
    let periodicEvidence = false;
    let periodicSpm = 0;
    let glidingRun = false;
    let kneeRunning = false;
    let kneeSpm = 0;
    let freshPace = false;
    if (suspend) {
      if (this.bridgeJump) this.bridgeUntil = nowMs + JUMP_BRIDGE_MS;
      this.walk.reset();
      this.walking = false;
      this.lateralWindow = [];
      this.lateralActive = false;
      this.verticalWindow = [];
      this.periodicSince = undefined;
      this.periodicAt = Number.NEGATIVE_INFINITY;
      this.kneeWindow = [];
      this.kneeSince = undefined;
      this.kneeAt = Number.NEGATIVE_INFINITY;
      this.bounce.forgetJump(nowMs, this.ranBeforeJump);
    }
    // Another hop can come before the knee window can judge a rhythm again. While a jump is being
    // bridged, each knee clearly leading in turn is already proof of strides. Only grounded samples
    // count — neither late-descent frames after AIRBORNE_MS nor ascent frames before takeoff.
    if (sample && grounded && nowMs < this.bridgeUntil) {
      const lead = sample.shoulders.kneeDelta / sample.shoulders.width;
      const kneeActive = lead >= KNEE_MIN_SPREAD_SW || lead <= -KNEE_MIN_SPREAD_SW;
      if (lead >= KNEE_MIN_SPREAD_SW) this.kneeUp += 1;
      else if (lead <= -KNEE_MIN_SPREAD_SW) this.kneeDown += 1;
      if (this.kneeUp && this.kneeDown && this.kneeUp + this.kneeDown >= BRIDGE_KNEE_FRAMES) {
        this.stridesSinceJump = true;
        if (kneeActive) this.lastGroundedStrideAt = nowMs;
      }
    }
    if (sample && !suspend) {
      const t = sample.timestampMs;
      this.lateralWindow.push({ t, x: sample.shoulders.x, width: sample.shoulders.width });
      // Trim in place and accumulate over the window: no filtered copy or mapped x list per frame.
      let retained = 0;
      for (const entry of this.lateralWindow) {
        if (t - entry.t <= LATERAL_WINDOW_MS) {
          this.lateralWindow[retained] = entry;
          retained += 1;
        }
      }
      this.lateralWindow.length = retained;
      const span = t - this.lateralWindow[0]!.t;
      if (span >= LATERAL_MIN_SPAN_MS && this.lateralWindow.length >= 4) {
        const width = this.lateralWindow[Math.floor(this.lateralWindow.length / 2)]!.width;
        let sumX = 0;
        for (const entry of this.lateralWindow) sumX += entry.x;
        const meanX = sumX / this.lateralWindow.length;
        let squared = 0;
        for (const entry of this.lateralWindow) squared += (entry.x - meanX) ** 2;
        const rms = Math.sqrt(squared / this.lateralWindow.length) / width;
        if (rms >= LATERAL_ACTIVE_SW) this.lateralActive = true;
        else if (rms < 0.036) this.lateralActive = false;
      } else {
        this.lateralActive = false;
      }
      const { left, right, width, head, x, hips, kneeDelta } = sample.shoulders;
      const bounce = this.bounce.update(t, left, right, width, head, hips);
      bounceCandidate = bounce.candidate;
      weakVertical =
        bounce.spread >= WEAK_VERTICAL_SPREAD_SW &&
        bounce.coherent &&
        bounce.gentleCorroborated &&
        bounce.recentSpread >= RECENT_VERTICAL_FLOOR_SW;
      // Right after a jump the window is still filling; the run it interrupted carries on meanwhile.
      this.moving = bounce.moving;
      if (bounce.rise) {
        const interval = bounce.riseAt - this.lastStepAt;
        // After a pause the old pace says nothing about the new one. An interval measured from an
        // unwitnessed rise spans an unknown part of a stride — it starts late, so a slower bob
        // would read deceptively fast.
        if (interval > MAX_STEP_INTERVAL_MS) this.intervals = [];
        else if (this.lastStepWitnessed) {
          this.intervals.push(interval);
          if (this.intervals.length > STEPS_AVERAGED) this.intervals.shift();
          freshPace = true;
        }
        this.lastStepAt = bounce.riseAt;
        this.lastStepWitnessed = bounce.witnessed;
        if (this.moving) {
          this.lastStepSide = this.lastStepSide === 'left' ? 'right' : 'left';
          step = this.lastStepSide;
        }
      }

      // Autocorrelation on raw shoulder-midpoint vertical motion: scale-invariant and immune to
      // missed shallow zero crossings, low/uneven CPU FPS, and fast-feet cadence above 260 spm.
      this.verticalWindow.push({ t, value: (left + right) / 2 });
      trimWindow(this.verticalWindow, t, VERTICAL_PERIODIC_WINDOW_MS);
      const verticalLive = bounce.coherent && bounce.recentSpread >= RECENT_VERTICAL_FLOOR_SW;
      const periodicity = verticalLive
        ? analyzePeriodicity(this.verticalWindow, PERIODIC_MIN_MS, PERIODIC_MAX_MS, {
            windowMs: 1800,
            minSpanMs: 1400,
          })
        : { periodic: false, periodMs: 0, regularity: 0 };
      if (periodicity.periodic) {
        if (this.periodicSince === undefined || t - this.periodicAt > PERIODIC_DROPOUT_MS) this.periodicSince = t;
        this.periodicAt = t;
        this.lastPeriodicSpm = 60_000 / periodicity.periodMs;
        if (t - this.periodicSince >= PERIODIC_SUSTAIN_MS) {
          periodicEvidence = true;
          periodicSpm = this.lastPeriodicSpm;
        }
      } else if (!verticalLive || t - this.periodicAt > PERIODIC_FALSE_GAP_MS) {
        this.periodicSince = undefined;
      } else if (this.periodicSince !== undefined && this.periodicAt - this.periodicSince >= PERIODIC_SUSTAIN_MS) {
        // Hold an already-sustained periodic lock across a 1–2 frame blip while vertical motion is still live.
        periodicEvidence = true;
        periodicSpm = this.lastPeriodicSpm;
      }

      glidingRun =
        !this.moving &&
        periodicEvidence &&
        bounce.coherent &&
        bounce.gentleCorroborated &&
        bounce.recentSpread >= RECENT_VERTICAL_FLOOR_SW &&
        (bounce.spread >= STABILIZED_MIN_SPREAD_SW || (this.lateralActive && bounce.spread >= GLIDING_MIN_SPREAD_SW));

      // Alternating knee lift when legs are clearly inside frame: detects smooth full-body runners
      // even when their head and shoulders stay completely flat.
      if (Number.isFinite(kneeDelta)) {
        this.kneeWindow.push({ t, value: kneeDelta / width });
        trimWindow(this.kneeWindow, t, KNEE_WINDOW_MS);
        const kneeSpread = rmsCentered(this.kneeWindow, t, 1000);
        const kneeRecent = rmsCentered(this.kneeWindow, t, KNEE_RECENT_MS);
        if (kneeSpread >= KNEE_MIN_SPREAD_SW && kneeRecent >= KNEE_QUIET_SPREAD_SW) {
          const kneePeriod = analyzePeriodicity(this.kneeWindow, KNEE_MIN_CYCLE_MS, KNEE_MAX_CYCLE_MS, {
            windowMs: KNEE_WINDOW_MS,
            minSpanMs: 950,
            maxGapMs: KNEE_DROPOUT_MS,
            maxLagMs: 1100,
            minTrough: -0.35,
            minR1: 0.55,
            checkStationarity: false,
          });
          if (kneePeriod.periodic) {
            if (this.kneeSince === undefined || t - this.kneeAt > KNEE_DROPOUT_MS) this.kneeSince = t;
            this.kneeAt = t;
            if (t - this.kneeSince >= KNEE_SUSTAIN_MS) {
              kneeRunning = true;
              kneeSpm = 120_000 / kneePeriod.periodMs;
            }
          } else if (t - this.kneeAt > KNEE_FALSE_GAP_MS) {
            this.kneeSince = undefined;
          }
        } else {
          this.kneeSince = undefined;
        }
      } else if (this.kneeWindow.length > 0 && t - this.kneeWindow[this.kneeWindow.length - 1]!.t > KNEE_DROPOUT_MS) {
        this.kneeWindow = [];
        this.kneeSince = undefined;
      }

      const walk = this.walk.update(t, x, head, width, (left + right) / 2);
      this.walking = walk.walking;
      if (walk.walking && walk.spm > 0) {
        const spm = Math.min(MAX_WALK_SPM, Math.max(MIN_WALK_SPM, walk.spm));
        // Eased so a change of pace does not jerk the runner.
        this.walkSpm += (spm - this.walkSpm) * 0.08;
      }
      if (walk.step && !this.moving && !kneeRunning && !glidingRun) {
        this.lastStepSide = this.lastStepSide === 'left' ? 'right' : 'left';
        step = this.lastStepSide;
      }
    } else if (!suspend) {
      this.moving = this.bounce.isMoving(nowMs);
      this.walking = false;
    }
    // Mask lateral evidence on missing frames without resetting the hysteresis latch so a brief
    // dropout while sway stays between entry and exit thresholds cannot lose a steady run.
    const lateralEvidence = Boolean(sample) && !suspend && this.lateralActive;
    if ((bounceCandidate && grounded) || kneeRunning || glidingRun) {
      this.stridesSinceJump = true;
      this.lastGroundedStrideAt = nowMs;
    }
    if (kneeRunning || glidingRun) this.bridgeUntil = Number.NEGATIVE_INFINITY;
    else if (nowMs < this.bridgeUntil) this.moving = true;
    const activeRun = this.moving || kneeRunning || glidingRun;
    if (activeRun) {
      if (!Number.isFinite(this.somaticSince) || nowMs - this.lastSomaticAt > SOMATIC_CONTINUITY_GAP_MS)
        this.somaticSince = nowMs;
      this.lastSomaticAt = nowMs;
    } else if (nowMs - this.lastSomaticAt > SOMATIC_CONTINUITY_GAP_MS) {
      this.somaticSince = Number.POSITIVE_INFINITY;
    }
    const somaticForMs = Number.isFinite(this.somaticSince) ? Math.max(0, nowMs - this.somaticSince) : 0;
    // A rise long gone says nothing now; without this the stale history would corroborate any
    // single torso jolt back into running. The pace estimate keeps resetting on the next rise.
    if (nowMs - this.lastStepAt > MAX_STEP_INTERVAL_MS) this.intervals = [];
    this.movingSince = activeRun ? Math.min(this.movingSince, nowMs) : Number.POSITIVE_INFINITY;
    if (activeRun) this.lastStrideAt = nowMs;
    // Sustained weight transfer with any coherent vertical bounce at all is running; only lateral
    // sway with a truly flat torso must hit the bridge cap.
    if ((bounceCandidate || weakVertical) && lateralEvidence) this.lastStrideAt = nowMs;
    if (activeRun || lateralEvidence) this.lastMovingAt = nowMs;
    // Corroboration judges the latest strides alone, never the whole speed history: a slow or
    // uneven start must not delay the verdict once the rhythm is real. Every interval in the
    // record spans a full stride — one measured from an unwitnessed rise never enters it — so a
    // reading strictly inside the band is honest evidence of running pace. The fast path takes
    // three such readings; when admission rests on the average instead, the extended window must
    // agree — the span over more strides absorbs the timing noise a short one cannot.
    const inBand = (interval: number) => interval >= STRIDE_MIN_INTERVAL_MS && interval <= STRIDE_MAX_INTERVAL_MS;
    // A boundary reading alone is no evidence: a slower bob can read exactly the
    // cutoff, so the fast path needs at least one reading strictly below it — something a
    // slower bob can never produce — while the rest may sit anywhere inside the band.
    const strictlyInBand = (interval: number) => interval > STRIDE_MIN_INTERVAL_MS && interval < STRIDE_MAX_INTERVAL_MS;
    const meanOf = (list: readonly number[]) => list.reduce((sum, interval) => sum + interval, 0) / list.length;
    const regular = (list: readonly number[]) => Math.max(...list) <= Math.min(...list) * STRIDE_REGULARITY;
    const recentStrides = this.intervals.slice(-STRIDES_CORROBORATING);
    const extendedStrides = this.intervals.slice(-STRIDES_EXTENDED);
    const strideEvidence =
      recentStrides.length >= STRIDES_CORROBORATING &&
      regular(recentStrides) &&
      inBand(meanOf(recentStrides)) &&
      ((recentStrides.every(inBand) && recentStrides.some(strictlyInBand)) ||
        (extendedStrides.length >= STRIDES_EXTENDED && inBand(meanOf(extendedStrides)) && regular(extendedStrides)));
    if (
      (!activeRun && !lateralEvidence && nowMs - this.lastMovingAt >= RUN_TRUST_HOLD_MS) ||
      nowMs - this.lastStrideAt >= LATERAL_BRIDGE_CAP_MS
    )
      this.trusted = false;
    else if (
      !this.trusted &&
      (kneeRunning ||
        (activeRun &&
          nowMs - this.movingSince >= RUN_TRUST_MS &&
          (lateralEvidence || strideEvidence || periodicEvidence)))
    )
      this.trusted = true;
    // Running wins: its bounce also sways.
    const evidence: CadenceEvidence = {
      walking: this.walking,
      periodic: periodicEvidence,
      knee: kneeRunning,
      lateral: lateralEvidence,
      somatic: activeRun,
      somaticForMs,
      stridesSinceJump: this.stridesSinceJump,
      lastGroundedStrideAtMs: this.lastGroundedStrideAt,
      lastStepAtMs: this.lastStepAt,
      lastStrideAtMs: this.lastStrideAt,
    };
    if (!activeRun) {
      // The run is over, unless a jump is only interrupting it: its pace says nothing about the next.
      if (!suspend && nowMs >= this.bridgeUntil) this.lastRunSpm = this.paceBeforeJump = 0;
      const cadenceSpm = this.walking ? this.walkSpm : 0;
      return {
        cadenceSpm,
        speed01: speedFromCadence(cadenceSpm),
        measurementSource: this.walking ? 'walk' : 'none',
        measurementConfidence01: this.walking ? 0.6 : 0,
        step,
        running: this.trusted,
        evidence,
      };
    }
    const cadenceSpm = this.moving
      ? this.intervals.length
        ? 60_000 / median(this.intervals)
        : periodicSpm > 0
          ? periodicSpm
          : this.paceBeforeJump || DEFAULT_SPM
      : kneeRunning
        ? kneeSpm
        : periodicSpm;
    const measurementSource: CadenceMeasurementSource = this.moving
      ? this.intervals.length
        ? 'stride'
        : periodicSpm > 0
          ? 'periodic'
          : 'assumed'
      : kneeRunning
        ? 'knee'
        : 'periodic';
    if (measurementSource !== 'assumed') {
      this.lastRunSpm = cadenceSpm;
      // Only discard the saved pre-jump pace once a fresh post-jump measurement arrives; stale
      // pre-jump intervals can still populate `this.intervals` during the flight and landing gap.
      if (!suspend && (freshPace || periodicSpm > 0 || kneeRunning)) this.paceBeforeJump = 0;
    }
    const measurementConfidence01 =
      measurementSource === 'stride'
        ? Math.min(0.8, 0.4 + this.intervals.length * 0.1)
        : measurementSource === 'knee'
          ? 0.8
          : measurementSource === 'periodic'
            ? 0.65
            : measurementSource === 'assumed'
              ? 0.2
              : 0;
    return {
      cadenceSpm,
      speed01: speedFromCadence(cadenceSpm),
      measurementSource,
      measurementConfidence01,
      step,
      running: this.trusted,
      evidence,
    };
  }

  reset(): void {
    this.bounce.reset();
    this.walk.reset();
    this.walking = false;
    this.walkSpm = MIN_WALK_SPM;
    this.intervals = [];
    this.lastStepAt = Number.NEGATIVE_INFINITY;
    this.lastStepSide = 'right';
    this.moving = false;
    this.movingSince = Number.POSITIVE_INFINITY;
    this.trusted = false;
    this.lastMovingAt = Number.NEGATIVE_INFINITY;
    this.lastStrideAt = Number.NEGATIVE_INFINITY;
    this.lateralWindow = [];
    this.lateralActive = false;
    this.verticalWindow = [];
    this.periodicSince = undefined;
    this.periodicAt = Number.NEGATIVE_INFINITY;
    this.lastPeriodicSpm = 0;
    this.kneeWindow = [];
    this.kneeSince = undefined;
    this.kneeAt = Number.NEGATIVE_INFINITY;
    this.somaticSince = Number.POSITIVE_INFINITY;
    this.lastSomaticAt = Number.NEGATIVE_INFINITY;
    this.suspended = this.ranBeforeJump = this.lastStepWitnessed = false;
    this.lastRunSpm = this.paceBeforeJump = 0;
    this.bridgeJump = this.stridesSinceJump = false;
    this.lastGroundedStrideAt = Number.NEGATIVE_INFINITY;
    this.kneeUp = this.kneeDown = 0;
    this.bridgeUntil = Number.NEGATIVE_INFINITY;
  }
}
