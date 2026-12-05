import { describe, expect, it } from 'vitest';
import { playerSpeedFromTelemetry } from '../src/game/playerSpeed.ts';

describe('playerSpeedFromTelemetry', () => {
  it('uses continuous virtual speed independently of the gait label', () => {
    const walk = playerSpeedFromTelemetry({ gait: 'walk', speedMps: 2.35, trackingState: 'tracked' });
    const run = playerSpeedFromTelemetry({ gait: 'run', speedMps: 2.35, trackingState: 'tracked' });
    const still = playerSpeedFromTelemetry({ gait: 'still', speedMps: 2.35, trackingState: 'tracked' });

    expect(walk).toBe(2.35);
    expect(run).toBe(2.35);
    expect(still).toBe(2.35);
  });

  it('zeroes speed while tracking is absent', () => {
    expect(playerSpeedFromTelemetry({ gait: 'run', speedMps: 2.35, trackingState: 'lost' })).toBe(0);
    expect(playerSpeedFromTelemetry({ gait: 'run', speedMps: 2.35, trackingState: 'calibrating' })).toBe(0);
  });
});
