import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import { Vector3 } from 'three';
import { framingAdvice, HeadWarning, upsideDown, type FramingAdvice } from './detector/framing.ts';
import type { PoseSnapshot } from './detector/types.ts';
import { RunPipeline } from './pipeline.ts';
import { watchCamera } from './vision/cameraFeed.ts';
import { createPoseLandmarker } from './vision/createLandmarker.ts';
import { CHARACTERS, DEFAULT_APPEARANCE, type Appearance } from './game/characters.ts';
import { TrailScene, type RaceHud, type RunnerTelemetry } from './game/trailScene.ts';
import { ArmsUp } from './game/gestures.ts';
import { bindPageLifecycle } from './game/pageLifecycle.ts';
import { DEFAULT_WEIGHT_KG, SessionStats } from './game/session.ts';
import { NetClient } from './net/client.ts';
import { packAppearance, SEND_HZ } from './net/protocol.ts';
import { RelayVoiceBridge } from './net/voiceBridge.ts';
import { ProximityVoice } from './voice/proximityVoice.ts';
import type { PlayerPose3D } from './voice/types.ts';
import { ZONES } from './trail/map.ts';
import { formatReport, validateTrail } from './trail/validate.ts';

const element = <T extends HTMLElement>(id: string) => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Elemento obrigatório ausente: #${id}`);
  return found as T;
};

const canvas = element<HTMLCanvasElement>('trail-canvas');
const video = element<HTMLVideoElement>('camera-video');
const cameraButton = element<HTMLButtonElement>('camera-button');
const cameraStatus = element<HTMLElement>('camera-status');
const assetStatus = element<HTMLElement>('asset-status');
const gaitStatus = element<HTMLElement>('gait-status');
const distanceOutput = element<HTMLElement>('distance-output');
const speedOutput = element<HTMLElement>('speed-output');
const cadenceOutput = element<HTMLElement>('cadence-output');
const placeOutput = element<HTMLElement>('place-output');
const progressBar = element<HTMLElement>('race-progress');
const finishStatus = element<HTMLElement>('finish-status');
const zoneOutput = element<HTMLElement>('zone-output');
const endButton = element<HTMLButtonElement>('end-button');
const summaryPanel = element<HTMLElement>('summary');
const summaryMeasured = element<HTMLElement>('summary-measured');
const summaryEstimated = element<HTMLElement>('summary-estimated');
const summaryNote = element<HTMLElement>('summary-note');
const weightInput = element<HTMLInputElement>('weight-input');
const joinButton = element<HTMLButtonElement>('join-button');
const micButton = element<HTMLButtonElement>('mic-button');
const netStatus = element<HTMLElement>('net-status');
const reportOutput = element<HTMLElement>('report-output');
const query = new URLSearchParams(location.search);
/** `?trailPreview=1` or `?s=250`: look around the map from the real player camera, without a race. */
const preview = query.has('trailPreview') || query.has('s') || query.has('validate');
const appearanceForm = element<HTMLFieldSetElement>('appearance-form');
const characterSelect = element<HTMLSelectElement>('character-choice');

const pipeline = new RunPipeline();
const headWarning = new HeadWarning();
const ADVICE: Record<FramingAdvice, string> = {
  'no-body': 'Apareça na câmera com os dois ombros',
  'too-close': 'Afaste-se da câmera',
  headroom: 'Incline a câmera para cima ou afaste-se',
  'too-far': 'Chegue mais perto',
  'off-center': 'Vá para o meio da imagem',
};
const CAMERA_READY_STATUS = 'Câmera ligada · a imagem fica neste dispositivo';
const MAX_CONSECUTIVE_FRAME_ERRORS = 3;

let stage: TrailScene | undefined;
let pageDisposed = false;
let pagePaused = false;
let frameId = 0;
let landmarker: PoseLandmarker | undefined;
let stream: MediaStream | undefined;
let feed: ReturnType<typeof watchCamera> | undefined;
let cameraOn = false;
let cameraPending = false;
let cameraStartToken = 0;
let consecutiveFrameErrors = 0;
let manualRun = false;
let previousFrame = performance.now();
let lastHudUpdate = 0;
let lastSend = 0;
let lastVoiceTick = 0;
let session = new SessionStats();
let lastHud: RaceHud | undefined;
let ended = false;
let finishedAt: number | undefined;
let armsUp = false;
let net: NetClient | undefined;
let voice: ProximityVoice | undefined;
let voiceBridge: RelayVoiceBridge | undefined;
const arms = new ArmsUp();
const NO_PLAYER: RunnerTelemetry = {
  gait: 'still',
  cadenceSpm: 0,
  speed01: 0,
  speedMps: 0,
  trackingState: 'lost',
  coasting: false,
};
let telemetry = NO_PLAYER;

const laneButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-lane]')];

function buildChoices(): void {
  characterSelect.innerHTML = CHARACTERS.map(({ id, label }) => `<option value="${id}">${label}</option>`).join('');
  characterSelect.value = DEFAULT_APPEARANCE.character;
}

function readAppearance(): Appearance {
  return { character: CHARACTERS.find(({ id }) => id === characterSelect.value)?.id ?? DEFAULT_APPEARANCE.character };
}

function updateAppearance(): void {
  stage?.setAppearance(readAppearance());
}

function showHud(hud: RaceHud, now: number): void {
  if (now - lastHudUpdate < 100) return;
  lastHudUpdate = now;
  distanceOutput.textContent = Math.floor(hud.distance).toLocaleString('pt-BR');
  speedOutput.textContent = hud.speed.toFixed(1).replace('.', ',');
  cadenceOutput.textContent = String(Math.round(hud.cadence));
  placeOutput.textContent = `${hud.place}º / ${hud.runners}`;
  zoneOutput.textContent = hud.zone;
  progressBar.style.transform = `scaleX(${hud.progress01})`;
  finishStatus.textContent = hud.finished ? 'CHEGADA · corrida concluída' : `${Math.round(hud.progress01 * 100)}% DA PROVA`;
}

function setStateLabel(): void {
  if (manualRun) {
    gaitStatus.textContent = 'PRÉVIA DE CORRIDA';
    gaitStatus.dataset.gait = 'run';
    return;
  }
  if (telemetry.trackingState === 'lost' || telemetry.trackingState === 'calibrating') {
    gaitStatus.textContent = cameraOn ? 'PROCURANDO VOCÊ' : 'CÂMERA DESLIGADA';
    gaitStatus.dataset.gait = 'still';
    return;
  }
  const names = { still: 'PARADO', walk: 'ANDANDO', run: 'CORRENDO' };
  gaitStatus.textContent = names[telemetry.gait];
  gaitStatus.dataset.gait = telemetry.gait;
}

function setCameraStatus(text: string): void {
  if (cameraStatus.textContent !== text) cameraStatus.textContent = text;
}

function handleSnapshot(now: number): void {
  if (!landmarker) return;
  const result = landmarker.detectForVideo(video, now);
  consecutiveFrameErrors = 0;
  const snapshot: PoseSnapshot = {
    timestampMs: now,
    landmarks: result.landmarks[0] ?? [],
    worldLandmarks: result.worldLandmarks[0] ?? [],
    trackingState: 'tracked',
    bodyConfidence: 1,
    frameWidth: video.videoWidth,
    frameHeight: video.videoHeight,
  };
  const clean = upsideDown(snapshot) ? { ...snapshot, landmarks: [], worldLandmarks: [] } : snapshot;
  const run = pipeline.update(clean);
  armsUp = arms.update(clean.landmarks, now);
  const advice = framingAdvice(clean);
  setCameraStatus(
    headWarning.update(clean)
      ? 'Sua cabeça saiu da imagem'
      : advice
        ? ADVICE[advice]
        : CAMERA_READY_STATUS,
  );
  telemetry = {
    gait: run.locomotion.gait,
    cadenceSpm: run.continuous.periodicity01 >= 0.3 ? run.continuous.cadenceSpm : 0,
    speed01: run.controls.sprintSpeed01,
    speedMps: run.continuous.smoothedSpeedMps,
    trackingState: run.controls.trackingState,
    coasting: run.locomotion.coasting,
  };
  setStateLabel();
}

/** A camera that stops delivering frames leaves nobody to measure: the last reading must not keep running. */
function dropStaleReading(now: number): void {
  if (telemetry === NO_PLAYER || !feed?.stale(now)) return;
  telemetry = NO_PLAYER;
  armsUp = false;
  arms.reset();
  headWarning.reset();
  setStateLabel();
}

async function startCamera(): Promise<void> {
  if (typeof video.requestVideoFrameCallback !== 'function') {
    setCameraStatus('Seu navegador não suporta requestVideoFrameCallback.');
    return;
  }
  const token = ++cameraStartToken;
  cameraPending = true;
  cameraButton.disabled = true;
  setCameraStatus('Pedindo acesso à câmera…');
  let nextStream: MediaStream | undefined;
  let nextLandmarker: PoseLandmarker | undefined;
  try {
    nextStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    });
    if (token !== cameraStartToken) {
      nextStream.getTracks().forEach((track) => track.stop());
      return;
    }
    video.srcObject = nextStream;
    await video.play();
    nextLandmarker = await createPoseLandmarker();
    if (token !== cameraStartToken) {
      nextStream.getTracks().forEach((track) => track.stop());
      nextLandmarker.close();
      video.srcObject = null;
      return;
    }
    const track = nextStream.getVideoTracks()[0];
    // An `ended` that fired while the model loaded will not fire again.
    if (!track || track.readyState === 'ended') throw new Error('a câmera foi desconectada');
    pipeline.reset();
    arms.reset();
    headWarning.reset();
    consecutiveFrameErrors = 0;
    telemetry = NO_PLAYER;
    stream = nextStream;
    landmarker = nextLandmarker;
    feed = watchCamera(video, track, {
      frame: handleSnapshot,
      ended: () => {
        stopCamera();
        setCameraStatus('A câmera foi desconectada · ligue novamente para continuar');
      },
      error: (error) => {
        consecutiveFrameErrors += 1;
        if (consecutiveFrameErrors < MAX_CONSECUTIVE_FRAME_ERRORS) return;
        stopCamera();
        setCameraStatus(`A detecção parou: ${error instanceof Error ? error.message : error}`);
      },
    });
    cameraOn = true;
    cameraButton.textContent = 'Desligar câmera';
    setCameraStatus(CAMERA_READY_STATUS);
    setStateLabel();
  } catch (error) {
    feed?.stop();
    feed = undefined;
    nextStream?.getTracks().forEach((track) => track.stop());
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    video.pause();
    video.srcObject = null;
    nextLandmarker?.close();
    if (landmarker !== nextLandmarker) landmarker?.close();
    landmarker = undefined;
    cameraOn = false;
    armsUp = false;
    arms.reset();
    headWarning.reset();
    if (token !== cameraStartToken) return;
    cameraButton.textContent = 'Ligar câmera';
    setCameraStatus(`Não foi possível ligar a câmera: ${error instanceof Error ? error.message : error}`);
    setStateLabel();
  } finally {
    if (token === cameraStartToken) {
      cameraPending = false;
      cameraButton.disabled = false;
    }
  }
}

function stopCamera(): void {
  cameraStartToken += 1;
  cameraPending = false;
  cameraOn = false;
  armsUp = false;
  consecutiveFrameErrors = 0;
  feed?.stop();
  feed = undefined;
  stream?.getTracks().forEach((track) => track.stop());
  stream = undefined;
  video.pause();
  video.srcObject = null;
  landmarker?.close();
  landmarker = undefined;
  pipeline.reset();
  arms.reset();
  headWarning.reset();
  telemetry = NO_PLAYER;
  cameraButton.disabled = false;
  cameraButton.textContent = 'Ligar câmera';
  setCameraStatus('Câmera desligada');
  setStateLabel();
}

cameraButton.addEventListener('click', () => {
  if (cameraOn) stopCamera();
  else void startCamera();
});

characterSelect.addEventListener('change', updateAppearance);

laneButtons.forEach((button) => {
  button.addEventListener('click', () => {
    const lane = Number(button.dataset.lane);
    if (lane === -1 || lane === 0 || lane === 1) stage?.moveLane(lane);
  });
});

function jump(distance: number): void {
  stage?.jumpTo(distance);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'SELECT' ||
    target.tagName === 'TEXTAREA'
  );
}

function parseStartDistance(): number {
  const parsed = Number(query.get('s') ?? 20);
  return Number.isFinite(parsed) ? parsed : 20;
}

window.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey || isEditableTarget(event.target)) return;
  if (preview) {
    const zone = ZONES[Number(event.key) - 1];
    if (zone) jump(zone.from + 40);
    if (event.key === '[') jump((stage?.distance ?? 0) - 20);
    if (event.key === ']') jump((stage?.distance ?? 0) + 20);
  }
  if (event.code === 'Space' && (event.target === document.body || event.target === canvas)) {
    event.preventDefault();
    manualRun = true;
    setStateLabel();
  }
  if (event.code === 'ArrowLeft' || event.code === 'KeyA') stage?.moveLane(-1);
  if (event.code === 'ArrowRight' || event.code === 'KeyD') stage?.moveLane(1);
  if (event.code === 'ArrowDown' || event.code === 'KeyS') stage?.moveLane(0);
});
window.addEventListener('keyup', (event) => {
  if (event.code === 'Space') {
    manualRun = false;
    setStateLabel();
  }
});
window.addEventListener('blur', () => {
  manualRun = false;
  setStateLabel();
});
function startLoop(): void {
  if (frameId || !stage || pagePaused || pageDisposed) return;
  previousFrame = performance.now();
  frameId = requestAnimationFrame(animate);
}

bindPageLifecycle(window, {
  pause() {
    pagePaused = true;
    manualRun = false;
    if (cameraOn || cameraPending || stream || feed || landmarker) stopCamera();
    const wasInRoom = net !== undefined;
    leaveRoom();
    if (wasInRoom) netStatus.textContent = 'Fora da sala';
    if (frameId) {
      cancelAnimationFrame(frameId);
      frameId = 0;
    }
    setStateLabel();
  },
  resume() {
    pagePaused = false;
    if (!stage) return;
    stage.resize();
    startLoop();
  },
  dispose() {
    pageDisposed = true;
    stage?.dispose();
    stage = undefined;
  },
});

const decimal = (value: number, digits = 0) =>
  value.toLocaleString('pt-BR', { maximumFractionDigits: digits, minimumFractionDigits: digits });
const duration = (seconds: number) => `${Math.floor(seconds / 60)} min ${String(Math.floor(seconds % 60)).padStart(2, '0')} s`;
const weightKg = () => Math.min(250, Math.max(30, Number(weightInput.value) || DEFAULT_WEIGHT_KG));

function rows(list: HTMLElement, entries: Array<[string, string]>): void {
  list.replaceChildren(
    ...entries.flatMap(([label, value]) => {
      const term = document.createElement('dt');
      const detail = document.createElement('dd');
      term.textContent = label;
      detail.textContent = value;
      return [term, detail];
    }),
  );
}

function endSession(): void {
  if (ended || !lastHud) return;
  ended = true;
  const weight = weightKg();
  const result = session.summary(weight);
  rows(summaryMeasured, [
    ['Tempo ativo', duration(result.activeS)],
    ['Cadência média', result.meanCadenceSpm ? `${decimal(result.meanCadenceSpm)} passos/min` : '—'],
    ['Cadência de pico', result.peakCadenceSpm ? `${decimal(result.peakCadenceSpm)} passos/min` : '—'],
    ['Consistência de ritmo', result.consistency === undefined ? '—' : `${decimal(result.consistency)}%`],
    ['Distância na trilha', `${decimal(result.distanceM)} m`],
    ['Posição', `${lastHud.place}º de ${lastHud.runners}`],
  ]);
  rows(summaryEstimated, [
    ['Calorias (METs pela intensidade)', `${decimal(result.kcal, 1)} kcal`],
    ['Peso usado na conta', `${decimal(weight)} kg`],
  ]);
  summaryNote.textContent = result.simulated
    ? 'Atenção: parte desta corrida veio da prévia pelo teclado, não da câmera.'
    : 'A distância é virtual: vem do ritmo medido pela câmera, não de deslocamento real.';
  summaryPanel.hidden = false;
}

endButton.addEventListener('click', endSession);
element<HTMLButtonElement>('restart-button').addEventListener('click', () => {
  ended = false;
  finishedAt = undefined;
  lastHud = undefined;
  session = new SessionStats();
  summaryPanel.hidden = true;
  stage?.restart();
});

function leaveRoom(): void {
  net?.close();
  stage?.leftRoom();
  voice?.dispose();
  voiceBridge?.close();
  net = undefined;
  voice = undefined;
  voiceBridge = undefined;
  joinButton.textContent = 'Entrar na sala';
  micButton.disabled = true;
  micButton.textContent = 'Ligar microfone';
}

function showPeers(): void {
  if (!net) return;
  const count = net?.peerCount ?? 0;
  netStatus.textContent = `Na sala · ${count} ${count === 1 ? 'outro corredor' : 'outros corredores'}`;
}

const forward = new Vector3();

/** The ears ride with the camera; yaw 0 faces -Z and grows to the left, as in three.js. */
function listenerPose(): PlayerPose3D {
  const { position } = stage!.camera;
  const { x, z } = stage!.camera.getWorldDirection(forward);
  return { x: position.x, y: position.y, z: position.z, yawRad: Math.atan2(-x, -z) };
}

/** A voice comes from the runner's head. */
function voicePose(id: number): PlayerPose3D | undefined {
  const at = stage?.remotePosition(id);
  return at && { x: at.x, y: at.y + 1.6, z: at.z };
}

function joinRoom(): void {
  netStatus.textContent = 'Conectando…';
  micButton.disabled = true;
  let welcomed = false;
  const client: NetClient = new NetClient({
    welcome: () => {
      if (net !== client) return;
      welcomed = true;
      micButton.disabled = false;
      showPeers();
      client.sendState(stage!.localState(packAppearance(readAppearance())));
    },
    join: () => {
      if (net !== client || !welcomed) return;
      showPeers();
      // A hidden tab sends no frames: without this a newcomer would never learn where this runner is.
      client.sendState(stage!.localState(packAppearance(readAppearance())));
    },
    leave: (id) => {
      if (net !== client) return;
      stage?.removeRemote(id);
      showPeers();
    },
    state: (id, state) => {
      if (net !== client) return;
      stage?.setRemote(id, state);
      // Browsers slow a hidden tab's timers to one a minute while it has no voice connection.
      if (document.hidden) voiceBridge?.tick();
    },
    signal: (from, signal) => {
      if (net !== client) return;
      voiceBridge?.receive(from, signal);
    },
    finish: (id, order) => {
      if (net !== client) return;
      stage?.setFinish(id, order);
    },
    closed: () => {
      if (net !== client) return;
      leaveRoom();
      netStatus.textContent = 'Conexão encerrada (sala cheia ou servidor parado).';
    },
  });
  net = client;
  voiceBridge = new RelayVoiceBridge(client, voicePose, listenerPose);
  // Resumed inside the click, which is what lets the browser start audio. Only listens until the microphone is on.
  voice = new ProximityVoice(voiceBridge, { microphone: false });
  void voice.resume().catch((error) => console.warn('Voz:', error));
  joinButton.textContent = 'Sair da sala';
}

joinButton.addEventListener('click', () => {
  if (!net) return joinRoom();
  leaveRoom();
  netStatus.textContent = 'Fora da sala';
});
micButton.addEventListener('click', async () => {
  if (!voice) return;
  const chat = voice;
  const on = chat.microphone === 'off';
  micButton.disabled = true;
  try {
    await chat.setMicrophone(on);
  } catch (error) {
    console.warn('Microfone:', error);
  } finally {
    if (voice === chat) {
      micButton.disabled = false;
      micButton.textContent = chat.microphone === 'off' ? 'Ligar microfone' : 'Desligar microfone';
      if (on && chat.microphone === 'off') netStatus.textContent = 'Microfone indisponível.';
      else showPeers();
    }
  }
});

function animate(now: number): void {
  if (pagePaused || pageDisposed || !stage) {
    frameId = 0;
    return;
  }
  frameId = requestAnimationFrame(animate);
  const dt = Math.min(Math.max((now - previousFrame) / 1000, 0), 0.08);
  previousFrame = now;
  dropStaleReading(performance.now());
  const frame = manualRun
    ? {
        gait: 'run' as const,
        cadenceSpm: 172,
        speed01: 0.78,
        speedMps: 3.5,
        trackingState: 'tracked' as const,
        coasting: false,
      }
    : telemetry;
  const finished = lastHud?.finished ?? false;
  const hud = stage.update(dt, preview && !manualRun ? { ...frame, speedMps: 0 } : frame, {
    dance: finished || ended || armsUp,
    stopped: finished || ended,
    inspecting: preview,
  });
  lastHud = hud;
  if (!ended) {
    session.update(dt, { speed: hud.speed, cadenceSpm: frame.cadenceSpm, simulated: manualRun });
    // Rivals move in 50 ms steps: wait a moment so a photo finish is settled before freezing the place.
    finishedAt = hud.finished ? (finishedAt ?? now) : undefined;
    // In a room, also wait (not forever) for the relay to place this finish among the others.
    const waited = finishedAt === undefined ? 0 : now - finishedAt;
    if (waited >= 200 && (!net || stage.finishConfirmed || waited >= 2000)) endSession();
  }
  // The crossing is sent at once: the relay orders finishers by arrival.
  if (net && (now - lastSend >= 1000 / SEND_HZ || (hud.finished && !finished))) {
    lastSend = now;
    net.sendState(stage.localState(packAppearance(readAppearance())));
  }
  if (voiceBridge && now - lastVoiceTick >= 1000 / SEND_HZ) {
    lastVoiceTick = now;
    voiceBridge.tick();
  }
  showHud(hud, now);
}

const nextFrame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));

/** Runs the six inspection points in the real camera and adds the frame budget to the map's report. */
async function validateRuntime(trail: TrailScene): Promise<void> {
  let drawCalls = 0;
  let fps = Infinity;
  for (const s of [20, 260, 520, 740, 960, 1220]) {
    jump(s);
    for (let i = 0; i < 30; i += 1) await nextFrame();
    const from = await nextFrame();
    let to = from;
    const frames = 90;
    for (let i = 0; i < frames; i += 1) {
      to = await nextFrame();
      drawCalls = Math.max(drawCalls, trail.stats().drawCalls);
    }
    fps = Math.min(fps, (frames * 1000) / (to - from));
  }
  const report = formatReport(validateTrail(trail.map, { drawCalls, fps, renderer: trail.stats().renderer }));
  console.log(report);
  reportOutput.textContent = report;
  reportOutput.hidden = false;
  jump(parseStartDistance());
}

async function startGame(): Promise<void> {
  buildChoices();
  cameraButton.disabled = true;
  appearanceForm.disabled = true;
  assetStatus.textContent = 'Carregando personagens e cenário…';
  try {
    const nextStage = new TrailScene(canvas, (loaded, total) => {
      assetStatus.textContent = `Carregando assets ${loaded}/${total}…`;
    });
    stage = nextStage;
    await nextStage.load(readAppearance());
    if (pageDisposed || stage !== nextStage) {
      nextStage.dispose();
      return;
    }
    appearanceForm.disabled = false;
    cameraButton.disabled = false;
    assetStatus.textContent = `${CHARACTERS.length} personagens Kenney Mini`;
    setCameraStatus('Ligue a câmera para jogar ou segure Espaço para pré-visualizar');
    endButton.disabled = false;
    joinButton.disabled = false;
    if (preview) {
      jump(parseStartDistance());
      setCameraStatus('Inspeção do mapa · teclas 1–6 trocam de zona, [ e ] andam 20 m, Espaço corre');
    }
    startLoop();
    if (query.has('validate')) void validateRuntime(nextStage);
  } catch (error) {
    assetStatus.textContent = `Falha ao carregar os assets: ${error instanceof Error ? error.message : error}`;
    setCameraStatus('Confira os arquivos em public/assets/kenney e recarregue a página.');
    cameraButton.disabled = true;
  }
}

void startGame();
