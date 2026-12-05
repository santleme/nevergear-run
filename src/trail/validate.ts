import { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three';
import { OUTER_HALF, ROAD_HALF, ZONES, type TrailMap } from './map.ts';
import { lapDelta } from './math.ts';
import { buildTunnel } from './tunnel.ts';

export interface RuntimeStats {
  drawCalls: number;
  fps: number;
  renderer: string;
}

export interface Check {
  id: string;
  label: string;
  status: 'PASS' | 'FAIL' | 'NÃO MEDIDO';
  detail: string;
}

const check = (id: string, label: string, pass: boolean, detail: string): Check => ({
  id,
  label,
  status: pass ? 'PASS' : 'FAIL',
  detail,
});

export function validateTrail(map: TrailMap, runtime?: RuntimeStats): Check[] {
  const { lut, length, terrain } = map;
  const checks: Check[] = [];
  checks.push(check('a', 'Comprimento entre 1100 e 1500 m', length >= 1100 && length <= 1500, `L = ${length.toFixed(2)} m`));

  let grade = 0;
  let radius = Infinity;
  lut.forEach((sample, i) => {
    const next = lut[(i + 1) % lut.length]!;
    const run = Math.hypot(next.pos.x - sample.pos.x, next.pos.z - sample.pos.z);
    grade = Math.max(grade, Math.abs(next.pos.y - sample.pos.y) / run);
    // Radius of the circle through three points 4 m apart on the ground plane.
    const [a, b, c] = [lut.at(i - 4)!.pos, sample.pos, lut[(i + 4) % lut.length]!.pos];
    const area2 = Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x));
    if (area2 > 1e-9) {
      const side = (p: Vector3, q: Vector3) => Math.hypot(p.x - q.x, p.z - q.z);
      radius = Math.min(radius, (side(a, b) * side(b, c) * side(c, a)) / (2 * area2));
    }
  });
  checks.push(
    check('b', 'Inclinação <= 10% e raio >= 18 m', grade <= 0.1 && radius >= 18, `inclinação máx. ${(grade * 100).toFixed(2)}%, raio mín. ${radius.toFixed(1)} m`),
  );

  let closest = Infinity;
  for (let i = 0; i < lut.length; i += 1)
    for (let k = i + 1; k < lut.length; k += 1)
      if (Math.abs(lapDelta(lut[i]!.s, lut[k]!.s, length)) > 40)
        closest = Math.min(closest, lut[i]!.pos.distanceTo(lut[k]!.pos));
  checks.push(check('c', 'Sem auto-interseção (>= 14 m)', closest >= 14, `menor distância ${closest.toFixed(1)} m`));

  // Every vertex over the road, plus the drawn surface across each cross-section.
  let worst = -Infinity;
  for (let r = 0; r < terrain.rows; r += 1) {
    for (let c = 0; c < terrain.cols; c += 1) {
      const x = terrain.minX + c * terrain.cell;
      const z = terrain.minZ + r * terrain.cell;
      let nearest = Infinity;
      let road = 0;
      map.near(x, z, OUTER_HALF, (sample, d) => {
        if (d < nearest) [nearest, road] = [d, sample.pos.y];
      });
      if (nearest <= OUTER_HALF) worst = Math.max(worst, terrain.heights[r * terrain.cols + c]! - road);
    }
  }
  for (const sample of lut) {
    for (let lane = -OUTER_HALF; lane <= OUTER_HALF + 1e-6; lane += OUTER_HALF / 6) {
      const x = sample.pos.x + sample.right.x * lane;
      const z = sample.pos.z + sample.right.z * lane;
      worst = Math.max(worst, terrain.heightAt(x, z) - sample.pos.y);
    }
  }
  let underBridge = -Infinity;
  for (const sample of lut)
    if (sample.s >= 200 && sample.s <= 360) underBridge = Math.max(underBridge, terrain.heightAt(sample.pos.x, sample.pos.z));
  checks.push(check('d', 'Terreno abaixo de roadY - 0,05 m', worst <= -0.05, `pior ponto: roadY ${worst.toFixed(3)} m`));
  checks.push(check('d2', 'Mar sob a ponte (terreno <= -4 m, s 200–360)', underBridge <= -4, `máx. ${underBridge.toFixed(2)} m`));

  let treeGap = Infinity;
  let floating = 0;
  for (const tree of map.trees) {
    map.near(tree.x, tree.z, 20, (_, d) => (treeGap = Math.min(treeGap, d)));
    floating = Math.max(floating, tree.y - terrain.heightAt(tree.x, tree.z));
  }
  checks.push(
    check('e', 'Árvores fora de 5,5 m e sem flutuar > 0,3 m', treeGap >= 5.5 && floating <= 0.3 && map.trees.length >= 250, `${map.trees.length} árvores, mais próxima ${treeGap.toFixed(2)} m, flutuação máx. ${floating.toFixed(3)} m`),
  );

  // Only the lining counts: a wall inside the road must not pass because the rock is high above it.
  const tunnel = buildTunnel(map);
  const liningMaterial = new MeshBasicMaterial({ side: DoubleSide });
  const lining = new Mesh(tunnel.inner, liningMaterial);
  const ray = new Raycaster();
  const up = new Vector3(0, 1, 0);
  const origin = new Vector3();
  const zone = ZONES.find((z) => z.id === 'tunnel')!;
  let clearance = Infinity;
  try {
    for (let s = zone.from + 0.5; s < zone.to - 0.5; s += 1) {
      for (const lane of [-ROAD_HALF, -1.5, 0, 1.5, ROAD_HALF]) {
        ray.set(map.place(s, lane, origin).add(new Vector3(0, 0.01, 0)), up);
        const hit = ray.intersectObject(lining, false)[0];
        clearance = Math.min(clearance, hit ? hit.distance + 0.01 : 0);
      }
    }
  } finally {
    tunnel.inner.dispose();
    tunnel.rock.dispose();
    liningMaterial.dispose();
  }
  checks.push(check('f', 'Folga do túnel >= 4,8 m', clearance >= 4.8, `folga mín. ${clearance.toFixed(2)} m (0 = sem teto)`));

  checks.push(
    runtime
      ? check('g', 'Draw calls <= 80 e FPS >= 24', runtime.drawCalls <= 80 && runtime.fps >= 24, `${runtime.drawCalls} calls (máx.), ${runtime.fps.toFixed(1)} FPS (mín.), ${runtime.renderer}`)
      : { id: 'g', label: 'Draw calls <= 80 e FPS >= 24', status: 'NÃO MEDIDO', detail: 'só no navegador: /game.html?validate=1' },
  );
  return checks;
}

export const formatReport = (checks: readonly Check[]) =>
  checks.map((c) => `${c.status.padEnd(10)} ${c.id}) ${c.label} — ${c.detail}`).join('\n');
