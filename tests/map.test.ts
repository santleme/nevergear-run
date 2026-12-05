import { describe, expect, it } from 'vitest';
import { TrailMap, ZONES, zoneAt } from '../src/trail/map.ts';
import { formatReport, validateTrail } from '../src/trail/validate.ts';
import { TrailWorld } from '../src/trail/world.ts';

const map = new TrailMap();

describe('island map', () => {
  it('passes every check that does not need a browser', () => {
    const checks = validateTrail(map);
    expect(checks.filter((c) => c.status === 'FAIL'), formatReport(checks)).toEqual([]);
  });

  it('visits the six zones in order, with a sample about every metre', () => {
    expect([...new Set(map.lut.map((p) => p.zone))]).toEqual(ZONES.map((z) => z.id));
    expect(zoneAt(map.length + 200).id).toBe('bridge');
    expect(map.spacing).toBeLessThanOrEqual(1);
  });

  it('keeps the road level from side to side', () => {
    for (const sample of map.lut) expect(sample.right.y).toBeCloseTo(0, 9);
  });

  it('plants the same forest every time, on dry ground', () => {
    expect(new TrailMap().trees).toEqual(map.trees);
    expect(Math.min(...map.trees.map((t) => t.y))).toBeGreaterThanOrEqual(1.2);
  });

  it('brings a runner left 25 m behind back about 150 m ahead', () => {
    const world = new TrailWorld({
      course: map.course(), goal: map.length, rivals: [], joggers: 0, oncoming: 4, spectators: [],
      windowBehind: 25, respawnAhead: [140, 165],
    });
    let distance = 0;
    const seen = new Map<string, number>();
    for (let i = 0; i < 1200; i += 1) {
      distance += 0.3;
      world.update(0.1, { distance, lane: 0, speed: 3 });
      for (const npc of world.npcs) {
        if (seen.has(npc.id) && seen.get(npc.id) !== npc.generation) {
          expect(npc.distance - distance).toBeGreaterThan(135);
          expect(npc.distance - distance).toBeLessThan(170);
        }
        seen.set(npc.id, npc.generation);
      }
    }
    expect(Math.max(...world.npcs.map((n) => n.generation))).toBeGreaterThan(0);
  });
});
