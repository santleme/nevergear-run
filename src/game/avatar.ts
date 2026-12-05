import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneRig } from 'three/addons/utils/SkeletonUtils.js';
import { blendWeights, clipTime, LOCOMOTION, strideFrequency } from './blend.ts';
import { CHARACTERS, type Appearance, type CharacterId } from './characters.ts';

const CLIPS = { idle: 'idle', walk: 'walk', sprint: 'sprint', dance: 'emote-yes' } as const;
type Slot = keyof typeof CLIPS;
const SLOTS = Object.keys(CLIPS) as Slot[];
/** How fast the dance takes over from, and gives way to, locomotion. */
const DANCE_FADE_S = 0.25;
/** The pack's gesture is small, so the celebration also hops. */
const HOP_M = 0.22;
const HOPS_PER_S = 2;
const HEIGHT_M = 1.72;
const BASE = (import.meta.env?.BASE_URL ?? '/').replace(/\/?$/, '/');
const ROOT = `${BASE}assets/kenney/characters`;

export class CharacterRig {
  readonly root = new THREE.Group();
  private readonly mixer: THREE.AnimationMixer;
  private readonly actions = {} as Record<Slot, THREE.AnimationAction>;
  private phase = 0;
  private dance = 0;
  private hop = 0;
  private readonly visual = new THREE.Group();

  constructor(source: GLTF) {
    const body = cloneRig(source.scene);
    // Each rig fades on its own, so it needs its own materials.
    body.traverse((node) => {
      if (node instanceof THREE.Mesh) node.material = (node.material as THREE.Material).clone();
    });
    const bounds = new THREE.Box3().setFromObject(body);
    const scale = HEIGHT_M / Math.max(bounds.max.y - bounds.min.y, 0.001);
    body.scale.multiplyScalar(scale);
    body.position.y -= bounds.min.y * scale;
    this.visual.add(body);
    this.root.add(this.visual);
    this.mixer = new THREE.AnimationMixer(body);
    // Every clip runs all the time and only its weight changes; the stride clips are scrubbed by hand.
    for (const slot of SLOTS) {
      const clip = THREE.AnimationClip.findByName(source.animations, CLIPS[slot]);
      if (!clip) throw new Error(`Animação ausente: ${CLIPS[slot]}`);
      this.actions[slot] = this.mixer.clipAction(clip).play();
      if ((LOCOMOTION as readonly string[]).includes(slot)) this.actions[slot].setEffectiveTimeScale(0);
      this.actions[slot].setEffectiveWeight(slot === 'idle' ? 1 : 0);
    }
  }

  /** Poses the runner for `speed` m/s; `dancing` fades the celebration over it. */
  update(dt: number, speed = 0, dancing = false): void {
    const weights = blendWeights(speed);
    this.phase = (this.phase + dt * strideFrequency(speed, weights)) % 1;
    const step = dt / DANCE_FADE_S;
    this.dance = THREE.MathUtils.clamp(this.dance + (dancing ? step : -step), 0, 1);
    this.hop = (this.hop + dt * HOPS_PER_S) % 1;
    this.visual.position.y = this.dance * HOP_M * Math.sin(this.hop * Math.PI);
    this.actions.dance.setEffectiveWeight(this.dance);
    this.actions.idle.setEffectiveWeight(weights.idle * (1 - this.dance));
    for (const name of LOCOMOTION) {
      this.actions[name].setEffectiveWeight(weights[name] * (1 - this.dance));
      this.actions[name].time = clipTime(name, this.phase);
    }
    this.mixer.update(dt);
  }

  /** Lets the player see the runners ahead through their own body. */
  setOpacity(opacity: number): void {
    this.visual.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      const material = node.material as THREE.Material;
      material.transparent = opacity < 1;
      material.opacity = opacity;
      material.needsUpdate = true;
    });
  }

  dispose(): void {
    this.mixer.stopAllAction();
    this.visual.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      // Each cloned rig owns its skeleton, and with it a bone texture on the GPU.
      if (node instanceof THREE.SkinnedMesh) node.skeleton.dispose();
      (node.material as THREE.Material).dispose();
    });
    this.root.removeFromParent();
  }
}

export class CharacterAssets {
  private readonly loader = new GLTFLoader();
  private readonly models = new Map<CharacterId, GLTF>();

  async load(onProgress?: (loaded: number, total: number) => void): Promise<void> {
    let loaded = 0;
    await Promise.all(
      CHARACTERS.map(async ({ id }) => {
        this.models.set(id, await this.loader.loadAsync(`${ROOT}/character-${id}.glb`));
        onProgress?.((loaded += 1), CHARACTERS.length);
      }),
    );
  }

  create({ character }: Appearance): CharacterRig {
    const model = this.models.get(character);
    if (!model) throw new Error(`Personagem não carregado: ${character}`);
    return new CharacterRig(model);
  }

  dispose(): void {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    const textures = new Set<THREE.Texture>();
    for (const model of this.models.values()) {
      model.scene.traverse((node) => {
        if (!(node instanceof THREE.Mesh)) return;
        geometries.add(node.geometry);
        const list = Array.isArray(node.material) ? node.material : [node.material];
        for (const material of list) {
          materials.add(material);
          for (const value of Object.values(material)) {
            if (value instanceof THREE.Texture) textures.add(value);
          }
        }
      });
    }
    geometries.forEach((geometry) => geometry.dispose());
    textures.forEach((texture) => texture.dispose());
    materials.forEach((material) => material.dispose());
    this.models.clear();
  }
}
