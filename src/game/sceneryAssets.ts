// Loads the Kenney scenery models and bakes each into plain geometry, ready to instance or merge.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const BASE = (import.meta.env?.BASE_URL ?? '/').replace(/\/?$/, '/');
const ROOT = `${BASE}assets/kenney`;

export const MODEL_FILES = {
  trees: ['tree_oak', 'tree_default', 'tree_detailed', 'tree_fat', 'tree_pineRoundC', 'tree_pineDefaultA', 'tree_pineTallA_detailed'],
  bushes: ['plant_bush', 'plant_bushLarge'],
  rocks: ['rock_largeA', 'rock_smallB'],
  boats: ['boat-sail-a', 'boat-sail-b', 'boat-fishing-small', 'buoy', 'buoy-flag'],
  dressing: ['grandStandCovered', 'tent', 'tentClosed', 'flagCheckers', 'flagRed', 'barrierRed'],
} as const;

export type BoatName = (typeof MODEL_FILES.boats)[number];
export type DressingName = (typeof MODEL_FILES.dressing)[number];

/** A piece of a model: untextured pieces carry their colours in the vertices. */
export interface Part {
  geometry: THREE.BufferGeometry;
  map: THREE.Texture | null;
}

export interface SceneryAssets {
  /** One vertex-coloured geometry each, standing on y = 0 and one unit tall. */
  trees: THREE.BufferGeometry[];
  /** One vertex-coloured geometry each, standing on y = 0 and one unit wide. */
  bushes: THREE.BufferGeometry[];
  rocks: THREE.BufferGeometry[];
  /** In the kit's own units, with the hull bottom (or the buoy's waterline) at y = 0. */
  boats: Record<BoatName, Part[]>;
  /** In the kit's own units, centred on the ground. */
  dressing: Record<DressingName, Part[]>;
  /** The front faces -x; the blades turn about x around `hub`. */
  windmill: { body: Part; blades: Part; hub: THREE.Vector3 };
}

/** Nature Kit greens are turquoise; these sit better on the island's grass. */
const FOLIAGE: Record<string, string> = { leafsGreen: '#4f9e4a', leafsDark: '#2f7355', grass: '#6aa84f' };

/** Merges a model's meshes into one geometry for the flat colours and one per texture. */
function bake(root: THREE.Object3D, skip?: THREE.Object3D): Part[] {
  const groups = new Map<THREE.Texture | null, THREE.BufferGeometry[]>();
  const visit = (node: THREE.Object3D) => {
    if (node === skip) return;
    if (node instanceof THREE.Mesh) {
      const material = node.material as THREE.MeshStandardMaterial;
      const geometry = (node.geometry.index ? node.geometry.toNonIndexed() : node.geometry.clone()) as THREE.BufferGeometry;
      geometry.applyMatrix4(node.matrixWorld);
      for (const name of Object.keys(geometry.attributes))
        if (name !== 'position' && name !== 'normal' && !(name === 'uv' && material.map)) geometry.deleteAttribute(name);
      if (material.map) {
        // The kit's texture transform goes into the UVs, so one texture serves every model of the kit.
        material.map.updateMatrix();
        (geometry.getAttribute('uv') as THREE.BufferAttribute).applyMatrix3(material.map.matrix);
      } else {
        const color = FOLIAGE[material.name] ? new THREE.Color(FOLIAGE[material.name]) : material.color;
        const values = new Float32Array(geometry.getAttribute('position').count * 3);
        for (let i = 0; i < values.length; i += 3) color.toArray(values, i);
        geometry.setAttribute('color', new THREE.BufferAttribute(values, 3));
      }
      const parts = groups.get(material.map);
      if (parts) parts.push(geometry);
      else groups.set(material.map, [geometry]);
    }
    node.children.forEach(visit);
  };
  visit(root);
  return [...groups].map(([map, parts]) => {
    const geometry = mergeGeometries(parts);
    parts.forEach((p) => p.dispose());
    return { geometry, map };
  });
}

/** Centres a geometry on the ground and scales it to one unit of height or of width. */
function unit(geometry: THREE.BufferGeometry, measure: 'height' | 'width'): THREE.BufferGeometry {
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox!;
  const fit = 1 / (measure === 'height' ? max.y - min.y : Math.max(max.x - min.x, max.z - min.z));
  geometry.translate(-(min.x + max.x) / 2, -min.y, -(min.z + max.z) / 2).scale(fit, fit, fit);
  geometry.computeBoundingBox();
  return geometry;
}

/** The kit places each model somewhere on a sheet; this brings its parts back over the origin. */
function centre(parts: Part[]): Part[] {
  const box = new THREE.Box3();
  for (const { geometry } of parts) {
    geometry.computeBoundingBox();
    box.union(geometry.boundingBox!);
  }
  const middle = box.getCenter(new THREE.Vector3());
  for (const { geometry } of parts) geometry.translate(-middle.x, -box.min.y, -middle.z);
  return parts;
}

export async function loadSceneryAssets(onProgress?: (loaded: number, total: number) => void): Promise<SceneryAssets> {
  const loader = new GLTFLoader();
  const files = [
    ...[...MODEL_FILES.trees, ...MODEL_FILES.bushes, ...MODEL_FILES.rocks].map((name) => `nature/${name}.glb`),
    ...MODEL_FILES.boats.map((name) => `watercraft/${name}.glb`),
    ...MODEL_FILES.dressing.map((name) => `racing/${name}.gltf`),
    'city-industrial/windmill.glb',
  ];
  const scenes = new Map<string, THREE.Group>();
  let loaded = 0;
  await Promise.all(
    files.map(async (file) => {
      const { scene } = await loader.loadAsync(`${ROOT}/${file}`);
      scene.updateMatrixWorld(true);
      scenes.set(file.slice(file.indexOf('/') + 1, file.lastIndexOf('.')), scene);
      onProgress?.((loaded += 1), files.length);
    }),
  );
  const natural = (names: readonly string[], measure: 'height' | 'width') =>
    names.map((name) => unit(bake(scenes.get(name)!)[0]!.geometry, measure));
  const named = <K extends string>(names: readonly K[], make: (parts: Part[]) => Part[]) =>
    Object.fromEntries(names.map((name) => [name, make(bake(scenes.get(name)!))])) as Record<K, Part[]>;

  const mill = scenes.get('windmill')!;
  const body = mill.getObjectByName('windmill')!;
  const blades = mill.getObjectByName('blades')!;
  const hub = blades.getWorldPosition(new THREE.Vector3());
  const [bodyPart] = bake(body, blades);
  const [bladesPart] = bake(blades);
  bladesPart!.geometry.translate(-hub.x, -hub.y, -hub.z);

  return {
    trees: natural(MODEL_FILES.trees, 'height'),
    bushes: natural(MODEL_FILES.bushes, 'width'),
    rocks: natural(MODEL_FILES.rocks, 'width'),
    boats: named(MODEL_FILES.boats, (parts) => parts),
    dressing: named(MODEL_FILES.dressing, centre),
    windmill: { body: bodyPart!, blades: bladesPart!, hub },
  };
}
