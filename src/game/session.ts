// What a run adds up to. Pure, so every number on the summary screen can be tested.

const ACTIVE_FROM_MPS = 0.3;
export const DEFAULT_WEIGHT_KG = 70;
/** METs by virtual speed, after the Compendium of Physical Activities' walking and running entries. */
const METS: ReadonlyArray<readonly [number, number]> = [
  [0.3, 2], [1.4, 3.5], [2.5, 7], [3.5, 9], [5, 11.5], [6, 12.8],
];

export function metsAt(speed: number): number {
  if (speed < ACTIVE_FROM_MPS) return 1;
  const i = METS.findIndex(([at]) => speed <= at);
  if (i < 0) return METS[METS.length - 1]![1];
  if (i === 0) return METS[0]![1];
  const [a, ma] = METS[i - 1]!;
  const [b, mb] = METS[i]!;
  return ma + ((mb - ma) * (speed - a)) / (b - a);
}

export interface Summary {
  activeS: number;
  distanceM: number;
  meanCadenceSpm: number;
  peakCadenceSpm: number;
  /** 100 means a perfectly even rhythm; undefined without enough rhythm to judge. */
  consistency?: number;
  kcal: number;
  /** Part of the run came from the keyboard preview, not from the camera. */
  simulated: boolean;
}

export class SessionStats {
  private activeS = 0;
  private distanceM = 0;
  private cadenceS = 0;
  private sum = 0;
  private squares = 0;
  private peak = 0;
  /** Cadence smoothed over about a second, so one noisy frame is not the peak. */
  private sustained = 0;
  /** Kilocalories for each kilogram of body weight, so one weight applies to the whole run. */
  private kcalPerKg = 0;
  private simulated = false;

  update(dt: number, sample: { speed: number; cadenceSpm: number; simulated: boolean }): void {
    if (!(dt > 0)) return;
    this.distanceM += sample.speed * dt;
    if (sample.speed < ACTIVE_FROM_MPS) {
      this.sustained = 0;
      return;
    }
    this.activeS += dt;
    this.simulated ||= sample.simulated;
    this.kcalPerKg += ((metsAt(sample.speed) * 3.5) / 200) * (dt / 60);
    const cadence = sample.cadenceSpm;
    if (cadence <= 0) return;
    this.cadenceS += dt;
    this.sum += cadence * dt;
    this.squares += cadence * cadence * dt;
    this.sustained = this.sustained ? this.sustained + (cadence - this.sustained) * (1 - Math.exp(-dt)) : cadence;
    this.peak = Math.max(this.peak, this.sustained);
  }

  summary(weightKg = DEFAULT_WEIGHT_KG): Summary {
    const mean = this.cadenceS ? this.sum / this.cadenceS : 0;
    const deviation = this.cadenceS ? Math.sqrt(Math.max(0, this.squares / this.cadenceS - mean * mean)) : 0;
    return {
      activeS: this.activeS,
      distanceM: this.distanceM,
      meanCadenceSpm: mean,
      peakCadenceSpm: this.peak,
      consistency: this.cadenceS >= 5 ? Math.max(0, 100 * (1 - deviation / mean)) : undefined,
      kcal: this.kcalPerKg * weightKg,
      simulated: this.simulated,
    };
  }
}
