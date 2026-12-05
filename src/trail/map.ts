// The island map as plain data, in metres. No drawing and no DOM, so it can be validated in Node.
import { CatmullRomCurve3, Vector3 } from 'three';
import { clamp, seeded, TRAIL_LENGTH, wrap } from './math.ts';
import type { Course } from './types.ts';

export { TRAIL_LENGTH };
/** Distance along the lap of the start and finish line, where the arch stands. */
export const FINISH_S = 0;
export const ROAD_HALF = 3;
export const CURB_WIDTH = 0.35;
export const OUTER_HALF = ROAD_HALF + CURB_WIDTH;
export const SKIRT_DEPTH = 2.5;
export const TREE_EXCLUSION = 5.8;
export const TREE_MIN_GROUND = 1.2;
/** Tree height at scale 1; instances vary from 0.7 to 1.4 of it. */
export const TREE_HEIGHT = 5;

export const ZONES = [
  { id: 'plaza', name: 'Largada · Praça', from: 0, to: 180 },
  { id: 'bridge', name: 'Ponte Vermelha', from: 180, to: 380 },
  { id: 'forest', name: 'Mata Fechada', from: 380, to: 680 },
  { id: 'tunnel', name: 'Túnel', from: 680, to: 820 },
  { id: 'lookout', name: 'Mirante das Turbinas', from: 820, to: 1100 },
  { id: 'coast', name: 'Descida Costeira', from: 1100, to: TRAIL_LENGTH },
] as const;
export type ZoneId = (typeof ZONES)[number]['id'];

export const zoneAt = (s: number) => {
  const at = wrap(s, TRAIL_LENGTH);
  return ZONES.find((zone) => at < zone.to) ?? ZONES[ZONES.length - 1]!;
};

export interface TrailSample {
  s: number;
  pos: Vector3;
  tangent: Vector3;
  right: Vector3;
  up: Vector3;
  zone: ZoneId;
}

/** Road height at some distances along the lap; straight in between, then rounded off. */
const HEIGHTS: ReadonlyArray<readonly [number, number]> = [
  [0, 3], [140, 3], [230, 8], [350, 8], [430, 7], [520, 12], [640, 13], [700, 14],
  [820, 15], [960, 25], [1090, 21], [1230, 9], [1300, 3],
];
const ROUNDING_M = 30;

function rawHeight(s: number): number {
  const at = wrap(s, TRAIL_LENGTH);
  const i = Math.max(1, HEIGHTS.findIndex(([d]) => d >= at));
  const [a, ya] = HEIGHTS[i - 1]!;
  const [b, yb] = HEIGHTS[i]!;
  return ya + ((yb - ya) * (at - a)) / (b - a);
}

function profileHeight(s: number): number {
  let sum = 0;
  for (let k = -10; k <= 10; k += 1) sum += rawHeight(s + (k / 20) * ROUNDING_M);
  return sum / 21;
}

function makeCurve(): CatmullRomCurve3 {
  const plan = (theta: number) => {
    const r = 200 * (1 + 0.11 * Math.sin(3 * theta + 0.6) + 0.055 * Math.cos(5 * theta));
    return new Vector3(Math.cos(theta) * r, 0, Math.sin(theta) * r);
  };
  const shape = new CatmullRomCurve3(Array.from({ length: 72 }, (_, i) => plan((i / 72) * Math.PI * 2)), true, 'centripetal');
  shape.arcLengthDivisions = 4000;
  const points = Array.from({ length: 72 }, (_, i) => shape.getPointAt(i / 72));
  const curve = new CatmullRomCurve3(points, true, 'centripetal');
  curve.arcLengthDivisions = 4000;
  // Heights add length, so the plan is rescaled until the 3D lap measures exactly TRAIL_LENGTH.
  for (let pass = 0; pass < 4; pass += 1) {
    const scale = TRAIL_LENGTH / curve.getLength();
    points.forEach((p, i) => p.set(p.x * scale, profileHeight((i / 72) * TRAIL_LENGTH), p.z * scale));
    curve.updateArcLengths();
  }
  return curve;
}

const WORLD_UP = new Vector3(0, 1, 0);

function makeLut(curve: CatmullRomCurve3, length: number): TrailSample[] {
  const count = Math.ceil(length);
  return Array.from({ length: count }, (_, i) => {
    const t = i / count;
    const s = t * length;
    const tangent = curve.getTangentAt(t).normalize();
    // World up rather than Frenet frames: the road never rolls.
    const right = new Vector3().crossVectors(tangent, WORLD_UP).normalize();
    const up = new Vector3().crossVectors(right, tangent).normalize();
    return { s, pos: curve.getPointAt(t), tangent, right, up, zone: zoneAt(s).id };
  });
}

const smooth = (a: number, b: number, v: number) => {
  const x = clamp((v - a) / (b - a), 0, 1);
  return x * x * (3 - 2 * x);
};
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/** Terrain vertices this close to the road are held under it; covers the road plus one grid cell. */
const CORRIDOR = 8;
const SHOULDER_END = 28;
const COAST_START = 40;
const COAST_END = 85;
const SEA_FLOOR = -7;
const UNDER_ROAD = 0.15;
const CHANNEL_FROM = 195;
const CHANNEL_TO = 365;
export const CELL = 3;

export interface Terrain {
  minX: number;
  minZ: number;
  cols: number;
  rows: number;
  cell: number;
  heights: Float32Array;
  /** Height of the drawn triangles at a point, not of the formula behind them. */
  heightAt(x: number, z: number): number;
}

export interface Tree {
  x: number;
  y: number;
  z: number;
  scale: number;
  yaw: number;
  tint: number;
}

export class TrailMap {
  readonly curve = makeCurve();
  readonly length = this.curve.getLength();
  readonly lut = makeLut(this.curve, this.length);
  readonly spacing = this.length / this.lut.length;
  private readonly buckets = new Map<string, TrailSample[]>();
  readonly terrain: Terrain;
  readonly trees: Tree[];

  constructor() {
    for (const sample of this.lut) {
      const key = `${Math.floor(sample.pos.x / 32)},${Math.floor(sample.pos.z / 32)}`;
      const bucket = this.buckets.get(key);
      if (bucket) bucket.push(sample);
      else this.buckets.set(key, [sample]);
    }
    this.terrain = this.makeTerrain();
    this.trees = this.plantForest();
  }

  /** Position and frame at `s` metres, interpolated between LUT entries. */
  frameAt(s: number, out = { pos: new Vector3(), tangent: new Vector3(), right: new Vector3() }) {
    const exact = wrap(s, this.length) / this.spacing;
    const i = Math.floor(exact) % this.lut.length;
    const a = this.lut[i]!;
    const b = this.lut[(i + 1) % this.lut.length]!;
    const t = exact - Math.floor(exact);
    out.pos.lerpVectors(a.pos, b.pos, t);
    out.tangent.lerpVectors(a.tangent, b.tangent, t).normalize();
    out.right.lerpVectors(a.right, b.right, t).normalize();
    return out;
  }

  place(s: number, lane: number, target = new Vector3()): Vector3 {
    const frame = this.frameAt(s);
    return target.copy(frame.pos).addScaledVector(frame.right, lane);
  }

  /** LUT entries within `radius` of a point, measured on the ground plane. */
  near(x: number, z: number, radius: number, visit: (sample: TrailSample, distance: number) => void): void {
    for (let i = Math.floor((x - radius) / 32); i <= Math.floor((x + radius) / 32); i += 1) {
      for (let k = Math.floor((z - radius) / 32); k <= Math.floor((z + radius) / 32); k += 1) {
        for (const sample of this.buckets.get(`${i},${k}`) ?? []) {
          const distance = Math.hypot(sample.pos.x - x, sample.pos.z - z);
          if (distance <= radius) visit(sample, distance);
        }
      }
    }
  }

  course(): Course {
    return {
      length: this.length,
      gradeAt: (s) => {
        const a = this.frameAt(s).tangent;
        return a.y / Math.hypot(a.x, a.z);
      },
      narrowAt: () => false,
      hiddenFrom: (from, to) => this.frameAt(from).tangent.angleTo(this.frameAt(to).tangent) > 0.6,
    };
  }

  private inside(x: number, z: number): boolean {
    let inside = false;
    for (let i = 0, j = this.lut.length - 4; i < this.lut.length; j = i, i += 4) {
      const a = this.lut[i]!.pos;
      const b = this.lut[j]!.pos;
      if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
    }
    return inside;
  }

  private shape(x: number, z: number): number {
    let nearest: TrailSample | undefined;
    let distance = Infinity;
    let ceiling = Infinity;
    let channel = Infinity;
    this.near(x, z, COAST_END, (sample, d) => {
      if (d < distance) [nearest, distance] = [sample, d];
      if (d <= CORRIDOR) ceiling = Math.min(ceiling, sample.pos.y - UNDER_ROAD);
      if (sample.s >= CHANNEL_FROM && sample.s <= CHANNEL_TO) channel = Math.min(channel, d);
    });
    const inside = this.inside(x, z);
    const hills = Math.sin(x * 0.031 + 1.7) * Math.cos(z * 0.027) + 0.5 * Math.sin((x + z) * 0.071);
    const natural = inside ? 9 + hills * 6 : 3.5 + hills * 2.2;
    let y = natural;
    if (nearest) {
      const road = nearest.pos.y - UNDER_ROAD;
      y = mix(road, natural, smooth(CORRIDOR, SHOULDER_END, distance));
      if (!inside) y = mix(y, SEA_FLOOR, smooth(COAST_START, COAST_END, distance));
    } else if (!inside) y = SEA_FLOOR;
    // The strait under the red bridge cuts right across the island's rim.
    y = mix(Math.min(y, -5), y, smooth(12, 30, channel));
    return Math.min(y, ceiling);
  }

  private makeTerrain(): Terrain {
    const reach = Math.max(...this.lut.map((p) => Math.max(Math.abs(p.pos.x), Math.abs(p.pos.z)))) + COAST_END + 6;
    const cols = Math.ceil((reach * 2) / CELL) + 1;
    const rows = cols;
    const heights = new Float32Array(cols * rows);
    for (let r = 0; r < rows; r += 1)
      for (let c = 0; c < cols; c += 1) heights[r * cols + c] = this.shape(-reach + c * CELL, -reach + r * CELL);
    const heightAt = (x: number, z: number) => {
      const fx = clamp((x + reach) / CELL, 0, cols - 1.000001);
      const fz = clamp((z + reach) / CELL, 0, rows - 1.000001);
      const c = Math.floor(fx);
      const r = Math.floor(fz);
      const u = fx - c;
      const v = fz - r;
      const h = (dc: number, dr: number) => heights[(r + dr) * cols + c + dc]!;
      // Same diagonal as the mesh built in scenery.ts.
      return u + v <= 1
        ? h(0, 0) + (h(1, 0) - h(0, 0)) * u + (h(0, 1) - h(0, 0)) * v
        : h(1, 1) + (h(0, 1) - h(1, 1)) * (1 - u) + (h(1, 0) - h(1, 1)) * (1 - v);
    };
    return { minX: -reach, minZ: -reach, cols, rows, cell: CELL, heights, heightAt };
  }

  private plantForest(): Tree[] {
    const random = seeded(2024);
    const trees: Tree[] = [];
    const taken = new Set<string>();
    /** Trees per zone, and how far from the road centre they may stand. */
    const density: Record<ZoneId, readonly [number, number]> = {
      plaza: [30, 30], bridge: [12, 40], forest: [430, 26], tunnel: [50, 38], lookout: [60, 45], coast: [70, 38],
    };
    for (const zone of ZONES) {
      const [wanted, spread] = density[zone.id];
      for (let planted = 0, tries = 0; planted < wanted && tries < wanted * 20; tries += 1) {
        const s = zone.from + random() * (zone.to - zone.from);
        const side = random() < 0.5 ? -1 : 1;
        const near = zone.id === 'tunnel' ? 17 : TREE_EXCLUSION + 0.4;
        const p = this.place(s, side * (near + random() * (spread - near)));
        const y = this.terrain.heightAt(p.x, p.z);
        const key = `${Math.round(p.x / 2.6)},${Math.round(p.z / 2.6)}`;
        if (y < TREE_MIN_GROUND || taken.has(key)) continue;
        // Another stretch of road, or the tunnel's rock, may be closer than the one sampled.
        let blocked = false;
        this.near(p.x, p.z, 16, (sample, d) => {
          if (d < TREE_EXCLUSION || (sample.zone === 'tunnel' && d < 16)) blocked = true;
        });
        if (blocked) continue;
        taken.add(key);
        trees.push({ x: p.x, y, z: p.z, scale: 0.7 + random() * 0.7, yaw: random() * Math.PI * 2, tint: random() });
        planted += 1;
      }
    }
    return trees;
  }
}
