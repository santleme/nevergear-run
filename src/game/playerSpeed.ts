import type { RunnerTelemetry } from './trailScene.ts';

/** Continuous virtual speed for world motion and for the animation blend; gait labels are for the HUD only. */
export function playerSpeedFromTelemetry(
  telemetry: Pick<RunnerTelemetry, 'gait' | 'speedMps' | 'trackingState'>,
): number {
  if (telemetry.trackingState === 'lost' || telemetry.trackingState === 'calibrating') return 0;
  return Math.max(0, telemetry.speedMps);
}
