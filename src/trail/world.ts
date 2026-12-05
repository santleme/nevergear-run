import { approach, clamp, lapDelta, seeded, wrap } from './math.ts';
import { RIVALS, rivalStep, type RivalProfile } from './rivals.ts';
import type { Course, Npc, PlayerState, TrailEvent } from './types.ts';

export interface TrailOptions {
  course: Course;
  /** Race distance in metres; may be several laps. */
  goal: number;
  seed?: number;
  /** The player's comfortable running speed in m/s: rivals are paced against it. */
  referenceSpeed?: number;
  rivals?: readonly RivalProfile[];
  joggers?: number;
  oncoming?: number;
  /** Lap positions of the people cheering beside the trail; spread evenly when left out. */
  spectators?: readonly number[];
  /** Largest speed change used to keep rivals near the player; 0 turns it off. */
  catchUp?: number;
  /** How far behind the player an ambient runner is recycled. */
  windowBehind?: number;
  /** Where ahead of the player a recycled runner comes back, in metres. */
  respawnAhead?: readonly [number, number];
  /** Lane of the oncoming runners, and how much further out they go for the player. */
  oncomingLane?: number;
  makeWay?: number;
  /** Optional upper bound on `dt` per `update()` call (e.g. `0.25` after a backgrounded tab). */
  maxDt?: number;
}

export const WINDOW_BEHIND = 30;
export const WINDOW_AHEAD = 200;
export const CHEER_RANGE = 25;
const STEP_S = 0.05;
/** Rivals and joggers stay this close to the centre; oncoming runners have the verges outside it. */
const HALF_WIDTH = 1.5;
const ONCOMING_LANE = 2.5;
/** How much further out an oncoming runner goes when the player is in its lane. */
const MAKE_WAY_M = 1;
const NARROW_HALF_WIDTH = 0.9;
/** Runners closer than this along the trail and across it have to move aside. */
const NEAR_M = 4;
const BODY_M = 1;
const SIDESTEP_M = 1.4;
const FOLLOW_GAP_M = 1.2;
/** Stuck this long on single track, the runner behind asks the one ahead to make room. */
const PATIENCE_S = 4;
/** Room across the trail needed to go past. */
const CLEARANCE_M = 1;
const SPECTATOR_LANE = 4;
/** How far off the player is when an oncoming runner starts making way. */
const ONCOMING_NOTICE_M = 14;
const JOGGERS = 16;
const ONCOMING = 10;
const SPECTATORS = 24;

interface Runner extends Npc {
  home: number;
  profile?: RivalProfile;
  blockedS: number;
  /** Whether someone ahead limited its movement on the last step. */
  held: boolean;
  /** The rival this one is making room for. */
  yieldingTo?: Runner;
  /** The pace a runner is trying to run; `speed` is what it actually moved at. */
  effort: number;
  /** Where it was one step ago, to draw it between steps. */
  last: { distance: number; lane: number; generation: number };
  /** Whether it was ahead of the player at the last look. */
  ahead: boolean;
}

export interface Standing {
  id: string;
  place: number;
  distance: number;
  finishS?: number;
}

interface TimedTrailEvent {
  timeS: number;
  event: TrailEvent;
}

/**
 * Everyone on the trail except the player, as three numbers each: distance, lane and speed. No
 * physics and no drawing. The player is never blocked or pushed: the others move out of the way.
 */
export class TrailWorld {
  private readonly runners: Runner[] = [];
  private readonly random: () => number;
  private readonly course: Course;
  private readonly goal: number;
  private readonly referenceSpeed: number;
  private readonly catchUp: number;
  private readonly maxDt: number;
  /** Steps simulated so far, and the time the caller has reached. */
  private steps = 0;
  private clockS = 0;
  /** The player at the last simulated step, and as last reported. */
  private player: PlayerState = { distance: 0, lane: 0, speed: 0 };
  private sample: PlayerState = { distance: 0, lane: 0, speed: 0 };
  private playerFinishS?: number;
  private readonly behind: number;
  private readonly respawnAhead?: readonly [number, number];
  private readonly makeWay: number;

  constructor(options: TrailOptions) {
    if (!Number.isFinite(options.course.length) || !(options.course.length > 0)) {
      throw new RangeError('course.length must be a positive finite number');
    }
    if (!Number.isFinite(options.goal) || !(options.goal > 0)) {
      throw new RangeError('goal must be a positive finite number');
    }
    const referenceSpeed = options.referenceSpeed ?? 3;
    if (!Number.isFinite(referenceSpeed) || !(referenceSpeed > 0)) {
      throw new RangeError('referenceSpeed must be a positive finite number');
    }
    const catchUp = options.catchUp ?? 0.06;
    if (!Number.isFinite(catchUp) || catchUp < 0) {
      throw new RangeError('catchUp must be a non-negative finite number');
    }
    const maxDt = options.maxDt ?? Number.POSITIVE_INFINITY;
    if (options.maxDt !== undefined && (!Number.isFinite(options.maxDt) || !(options.maxDt > 0))) {
      throw new RangeError('maxDt must be a positive finite number');
    }
    const joggerCount = options.joggers ?? JOGGERS;
    const oncomingCount = options.oncoming ?? ONCOMING;
    if (!Number.isFinite(joggerCount) || joggerCount < 0 || !Number.isFinite(oncomingCount) || oncomingCount < 0) {
      throw new RangeError('joggers and oncoming must be non-negative finite numbers');
    }
    const behind = options.windowBehind ?? WINDOW_BEHIND;
    const respawnAhead = options.respawnAhead;
    const oncomingLane = options.oncomingLane ?? ONCOMING_LANE;
    const makeWay = options.makeWay ?? MAKE_WAY_M;
    if (!Number.isFinite(behind) || !(behind > 0)) {
      throw new RangeError('windowBehind must be a positive finite number');
    }
    if (respawnAhead && (!respawnAhead.every(Number.isFinite) || !(respawnAhead[0] >= 0) || respawnAhead[0] > respawnAhead[1])) {
      throw new RangeError('respawnAhead must be an ascending pair of non-negative finite numbers');
    }
    if (!Number.isFinite(oncomingLane) || !(oncomingLane > 0)) {
      throw new RangeError('oncomingLane must be a positive finite number');
    }
    if (!Number.isFinite(makeWay) || makeWay < 0) {
      throw new RangeError('makeWay must be a non-negative finite number');
    }
    if ((joggerCount > 0 || oncomingCount > 0) && options.course.length <= behind) {
      throw new RangeError(`course.length must exceed ${behind} when ambient runners are enabled`);
    }
    const maxAhead = Math.min(WINDOW_AHEAD, options.course.length - behind);
    if (respawnAhead && (joggerCount > 0 || oncomingCount > 0) && respawnAhead[1] > maxAhead) {
      throw new RangeError(`respawnAhead[1] must not exceed ${maxAhead}`);
    }
    const rivals = options.rivals ?? RIVALS;
    for (const profile of rivals) {
      if (!Number.isFinite(profile.endurance) || !(profile.endurance > 0)) {
        throw new RangeError(`Rival "${profile.name}" endurance must be a positive finite number`);
      }
    }
    this.course = options.course;
    this.goal = options.goal;
    this.referenceSpeed = referenceSpeed;
    this.catchUp = catchUp;
    this.maxDt = maxDt;
    this.random = seeded(options.seed ?? 1);
    this.behind = behind;
    this.respawnAhead = respawnAhead;
    this.makeWay = makeWay;
    rivals.forEach((profile, i) => {
      // A starting grid: two abreast, just around the player.
      const runner = this.create(`rival-${i}`, 'rival', 1.5 - Math.floor(i / 2) * 1.5, i % 2 ? 1.2 : -1.2);
      runner.name = profile.name;
      runner.profile = profile;
    });
    const ahead = this.ahead();
    for (let i = 0; i < joggerCount; i += 1) {
      const runner = this.create(`jogger-${i}`, 'jogger', this.between(Math.min(20, ahead * 0.5), ahead), this.between(-1.5, 1.5));
      runner.speed = runner.effort = this.pace('jogger');
    }
    for (let i = 0; i < oncomingCount; i += 1) {
      const lane = (i % 2 ? 1 : -1) * oncomingLane;
      const runner = this.create(`oncoming-${i}`, 'oncoming', this.between(Math.min(40, ahead * 0.5), ahead), lane);
      runner.speed = runner.effort = this.pace('oncoming');
    }
    const spectators =
      options.spectators ?? Array.from({ length: SPECTATORS }, (_, i) => ((i + 0.5) * this.course.length) / SPECTATORS);
    spectators.forEach((s, i) => {
      const runner = this.create(`spectator-${i}`, 'spectator', s, i % 2 ? SPECTATOR_LANE : -SPECTATOR_LANE);
      runner.gait = 'idle';
    });
  }

  /** Everyone, drawn between the last two steps so motion stays smooth at any frame rate. */
  get npcs(): readonly Npc[] {
    const share = clamp(this.clockS / STEP_S - this.steps, 0, 1);
    return this.runners.map(({ home, profile, blockedS, held, yieldingTo, effort, last, ahead, ...npc }) => {
      if (last.generation !== npc.generation) return npc;
      const distance = last.distance + (npc.distance - last.distance) * share;
      return { ...npc, distance, s: wrap(distance, this.course.length), lane: last.lane + (npc.lane - last.lane) * share };
    });
  }

  /**
   * Advances the world by `dt` seconds to where the player now is. Decisions run on a fixed clock,
   * so the frame rate does not change the race. Callers in a browser should clamp `dt` (or pass
   * `maxDt`) so resuming a backgrounded tab does not simulate thousands of steps in one frame.
   */
  update(dt: number, player: PlayerState): TrailEvent[] {
    if (!Number.isFinite(dt) || !(dt > 0)) return [];
    const stepDt = Math.min(dt, this.maxDt);
    const timed: TimedTrailEvent[] = [];
    const startS = this.clockS;
    const from = this.sample;
    this.clockS += stepDt;
    // The line is timed from the frames as reported, which say more than the resampled steps.
    if (this.playerFinishS === undefined && player.distance >= this.goal) {
      const share = player.distance > from.distance ? (this.goal - from.distance) / (player.distance - from.distance) : 1;
      this.playerFinishS = startS + stepDt * clamp(share, 0, 1);
      timed.push({ timeS: this.playerFinishS, event: { type: 'finish', id: 'player', timeS: this.playerFinishS } });
    }
    while ((this.steps + 1) * STEP_S <= this.clockS + 1e-9) {
      const share = clamp(((this.steps + 1) * STEP_S - startS) / stepDt, 0, 1);
      this.step({ ...player, distance: from.distance + (player.distance - from.distance) * share }, timed);
    }
    this.sample = { ...player };
    if (timed.length > 1) timed.sort((a, b) => a.timeS - b.timeS);
    return timed.map((entry) => entry.event);
  }

  /** The race order: finishers by time, then everyone else by distance on the same simulation step. */
  standings(): Standing[] {
    const entries = [
      {
        id: 'player',
        distance: this.playerFinishS !== undefined ? this.sample.distance : this.player.distance,
        finishS: this.playerFinishS,
      },
      ...this.runners.filter((r) => r.role === 'rival'),
    ];
    return entries
      .sort((a, b) => (a.finishS ?? Infinity) - (b.finishS ?? Infinity) || b.distance - a.distance)
      .map(({ id, distance, finishS }, i) => ({ id, distance, finishS, place: i + 1 }));
  }

  private step(player: PlayerState, events: TimedTrailEvent[]): void {
    const dt = STEP_S;
    const before = this.player.distance;
    this.player = player;
    this.steps += 1;
    for (const runner of this.runners)
      runner.last = { distance: runner.distance, lane: runner.lane, generation: runner.generation };
    // Front to back along each runner's direction of travel, so followers read their leader's new position.
    const order = [...this.runners].sort((a, b) => {
      const aOncoming = a.role === 'oncoming';
      const bOncoming = b.role === 'oncoming';
      if (aOncoming !== bOncoming) return aOncoming ? 1 : -1;
      return aOncoming ? a.distance - b.distance : b.distance - a.distance;
    });
    for (const runner of order) {
      if (runner.role === 'spectator') {
        runner.gait = Math.abs(lapDelta(player.distance, runner.s, this.course.length)) < CHEER_RANGE ? 'cheer' : 'idle';
        continue;
      }
      const previous = runner.distance;
      // Steer first: a pass has to be judged on the lane it will be made in.
      this.steer(runner, dt);
      if (runner.profile) this.race(runner, runner.profile, events);
      else this.stroll(runner);
      runner.s = wrap(runner.distance, this.course.length);
      if (runner.profile) this.compare(runner, previous, before, events);
    }
  }

  /** Moves an ambient runner. Oncoming ones share a narrow verge, so they queue behind slower ones. */
  private stroll(runner: Runner): void {
    const previous = runner.distance;
    let distance = previous + runner.effort * STEP_S;
    if (runner.role === 'oncoming') {
      for (const other of this.runners) {
        if (other === runner || other.role !== 'oncoming' || other.home !== runner.home) continue;
        // They run towards smaller distances, so the one in front is behind on the lap.
        const gap = lapDelta(other.distance, previous, this.course.length);
        if (gap > 0 && gap < NEAR_M) distance = Math.min(previous, Math.max(distance, previous - gap + FOLLOW_GAP_M));
      }
    }
    runner.distance = distance;
    runner.speed = (distance - previous) / STEP_S;
    this.recycle(runner);
  }

  private abreast(follower: Runner, leader: Runner): boolean {
    const gap = lapDelta(leader.distance, follower.distance, this.course.length);
    return this.course.narrowAt(leader.s) && gap > -FOLLOW_GAP_M + 1e-6 && gap < FOLLOW_GAP_M;
  }

  private inPass(runner: Runner): boolean {
    return runner.yieldingTo !== undefined || this.runners.some((other) => other.yieldingTo === runner);
  }

  private race(runner: Runner, profile: RivalProfile, events: TimedTrailEvent[]): void {
    const dt = STEP_S;
    const previous = runner.distance;
    if (runner.finishS !== undefined) {
      runner.speed = approach(runner.speed, 0, dt, 1.5);
      runner.distance += runner.speed * dt;
      if (runner.speed < 0.2) runner.gait = 'idle';
      return;
    }
    const gap = clamp((runner.distance - this.player.distance) / 60, -1, 1);
    const next = rivalStep(
      profile,
      { speed: runner.effort, stamina01: runner.stamina01, gait: runner.gait },
      {
        grade: this.course.gradeAt(runner.s),
        progress01: runner.distance / this.goal,
        referenceSpeed: this.referenceSpeed,
        pull: 1 - gap * this.catchUp,
      },
      dt,
    );
    runner.effort = next.speed;
    runner.stamina01 = next.stamina01;
    runner.gait = next.gait;
    let distance = previous + runner.effort * dt;
    runner.held = false;

    const leader = this.course.narrowAt(runner.s) ? this.blockerOf(runner) : undefined;
    const leaderLimit = leader ? previous + lapDelta(previous, leader.distance, this.course.length) - FOLLOW_GAP_M : Infinity;
    if (leader && distance > leaderLimit) {
      runner.blockedS += dt;
      // The request stands until the pass is done. Each runner takes part in one pass at a time, and a
      // queue sorts itself from the front: nobody makes room while still stuck behind someone else.
      if (runner.blockedS >= PATIENCE_S && !leader.held && !this.inPass(leader) && !this.inPass(runner))
        leader.yieldingTo = runner;
      distance = Math.max(previous, Math.min(distance, leaderLimit));
      runner.held = true;
    } else if (!leader) runner.blockedS = 0;
    // Both held side by side by someone else: neither could pull clear, so the one making room drops
    // back behind the other, which finishes the pass.
    const follower = runner.yieldingTo;
    if (follower && runner.held && follower.held && this.abreast(follower, runner)) {
      const followerLimit = previous + lapDelta(previous, follower.distance, this.course.length) - FOLLOW_GAP_M;
      distance = Math.max(previous, Math.min(distance, followerLimit));
    }
    runner.distance = distance;
    runner.speed = (distance - previous) / dt;

    if (distance >= this.goal) {
      runner.finishS = this.timeAtLine(previous, distance);
      runner.yieldingTo = undefined;
      events.push({ timeS: runner.finishS, event: { type: 'finish', id: runner.id, timeS: runner.finishS } });
    }
  }

  /** The nearest rival just ahead along the lap that has not made room. */
  private blockerOf(runner: Runner): Runner | undefined {
    let blocker: Runner | undefined;
    let bestGap = Infinity;
    for (const other of this.runners) {
      const gap = lapDelta(runner.distance, other.distance, this.course.length);
      if (other === runner || !other.profile || other.finishS !== undefined || gap <= 0 || gap >= NEAR_M) continue;
      if (other.yieldingTo === runner && Math.abs(other.lane - runner.lane) >= CLEARANCE_M) continue;
      if (gap < bestGap) {
        blocker = other;
        bestGap = gap;
      }
    }
    return blocker;
  }

  private steer(runner: Runner, dt: number): void {
    if (runner.role === 'oncoming') return this.steerOncoming(runner, dt);
    const half = this.course.narrowAt(runner.s) ? NARROW_HALF_WIDTH : HALF_WIDTH;
    // How far ahead another runner is.
    const gapTo = (other: Runner) => lapDelta(runner.distance, other.distance, this.course.length);
    let target = clamp(runner.home, -half, half);

    // Making room on single track: the leader takes one edge and the follower the other.
    const follower = runner.yieldingTo;
    // Done, off the single track, finished, or the follower dropped out of the queue.
    if (follower) {
      const followerGap = gapTo(follower);
      if (
        followerGap >= FOLLOW_GAP_M - 1e-6 ||
        followerGap < -NEAR_M ||
        follower.finishS !== undefined ||
        runner.finishS !== undefined ||
        !this.course.narrowAt(runner.s)
      )
        runner.yieldingTo = undefined;
    }
    const partner = runner.yieldingTo ?? this.runners.find((other) => other.yieldingTo === runner);
    if (partner) {
      const isLeader = partner === runner.yieldingTo;
      const leaderSide = (isLeader ? runner.lane - partner.lane : partner.lane - runner.lane) >= 0 ? 1 : -1;
      target = (isLeader ? leaderSide : -leaderSide) * half;
    } else {
      // Step round whoever is slower just ahead.
      const slower = this.runners.find((other) => {
        const gap = gapTo(other);
        return (
          other !== runner &&
          (other.role === 'rival' || other.role === 'jogger') &&
          gap > 0 &&
          gap < NEAR_M &&
          Math.abs(other.lane - target) < BODY_M
        );
      });
      if (slower) target = this.beside(target, slower.lane, -half, half);
    }
    // The player comes first.
    if (Math.abs(lapDelta(runner.distance, this.player.distance, this.course.length)) < NEAR_M && Math.abs(target - this.player.lane) < BODY_M)
      target = this.beside(target, this.player.lane, -half, half);
    runner.lane = approach(runner.lane, target, dt, 0.35);
  }

  /** Oncoming runners never leave their verge, so they cross nobody; for the player they go wider. */
  private steerOncoming(runner: Runner, dt: number): void {
    const ahead = lapDelta(this.player.distance, runner.distance, this.course.length);
    const inTheWay = ahead > -NEAR_M && ahead < ONCOMING_NOTICE_M && Math.abs(runner.home - this.player.lane) < BODY_M;
    const target = runner.home + (inTheWay ? Math.sign(runner.home) * this.makeWay : 0);
    runner.lane = approach(runner.lane, target, dt, 0.35);
  }

  /** A lane next to an obstacle: on the side already preferred, unless the other has more room. */
  private beside(target: number, obstacle: number, min: number, max: number): number {
    const side = target >= obstacle ? 1 : -1;
    const preferred = clamp(obstacle + side * SIDESTEP_M, min, max);
    const other = clamp(obstacle - side * SIDESTEP_M, min, max);
    return Math.abs(other - obstacle) > Math.abs(preferred - obstacle) + 1e-9 ? other : preferred;
  }

  private compare(runner: Runner, previous: number, playerBefore: number, events: TimedTrailEvent[]): void {
    const was = previous - playerBefore;
    const now = runner.distance - this.player.distance;
    const ahead = now > 0;
    // Only a change while moving counts, not the order on the starting grid.
    if (ahead !== runner.ahead && (this.player.speed > 0 || runner.distance > previous)) {
      // Past the line the order is settled: the crossing has to come before either finish.
      const crossedS = this.timeAtShare(was !== now ? was / (was - now) : 1);
      if (crossedS <= Math.min(runner.finishS ?? Infinity, this.playerFinishS ?? Infinity))
        events.push({ timeS: crossedS, event: { type: ahead ? 'overtaken' : 'overtook', id: runner.id } });
    }
    runner.ahead = ahead;
  }

  /** Keeps the ambient runners in a window around the player instead of filling the whole map. */
  private recycle(runner: Runner): void {
    const relative = runner.distance - this.player.distance;
    const ahead = this.ahead();
    if (relative >= -this.behind && relative <= ahead) return;
    const role = runner.role === 'oncoming' ? 'oncoming' : 'jogger';
    // Left behind: back in at the far end. Ran off ahead: back in behind the camera.
    const next = relative < 0 ? this.comeback(ahead) : -this.behind;
    runner.distance = this.player.distance + next;
    runner.speed = runner.effort = this.pace(role);
    if (role === 'jogger') runner.home = this.between(-HALF_WIDTH, HALF_WIDTH);
    runner.lane = runner.home;
    runner.generation += 1;
  }

  /** A spot ahead for a recycled runner, preferably one the player cannot see yet. */
  private comeback(ahead: number): number {
    const [min, max] = this.respawnAhead ?? [ahead * 0.6, ahead];
    let spot = this.between(min, max);
    for (let i = 0; i < 4 && this.course.hiddenFrom; i += 1) {
      const from = wrap(this.player.distance, this.course.length);
      if (this.course.hiddenFrom(from, wrap(this.player.distance + spot, this.course.length))) break;
      spot = this.between(min, max);
    }
    return spot;
  }

  /** On a short lap the window shrinks, so nobody appears on top of the player from behind. */
  private ahead(): number {
    return Math.min(WINDOW_AHEAD, this.course.length - this.behind);
  }

  private pace(role: 'jogger' | 'oncoming'): number {
    return role === 'jogger'
      ? this.referenceSpeed * this.between(0.55, 1.05)
      : -this.referenceSpeed * this.between(0.6, 0.9);
  }

  private timeAtLine(previous: number, distance: number): number {
    return this.timeAtShare(distance > previous ? (this.goal - previous) / (distance - previous) : 1);
  }

  /** The time a given share of the way through the current step. */
  private timeAtShare(share: number): number {
    return (this.steps - 1 + clamp(share, 0, 1)) * STEP_S;
  }

  private between(min: number, max: number): number {
    return min + this.random() * (max - min);
  }

  private create(id: string, role: Npc['role'], distance: number, lane: number): Runner {
    const runner: Runner = {
      id,
      role,
      distance,
      s: wrap(distance, this.course.length),
      lane,
      home: lane,
      speed: 0,
      gait: 'run',
      stamina01: 1,
      generation: 0,
      blockedS: 0,
      held: false,
      effort: 0,
      last: { distance, lane, generation: 0 },
      ahead: distance > 0,
    };
    this.runners.push(runner);
    return runner;
  }
}
