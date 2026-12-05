import * as THREE from 'three';
import type { RunnerState } from '../net/protocol.ts';
import { MAX_REMOTES, unpackAppearance } from '../net/protocol.ts';
import { TrailMap, zoneAt } from '../trail/map.ts';
import { approach, lapDelta, wrap } from '../trail/math.ts';
import { RIVALS } from '../trail/rivals.ts';
import type { Npc, NpcGait } from '../trail/types.ts';
import { TrailWorld } from '../trail/world.ts';
import { CharacterAssets, CharacterRig } from './avatar.ts';
import { CHARACTERS, DEFAULT_APPEARANCE, type Appearance } from './characters.ts';
import { playerSpeedFromTelemetry } from './playerSpeed.ts';
import { buildScenery, type Scenery } from './scenery.ts';
import { loadSceneryAssets } from './sceneryAssets.ts';
import { computeStandings } from './standings.ts';

export interface RunnerTelemetry {
  gait: 'still' | 'walk' | 'run';
  cadenceSpm: number;
  speed01: number;
  /** Continuous virtual m/s from the bandpass/autocorrelation estimator. */
  speedMps: number;
  trackingState: 'tracked' | 'degraded' | 'lost' | 'calibrating';
  coasting: boolean;
}

export interface RaceHud {
  distance: number;
  speed: number;
  cadence: number;
  place: number;
  runners: number;
  progress01: number;
  zone: string;
  finished: boolean;
}

const MAX_LANE = 2.1;
const PLAYER_OPACITY = 0.6;
/** NPCs and other players together: this keeps the draw calls inside the budget. */
const MAX_FIGURES = 8;
/** Another player can change looks, but not make everyone rebuild a rig every message. */
const REBUILD_EVERY_MS = 1000;
/** Runners outside this stretch around the player are neither drawn nor animated. */
const DRAW_BEHIND = 30;
const DRAW_AHEAD = 190;
/** Moving faster than this is what starts the race. */
const START_SPEED = 0.3;
const SKY = '#9fd0e0';

/** Neighbours in the field never look alike. */
const npcAppearance = (i: number): Appearance => ({ character: CHARACTERS[(i * 5 + 1) % CHARACTERS.length]!.id });

interface Remote {
  state: RunnerState;
  receivedAt: number;
  shownS: number;
  shownLane: number;
  avatar: number;
  builtAt: number;
  rig?: CharacterRig;
  position: THREE.Vector3;
}

function blobTexture(): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1)
    for (let x = 0; x < size; x += 1) {
      const r = Math.hypot(x - 31.5, y - 31.5) / 31.5;
      const value = Math.round(255 * Math.max(0, 1 - r * r));
      data.set([value, value, value, 255], (y * size + x) * 4);
    }
  const texture = new THREE.DataTexture(data, size, size);
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export class TrailScene {
  readonly map = new TrailMap();
  readonly camera = new THREE.PerspectiveCamera(55, 1, 0.1, 900);
  private readonly scene = new THREE.Scene();
  private readonly renderer: THREE.WebGLRenderer;
  private readonly assets = new CharacterAssets();
  private scenery?: Scenery;
  /** One soft disc under each runner instead of shadow maps. */
  private readonly shadows: THREE.InstancedMesh;
  private world = this.makeWorld();
  private readonly npcRigs = new Map<string, CharacterRig>();
  private readonly remotes = new Map<number, Remote>();
  private playerRig?: CharacterRig;
  private playerDistance = 0;
  private playerSpeed = 0;
  private playerLane = 0;
  private targetLane = 0;
  private dancing = false;
  private finished = false;
  /** The field waits on the grid until the player first moves. */
  private started = false;
  private inspecting = false;
  /** Finish order as the relay saw it, for this player and for the others. */
  private myFinishOrder?: number;
  private readonly finishOrders = new Map<number, number>();
  private place = 1;
  private runnerCount = 1;
  private readonly shadowSlot = new THREE.Object3D();
  private readonly point = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly resizeObserver: ResizeObserver;
  private readonly canvas: HTMLCanvasElement;
  private readonly onAssetProgress: (loaded: number, total: number) => void;

  constructor(
    canvas: HTMLCanvasElement,
    onAssetProgress: (loaded: number, total: number) => void,
  ) {
    this.canvas = canvas;
    this.onAssetProgress = onAssetProgress;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.scene.background = new THREE.Color(SKY);
    this.scene.fog = new THREE.Fog(SKY, 110, 520);
    this.scene.add(new THREE.HemisphereLight(0xe5f7ff, 0x5d7348, 1.9));
    const sunlight = new THREE.DirectionalLight(0xfff4dc, 2.1);
    sunlight.position.set(-50, 90, 60);
    this.scene.add(sunlight);

    this.shadows = new THREE.InstancedMesh(
      new THREE.CircleGeometry(0.5, 20).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x000000, alphaMap: blobTexture(), transparent: true, opacity: 0.5, depthWrite: false }),
      MAX_FIGURES + 1,
    );
    this.shadows.frustumCulled = false;
    this.shadows.count = 0;
    this.scene.add(this.shadows);

    this.resizeObserver = new ResizeObserver(this.resize);
    this.resizeObserver.observe(canvas.parentElement ?? canvas);
    this.resize();
  }

  async load(initialAppearance: Appearance = DEFAULT_APPEARANCE): Promise<void> {
    const [, scenery] = await Promise.all([this.assets.load(this.onAssetProgress), loadSceneryAssets()]);
    this.scenery = buildScenery(this.map, scenery);
    this.scene.add(this.scenery.group);
    this.setAppearance(initialAppearance);
    this.world.npcs.forEach((npc, i) => {
      const rig = this.assets.create(npcAppearance(i));
      this.npcRigs.set(npc.id, rig);
      this.scene.add(rig.root);
    });
    this.step(0);
  }

  setAppearance(appearance: Appearance): void {
    this.playerRig?.dispose();
    this.playerRig = this.assets.create(appearance);
    this.playerRig.setOpacity(PLAYER_OPACITY);
    this.scene.add(this.playerRig.root);
    this.step(0);
  }

  moveLane(direction: -1 | 0 | 1): void {
    this.targetLane = direction * MAX_LANE;
  }

  /** Starts the lap again with a fresh field. */
  restart(): void {
    this.playerDistance = 0;
    this.playerLane = this.targetLane = 0;
    this.finished = this.started = false;
    this.myFinishOrder = undefined;
    this.world = this.makeWorld();
    this.step(0);
  }

  /** Puts the player at a given distance, for inspecting the map. */
  jumpTo(distance: number): void {
    // Kept as total metres, as the other runners expect; stepping back past the start goes round.
    this.playerDistance = distance < 0 ? wrap(distance, this.map.length) : distance;
    this.finished = false;
    this.step(0);
  }

  get distance(): number {
    return this.playerDistance;
  }

  setRemote(id: number, state: RunnerState): void {
    let remote = this.remotes.get(id);
    const isNew = !remote;
    if (!remote) {
      if (this.remotes.size >= MAX_REMOTES) return;
      remote = { state, receivedAt: 0, shownS: state.s, shownLane: state.laneOffset, avatar: -1, builtAt: -Infinity, position: new THREE.Vector3() };
      this.remotes.set(id, remote);
    }
    remote.state = state;
    const now = performance.now();
    remote.receivedAt = now;
    // Frames place the runner. Before the first one, and in a hidden tab, the voice needs the position now.
    if (isNew || document.hidden) {
      remote.shownS = state.s;
      remote.shownLane = state.laneOffset;
      this.map.place(remote.shownS, remote.shownLane, remote.position);
    }
    if (!state.finished) this.finishOrders.delete(id);
    if (remote.avatar !== state.avatar && now - remote.builtAt >= REBUILD_EVERY_MS && this.scenery) {
      remote.builtAt = now;
      remote.rig?.dispose();
      remote.rig = this.assets.create(unpackAppearance(state.avatar));
      remote.avatar = state.avatar;
      this.scene.add(remote.rig.root);
    }
  }

  removeRemote(id: number): void {
    this.remotes.get(id)?.rig?.dispose();
    this.remotes.delete(id);
    this.finishOrders.delete(id);
  }

  /** The relay's word on who completed the lap, and in what order. No `id` means this player. */
  setFinish(id: number | undefined, order: number): void {
    if (id === undefined) this.myFinishOrder = order;
    else this.finishOrders.set(id, order);
  }

  get finishConfirmed(): boolean {
    return this.myFinishOrder !== undefined;
  }

  leftRoom(): void {
    for (const remote of this.remotes.values()) remote.rig?.dispose();
    this.remotes.clear();
    this.myFinishOrder = undefined;
    this.finishOrders.clear();
  }

  dispose(): void {
    this.resizeObserver.disconnect();
    this.leftRoom();
    this.playerRig?.dispose();
    this.playerRig = undefined;
    for (const rig of this.npcRigs.values()) rig.dispose();
    this.npcRigs.clear();
    if (this.scenery) {
      const geometries = new Set<THREE.BufferGeometry>();
      const materials = new Set<THREE.Material>();
      const textures = new Set<THREE.Texture>();
      this.scenery.group.traverse((node) => {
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
      geometries.forEach((geometry) => geometry.dispose());
      textures.forEach((texture) => texture.dispose());
      materials.forEach((material) => material.dispose());
      this.scenery.group.removeFromParent();
      this.scenery = undefined;
    }
    this.shadows.geometry.dispose();
    const shadowMaterial = this.shadows.material as THREE.MeshBasicMaterial;
    shadowMaterial.alphaMap?.dispose();
    shadowMaterial.dispose();
    this.assets.dispose();
    this.renderer.dispose();
  }

  remotePosition = (id: number): THREE.Vector3 | undefined => this.remotes.get(id)?.position;

  /** What the other players need to draw this one. */
  localState(avatar: number): RunnerState {
    return { s: this.lapPosition(), laneOffset: this.playerLane, speed: this.playerSpeed, dance: this.dancing, avatar, finished: this.finished };
  }

  update(dt: number, telemetry: RunnerTelemetry, options: { dance: boolean; stopped: boolean; inspecting: boolean }): RaceHud {
    const safeDt = Math.min(Math.max(dt, 0), 0.08);
    this.playerSpeed = options.stopped ? 0 : playerSpeedFromTelemetry(telemetry);
    this.dancing = options.dance;
    this.playerDistance += this.playerSpeed * safeDt;
    this.playerLane = approach(this.playerLane, this.targetLane, safeDt, 0.2);
    // Looking around the map goes round and round; only a race has a finish.
    this.inspecting = options.inspecting;
    if (!options.inspecting) this.finished ||= this.playerDistance >= this.map.length;
    this.started ||= options.inspecting || this.playerSpeed > START_SPEED;
    this.step(safeDt);
    return {
      distance: this.lapPosition(),
      speed: this.playerSpeed,
      cadence: telemetry.cadenceSpm,
      place: this.place,
      runners: this.runnerCount,
      progress01: Math.min(1, this.lapPosition() / this.map.length),
      zone: zoneAt(this.playerDistance).name,
      finished: this.finished,
    };
  }

  /** Draw calls of the last frame, and the GPU that drew it. */
  stats(): { drawCalls: number; renderer: string } {
    const gl = this.renderer.getContext();
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      drawCalls: this.renderer.info.render.calls,
      renderer: String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
    };
  }

  resize = (): void => {
    const host = this.canvas.parentElement ?? this.canvas;
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    if (this.scenery) this.renderer.render(this.scene, this.camera);
  };

  private makeWorld(): TrailWorld {
    const course = this.map.course();
    // A pool of eight: two rivals to race, two more going the same way, four coming the other way.
    return new TrailWorld({
      course,
      goal: course.length,
      referenceSpeed: 3,
      seed: 14,
      rivals: RIVALS.slice(0, 2),
      joggers: 2,
      oncoming: 4,
      spectators: [],
      catchUp: 0.035,
      windowBehind: 25,
      respawnAhead: [140, 165],
      oncomingLane: 2.2,
      makeWay: 0.6,
    });
  }

  /** While inspecting, what is shown and shared stays within one lap, so nothing reads as a finish. */
  private lapPosition(): number {
    return this.inspecting ? wrap(this.playerDistance, this.map.length) : this.playerDistance;
  }

  /** Moves everyone else, poses every runner and draws one frame. */
  private step(dt: number): void {
    if (!this.scenery) return;
    this.scenery.update(dt);
    this.world.update(this.started ? dt : 0, { distance: this.playerDistance, lane: this.playerLane, speed: this.playerSpeed });
    this.shadows.count = 0;
    if (this.playerRig) this.pose(this.playerRig, dt, this.playerDistance, this.playerLane, this.playerSpeed, 1, this.dancing);
    this.stepRemotes(dt);
    this.stepNpcs(dt);
    this.shadows.instanceMatrix.needsUpdate = true;
    this.followPlayer();
    this.renderer.render(this.scene, this.camera);
    this.refreshStandings();
  }

  private stepNpcs(dt: number): void {
    // Real players take the place of ambient runners, so the number of figures stays the same.
    let hidden = [...this.remotes.values()].filter((r) => r.rig).length;
    for (const npc of this.world.npcs) {
      const rig = this.npcRigs.get(npc.id);
      if (!rig) continue;
      const replaced = npc.role !== 'rival' && hidden > 0;
      if (replaced) hidden -= 1;
      const ahead = lapDelta(this.playerDistance, npc.distance, this.map.length);
      rig.root.visible = !replaced && ahead > -DRAW_BEHIND && ahead < DRAW_AHEAD;
      if (rig.root.visible)
        this.pose(rig, dt, npc.s, npc.lane, this.started ? this.npcSpeed(npc.gait, npc) : 0, npc.role === 'oncoming' ? -1 : 1, npc.gait === 'cheer');
    }
  }

  private npcSpeed(gait: NpcGait, npc: Npc): number {
    return gait === 'idle' || gait === 'cheer' ? 0 : Math.abs(npc.speed);
  }

  private stepRemotes(dt: number): void {
    const now = performance.now();
    for (const remote of this.remotes.values()) {
      if (!remote.rig) continue;
      const { state } = remote;
      // Carry on at the last speed for a moment, then wait for news.
      const expected = state.s + state.speed * Math.min((now - remote.receivedAt) / 1000, 0.4);
      const jumped = Math.abs(expected - remote.shownS) > 10;
      remote.shownS = jumped ? expected : approach(remote.shownS, expected, dt, 0.12);
      remote.shownLane = approach(remote.shownLane, state.laneOffset, dt, 0.12);
      this.map.place(remote.shownS, remote.shownLane, remote.position);
      const ahead = lapDelta(this.playerDistance, remote.shownS, this.map.length);
      remote.rig.root.visible = ahead > -DRAW_BEHIND && ahead < DRAW_AHEAD;
      if (remote.rig.root.visible) this.pose(remote.rig, dt, remote.shownS, remote.shownLane, state.speed, 1, state.dance);
    }
  }

  private pose(rig: CharacterRig, dt: number, s: number, lane: number, speed: number, facing: 1 | -1, dancing: boolean): void {
    const frame = this.map.frameAt(s);
    rig.root.position.copy(frame.pos).addScaledVector(frame.right, lane);
    rig.root.rotation.y = Math.atan2(frame.tangent.x * facing, frame.tangent.z * facing);
    rig.update(dt, speed, dancing);
    const slot = this.shadowSlot;
    slot.position.copy(rig.root.position);
    slot.position.y += 0.03;
    slot.lookAt(this.point.copy(slot.position).add(frame.tangent));
    slot.scale.set(0.95, 1, 0.95);
    slot.updateMatrix();
    this.shadows.setMatrixAt(this.shadows.count++, slot.matrix);
  }

  private followPlayer(): void {
    // The camera rides the road itself, so it stays inside the tunnel and over the bridge.
    // At the finish it swings round to the front, to watch the dance.
    const behind = this.finished ? 5 : -6.2;
    this.map.place(this.playerDistance + behind, this.playerLane * 0.6, this.camera.position);
    this.camera.position.y += this.finished ? 2 : 3;
    this.map.place(this.playerDistance + (this.finished ? 0 : 7), this.playerLane * (this.finished ? 1 : 0.4), this.look);
    this.look.y += 1.05;
    this.camera.lookAt(this.look);
    this.camera.updateMatrixWorld();
  }

  private refreshStandings(): void {
    // Against the rivals the finishing times decide; other players only report how far they are.
    const standings = this.world.standings();
    const localPlace = standings.find((entry) => entry.id === 'player')?.place ?? 1;
    const remoteDistances = new Map<number, number>();
    for (const [id, remote] of this.remotes) remoteDistances.set(id, remote.state.s);
    const { place, runners } = computeStandings({
      localPlace,
      localCount: standings.length,
      playerDistance: this.playerDistance,
      finished: this.finished,
      myFinishOrder: this.myFinishOrder,
      remotes: remoteDistances,
      finishOrders: this.finishOrders,
    });
    this.place = place;
    this.runnerCount = runners;
  }
}
