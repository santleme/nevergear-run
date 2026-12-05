/** What the AI needs to know about the map. Whoever builds the world provides it. */
export interface Course {
  /** Length of one closed lap, in metres. */
  length: number;
  /** Rise over run at `s` metres into the lap: 0.1 climbs 10 m every 100 m. */
  gradeAt(s: number): number;
  /** Single track: runners cannot simply pass each other here. */
  narrowAt(s: number): boolean;
  /** Whether a runner at lap position `to` is out of sight from `from`, so it can appear there. */
  hiddenFrom?(from: number, to: number): boolean;
}

/** `distance` is total metres run, never wrapped; `lane` is metres right of the trail centre. */
export interface PlayerState {
  distance: number;
  lane: number;
  speed: number;
}

export type NpcRole = 'rival' | 'jogger' | 'oncoming' | 'spectator';
export type NpcGait = 'run' | 'hike' | 'idle' | 'cheer';

export interface Npc {
  id: string;
  name?: string;
  role: NpcRole;
  distance: number;
  /** Position on the lap, in [0, length): what places it on the map's curve. */
  s: number;
  lane: number;
  /** Negative for runners coming the other way. */
  speed: number;
  gait: NpcGait;
  stamina01: number;
  /** Goes up when a recycled NPC jumps elsewhere: do not interpolate across a change. */
  generation: number;
  finishS?: number;
}

export type TrailEvent =
  | { type: 'overtook' | 'overtaken'; id: string }
  | { type: 'finish'; id: string; timeS: number };
