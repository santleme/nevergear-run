import { describe, expect, it } from 'vitest';
import { lapDelta } from '../src/trail/math.ts';
import { RIVALS, rivalStep } from '../src/trail/rivals.ts';
import type { Course, TrailEvent } from '../src/trail/types.ts';
import { CHEER_RANGE, TrailWorld, WINDOW_AHEAD, WINDOW_BEHIND, type TrailOptions } from '../src/trail/world.ts';

const flat: Course = { length: 600, gradeAt: () => 0, narrowAt: () => false };
const make = (options: Partial<TrailOptions> = {}) => new TrailWorld({ course: flat, goal: 600, ...options });

function play(world: TrailWorld, seconds: number, speed: number, lane = 0, each?: (distance: number) => void) {
  const events: TrailEvent[] = [];
  let distance = 0;
  for (let t = 0; t < seconds; t += 0.1) {
    distance += speed * 0.1;
    events.push(...world.update(0.1, { distance, lane, speed }));
    each?.(distance);
  }
  return events;
}

const rival = (name: string) => RIVALS.find((r) => r.name === name)!;
const speedOn = (name: string, grade: number, stamina01 = 1, progress01 = 0.5) =>
  rivalStep(rival(name), { speed: 3, stamina01, gait: 'run' }, { grade, progress01, referenceSpeed: 3, pull: 1 }, 20);

describe('rival decisions', () => {
  it('lets the climber win the climbs and the descender the descents', () => {
    expect(speedOn('Bia', 0.1).speed).toBeGreaterThan(speedOn('Caio', 0.1).speed);
    expect(speedOn('Caio', -0.12).speed).toBeGreaterThan(speedOn('Bia', -0.12).speed);
  });

  it('walks a steep climb only when tired, and slows when spent', () => {
    expect(speedOn('Lia', 0.18, 1).gait).toBe('run');
    expect(speedOn('Lia', 0.18, 0.3).gait).toBe('hike');
    expect(speedOn('Lia', 0, 0).speed).toBeLessThan(speedOn('Lia', 0, 1).speed);
  });
});

describe('TrailWorld', () => {
  it('is the same race for the same seed, whatever the frame size', () => {
    const run = () => {
      const world = make({ seed: 7 });
      play(world, 60, 3);
      return world.npcs;
    };
    expect(run()).toEqual(run());
    const coarse = make({ joggers: 0, oncoming: 0, catchUp: 0 });
    const fine = make({ joggers: 0, oncoming: 0, catchUp: 0 });
    coarse.update(5, { distance: 0, lane: 0, speed: 0 });
    for (let i = 0; i < 100; i += 1) fine.update(0.05, { distance: 0, lane: 0, speed: 0 });
    coarse.npcs.forEach((npc, i) => expect(npc.distance).toBeCloseTo(fine.npcs[i]!.distance, 6));
  });

  it('keeps ambient runners around the player and never recycles rivals', () => {
    const world = make({ goal: 3000 });
    play(world, 400, 4, 0, (distance) => {
      for (const npc of world.npcs) {
        if (npc.role === 'spectator') continue;
        if (npc.role === 'rival') expect(npc.generation).toBe(0);
        else {
          expect(npc.distance - distance).toBeGreaterThanOrEqual(-WINDOW_BEHIND - 1);
          expect(npc.distance - distance).toBeLessThanOrEqual(WINDOW_AHEAD + 1);
        }
      }
    });
    expect(world.npcs.some((npc) => npc.generation > 0)).toBe(true);
  });

  it('moves a runner aside instead of running through the player', () => {
    const world = make({ rivals: [], joggers: 1, oncoming: 0 });
    let closest = Infinity;
    let touching = 0;
    play(world, 200, 4, 0, (distance) => {
      const npc = world.npcs[0]!;
      const along = Math.abs(lapDelta(distance, npc.distance, 600));
      if (along < 0.5) {
        closest = Math.min(closest, Math.abs(npc.lane));
        if (Math.abs(npc.lane) < 0.5) touching += 1;
      }
    });
    expect(closest).toBeLessThan(Infinity);
    expect(touching).toBe(0);
  });

  it('queues rivals on single track until patience runs out', () => {
    const slow = { ...rival('Lia'), name: 'slow', pace: 0.5 };
    const fast = { ...rival('Lia'), name: 'fast', pace: 1.2 };
    const world = make({
      course: { ...flat, narrowAt: () => true },
      rivals: [slow, fast],
      joggers: 0,
      oncoming: 0,
      catchUp: 0,
    });
    const gap = () => world.npcs[0]!.distance - world.npcs[1]!.distance;
    play(world, 3, 0);
    expect(gap()).toBeGreaterThan(0);
    play(world, 20, 0);
    expect(gap()).toBeLessThan(0);
  });

  it('fills the trail by default', () => {
    const count = (role: string) => make().npcs.filter((npc) => npc.role === role).length;
    expect([count('rival'), count('jogger'), count('oncoming'), count('spectator')]).toEqual([15, 16, 10, 24]);
    expect(new Set(RIVALS.map((r) => r.name)).size).toBe(RIVALS.length);
  });

  it('cheers only nearby', () => {
    const world = make({ rivals: [], joggers: 0, oncoming: 0, spectators: [100] });
    play(world, 1, 3, 0, (distance) => {
      expect(world.npcs[0]!.gait).toBe(Math.abs(100 - distance) < CHEER_RANGE ? 'cheer' : 'idle');
    });
    play(world, 30, 3, 0, (distance) => {
      expect(world.npcs[0]!.gait).toBe(Math.abs(lapDelta(distance, 100, 600)) < CHEER_RANGE ? 'cheer' : 'idle');
    });
  });

  it('finishes everyone, in order of time, and reports passes', () => {
    const world = make();
    const events = play(world, 400, 3);
    const standings = world.standings();
    expect(standings).toHaveLength(RIVALS.length + 1);
    const times = standings.map((entry) => entry.finishS!);
    expect(times.every(Number.isFinite)).toBe(true);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(events.filter((e) => e.type === 'finish')).toHaveLength(RIVALS.length + 1);
    expect(events.some((e) => e.type === 'overtook' || e.type === 'overtaken')).toBe(true);
  });
});

const hilly: Course = {
  length: 600,
  gradeAt: (s) => (s < 150 ? 0 : s < 250 ? 0.16 : s < 350 ? -0.12 : s < 450 ? 0.05 : -0.02),
  narrowAt: (s) => s >= 180 && s < 300,
};

/** Runs the hilly race at a steady pace, handing every frame to `each`. */
function race(
  fps: number,
  speed: number,
  each?: (world: TrailWorld, events: TrailEvent[], timeS: number) => void,
  lane = 0,
) {
  const world = new TrailWorld({ course: hilly, goal: 600 });
  for (let frame = 1; frame <= 320 * fps; frame += 1) {
    const timeS = frame / fps;
    const events = world.update(1 / fps, { distance: speed * timeS, lane, speed });
    each?.(world, events, timeS);
  }
  return world;
}

describe('review findings', () => {
  it('gives the same result at 30 and 60 frames per second', () => {
    for (const speed of [2.8, 3.2]) {
      const slow = race(30, speed).standings();
      const fast = race(60, speed).standings();
      expect(slow.map((e) => e.id)).toEqual(fast.map((e) => e.id));
      expect(slow.every((entry) => entry.finishS !== undefined)).toBe(true);
      slow.forEach((entry, i) => expect(entry.finishS).toBeCloseTo(fast[i]!.finishS!, 4));
    }
  }, 30_000); // Four whole races.

  it('reports no pass once either runner has finished', () => {
    const finished = new Map<string, number>();
    const late: string[] = [];
    race(60, 2.8, (_world, events, timeS) => {
      for (const event of events) if (event.type === 'finish') finished.set(event.id, event.timeS);
      for (const event of events)
        if (event.type === 'overtook' || event.type === 'overtaken')
          if (Math.min(finished.get(event.id) ?? Infinity, finished.get('player') ?? Infinity) < timeS - 0.1)
            late.push(`${event.id}@${timeS.toFixed(1)}`);
    });
    expect(late).toEqual([]);
  });

  it('does not flicker between walking and running on a long climb', () => {
    let state = { speed: 1.4, stamina01: 0.599, gait: 'run' as 'run' | 'hike' | 'idle' | 'cheer' };
    let changes = 0;
    for (let i = 0; i < 600; i += 1) {
      const next = rivalStep(rival('Lia'), state, { grade: 0.16, progress01: 0.5, referenceSpeed: 3, pull: 1 }, 0.05);
      if (next.gait !== state.gait) changes += 1;
      state = next;
    }
    // Half a minute: each walk or run now lasts several seconds.
    expect(changes).toBeLessThanOrEqual(6);
  });

  it('lets rivals pass on single track only with room between them', () => {
    const slow = { ...rival('Lia'), name: 'slow', pace: 0.5 };
    const fast = { ...rival('Lia'), name: 'fast', pace: 1.2 };
    const world = make({
      course: { ...flat, narrowAt: () => true },
      // The first and third start in the same lane.
      rivals: [slow, { ...slow, name: 'other', pace: 0.2 }, fast],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    let passes = 0;
    let wasAhead = true;
    play(world, 30, 0, 0, () => {
      const [a, , b] = world.npcs;
      const ahead = a!.distance > b!.distance;
      if (ahead !== wasAhead) {
        passes += 1;
        expect(Math.abs(a!.lane - b!.lane)).toBeGreaterThanOrEqual(0.95);
      }
      wasAhead = ahead;
    });
    expect(passes).toBe(1);
  });

  it.each([-0.5, 0, 0.5])('keeps room across the trail in every pass on the narrow part of the course (player at lane %f)', (lane) => {
    const before = new Map<string, number>();
    const tight: string[] = [];
    let passes = 0;
    race(30, 2.8, (world, _events, timeS) => {
      const rivals = world.npcs.filter((n) => n.role === 'rival' && n.finishS === undefined);
      for (const a of rivals)
        for (const b of rivals) {
          if (a.id >= b.id) continue;
          const key = `${a.id}/${b.id}`;
          const gap = a.distance - b.distance;
          if ((before.get(key) ?? gap) * gap < 0 && hilly.narrowAt(a.s)) {
            passes += 1;
            if (Math.abs(a.lane - b.lane) < 0.95) tight.push(`${key}@${timeS.toFixed(1)}`);
          }
          before.set(key, gap);
        }
    }, lane);
    expect(passes).toBeGreaterThan(0);
    expect(tight).toEqual([]);
  });

  it.each([-0.5, 0, 0.5])('keeps runners going opposite ways apart (player at lane %f)', (lane) => {
    const hits: string[] = [];
    let meetings = 0;
    const appeared = new Map<string, { generation: number; timeS: number }>();
    race(30, 2.8, (world, _events, timeS) => {
      const npcs = world.npcs;
      for (const n of npcs)
        if (appeared.get(n.id)?.generation !== n.generation) appeared.set(n.id, { generation: n.generation, timeS });
      const settled = (id: string) => timeS - appeared.get(id)!.timeS > 3;
      for (const coming of npcs.filter((n) => n.role === 'oncoming'))
        for (const other of npcs.filter((n) => n.role === 'jogger' || n.role === 'rival'))
          if (settled(coming.id) && settled(other.id) && Math.abs(lapDelta(coming.distance, other.distance, 600)) < 0.5) {
            meetings += 1;
            if (Math.abs(coming.lane - other.lane) < 0.8) hits.push(`${coming.id}/${other.id}@${timeS.toFixed(1)}`);
          }
    }, lane);
    expect(meetings).toBeGreaterThan(20);
    expect(hits).toEqual([]);
  });

  it('reports the speed a queued runner really moves at', () => {
    const slow = { ...rival('Lia'), name: 'slow', pace: 0.1 };
    const fast = { ...rival('Lia'), name: 'fast', pace: 1.2 };
    const world = make({
      course: { ...flat, narrowAt: () => true },
      rivals: [slow, fast],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    let held = 0;
    // One frame per step: each frame draws exactly the movement the speed before it announced.
    let before = world.npcs[1]!;
    for (let i = 0; i < 120; i += 1) {
      world.update(0.05, { distance: 0, lane: 0, speed: 0 });
      const npc = world.npcs[1]!;
      expect((npc.distance - before.distance) / 0.05).toBeCloseTo(before.speed, 6);
      if (before.speed < 0.35) held += 1;
      before = npc;
    }
    expect(held).toBeGreaterThan(5);
  });
});

describe('second review findings', () => {
  const narrow = { ...flat, narrowAt: () => true };
  const alone = (rivals: typeof RIVALS) =>
    make({ course: narrow, rivals, joggers: 0, oncoming: 0, spectators: [], catchUp: 0 });

  it('moves NPCs on every frame, not only on every simulation step', () => {
    const world = make();
    play(world, 5, 3);
    let distance = 15;
    let still = 0;
    let before = world.npcs[0]!.distance;
    for (let i = 0; i < 120; i += 1) {
      distance += 3 / 60;
      world.update(1 / 60, { distance, lane: 0, speed: 3 });
      const now = world.npcs[0]!.distance;
      if (now - before < 0.01) still += 1;
      before = now;
    }
    expect(still).toBe(0);
  });

  it('lets a queue sort itself out when the middle runner both catches and is caught', () => {
    const paced = (name: string, pace: number) => ({ ...rival('Lia'), name, pace, endurance: 100 });
    // The grid puts the slowest in front and the fastest at the back, two of them in one lane.
    const world = alone([paced('slow', 0.5), paced('middle', 0.8), paced('fast', 1.1)]);
    play(world, 60, 0);
    const [slow, middle, fast] = world.npcs.map((n) => n.distance);
    expect(fast!).toBeGreaterThan(middle!);
    expect(middle!).toBeGreaterThan(slow!);
  });

  it('never puts one runner in two passes at once', () => {
    const doubled = new Set<string>();
    race(30, 2.8, (world, _events, timeS) => {
      const pairs = (world as unknown as { runners: { id: string; yieldingTo?: { id: string } }[] }).runners
        .filter((r) => r.yieldingTo)
        .flatMap((r) => [r.id, r.yieldingTo!.id]);
      pairs.forEach((id, i) => {
        if (pairs.indexOf(id) !== i) doubled.add(`${id}@${timeS.toFixed(1)}`);
      });
    });
    expect([...doubled]).toEqual([]);
  });

  it('times the player at the line from the frames that straddle it', () => {
    const world = make({ goal: 10, rivals: [], joggers: 0, oncoming: 0, spectators: [] });
    world.update(1, { distance: 9, lane: 0, speed: 9 });
    world.update(0.016, { distance: 9.001, lane: 0, speed: 0.1 });
    const events = world.update(0.016, { distance: 10.001, lane: 0, speed: 60 });
    const expected = 1.016 + 0.016 * 0.999;
    expect(events).toContainEqual({ type: 'finish', id: 'player', timeS: expect.closeTo(expected, 6) });
    expect(world.standings()[0]!.finishS).toBeCloseTo(expected, 6);
  });
});

describe('third review findings', () => {
  const paced = (name: string, pace: number, start = 1) => ({ ...rival('Lia'), name, pace, start, kick: 1, endurance: 100 });

  it('lets a rival that runs freely again make room, though it was held before', () => {
    // The leader starts slowly, then settles just above the middle runner, which stays right behind.
    const world = make({
      course: { ...flat, narrowAt: () => true },
      goal: 600,
      rivals: [paced('leader', 0.9, 0.7), paced('other', 0.3), paced('middle', 0.901), paced('fast', 1.2)],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    play(world, 120, 0);
    const at = (name: string) => world.npcs.find((n) => n.name === name)!.distance;
    expect(at('fast')).toBeGreaterThan(at('middle'));
  });

  it('serves a waiting follower as soon as the runner ahead is not being held', () => {
    type Inner = { id: string; held: boolean; blockedS: number; distance: number; yieldingTo?: Inner; profile?: unknown; finishS?: number };
    const unserved = new Set<string>();
    const waiting = new Map<string, number>();
    race(20, 2.8, (world, _events, timeS) => {
      const rivals = (world as unknown as { runners: Inner[] }).runners.filter((r) => r.profile && r.finishS === undefined);
      const busy = (r: Inner) => r.yieldingTo !== undefined || rivals.some((o) => o.yieldingTo === r);
      for (const follower of rivals) {
        if (!follower.held || follower.blockedS < 4.5 || busy(follower) || !hilly.narrowAt(follower.distance % 600)) continue;
        const ahead = rivals
          .filter((r) => r.distance > follower.distance && r.distance - follower.distance < 1.25)
          .sort((a, b) => a.distance - b.distance)[0];
        if (!ahead || ahead.held || busy(ahead)) continue;
        // The request is made on the next step; only a wait that lasts is a runner being ignored.
        const key = `${follower.id}>${ahead.id}`;
        const seen = waiting.get(key);
        if (seen === undefined || timeS - seen > 1) waiting.set(key, timeS);
        else if (timeS - seen > 0.2) unserved.add(`${key}@${timeS.toFixed(1)}`);
      }
    });
    expect([...unserved]).toEqual([]);
  });

  it('never leaves two rivals stuck side by side when the whole course is narrow', () => {
    const world = new TrailWorld({ course: { ...hilly, narrowAt: () => true }, goal: 600 });
    const since = new Map<string, number>();
    const stuck = new Set<string>();
    for (let frame = 1; frame <= 600 * 20; frame += 1) {
      const timeS = frame / 20;
      world.update(0.05, { distance: 2.8 * timeS, lane: 0, speed: 2.8 });
      const rivals = world.npcs.filter((n) => n.role === 'rival' && n.finishS === undefined);
      for (const a of rivals)
        for (const b of rivals) {
          if (a.id >= b.id) continue;
          const key = `${a.id}/${b.id}`;
          if (Math.abs(a.distance - b.distance) > 0.5 || timeS < 5) since.delete(key);
          else if (timeS - (since.get(key) ?? since.set(key, timeS).get(key)!) > 20) stuck.add(key);
        }
    }
    expect([...stuck]).toEqual([]);
    expect(world.standings().every((e) => e.finishS !== undefined || e.id === 'player')).toBe(true);
  }, 60_000);

  it('keeps oncoming runners clear of rivals even when the whole course is narrow', () => {
    const world = new TrailWorld({ course: { ...hilly, narrowAt: () => true }, goal: 600 });
    let closest = Infinity;
    for (let frame = 1; frame <= 200 * 20; frame += 1) {
      world.update(0.05, { distance: (2.8 * frame) / 20, lane: 0, speed: 2.8 });
      const npcs = world.npcs;
      for (const coming of npcs.filter((n) => n.role === 'oncoming'))
        for (const other of npcs.filter((n) => n.role === 'rival' || n.role === 'jogger'))
          if (Math.abs(lapDelta(coming.distance, other.distance, 600)) < 0.5)
            closest = Math.min(closest, Math.abs(coming.lane - other.lane));
    }
    expect(closest).toBeGreaterThanOrEqual(0.9);
  }, 60_000);
});

describe('fourth review findings', () => {
  it('queues oncoming runners that share a verge instead of running through each other', () => {
    const appeared = new Map<string, { generation: number; timeS: number }>();
    const overlaps = new Set<string>();
    let queued = 0;
    race(20, 2.8, (world, _events, timeS) => {
      const coming = world.npcs.filter((n) => n.role === 'oncoming');
      for (const n of coming)
        if (appeared.get(n.id)?.generation !== n.generation) appeared.set(n.id, { generation: n.generation, timeS });
      // A runner that has just been recycled may land on another; it has not run through it.
      const settled = (id: string) => timeS - appeared.get(id)!.timeS > 3;
      for (const a of coming)
        for (const b of coming) {
          if (a.id >= b.id || !settled(a.id) || !settled(b.id) || a.lane * b.lane < 0) continue;
          const gap = Math.abs(lapDelta(a.distance, b.distance, 600));
          if (gap < 0.5 && Math.abs(a.lane - b.lane) < 0.8) overlaps.add(`${a.id}/${b.id}@${timeS.toFixed(0)}`);
          if (gap < 1.4) queued += 1;
        }
    });
    expect(queued).toBeGreaterThan(0);
    expect([...overlaps]).toEqual([]);
  }, 60_000);

  it('gives a recycled runner the new pace it is published with', () => {
    const world = make({ rivals: [], joggers: 1, oncoming: 1, spectators: [] });
    const seen = new Set<string>();
    let distance = 0;
    for (let i = 0; i < 400; i += 1) {
      const before = world.npcs;
      distance += 1;
      world.update(0.05, { distance, lane: 0, speed: 20 });
      world.npcs.forEach((npc, index) => {
        if (npc.generation === before[index]!.generation) return;
        const announced = npc.speed;
        distance += 1;
        world.update(0.05, { distance, lane: 0, speed: 20 });
        expect(world.npcs[index]!.speed).toBeCloseTo(announced, 6);
        seen.add(npc.id);
      });
    }
    expect(seen.size).toBe(2);
  });

  it('gives a queued oncoming runner its own pace back once the way is clear', () => {
    const world = make({ rivals: [], joggers: 0, oncoming: 3, spectators: [] });
    type Inner = { distance: number; home: number; effort: number; speed: number; last: { distance: number } };
    // Runners 0 and 2 share a verge: put the faster one right behind the slower.
    const [slow, , fast] = (world as unknown as { runners: [Inner, Inner, Inner] }).runners;
    slow.distance = 100;
    fast.distance = 101.5;
    slow.effort = slow.speed = -1.8;
    fast.effort = fast.speed = -2.7;
    play(world, 3, 0);
    expect(fast.speed).toBeCloseTo(-1.8, 1);
    slow.distance = 60;
    play(world, 1, 0);
    expect(fast.speed).toBeCloseTo(-2.7, 6);
  });
});

describe('fifth review findings', () => {
  it('keeps standings stable at 60 fps when the player trails closely behind a rival', () => {
    const world = make({
      rivals: [{ ...rival('Lia'), pace: 1, start: 1, kick: 1 }],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    world.update(10, { distance: 0, lane: 0, speed: 3 });
    const baseRival = world.standings().find((entry) => entry.id === 'rival-0')!.distance;
    const places: number[] = [];
    for (let frame = 1; frame <= 60; frame += 1) {
      const dt = 1 / 60;
      world.update(dt, { distance: baseRival + 3 * frame * dt - 0.05, lane: 0, speed: 3 });
      places.push(world.standings().find((entry) => entry.id === 'player')!.place);
    }
    expect(places.every((place) => place === 2)).toBe(true);
  });

  it('queues lapped rivals on single track during multi-lap races', () => {
    const narrowLoop: Course = { length: 100, gradeAt: () => 0, narrowAt: () => true };
    const paced = (name: string, pace: number) => ({ ...rival('Lia'), name, pace, start: 1, kick: 1, endurance: 100 });
    const world = new TrailWorld({
      course: narrowLoop,
      goal: 500,
      referenceSpeed: 3,
      rivals: [paced('slow', 0.2), paced('other', 0.01), paced('fast', 1.5)],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    let tightLaps = 0;
    for (let i = 1; i <= 2500; i += 1) {
      const [s, , f] = world.npcs;
      // Keep the opposite side occupied once `fast` is ready to lap `slow`.
      world.update(0.05, { distance: f!.distance - s!.distance > 50 ? s!.s : 50, lane: 0.5, speed: 0.6 });
      const [s2, , f2] = world.npcs;
      if (f2!.finishS !== undefined || f2!.distance - s2!.distance <= 50) continue;
      if (Math.abs(lapDelta(s2!.distance, f2!.distance, 100)) < 0.5 && Math.abs(f2!.lane - s2!.lane) < 0.95) {
        tightLaps += 1;
      }
    }
    expect(tightLaps).toBe(0);
  });

  it('emits finish events in chronological order when a single update spans multiple finishes', () => {
    const world = make({
      goal: 20,
      rivals: [{ ...rival('Lia'), pace: 1, start: 1, kick: 1 }],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    world.update(6.9, { distance: 19.7, lane: 0, speed: 3 });
    const finishes = world
      .update(0.2, { distance: 20.1, lane: 0, speed: 2 })
      .filter((event): event is Extract<TrailEvent, { type: 'finish' }> => event.type === 'finish');
    expect(finishes).toHaveLength(2);
    expect(finishes[0]!.timeS).toBeLessThan(finishes[1]!.timeS);
    expect(finishes.map((event) => event.id)).toEqual(['rival-0', 'player']);
  });

  it('releases yieldingTo when the leader finishes the race', () => {
    const world = make({
      course: { ...flat, narrowAt: () => true },
      goal: 30,
      rivals: [
        { ...rival('Lia'), name: 'slow', pace: 0.4, start: 1, kick: 1, endurance: 100 },
        { ...rival('Lia'), name: 'other', pace: 0.05, start: 1, kick: 1, endurance: 100 },
        { ...rival('Lia'), name: 'fast', pace: 1.2, start: 1, kick: 1, endurance: 100 },
      ],
      joggers: 0,
      oncoming: 0,
      spectators: [],
      catchUp: 0,
    });
    type Inner = { finishS?: number; yieldingTo?: Inner };
    const runners = (world as unknown as { runners: Inner[] }).runners;
    for (let i = 0; i < 600; i += 1) {
      world.update(0.05, { distance: 0, lane: 0, speed: 0 });
      for (const runner of runners) {
        if (runner.finishS !== undefined) expect(runner.yieldingTo).toBeUndefined();
      }
    }
  });

  it('validates invalid options, ignores non-finite dt, and clamps dt to maxDt', () => {
    expect(() => new TrailWorld({ course: { ...flat, length: 0 }, goal: 100 })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: { ...flat, length: 20 }, goal: 100, joggers: 1 })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: flat, goal: 100, joggers: 1, respawnAhead: [150, 250] })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: { ...flat, length: 120 }, goal: 100, oncoming: 1, windowBehind: 30, respawnAhead: [50, 95] })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: flat, goal: 0 })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: flat, goal: 100, referenceSpeed: 0 })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: flat, goal: 100, catchUp: -0.1 })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: flat, goal: 100, joggers: -1 })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: flat, goal: 100, maxDt: 0 })).toThrow(RangeError);
    expect(() => new TrailWorld({ course: flat, goal: 100, rivals: [{ ...rival('Lia'), endurance: 0 }] })).toThrow(
      RangeError,
    );
    expect(() =>
      rivalStep(
        { ...rival('Lia'), endurance: 0 },
        { speed: 3, stamina01: 1, gait: 'run' },
        { grade: 0, progress01: 0.5, referenceSpeed: 3, pull: 1 },
        0.05,
      ),
    ).toThrow(RangeError);

    const capped = make({ joggers: 0, oncoming: 0, spectators: [], catchUp: 0, maxDt: 0.2 });
    const exact = make({ joggers: 0, oncoming: 0, spectators: [], catchUp: 0 });
    expect(capped.update(Number.POSITIVE_INFINITY, { distance: 0, lane: 0, speed: 0 })).toEqual([]);
    capped.update(10, { distance: 0, lane: 0, speed: 0 });
    exact.update(0.2, { distance: 0, lane: 0, speed: 0 });
    expect(capped.npcs[0]!.distance).toBeCloseTo(exact.npcs[0]!.distance, 6);
  });
});
