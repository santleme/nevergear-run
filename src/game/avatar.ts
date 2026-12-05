import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneRig } from 'three/addons/utils/SkeletonUtils.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { blendWeights, clipTime, LOCOMOTION, strideFrequency, type Locomotion } from './blend.ts';

export type BodyType = 'male' | 'female';
export type SkinTone = 'dark' | 'light';
export type HairStyle = 'none' | 'buzzed' | 'buzzed-female' | 'buns' | 'long' | 'parted';
export type HairColor = 'natural' | 'copper' | 'teal' | 'violet';

export interface Appearance {
  body: BodyType;
  skin: SkinTone;
  hair: HairStyle;
  hairColor: HairColor;
  beard: boolean;
  glasses: boolean;
}

export const HAIR_OPTIONS: ReadonlyArray<{ id: HairStyle; label: string }> = [
  { id: 'none', label: 'Sem cabelo' },
  { id: 'buzzed', label: 'Curto' },
  { id: 'buzzed-female', label: 'Curto arredondado' },
  { id: 'buns', label: 'Coque duplo' },
  { id: 'long', label: 'Longo' },
  { id: 'parted', label: 'Partido' },
];

export const HAIR_COLORS: ReadonlyArray<{ id: HairColor; label: string; swatch: string }> = [
  { id: 'natural', label: 'Natural', swatch: '#eee1c8' },
  { id: 'copper', label: 'Cobre', swatch: '#cb7650' },
  { id: 'teal', label: 'Turquesa', swatch: '#48bcb4' },
  { id: 'violet', label: 'Lilás', swatch: '#a38adb' },
];

const HAIR_FILES: Record<Exclude<HairStyle, 'none'> | 'beard', string> = {
  buzzed: 'Hair_Buzzed.gltf',
  'buzzed-female': 'Hair_BuzzedFemale.gltf',
  buns: 'Hair_Buns.gltf',
  long: 'Hair_Long.gltf',
  parted: 'Hair_SimpleParted.gltf',
  beard: 'Hair_Beard.gltf',
};

const HAIR_TINTS: Record<HairColor, string> = {
  natural: '#ffffff',
  copper: '#d58a5e',
  teal: '#73d2c6',
  violet: '#bba6ee',
};

const CLIPS = { idle: 'Idle_Loop', walk: 'Walk_Loop', run: 'Jog_Fwd_Loop', sprint: 'Sprint_Loop', dance: 'Dance_Loop' } as const;
type Slot = keyof typeof CLIPS;
const SLOTS = Object.keys(CLIPS) as Slot[];
/** How fast the dance takes over from, and gives way to, locomotion. */
const DANCE_FADE_S = 0.25;

const ROOT = '/assets/quaternius';

function cloneWithMaterials(source: THREE.Object3D): THREE.Object3D {
  const result = cloneRig(source);
  result.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    node.material = Array.isArray(node.material)
      ? node.material.map((material) => material.clone())
      : node.material.clone();
  });
  return result;
}

function tintHair(root: THREE.Object3D, color: HairColor): void {
  const tint = HAIR_TINTS[color];
  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    const materials = Array.isArray(node.material) ? node.material : [node.material];
    materials.forEach((material) => material.color.set(tint));
  });
}

/** Frames, bridge and temples merged into one mesh: one draw call per pair. */
function glassesGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [new THREE.BoxGeometry(0.015, 0.006, 0.007)];
  for (const side of [-1, 1]) {
    parts.push(new THREE.TorusGeometry(0.027, 0.0033, 6, 16).translate(side * 0.031, 0, 0));
    parts.push(new THREE.BoxGeometry(0.052, 0.004, 0.004).rotateY(side * -0.13).translate(side * 0.066, 0, -0.023));
  }
  const merged = mergeGeometries(parts);
  parts.forEach((part) => part.dispose());
  return merged;
}

function addGlasses(body: THREE.Object3D, geometry: THREE.BufferGeometry): void {
  const head = body.getObjectByName('Head');
  if (!head) return;

  body.updateWorldMatrix(true, true);
  // The Standard model's eye meshes sit around z=0.06, facing its +Z front.
  const eyeCenter = new THREE.Vector3(0, 1.658, 0.087);
  const frame = new THREE.MeshStandardMaterial({ color: '#203a36', metalness: 0.35, roughness: 0.32 });
  const glasses = new THREE.Mesh(geometry, frame);
  glasses.position.copy(head.worldToLocal(eyeCenter));
  head.add(glasses);
}

export class CharacterRig {
  readonly root = new THREE.Group();
  private readonly mixers: THREE.AnimationMixer[] = [];
  private readonly actions: Array<Record<Slot, THREE.AnimationAction>> = [];
  private phase = 0;
  private dance = 0;

  constructor(
    private readonly visual: THREE.Group,
    body: THREE.Object3D,
    attachments: THREE.Object3D[],
    clips: ReadonlyMap<string, THREE.AnimationClip>,
    appearance: Appearance,
    skinMaps: Record<BodyType, Record<SkinTone, THREE.Texture>>,
    glasses: THREE.BufferGeometry,
  ) {
    const bounds = new THREE.Box3().setFromObject(body);
    const height = Math.max(bounds.getSize(new THREE.Vector3()).y, 0.001);
    const scale = 1.72 / height;
    this.visual.scale.setScalar(scale);
    this.visual.position.y = -bounds.min.y * scale;
    this.visual.add(body, ...attachments);
    this.root.add(this.visual);

    const expectedMaterial = appearance.body === 'male' ? 'MI_Superhero_Male' : 'MI_Superhero_Female';
    body.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      const materials = Array.isArray(node.material) ? node.material : [node.material];
      materials.forEach((material) => {
        if (material.name === expectedMaterial && material instanceof THREE.MeshStandardMaterial) {
          material.map = skinMaps[appearance.body][appearance.skin];
          material.needsUpdate = true;
        }
      });
    });

    attachments.forEach((attachment) => {
      if (appearance.hair !== 'none' && attachment.name === 'SelectedHair') tintHair(attachment, appearance.hairColor);
      const mixer = new THREE.AnimationMixer(attachment);
      this.mixers.push(mixer);
    });
    this.mixers.unshift(new THREE.AnimationMixer(body));
    if (appearance.glasses) addGlasses(body, glasses);
    // Every clip runs all the time and only its weight changes; the stride clips are scrubbed by hand.
    for (const mixer of this.mixers) {
      const set = {} as Record<Slot, THREE.AnimationAction>;
      for (const slot of SLOTS) {
        const clip = clips.get(CLIPS[slot]);
        if (!clip) throw new Error(`Animação ausente: ${CLIPS[slot]}`);
        set[slot] = mixer.clipAction(clip).play();
        if ((LOCOMOTION as readonly string[]).includes(slot)) set[slot].setEffectiveTimeScale(0);
        set[slot].setEffectiveWeight(slot === 'idle' ? 1 : 0);
      }
      this.actions.push(set);
    }
  }

  /** Poses the runner for `speed` m/s; `dancing` fades the victory dance over it. */
  update(dt: number, speed = 0, dancing = false): void {
    const weights = blendWeights(speed);
    this.phase = (this.phase + dt * strideFrequency(speed, weights)) % 1;
    const step = dt / DANCE_FADE_S;
    this.dance = THREE.MathUtils.clamp(this.dance + (dancing ? step : -step), 0, 1);
    this.actions.forEach((set, i) => {
      set.dance.setEffectiveWeight(this.dance);
      set.idle.setEffectiveWeight(weights.idle * (1 - this.dance));
      for (const name of LOCOMOTION as readonly Locomotion[]) {
        set[name].setEffectiveWeight(weights[name] * (1 - this.dance));
        set[name].time = clipTime(name, this.phase);
      }
      this.mixers[i]!.update(dt);
    });
  }

  /** Lets the player see the runners ahead through their own body. */
  setOpacity(opacity: number): void {
    this.visual.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
        material.transparent = opacity < 1;
        material.opacity = opacity;
        material.needsUpdate = true;
      }
    });
  }

  dispose(): void {
    this.mixers.forEach((mixer) => mixer.stopAllAction());
    this.visual.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      // Each cloned rig owns its skeleton, and with it a bone texture on the GPU.
      if (node instanceof THREE.SkinnedMesh) node.skeleton.dispose();
      const materials = Array.isArray(node.material) ? node.material : [node.material];
      materials.forEach((material) => material.dispose());
    });
    this.root.removeFromParent();
  }
}

export class QuaterniusAssets {
  private readonly loader = new GLTFLoader();
  private readonly bodies = new Map<BodyType, GLTF>();
  private readonly hair = new Map<Exclude<HairStyle, 'none'> | 'beard', GLTF>();
  private readonly clips = new Map<string, THREE.AnimationClip>();
  private readonly glasses = glassesGeometry();
  private skinMaps?: Record<BodyType, Record<SkinTone, THREE.Texture>>;
  private ready = false;

  async load(onProgress?: (loaded: number, total: number) => void): Promise<void> {
    if (this.ready) return;
    const total = 11;
    let loaded = 0;
    const load = <T>(promise: Promise<T>) => {
      return promise.then((result) => {
        loaded += 1;
        onProgress?.(loaded, total);
        return result;
      });
    };
    const bodyEntries = await Promise.all([
      load(this.loader.loadAsync(`${ROOT}/models/Superhero_Male_FullBody.gltf`)),
      load(this.loader.loadAsync(`${ROOT}/models/Superhero_Female_FullBody.gltf`)),
    ]);
    this.bodies.set('male', bodyEntries[0]);
    this.bodies.set('female', bodyEntries[1]);

    const hairEntries = await Promise.all(
      Object.entries(HAIR_FILES).map(([style, file]) =>
        load(this.loader.loadAsync(`${ROOT}/models/${file}`)).then((gltf) => [style, gltf] as const),
      ),
    );
    hairEntries.forEach(([style, gltf]) => this.hair.set(style as keyof typeof HAIR_FILES, gltf));

    const [animationGltf, maleLight, femaleLight] = await Promise.all([
      load(this.loader.loadAsync(`${ROOT}/animations/UAL1_Locomotion.glb`)),
      load(new THREE.TextureLoader().loadAsync(`${ROOT}/models/T_Superhero_Male_Light.png`)),
      load(new THREE.TextureLoader().loadAsync(`${ROOT}/models/T_Superhero_Female_Light.png`)),
    ]);
    animationGltf.animations.forEach((clip) => this.clips.set(clip.name, clip));
    maleLight.colorSpace = THREE.SRGBColorSpace;
    femaleLight.colorSpace = THREE.SRGBColorSpace;
    maleLight.flipY = false;
    femaleLight.flipY = false;
    const maleDark = this.bodyMap('male', 'dark');
    const femaleDark = this.bodyMap('female', 'dark');
    this.skinMaps = {
      male: { dark: maleDark, light: maleLight },
      female: { dark: femaleDark, light: femaleLight },
    };
    this.ready = true;
  }

  create(appearance: Appearance): CharacterRig {
    if (!this.ready || !this.skinMaps) throw new Error('Os assets Quaternius ainda não foram carregados.');
    const sourceBody = this.bodies.get(appearance.body);
    if (!sourceBody) throw new Error('Corpo Quaternius indisponível: ' + appearance.body);
    const body = cloneWithMaterials(sourceBody.scene);
    const visual = new THREE.Group();
    const attachments: THREE.Object3D[] = [];

    if (appearance.hair !== 'none') {
      const template = this.hair.get(appearance.hair);
      if (template) {
        const hairstyle = cloneWithMaterials(template.scene);
        hairstyle.name = 'SelectedHair';
        attachments.push(hairstyle);
      }
    }
    if (appearance.beard && appearance.body === 'male') {
      const template = this.hair.get('beard');
      if (template) attachments.push(cloneWithMaterials(template.scene));
    }

    return new CharacterRig(visual, body, attachments, this.clips, appearance, this.skinMaps, this.glasses);
  }

  getTreeTemplate(): Promise<GLTF> {
    return this.loader.loadAsync('/assets/showcase/kenney-nature/tree_oak.glb');
  }

  dispose(): void {
    this.glasses.dispose();
    Object.values(this.skinMaps ?? {}).forEach((tones) => Object.values(tones).forEach((texture) => texture.dispose()));
  }

  private bodyMap(body: BodyType, tone: SkinTone): THREE.Texture {
    const source = this.bodies.get(body)?.scene;
    if (!source) throw new Error('O corpo ainda não foi carregado.');
    let map: THREE.Texture | undefined;
    const materialName = body === 'male' ? 'MI_Superhero_Male' : 'MI_Superhero_Female';
    source.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      const materials = Array.isArray(node.material) ? node.material : [node.material];
      const material = materials.find((candidate) => candidate.name === materialName);
      if (material instanceof THREE.MeshStandardMaterial) map = material.map ?? undefined;
    });
    if (!map) throw new Error('Textura de pele não encontrada: ' + body + '/' + tone);
    return map;
  }
}

export const DEFAULT_APPEARANCE: Appearance = {
  body: 'male',
  skin: 'dark',
  hair: 'parted',
  hairColor: 'natural',
  beard: false,
  glasses: false,
};
