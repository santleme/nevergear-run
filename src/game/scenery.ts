// Draws the island from the map: procedural geometry, merged or instanced to keep draw calls low.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CURB_WIDTH, FINISH_S, OUTER_HALF, ROAD_HALF, SKIRT_DEPTH, TREE_HEIGHT, ZONES, zoneAt, type TrailMap } from '../trail/map.ts';
import { seeded } from '../trail/math.ts';
import { buildTunnel, INNER } from '../trail/tunnel.ts';

export interface Scenery {
  group: THREE.Group;
  update(dt: number): void;
}

const lambert = (options: THREE.MeshLambertMaterialParameters = {}) => new THREE.MeshLambertMaterial(options);

function paint(geometry: THREE.BufferGeometry, color: THREE.ColorRepresentation): THREE.BufferGeometry {
  const c = new THREE.Color(color);
  const count = geometry.getAttribute('position').count;
  const values = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) c.toArray(values, i * 3);
  geometry.setAttribute('color', new THREE.BufferAttribute(values, 3));
  return geometry;
}

function merged(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const result = mergeGeometries(parts);
  parts.forEach((part) => part.dispose());
  return result;
}

/** A square-section bar from one point to another. */
function beam(a: THREE.Vector3, b: THREE.Vector3, size: number, color: THREE.ColorRepresentation): THREE.BufferGeometry {
  const direction = b.clone().sub(a);
  const geometry = new THREE.BoxGeometry(size, size, direction.length());
  geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), direction.normalize()));
  const middle = a.clone().add(b).multiplyScalar(0.5);
  return paint(geometry.translate(middle.x, middle.y, middle.z), color);
}

function canvasTexture(width: number, height: number, draw: (g: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  draw(canvas.getContext('2d')!);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

/** Sweeps a cross-section of (lane, height) points along the lap, with UVs in metres. */
function ribbon(map: TrailMap, strips: Array<{ profile: Array<[number, number]>; color: (s: number) => string }>) {
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const color = new THREE.Color();
  const rings = map.lut.length;
  const frames = Array.from({ length: rings + 1 }, (_, i) => map.frameAt((i % rings) * map.spacing));
  for (const strip of strips) {
    for (let r = 0; r < rings; r += 1) {
      color.set(strip.color(r * map.spacing));
      for (let i = 0; i + 1 < strip.profile.length; i += 1) {
        const corners = [[r, i], [r, i + 1], [r + 1, i + 1], [r, i], [r + 1, i + 1], [r + 1, i]] as const;
        for (const [ring, k] of corners) {
          const [lane, height] = strip.profile[k]!;
          const { pos, right } = frames[ring]!;
          positions.push(pos.x + right.x * lane, pos.y + height, pos.z + right.z * lane);
          uvs.push(lane + ROAD_HALF, ring * map.spacing);
          colors.push(color.r, color.g, color.b);
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function buildRoad(map: TrailMap): THREE.Object3D[] {
  const texture = canvasTexture(256, 256, (g) => {
    g.fillStyle = '#b98d5b';
    g.fillRect(0, 0, 256, 256);
    const random = seeded(5);
    for (let i = 0; i < 900; i += 1) {
      g.fillStyle = random() < 0.5 ? '#ad8254' : '#c69b69';
      g.fillRect(random() * 253, random() * 253, 3, 3);
    }
    g.fillStyle = '#f1e4c2';
    g.fillRect(5, 0, 5, 256);
    g.fillRect(246, 0, 5, 256);
    g.fillRect(126, 40, 4, 110);
  });
  // One tile is 6 m by 6 m.
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / (ROAD_HALF * 2), 1 / (ROAD_HALF * 2));
  const surface = ribbon(map, [{ profile: [[-ROAD_HALF, 0], [ROAD_HALF, 0]], color: () => '#ffffff' }]);
  const edge = OUTER_HALF;
  const inner = edge - CURB_WIDTH;
  const stripes = (s: number) => (Math.floor(s / 2) % 2 ? '#f2eee2' : '#c9503e');
  const skirt = () => '#7a6a58';
  const sides = ribbon(map, [
    { profile: [[-edge, 0.08], [-inner, 0.08], [-inner, 0]], color: stripes },
    { profile: [[inner, 0], [inner, 0.08], [edge, 0.08]], color: stripes },
    { profile: [[-edge, -SKIRT_DEPTH], [-edge, 0.08]], color: skirt },
    { profile: [[edge, 0.08], [edge, -SKIRT_DEPTH]], color: skirt },
  ]);
  return [
    new THREE.Mesh(surface, lambert({ map: texture })),
    new THREE.Mesh(sides, lambert({ vertexColors: true, side: THREE.DoubleSide })),
  ];
}

function buildTerrain(map: TrailMap): THREE.Mesh {
  const { terrain } = map;
  const { cols, rows, cell, heights } = terrain;
  const positions = new Float32Array(cols * rows * 3);
  for (let r = 0; r < rows; r += 1)
    for (let c = 0; c < cols; c += 1)
      positions.set([terrain.minX + c * cell, heights[r * cols + c]!, terrain.minZ + r * cell], (r * cols + c) * 3);
  const indices: number[] = [];
  for (let r = 0; r + 1 < rows; r += 1)
    for (let c = 0; c + 1 < cols; c += 1) {
      const a = r * cols + c;
      indices.push(a, a + cols, a + 1, a + 1, a + cols, a + cols + 1);
    }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  const normals = geometry.getAttribute('normal');
  const colors = new Float32Array(cols * rows * 3);
  const random = seeded(11);
  const color = new THREE.Color();
  for (let i = 0; i < cols * rows; i += 1) {
    const y = heights[i]!;
    color.set(y < 1.2 ? '#e2cf98' : normals.getY(i) < 0.82 ? '#9a8f70' : y > 14 ? '#76a257' : '#86b862');
    color.offsetHSL(0, 0, (random() - 0.5) * 0.045).toArray(colors, i * 3);
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return new THREE.Mesh(geometry, lambert({ vertexColors: true }));
}

function buildTunnelMeshes(map: TrailMap): THREE.Object3D[] {
  const { inner, rock } = buildTunnel(map);
  const zone = ZONES.find((z) => z.id === 'tunnel')!;
  const spacing = 8;
  // Pools of light are baked into the lining: no real lamps to pay for.
  const position = inner.getAttribute('position');
  const colors = new Float32Array(position.count * 3);
  const perRing = (INNER.length - 1) * 6;
  const dark = new THREE.Color('#3d3a38');
  const lit = new THREE.Color('#c79c63');
  const color = new THREE.Color();
  for (let i = 0; i < position.count; i += 1) {
    const ring = Math.floor(i / perRing) + ([2, 4, 5].includes(i % 6) ? 1 : 0);
    const off = Math.abs((ring % spacing) - spacing / 2) / (spacing / 2);
    color.lerpColors(dark, lit, off ** 2).toArray(colors, i * 3);
  }
  inner.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const lamps: THREE.BufferGeometry[] = [];
  const point = new THREE.Vector3();
  for (let s = zone.from; s <= zone.to; s += spacing) {
    const heading = map.frameAt(s).tangent;
    for (const side of [-1, 1]) {
      map.place(s, side * 3.95, point);
      lamps.push(new THREE.BoxGeometry(0.16, 0.22, 1.3).rotateY(Math.atan2(heading.x, heading.z)).translate(point.x, point.y + 4.1, point.z));
    }
  }
  return [
    new THREE.Mesh(inner, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, fog: false })),
    new THREE.Mesh(rock, lambert({ color: '#7d8262', side: THREE.DoubleSide, flatShading: true })),
    new THREE.Mesh(merged(lamps), new THREE.MeshBasicMaterial({ color: '#fff0b8' })),
  ];
}

function bridgeParts(map: TrailMap): THREE.BufferGeometry[] {
  const red = '#c4402f';
  const zone = ZONES.find((z) => z.id === 'bridge')!;
  const parts: THREE.BufferGeometry[] = [];
  const at = (s: number, lane: number, height: number) => {
    const p = map.place(s, lane);
    p.y += height;
    return p;
  };
  const towers = [235, 325];
  /** Height of the main cable over the deck. */
  const cable = (s: number) => {
    if (s < towers[0]!) return 0.5 + 19.5 * ((s - zone.from) / (towers[0]! - zone.from)) ** 1.6;
    if (s > towers[1]!) return 0.5 + 19.5 * ((zone.to - s) / (zone.to - towers[1]!)) ** 1.6;
    return 3 + 17 * (((s - 280) / 45) ** 2);
  };
  for (const side of [-1, 1]) {
    for (let s = zone.from; s < zone.to; s += 4) {
      parts.push(beam(at(s, side * 3.55, 0), at(s, side * 3.55, 1.15), 0.12, red));
      parts.push(beam(at(s, side * 3.55, 1.15), at(s + 4, side * 3.55, 1.15), 0.14, red));
      parts.push(beam(at(s, side * 3.6, -0.7), at(s + 4, side * 3.6, -0.7), 0.55, red));
      parts.push(beam(at(s, side * 4.5, cable(s)), at(s + 4, side * 4.5, cable(s + 4)), 0.2, red));
      parts.push(beam(at(s, side * 4.5, -0.4), at(s, side * 4.5, cable(s)), 0.07, '#8f3329'));
    }
    for (const s of towers) {
      const foot = at(s, side * 4.6, 0);
      foot.y = -7;
      parts.push(beam(foot, at(s, side * 4.6, 20.5), 1.1, red));
    }
  }
  for (const s of towers) for (const height of [-2.2, 9, 19.5]) parts.push(beam(at(s, -4.6, height), at(s, 4.6, height), 0.9, red));
  for (const s of [zone.from + 8, zone.to - 8]) {
    const top = at(s, 0, -1.6);
    parts.push(beam(new THREE.Vector3(top.x, -7, top.z), top, 4.5, '#a79c8b'));
  }
  return parts;
}

function propParts(map: TrailMap): THREE.BufferGeometry[] {
  const parts: THREE.BufferGeometry[] = [];
  const at = (s: number, lane: number, height: number) => {
    const p = map.place(s, lane);
    p.y += height;
    return p;
  };
  // Plaza paving and the start / finish arch.
  for (let s = -40; s < 150; s += 3) {
    for (const side of [-1, 1]) {
      parts.push(beam(at(s, side * 5.2, -0.45), at(s + 3.05, side * 5.2, -0.45), 0.6, s % 2 ? '#d8cdb6' : '#cfc2a8'));
    }
  }
  for (const side of [-1, 1]) parts.push(beam(at(FINISH_S, side * 4, -0.4), at(FINISH_S, side * 4, 5.4), 0.45, '#1b4939'));
  parts.push(beam(at(FINISH_S, -4.2, 5.5), at(FINISH_S, 4.2, 5.5), 0.35, '#d6ee79'));
  const awnings = ['#e66948', '#48bcb4', '#e9c24d', '#a38adb'];
  for (let i = 0; i < 8; i += 1) {
    const s = 25 + i * 18;
    const side = i % 2 ? 1 : -1;
    parts.push(beam(at(s, side * 6.4, -0.2), at(s + 2.4, side * 6.4, -0.2), 1.5, '#efe7d3'));
    parts.push(beam(at(s - 0.2, side * 6.4, 2.3), at(s + 2.6, side * 6.4, 2.3), 0.5, awnings[i % 4]!));
    for (const along of [s, s + 2.4]) parts.push(beam(at(along, side * 6.4, 0.5), at(along, side * 6.4, 2.2), 0.14, '#6b5a48'));
  }
  // Tunnel floor between the curbs and the lining, where grass would otherwise show.
  for (let s = 680; s < 820; s += 3) {
    for (const side of [-1, 1]) parts.push(beam(at(s, side * 3.8, -0.5), at(s + 3.05, side * 3.8, -0.5), 0.9, '#57524c'));
  }
  // Lookout fence.
  for (let s = 900; s < 1030; s += 3) {
    for (const side of [-1, 1]) {
      parts.push(beam(at(s, side * 5, -0.4), at(s, side * 5, 0.9), 0.16, '#8a6845'));
      parts.push(beam(at(s, side * 5, 0.85), at(s + 3, side * 5, 0.85), 0.12, '#a47f56'));
    }
  }
  return parts;
}

function buildSigns(map: TrailMap): { board: THREE.Mesh; posts: THREE.BufferGeometry[] } {
  const labels = [...Array.from({ length: 12 }, (_, i) => `${(i + 1) * 100} m`), 'LARGADA · CHEGADA'];
  const texture = canvasTexture(1024, 512, (g) => {
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    labels.forEach((label, i) => {
      const x = (i % 4) * 256;
      const y = Math.floor(i / 4) * 128;
      g.fillStyle = '#f9fbf5';
      g.fillRect(x, y, 256, 128);
      g.fillStyle = '#1b4939';
      g.fillRect(x + 7, y + 7, 242, 114);
      g.fillStyle = '#f9fbf5';
      g.font = `800 ${i < 12 ? 62 : 22}px system-ui, sans-serif`;
      g.fillText(label, x + 128, y + 68);
    });
  });
  const boards: THREE.BufferGeometry[] = [];
  const posts: THREE.BufferGeometry[] = [];
  labels.forEach((_, i) => {
    const finish = i === 12;
    // The banner hangs just before the arch, on the side the finisher comes from.
    const s = finish ? FINISH_S - 0.3 : (i + 1) * 100;
    const frame = map.frameAt(s);
    // Inside the tunnel the sign has to clear the wall.
    const lane = finish ? 0 : zoneAt(s).id === 'tunnel' ? 3.6 : 4.3;
    const [width, height, lift] = finish ? [6.4, 1.1, 5.5] : [1.15, 0.6, 2.1];
    const geometry = new THREE.PlaneGeometry(width, height);
    const uv = geometry.getAttribute('uv');
    for (let k = 0; k < uv.count; k += 1)
      uv.setXY(k, ((i % 4) + uv.getX(k)) / 4, 1 - (Math.floor(i / 4) + 1 - uv.getY(k)) / 4);
    const p = map.place(s, lane);
    geometry.rotateY(Math.atan2(-frame.tangent.x, -frame.tangent.z)).translate(p.x, p.y + lift, p.z);
    boards.push(geometry);
    if (!finish) posts.push(beam(new THREE.Vector3(p.x, p.y - 0.5, p.z), new THREE.Vector3(p.x, p.y + 1.8, p.z), 0.1, '#6b5a48'));
  });
  return { board: new THREE.Mesh(merged(boards), new THREE.MeshBasicMaterial({ map: texture })), posts };
}

function buildTurbines(map: TrailMap): { meshes: THREE.Object3D[]; update(dt: number): void } {
  const spots = [845, 895, 945, 1010, 1065].map((s, i) => {
    const p = map.place(s, (i % 2 ? -1 : 1) * (24 + (i % 3) * 7));
    p.y = Math.max(0, map.terrain.heightAt(p.x, p.z)) - 0.3;
    const heading = map.frameAt(s).tangent;
    return { p, yaw: Math.atan2(-heading.x, -heading.z) };
  });
  const height = 27;
  const tower = merged([
    new THREE.CylinderGeometry(0.45, 1.05, height, 10).translate(0, height / 2, 0),
    new THREE.BoxGeometry(1.1, 1.1, 2.6).translate(0, height, 0),
  ]);
  const rotor = merged([
    new THREE.SphereGeometry(0.55, 8, 6),
    ...[0, 1, 2].map((i) => new THREE.BoxGeometry(0.75, 11, 0.12).translate(0, 5.8, 0).rotateZ((i * Math.PI * 2) / 3)),
  ]);
  const material = lambert({ color: '#f3f5f2' });
  const towers = new THREE.InstancedMesh(tower, material, spots.length);
  const rotors = new THREE.InstancedMesh(rotor, material, spots.length);
  const object = new THREE.Object3D();
  object.rotation.order = 'YXZ';
  let angle = 0;
  const update = (dt: number) => {
    angle += dt * 1.3;
    spots.forEach(({ p, yaw }, i) => {
      object.position.set(p.x + Math.sin(yaw) * 1.55, p.y + height, p.z + Math.cos(yaw) * 1.55);
      object.rotation.set(0, yaw, angle + i * 1.1);
      object.updateMatrix();
      rotors.setMatrixAt(i, object.matrix);
    });
    rotors.instanceMatrix.needsUpdate = true;
  };
  spots.forEach(({ p, yaw }, i) => {
    object.position.copy(p);
    object.rotation.set(0, yaw, 0);
    object.updateMatrix();
    towers.setMatrixAt(i, object.matrix);
  });
  update(0);
  towers.computeBoundingSphere();
  rotors.computeBoundingSphere();
  return { meshes: [towers, rotors], update };
}

/** One instanced draw per tree material: leaves tinted per tree, trunks plain. */
function buildForest(map: TrailMap, template: THREE.Object3D): THREE.Object3D[] {
  template.updateMatrixWorld(true);
  const parts: Array<{ geometry: THREE.BufferGeometry; leaves: boolean }> = [];
  template.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    const material = node.material as THREE.Material;
    parts.push({ geometry: node.geometry.clone().applyMatrix4(node.matrixWorld), leaves: /leaf|leafs/i.test(material.name) });
  });
  const bounds = new THREE.Box3();
  for (const { geometry } of parts) {
    geometry.computeBoundingBox();
    bounds.union(geometry.boundingBox!);
  }
  const fit = TREE_HEIGHT / (bounds.max.y - bounds.min.y);
  const object = new THREE.Object3D();
  const color = new THREE.Color();
  return parts.map(({ geometry, leaves }) => {
    geometry.translate(0, -bounds.min.y, 0).scale(fit, fit, fit);
    const mesh = new THREE.InstancedMesh(geometry, lambert({ color: leaves ? '#ffffff' : '#8d6244' }), map.trees.length);
    map.trees.forEach((tree, i) => {
      object.position.set(tree.x, tree.y - 0.05, tree.z);
      object.rotation.y = tree.yaw;
      object.scale.setScalar(tree.scale);
      object.updateMatrix();
      mesh.setMatrixAt(i, object.matrix);
      if (leaves) mesh.setColorAt(i, color.setHSL(0.24 + tree.tint * 0.14, 0.5, 0.27 + ((tree.tint * 7) % 1) * 0.13));
    });
    mesh.computeBoundingSphere();
    return mesh;
  });
}

export function buildScenery(map: TrailMap, treeTemplate: THREE.Object3D): Scenery {
  const group = new THREE.Group();
  const sea = new THREE.Mesh(new THREE.PlaneGeometry(3000, 3000).rotateX(-Math.PI / 2), lambert({ color: '#3f95b5' }));
  const signs = buildSigns(map);
  const props = new THREE.Mesh(merged([...bridgeParts(map), ...propParts(map), ...signs.posts]), lambert({ vertexColors: true }));
  const turbines = buildTurbines(map);
  group.add(
    sea,
    buildTerrain(map),
    ...buildRoad(map),
    ...buildTunnelMeshes(map),
    props,
    signs.board,
    ...turbines.meshes,
    ...buildForest(map, treeTemplate),
  );
  return { group, update: turbines.update };
}
