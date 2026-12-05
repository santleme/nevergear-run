import { ContinuousSpeedEstimator, type ContinuousSpeedReading } from './detector/continuousSpeed.ts';
import { upsideDown } from './detector/framing.ts';
import { JumpDetector } from './detector/jumpDetector.ts';
import { LocomotionAnalyzer, type LocomotionReading } from './detector/locomotion.ts';
import { TorsoVerticalChannel } from './detector/torsoVertical.ts';
import { STAY_TRACKED_FLOOR, TrackingGate } from './detector/trackingGate.ts';
import type { PoseSnapshot, TrackingState } from './detector/types.ts';

/** Only the shoulders are required: hips sit at the bottom edge of a laptop webcam frame. */
const SHOULDERS = [11, 12] as const;
const COAST_TIMEOUT_MS = 600;
const COAST_HALF_LIFE_MS = 150;
const COAST_MIN_SPEED01 = 0.02;
/** Jump detection is necessarily causal; discard the short ascent already ingested before recognition. */
const JUMP_ASCENT_LOOKBACK_MS = 200;

export interface Controls {
  sprintSpeed01: number;
  cadenceSpm: number;
  trackingState: TrackingState;
}

export type RunEvent = { type: 'jump' } | { type: 'step'; side: 'left' | 'right' };

export interface RunResult {
  controls: Controls;
  locomotion: LocomotionReading;
  continuous: ContinuousSpeedReading;
  events: RunEvent[];
}

/** The locomotion part of NeverGear's ActionPipeline: one pose frame in, one running verdict out. */
export class RunPipeline {
  private readonly gate = new TrackingGate(SHOULDERS);
  private readonly channel = new TorsoVerticalChannel();
  private readonly analyzer = new LocomotionAnalyzer();
  private readonly continuousSpeed = new ContinuousSpeedEstimator();
  private readonly jump = new JumpDetector();
  private confirmed = false;
  private hadCadence = false;
  private coast?: { speed01: number; cadenceSpm: number; measuredAt: number };

  update(input: PoseSnapshot): RunResult {
    // Hips above shoulders is an impossible skeleton: treat the frame as having no player.
    const snapshot = upsideDown(input) ? { ...input, landmarks: [], worldLandmarks: [] } : input;
    const empty = { ...snapshot, landmarks: [], worldLandmarks: [] };
    const sample = this.channel.update(snapshot, this.confirmed ? STAY_TRACKED_FLOOR : undefined);
    const tracking = this.gate.evaluate(snapshot, SHOULDERS, 'image', Boolean(sample));
    this.confirmed = tracking.confirmed;
    const current = { ...snapshot, trackingState: tracking.state, bodyConfidence: tracking.confidence };

    const eligible =
      tracking.state === 'tracked' ||
      (tracking.confirmed && tracking.state === 'degraded' && tracking.confidence >= 0.35);
    const now = snapshot.timestampMs;
    const events: RunEvent[] = [];

    if (sample && eligible) {
      const jumped = this.jump.update(sample);
      const cadenceSuspended = this.jump.suppressesCadence(now);
      const { cadence, measurement, reading } = this.analyzer.update(
        sample,
        current,
        now,
        cadenceSuspended,
        this.jump.isGrounded,
        jumped,
      );
      if (jumped) this.continuousSpeed.discardSince(now - JUMP_ASCENT_LOOKBACK_MS);
      // The HUD prints locomotion cadence beside continuous speed: the speed estimate must
      // support every gait the cadence admits, so strides/knees/sway corroborate — or supply —
      // the cadence when shoulder bounce is light or absent. The measurement source travels
      // with it because the 'assumed' bridge pace is a prediction, not a measurement.
      const hasCadence = reading.cadenceSpm > 0 && reading.cadenceConfidence01 > 0;
      const bridgeWithdrawn = this.hadCadence && !hasCadence;
      this.hadCadence = hasCadence;
      const continuous = this.continuousSpeed.update(sample, now, {
        suspend: cadenceSuspended,
        corroborated: hasCadence
          ? {
              cadenceSpm: reading.cadenceSpm,
              confidence01: reading.cadenceConfidence01,
              source: measurement.measurementSource,
            }
          : undefined,
        bridgeWithdrawn,
        // Grounded strides counted since the last jump keep the post-landing speed hold alive.
        groundedSteps: measurement.evidence.stridesSinceJump,
        groundedStrideAtMs: measurement.evidence.lastGroundedStrideAtMs,
      });
      this.coast =
        cadence.speed01 > 0
          ? { speed01: cadence.speed01, cadenceSpm: cadence.cadenceSpm, measuredAt: now }
          : undefined;
      if (cadence.step) events.push({ type: 'step', side: cadence.step });
      if (jumped) events.push({ type: 'jump' });
      return {
        controls: { sprintSpeed01: cadence.speed01, cadenceSpm: cadence.cadenceSpm, trackingState: tracking.state },
        locomotion: reading,
        continuous,
        events,
      };
    }

    if (tracking.state === 'lost') {
      this.forget();
      const lostSnapshot = { ...empty, trackingState: 'lost' as const, bodyConfidence: 0 };
      const locomotion = this.analyzer.update(undefined, lostSnapshot, now, false).reading;
      const continuous = this.continuousSpeed.update(undefined, now);
      return {
        controls: { sprintSpeed01: 0, cadenceSpm: 0, trackingState: 'lost' },
        locomotion,
        continuous,
        events,
      };
    }
    const locomotion = this.analyzer.update(undefined, current, now, this.jump.suppressesCadence(now)).reading;
    const continuous = this.continuousSpeed.update(undefined, now, { suspend: this.jump.suppressesCadence(now) });
    const controls = { ...this.coasted(now), trackingState: 'degraded' as const };
    return { controls, locomotion, continuous, events };
  }

  /** Carries the last measured speed through a short tracking hole, fading to zero. */
  private coasted(now: number): { sprintSpeed01: number; cadenceSpm: number } {
    const stopped = { sprintSpeed01: 0, cadenceSpm: 0 };
    if (!this.coast) return stopped;
    const age = now - this.coast.measuredAt;
    const fade = 0.5 ** (age / COAST_HALF_LIFE_MS);
    const sprintSpeed01 = this.coast.speed01 * fade;
    if (age > COAST_TIMEOUT_MS || sprintSpeed01 < COAST_MIN_SPEED01) return stopped;
    return { sprintSpeed01, cadenceSpm: this.coast.cadenceSpm * fade };
  }

  reset(): void {
    this.forget();
    this.gate.reset();
  }

  /** Drops everything measured from a player who is gone. */
  private forget(): void {
    this.analyzer.reset();
    this.continuousSpeed.reset();
    this.jump.reset();
    this.channel.reset();
    this.confirmed = false;
    this.hadCadence = false;
    this.coast = undefined;
  }
}
