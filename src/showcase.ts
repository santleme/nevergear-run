import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { bindPageLifecycle } from './game/pageLifecycle.ts';

type Mode = 'characters' | 'environment';

type AssetSample = {
  id: string;
  title: string;
  pack: string;
  file: string;
  size: string;
  note: string;
  detail: string;
  source: string;
  targetHeight: number;
  autoLoad?: boolean;
  animates?: boolean;
  pixelFilter?: boolean;
};

type LoadedSample = {
  sample: AssetSample;
  slot: THREE.Group;
  mixer?: THREE.AnimationMixer;
};

const BASE = (import.meta.env?.BASE_URL ?? '/').replace(/\/?$/, '/');

const samples: Record<Mode, { title: string; foot: string; ground: string; sky: string; items: AssetSample[] }> = {
  characters: {
    title: 'Corredores · amostras reais',
    foot: 'Mini e Blocky entram primeiro. KayKit e 100Avatars só carregam ao adicioná-los ao palco.',
    ground: '#91bd6e',
    sky: '#9ed5e3',
    items: [
      {
        id: 'mini',
        title: 'Mini Characters',
        pack: 'Kenney · v2.0 · CC0',
        file: `${BASE}assets/showcase/kenney-mini/character-male-a.glb`,
        size: '245 KB + atlas 11 KB',
        note: 'Silhueta pequena e amigável, próxima de um Mii. Bom ponto de partida para o corredor principal.',
        detail: '32 clips · walk e sprint',
        source: 'https://kenney.nl/assets/mini-characters',
        targetHeight: 1.65,
        autoLoad: true,
        animates: true,
      },
      {
        id: 'blocky',
        title: 'Blocky Characters',
        pack: 'Kenney · v2.0 · CC0',
        file: `${BASE}assets/showcase/kenney-blocky/character-a.glb`,
        size: '114 KB + atlas 20 KB',
        note: 'Volumes cúbicos e leitura forte de longe; a opção mais leve para vários corredores.',
        detail: '27 clips · rig por peças',
        source: 'https://kenney.nl/assets/blocky-characters',
        targetHeight: 1.72,
        autoLoad: true,
        animates: true,
      },
      {
        id: 'kaykit',
        title: 'Adventurers · Knight',
        pack: 'KayKit · v1.0 · CC0',
        file: `${BASE}assets/showcase/kaykit-adventurers/Knight.glb`,
        size: '3.66 MB',
        note: 'Mais detalhado e com tema de fantasia; compara o acabamento com os modelos de brinquedo.',
        detail: 'GLB rigged · clips do pack',
        source: 'https://github.com/KayKit-Game-Assets/KayKit-Character-Pack-Adventures-1.0',
        targetHeight: 1.78,
        animates: true,
      },
      {
        id: 'avatar',
        title: 'Crimsom · 100Avatars',
        pack: 'Polygonal Mind · R1 · VRM · CC0',
        file: `${BASE}assets/showcase/100avatars/100Avatars_001_Crimsom.vrm`,
        size: '1.65 MB',
        note: 'Avatar estilizado com corpo humanoide VRM; oferece mais identidade pessoal que o visual geométrico.',
        detail: 'VRM original · sem clip',
        source: 'https://github.com/PolygonalMind/100Avatars',
        targetHeight: 1.72,
      },
    ],
  },
  environment: {
    title: 'Trilha · amostras reais',
    foot: 'Uma árvore por pack, mantida na mesma luz e escala para comparar a linguagem visual do cenário.',
    ground: '#87b966',
    sky: '#a9dce5',
    items: [
      {
        id: 'nature',
        title: 'Oak',
        pack: 'Kenney Nature Kit · CC0',
        file: `${BASE}assets/showcase/kenney-nature/tree_oak.glb`,
        size: '14.6 KB',
        note: 'Forma simples e cor chapada; aguenta cópias repetidas sem chamar mais atenção que a pista.',
        detail: 'GLB original · 1 peça do pack',
        source: 'https://kenney.nl/assets/nature-kit',
        targetHeight: 2.55,
        autoLoad: true,
      },
      {
        id: 'kaykit-forest',
        title: 'Tree 1A · Color 1',
        pack: 'KayKit Forest Nature · CC0',
        file: `${BASE}assets/showcase/kaykit-forest/Tree_1_A_Color1.glb`,
        size: '67.5 KB',
        note: 'Folhagem em camadas e atlas de cor. Esta é uma peça extraída de um modelo composto para manter a amostra pequena.',
        detail: 'Recorte 3D · 1 peça do pack',
        source: 'https://kaylousberg.itch.io/kaykit-forest',
        targetHeight: 2.55,
        autoLoad: true,
      },
      {
        id: 'scitizia',
        title: 'Pinheiro',
        pack: 'Scitizia Nature 64 · CC0',
        file: `${BASE}assets/showcase/scitizia/pinheiro.glb`,
        size: '10.2 KB',
        note: 'Árvore angular com sombreado assado; puxa a trilha para o visual N64/PS1.',
        detail: 'GLB original · filtro pixel nesta vista',
        source: 'https://github.com/kayquer/scitizia-natureza-64',
        targetHeight: 2.65,
        autoLoad: true,
        pixelFilter: true,
      },
    ],
  },
};

const viewerElement = document.querySelector<HTMLElement>('#viewer');
const canvasElement = document.querySelector<HTMLCanvasElement>('#asset-scene');
const statusElement = document.querySelector<HTMLElement>('#load-status');
const stageTitleElement = document.querySelector<HTMLElement>('#stage-title');
const stageCountElement = document.querySelector<HTMLElement>('#stage-count');
const stageFootElement = document.querySelector<HTMLElement>('#stage-foot');
const assetGridElement = document.querySelector<HTMLElement>('#asset-grid');
const modeButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-mode]')];
const resetButton = document.querySelector<HTMLButtonElement>('#reset-view');

if (!viewerElement || !canvasElement || !statusElement || !stageTitleElement || !stageCountElement || !stageFootElement || !assetGridElement) {
  throw new Error('Asset showcase elements are missing.');
}

const viewer = viewerElement;
const canvas = canvasElement;
const status = statusElement;
const stageTitle = stageTitleElement;
const stageCount = stageCountElement;
const stageFoot = stageFootElement;
const assetGrid = assetGridElement;

const scene = new THREE.Scene();
scene.background = new THREE.Color(samples.characters.sky);
const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 100);

function setStatus(message: string, visible = true): void {
  status.textContent = message;
  status.hidden = !visible;
}

function createRenderer(): THREE.WebGLRenderer | undefined {
  try {
    const next = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false });
    next.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    next.outputColorSpace = THREE.SRGBColorSpace;
    next.toneMapping = THREE.ACESFilmicToneMapping;
    next.toneMappingExposure = 1.12;
    next.shadowMap.enabled = true;
    next.shadowMap.type = THREE.PCFShadowMap;
    return next;
  } catch (error) {
    console.error('Falha ao iniciar WebGL no comparador de assets', error);
    setStatus('Não foi possível iniciar o WebGL neste navegador.');
    modeButtons.forEach((button) => {
      button.disabled = true;
    });
    if (resetButton) resetButton.disabled = true;
    return undefined;
  }
}

const maybeRenderer = createRenderer();
if (maybeRenderer) {
  initShowcase(maybeRenderer);
}

function initShowcase(renderer: THREE.WebGLRenderer): void {
const hemisphere = new THREE.HemisphereLight(0xe2f7ff, 0x68894f, 2.25);
scene.add(hemisphere);

const sunlight = new THREE.DirectionalLight(0xfff4d3, 3.3);
sunlight.position.set(-4.5, 9, 6);
sunlight.castShadow = true;
sunlight.shadow.mapSize.set(1024, 1024);
sunlight.shadow.camera.left = -14;
sunlight.shadow.camera.right = 14;
sunlight.shadow.camera.top = 12;
sunlight.shadow.camera.bottom = -12;
scene.add(sunlight);

const fill = new THREE.DirectionalLight(0xcde8ff, 1);
fill.position.set(6, 4, -6);
scene.add(fill);

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(200, 200),
  new THREE.MeshStandardMaterial({ color: samples.characters.ground, roughness: 1 }),
);
ground.rotation.x = -Math.PI / 2;
ground.position.y = -0.06;
ground.receiveShadow = true;
scene.add(ground);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.enablePan = false;
controls.minDistance = 4;
controls.maxDistance = 22;
controls.maxPolarAngle = Math.PI * 0.49;
controls.target.set(0, 0.8, 0);

const loader = new GLTFLoader();
const loadedSamples: LoadedSample[] = [];
const pendingSamples = new Set<string>();
const failedSamples = new Set<string>();
let activeMode: Mode = 'characters';
let renderedMode: Mode | undefined;
let loadGeneration = 0;
let frameId = 0;

function disposeObject(root: THREE.Object3D): void {
  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    node.geometry.dispose();

    const materials = Array.isArray(node.material) ? node.material : [node.material];
    materials.forEach((material) => {
      Object.values(material).forEach((value) => {
        if (value instanceof THREE.Texture) value.dispose();
      });
      material.dispose();
    });
  });
}

function clearSamples(): void {
  loadedSamples.forEach(({ slot, mixer }) => {
    mixer?.stopAllAction();
    scene.remove(slot);
    disposeObject(slot);
  });
  loadedSamples.length = 0;
}

function fitSample(model: THREE.Group, sample: AssetSample): void {
  model.updateWorldMatrix(true, true);
  const bounds = new THREE.Box3().setFromObject(model);
  const size = bounds.getSize(new THREE.Vector3());
  const height = Math.max(size.y, 0.001);
  model.scale.setScalar(sample.targetHeight / height);
  model.updateWorldMatrix(true, true);

  const scaledBounds = new THREE.Box3().setFromObject(model);
  const center = scaledBounds.getCenter(new THREE.Vector3());
  model.position.x -= center.x;
  model.position.y -= scaledBounds.min.y;
  model.position.z -= center.z;
  model.updateWorldMatrix(true, true);

  model.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    node.castShadow = true;
    node.receiveShadow = true;
    if (!sample.pixelFilter) return;

    const materials = Array.isArray(node.material) ? node.material : [node.material];
    materials.forEach((material) => {
      Object.values(material).forEach((value) => {
        if (!(value instanceof THREE.Texture)) return;
        value.magFilter = THREE.NearestFilter;
        value.minFilter = THREE.NearestMipmapNearestFilter;
        value.generateMipmaps = true;
        value.needsUpdate = true;
      });
    });
  });
}

function makeSlot(sample: AssetSample, model: THREE.Group): LoadedSample {
  fitSample(model, sample);

  const slot = new THREE.Group();
  slot.name = sample.id;
  slot.add(model);

  const plinthMaterial = new THREE.MeshStandardMaterial({
    color: activeMode === 'characters' ? '#d6c798' : '#c1cf9c',
    roughness: 0.94,
  });
  const plinth = new THREE.Mesh(new THREE.CylinderGeometry(0.84, 0.94, 0.13, 40), plinthMaterial);
  plinth.position.y = 0.005;
  plinth.receiveShadow = true;
  slot.add(plinth);

  scene.add(slot);
  return { sample, slot };
}

function layoutSamples(): void {
  const width = viewer.clientWidth;
  const mobile = width < 640;
  const columns = Math.max(1, mobile ? Math.min(2, loadedSamples.length) : loadedSamples.length);
  const rows = Math.ceil(loadedSamples.length / columns);
  const spacingX = mobile ? 2.65 : 3.0;
  const spacingZ = mobile ? 2.8 : 0;
  const totalWidth = Math.max((columns - 1) * spacingX + 2.0, 2.0);
  const fov = THREE.MathUtils.degToRad(camera.fov);
  const horizontalDistance = (totalWidth * 0.5) / (Math.tan(fov * 0.5) * camera.aspect);
  const verticalDistance = 2.0 / Math.tan(fov * 0.5);
  const distance = Math.max(horizontalDistance, verticalDistance, 5.5) * 1.12;
  const centerZ = rows > 1 ? -((rows - 1) * spacingZ) / 2 : 0;
  const centerY = activeMode === 'characters' ? 0.82 : 1.15;

  loadedSamples.forEach((asset, index) => {
    const column = mobile ? index % columns : index;
    const row = mobile ? Math.floor(index / columns) : 0;
    asset.slot.position.set((column - (columns - 1) / 2) * spacingX, 0, -row * spacingZ);
  });

  controls.target.set(0, centerY, centerZ);
  camera.position.set(0, centerY + distance * 0.15, centerZ + distance);
  camera.lookAt(controls.target);
  camera.updateProjectionMatrix();
  controls.update();
}

function updateStageCount(): void {
  stageCount.textContent = loadedSamples.length + ' de ' + samples[activeMode].items.length + ' modelos no palco';
}

function removeSample(id: string): void {
  const index = loadedSamples.findIndex((asset) => asset.sample.id === id);
  if (index < 0) return;
  const [asset] = loadedSamples.splice(index, 1);
  asset.mixer?.stopAllAction();
  scene.remove(asset.slot);
  disposeObject(asset.slot);
  layoutSamples();
  renderCards(samples[activeMode].items);
  updateStageCount();
}

function syncCardButtons(items: AssetSample[]): void {
  for (const sample of items) {
    const button = assetGrid.querySelector<HTMLButtonElement>(`[data-toggle="${sample.id}"]`);
    if (!button) continue;
    const loaded = loadedSamples.some((asset) => asset.sample.id === sample.id);
    const pending = pendingSamples.has(sample.id);
    button.setAttribute('aria-pressed', String(loaded));
    button.disabled = pending;
    button.textContent = pending
      ? 'Carregando…'
      : loaded
        ? 'Remover do palco'
        : failedSamples.has(sample.id)
          ? 'Tentar de novo'
          : 'Adicionar ao palco';
  }
}

function renderCards(items: AssetSample[]): void {
  if (renderedMode === activeMode && assetGrid.children.length === items.length) {
    syncCardButtons(items);
    return;
  }
  renderedMode = activeMode;
  assetGrid.innerHTML = items.map((sample, index) => (
    '<article class="asset-card" data-card="' + sample.id + '">' +
      '<span class="asset-index">AMOSTRA ' + String(index + 1).padStart(2, '0') + ' · CC0</span>' +
      '<h2>' + sample.title + '</h2>' +
      '<span class="pack-name">' + sample.pack + '</span>' +
      '<p class="asset-note">' + sample.note + '</p>' +
      '<div class="asset-meta"><span>' + sample.size + '</span><span>' + sample.detail + '</span></div>' +
      '<button class="toggle-asset" type="button" data-toggle="' + sample.id + '" aria-pressed="false"></button>' +
      '<a href="' + sample.source + '" target="_blank" rel="noreferrer">Abrir origem ↗</a>' +
    '</article>'
  )).join('');

  assetGrid.querySelectorAll<HTMLButtonElement>('[data-toggle]').forEach((button) => {
    button.addEventListener('click', () => {
      const sample = samples[activeMode].items.find((item) => item.id === button.dataset.toggle);
      if (!sample || pendingSamples.has(sample.id)) return;
      if (loadedSamples.some((asset) => asset.sample.id === sample.id)) removeSample(sample.id);
      else loadSample(sample, loadGeneration);
    });
  });
  syncCardButtons(items);
}

function loadSample(sample: AssetSample, generation: number): void {
  pendingSamples.add(sample.id);
  failedSamples.delete(sample.id);
  renderCards(samples[activeMode].items);
  setStatus('Carregando ' + sample.title + '…');

  loader.load(
    sample.file,
    (gltf) => {
      if (generation !== loadGeneration) {
        disposeObject(gltf.scene);
        return;
      }

      const result = makeSlot(sample, gltf.scene);
      const clip = gltf.animations.find((candidate) => /sprint|run|jog/i.test(candidate.name))
        ?? gltf.animations.find((candidate) => /walk/i.test(candidate.name))
        ?? gltf.animations.find((candidate) => /idle/i.test(candidate.name));
      if (clip && sample.animates && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        result.mixer = new THREE.AnimationMixer(gltf.scene);
        result.mixer.clipAction(clip).play();
      }

      loadedSamples.push(result);
      const order = new Map(samples[activeMode].items.map((item, index) => [item.id, index]));
      loadedSamples.sort((left, right) => (order.get(left.sample.id) ?? 0) - (order.get(right.sample.id) ?? 0));
      pendingSamples.delete(sample.id);
      failedSamples.delete(sample.id);
      layoutSamples();
      renderCards(samples[activeMode].items);
      updateStageCount();
      if (pendingSamples.size) {
        const pendingNames = samples[activeMode].items
          .filter((item) => pendingSamples.has(item.id))
          .map((item) => item.title)
          .join(', ');
        setStatus('Carregando ' + pendingNames + '…');
      } else {
        setStatus('', false);
      }
    },
    undefined,
    (error) => {
      if (generation !== loadGeneration) return;
      console.error('Falha ao carregar ' + sample.file, error);
      pendingSamples.delete(sample.id);
      failedSamples.add(sample.id);
      renderCards(samples[activeMode].items);
      setStatus('Não foi possível abrir ' + sample.title + '. Você pode tentar de novo no cartão.');
    },
  );
}

function loadMode(mode: Mode): void {
  activeMode = mode;
  loadGeneration += 1;
  const generation = loadGeneration;
  const config = samples[mode];

  clearSamples();
  pendingSamples.clear();
  failedSamples.clear();
  scene.background = new THREE.Color(config.sky);
  scene.fog = new THREE.Fog(config.sky, 18, 46);
  (ground.material as THREE.MeshStandardMaterial).color.set(config.ground);
  stageTitle.textContent = config.title;
  stageFoot.textContent = config.foot;
  stageCount.textContent = '0 de ' + config.items.length + ' modelos no palco';
  renderCards(config.items);
  modeButtons.forEach((button) => {
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  });
  setStatus('Carregando amostras leves…');

  const initialSamples = config.items.filter((item) => item.autoLoad);
  initialSamples.forEach((sample) => loadSample(sample, generation));
  if (!initialSamples.length) setStatus('', false);
}

function resize(): void {
  const width = viewer.clientWidth;
  const height = viewer.clientHeight;
  if (!width || !height) return;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  if (loadedSamples.length) layoutSamples();
}

const resizeObserver = new ResizeObserver(resize);
resizeObserver.observe(viewer);
resize();
window.addEventListener('resize', resize);

modeButtons.forEach((button) => {
  button.addEventListener('click', () => {
    const mode = button.dataset.mode;
    if (mode === 'characters' || mode === 'environment') loadMode(mode);
  });
});

resetButton?.addEventListener('click', () => {
  layoutSamples();
});

const requestedMode = new URLSearchParams(location.search).get('mode');
loadMode(requestedMode === 'environment' ? 'environment' : 'characters');

let pagePaused = false;

function animate(): void {
  if (pagePaused) {
    frameId = 0;
    return;
  }
  frameId = requestAnimationFrame(animate);
  const now = performance.now();
  const delta = Math.min(Math.max((now - previousFrameTime) / 1000, 0), 0.05);
  previousFrameTime = now;
  loadedSamples.forEach((asset) => asset.mixer?.update(delta));
  controls.update();
  renderer.render(scene, camera);
}
bindPageLifecycle(window, {
  pause() {
    pagePaused = true;
    if (frameId) {
      cancelAnimationFrame(frameId);
      frameId = 0;
    }
  },
  resume() {
    pagePaused = false;
    previousFrameTime = performance.now();
    resize();
    if (!frameId) animate();
  },
  dispose() {
    loadGeneration += 1;
    resizeObserver.disconnect();
    window.removeEventListener('resize', resize);
    clearSamples();
    disposeObject(ground);
    controls.dispose();
    renderer.dispose();
  },
});
let previousFrameTime = performance.now();
animate();
}

