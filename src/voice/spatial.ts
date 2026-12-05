import type { PlayerPose3D, ProximityConfig } from './types.ts';

export const DEFAULT_PROXIMITY: ProximityConfig = { refDistance: 1, maxDistance: 20, rolloffFactor: 1 };

export function isFinitePose(pose: PlayerPose3D): boolean {
  return (
    Number.isFinite(pose.x) &&
    Number.isFinite(pose.y) &&
    Number.isFinite(pose.z) &&
    Number.isFinite(pose.yawRad ?? 0)
  );
}

/** Replaces values a PannerNode would reject or that make no sense. */
export function sanitizeConfig(config: Partial<ProximityConfig> = {}): ProximityConfig {
  if (
    config.refDistance !== undefined &&
    config.maxDistance !== undefined &&
    config.rolloffFactor !== undefined &&
    Number.isFinite(config.refDistance) &&
    Number.isFinite(config.maxDistance) &&
    Number.isFinite(config.rolloffFactor) &&
    config.refDistance >= 0 &&
    config.maxDistance > config.refDistance &&
    config.rolloffFactor >= 0 &&
    config.rolloffFactor <= 1
  ) {
    return config as ProximityConfig;
  }
  const pick = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) ? value : fallback;
  const refDistance = Math.max(0, pick(config.refDistance, DEFAULT_PROXIMITY.refDistance));
  const maxDistance = pick(config.maxDistance, DEFAULT_PROXIMITY.maxDistance);
  return {
    refDistance,
    maxDistance: maxDistance > refDistance ? maxDistance : refDistance + DEFAULT_PROXIMITY.maxDistance,
    rolloffFactor: Math.min(1, Math.max(0, pick(config.rolloffFactor, DEFAULT_PROXIMITY.rolloffFactor))),
  };
}

/** Infinity when either position is unusable, so that it reads as "out of range". */
export function distanceBetween(a: PlayerPose3D, b: PlayerPose3D): number {
  const distance = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  return Number.isNaN(distance) ? Infinity : distance;
}

/** The Web Audio `linear` distance model, which the PannerNodes use. */
export function proximityGain(distance: number, config: ProximityConfig = DEFAULT_PROXIMITY): number {
  if (Number.isNaN(distance)) return 0;
  const { refDistance, maxDistance, rolloffFactor } = sanitizeConfig(config);
  const clamped = Math.min(maxDistance, Math.max(refDistance, distance));
  return 1 - (rolloffFactor * (clamped - refDistance)) / (maxDistance - refDistance);
}

export const AIR_CUTOFF_NEAR_HZ = 18_000;
export const AIR_CUTOFF_FAR_HZ = 1_500;
export const OCCLUDED_CUTOFF_HZ = 700;
export const OCCLUDED_GAIN = 0.4;

/** How a voice spreads around the mouth: full volume ahead, `coneOuterGain` behind the speaker. */
export const VOICE_CONE = { coneInnerAngle: 90, coneOuterAngle: 270, coneOuterGain: 0.4 };

/**
 * Lowpass cutoff that imitates air absorbing the high frequencies. It falls by the same ratio for each
 * step of distance, which is closer to how pitch is heard than a linear fall.
 */
export function computeAirAbsorptionHz(distanceMeters: number, config: ProximityConfig = DEFAULT_PROXIMITY): number {
  if (Number.isNaN(distanceMeters)) return AIR_CUTOFF_FAR_HZ;
  const { refDistance, maxDistance } = sanitizeConfig(config);
  const t = Math.min(1, Math.max(0, (distanceMeters - refDistance) / (maxDistance - refDistance)));
  return AIR_CUTOFF_NEAR_HZ * (AIR_CUTOFF_FAR_HZ / AIR_CUTOFF_NEAR_HZ) ** t;
}

/** 0 (clear line of sight) to 1 (fully blocked). Anything unusable counts as clear. */
export function clampOcclusion(amount01: number): number {
  return Number.isNaN(amount01) ? 0 : Math.min(1, Math.max(0, amount01));
}

/** Muffles and attenuates a voice behind an obstacle, on top of the cutoff it already has. */
export function applyOcclusion(cutoffHz: number, amount01: number): { cutoffHz: number; gain: number } {
  const amount = clampOcclusion(amount01);
  const gain = 1 - (1 - OCCLUDED_GAIN) * amount;
  if (!Number.isFinite(cutoffHz) || cutoffHz <= 0) return { cutoffHz: 0, gain };
  const blocked = Math.min(cutoffHz, OCCLUDED_CUTOFF_HZ);
  return { cutoffHz: cutoffHz * (blocked / cutoffHz) ** amount, gain };
}

/** How far past `maxDistance`, and back inside it, a player has to go for the range state to change. */
export const CULL_MARGIN_METERS = 2;

/**
 * Whether a player is too far to be worth exchanging audio with. Leaving takes more than
 * `maxDistance + margin` and coming back less than `maxDistance - margin`, so that standing at the
 * edge does not switch back and forth.
 */
export function isOutOfRange(
  wasOutOfRange: boolean,
  distanceMeters: number,
  config: ProximityConfig = DEFAULT_PROXIMITY,
  cullMarginMeters = CULL_MARGIN_METERS,
): boolean {
  if (Number.isNaN(distanceMeters)) return true;
  const { maxDistance } = sanitizeConfig(config);
  const margin = Math.min(maxDistance / 2, Math.max(0, cullMarginMeters));
  return wasOutOfRange ? distanceMeters >= maxDistance - margin : distanceMeters > maxDistance + margin;
}

/** Unit vector the player faces. */
export function forwardFromYaw(yawRad = 0): { x: number; y: number; z: number } {
  const yaw = Number.isFinite(yawRad) ? yawRad : 0;
  return { x: -Math.sin(yaw), y: 0, z: -Math.cos(yaw) };
}
