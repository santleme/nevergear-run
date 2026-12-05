// The tunnel's rock as geometry only, so its clearance can be measured without a browser.
import { BufferGeometry, Float32BufferAttribute } from 'three';
import { ZONES, type TrailMap } from './map.ts';

const WALL_X = 4.2;
const WALL_Y = 3.6;
const ARCH_RISE = 2.8;
const FOOT = -2.5;
const ARC_STEPS = 12;

type Profile = Array<readonly [number, number]>;

/** Both profiles run from the left foot over the top to the right foot, with matching point counts. */
function arch(wallX: number, wallY: number, rise: number): Profile {
  const points: Profile = [[-wallX, FOOT]];
  for (let i = 0; i <= ARC_STEPS; i += 1) {
    const a = Math.PI * (1 - i / ARC_STEPS);
    points.push([Math.cos(a) * wallX, wallY + Math.sin(a) * rise]);
  }
  points.push([wallX, FOOT]);
  return points;
}

export const INNER = arch(WALL_X, WALL_Y, ARCH_RISE);
const OUTER = arch(14, 4, 8.5);

export function buildTunnel(map: TrailMap): { inner: BufferGeometry; rock: BufferGeometry } {
  const zone = ZONES.find((z) => z.id === 'tunnel')!;
  const rings = Math.ceil(zone.to - zone.from);
  const frames = Array.from({ length: rings + 1 }, (_, i) => map.frameAt(zone.from + ((zone.to - zone.from) * i) / rings));
  const point = (ring: number, [x, y]: readonly [number, number]) => {
    const { pos, right } = frames[ring]!;
    return [pos.x + right.x * x, pos.y + y, pos.z + right.z * x] as const;
  };
  const quad = (out: number[], a: readonly number[], b: readonly number[], c: readonly number[], d: readonly number[]) =>
    out.push(...a, ...b, ...c, ...a, ...c, ...d);
  const sweep = (profile: Profile, out: number[]) => {
    for (let r = 0; r < rings; r += 1)
      for (let i = 0; i + 1 < profile.length; i += 1)
        quad(out, point(r, profile[i]!), point(r, profile[i + 1]!), point(r + 1, profile[i + 1]!), point(r + 1, profile[i]!));
  };
  const inner: number[] = [];
  const rock: number[] = [];
  sweep(INNER, inner);
  sweep(OUTER, rock);
  // Portal faces close the gap between the lining and the hill.
  for (const r of [0, rings])
    for (let i = 0; i + 1 < INNER.length; i += 1)
      quad(rock, point(r, INNER[i]!), point(r, OUTER[i]!), point(r, OUTER[i + 1]!), point(r, INNER[i + 1]!));
  const geometry = (values: number[]) => {
    const result = new BufferGeometry();
    result.setAttribute('position', new Float32BufferAttribute(values, 3));
    result.computeVertexNormals();
    return result;
  };
  return { inner: geometry(inner), rock: geometry(rock) };
}
