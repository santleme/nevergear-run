import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import { Vector3 } from 'three';
import type { PoseSnapshot } from './detector/types.ts';
import { KneeWalkDetector, walkSpeedFromCadence } from './detector/kneeWalk.ts';
import { RunPipeline } from './pipeline.ts';
import { watchCamera } from './vision/cameraFeed.ts';
import { createPoseLandmarker } from './vision/createLandmarker.ts';
import { CHARACTERS, DEFAULT_APPEARANCE, type Appearance } from './game/characters.ts';
import { TrailScene, type RaceHud, type RunnerTelemetry } from './game/trailScene.ts';
import { ArmsUp } from './game/gestures.ts';
import { DEFAULT_WEIGHT_KG, SessionStats } from './game/session.ts';
import { NetClient } from './net/client.ts';
import { packAppearance, SEND_HZ } from './net/protocol.ts';
import { RelayVoiceBridge } from './net/voiceBridge.ts';
import { ProximityVoice } from './voice/proximityVoice.ts';
import type { PlayerPose3D } from './voice/types.ts';
import { ZONES } from './trail/map.ts';
import { TRAIL_LENGTH } from './trail/math.ts';
import { formatReport, validateTrail } from './trail/validate.ts';

const element = <T extends HTMLElement>(id: string) => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Elemento obrigatório ausente: #${id}`);
  return found as T;
};

const optionalElement = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;

const canvas = element<HTMLCanvasElement>('trail-canvas');
const video = element<HTMLVideoElement>('camera-video');
const cameraOverlay = optionalElement<HTMLCanvasElement>('camera-overlay');
const walkDebug = optionalElement<HTMLElement>('walk-debug');
const cameraButton = element<HTMLButtonElement>('camera-button');
const cameraStatus = optionalElement<HTMLElement>('camera-status');
const finishButton = optionalElement<HTMLButtonElement>('finish-button');
const assetStatus = optionalElement<HTMLElement>('asset-status');
const gaitStatus = optionalElement<HTMLElement>('gait-status');
const distanceOutput = optionalElement<HTMLElement>('distance-output');
const speedOutput = optionalElement<HTMLElement>('speed-output');
const cadenceOutput = optionalElement<HTMLElement>('cadence-output');
const placeOutput = optionalElement<HTMLElement>('place-output');
const progressBar = optionalElement<HTMLElement>('race-progress');
const finishStatus = optionalElement<HTMLElement>('finish-status');
const zoneOutput = optionalElement<HTMLElement>('zone-output');
const endButton = optionalElement<HTMLButtonElement>('end-button');
const startScreen = optionalElement<HTMLElement>('start-screen');
const startButton = optionalElement<HTMLButtonElement>('start-button');
const startSubtitle = optionalElement<HTMLElement>('start-subtitle');
const summaryPanel = optionalElement<HTMLElement>('summary');
const summaryMeasured = optionalElement<HTMLElement>('summary-measured');
const summaryEstimated = optionalElement<HTMLElement>('summary-estimated');
const summaryNote = optionalElement<HTMLElement>('summary-note');
const weightInput = optionalElement<HTMLInputElement>('weight-input');
const joinButton = optionalElement<HTMLButtonElement>('join-button');
const micButton = optionalElement<HTMLButtonElement>('mic-button');
const netStatus = optionalElement<HTMLElement>('net-status');
const reportOutput = optionalElement<HTMLElement>('report-output');
const query = new URLSearchParams(location.search);
/** `?trailPreview=1` or `?s=250`: look around the map from the real player camera, without a race. */
const preview = query.has('trailPreview') || query.has('s') || query.has('validate');
const appearanceForm = optionalElement<HTMLFieldSetElement>('appearance-form');
const characterSelect = element<HTMLSelectElement>('character-choice');

const pipeline = new RunPipeline();
const kneeWalk = new KneeWalkDetector();
let stage: TrailScene | undefined;
let landmarker: PoseLandmarker | undefined;
let stream: MediaStream | undefined;
let feed: ReturnType<typeof watchCamera> | undefined;
let cameraOn = false;
let manualRun = false;
let previousFrame = performance.now();
let lastHudUpdate = 0;
let lastSend = 0;
let session = new SessionStats();
let lastHud: RaceHud | undefined;
let ended = false;
let waitingToStart = false;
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
let coastSpeedMps = 0;
const GAME_DECEL_TAU_S = 1.8;

const laneButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-lane]')];

function buildChoices(): void {
  if (!characterSelect) return;
  characterSelect.innerHTML = CHARACTERS.map(({ id, label }) => `<option value="${id}">${label}</option>`).join('');
  characterSelect.value = DEFAULT_APPEARANCE.character;
}

function readAppearance(): Appearance {
  return { character: CHARACTERS.find(({ id }) => id === characterSelect?.value)?.id ?? DEFAULT_APPEARANCE.character };
}

function updateAppearance(): void {
  stage?.setAppearance(readAppearance());
}

function showHud(hud: RaceHud, now: number): void {
  if (now - lastHudUpdate < 100) return;
  lastHudUpdate = now;
  if (distanceOutput) distanceOutput.textContent = Math.floor(hud.distance).toLocaleString('pt-BR');
  if (speedOutput) speedOutput.textContent = hud.speed.toFixed(1).replace('.', ',');
  if (cadenceOutput) cadenceOutput.textContent = String(Math.round(hud.cadence));
  if (placeOutput) placeOutput.textContent = `${hud.place}º / ${hud.runners}`;
  if (zoneOutput) zoneOutput.textContent = hud.zone;
  if (progressBar) progressBar.style.transform = `scaleX(${hud.progress01})`;
  if (finishStatus) {
    finishStatus.textContent = hud.finished ? 'CHEGADA · corrida concluída' : `${Math.round(hud.progress01 * 100)}% DA PROVA`;
  }
}

function setStateLabel(): void {
  if (!gaitStatus) return;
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

function drawCameraOverlay(landmarks: PoseSnapshot['landmarks']): void {
  if (!cameraOverlay) return;
  const w = cameraOverlay.clientWidth || 220;
  const h = cameraOverlay.clientHeight || 124;
  if (cameraOverlay.width !== w || cameraOverlay.height !== h) {
    cameraOverlay.width = w;
    cameraOverlay.height = h;
  }
  const ctx = cameraOverlay.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  if (!landmarks.length) return;

  const drawSegment = (aIdx: number, bIdx: number, color: string) => {
    const a = landmarks[aIdx];
    const b = landmarks[bIdx];
    if (!a || !b || (a.visibility ?? 1) < 0.4 || (b.visibility ?? 1) < 0.4) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(a.x * w, a.y * h);
    ctx.lineTo(b.x * w, b.y * h);
    ctx.stroke();
  };

  drawSegment(11, 12, '#7ee081');
  drawSegment(11, 13, '#d6ee79');
  drawSegment(12, 14, '#d6ee79');

  for (const idx of [11, 12, 13, 14, 25, 26, 27, 28]) {
    const p = landmarks[idx];
    if (!p) continue;
    const ok = (p.visibility ?? 1) >= 0.4;
    ctx.fillStyle = ok ? (idx <= 14 ? '#d6ee79' : '#7ee081') : 'rgba(255,140,80,0.45)';
    ctx.beginPath();
    ctx.arc(p.x * w, p.y * h, ok ? 3.5 : 2.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

function handleSnapshot(now: number): void {
  if (!landmarker) return;
  const result = landmarker.detectForVideo(video, now);
  const snapshot: PoseSnapshot = {
    timestampMs: now,
    landmarks: result.landmarks[0] ?? [],
    worldLandmarks: result.worldLandmarks[0] ?? [],
    trackingState: 'tracked',
    bodyConfidence: 1,
    frameWidth: video.videoWidth,
    frameHeight: video.videoHeight,
  };
  drawCameraOverlay(snapshot.landmarks);
  const run = pipeline.update(snapshot);
  const aspect = snapshot.frameWidth > 0 && snapshot.frameHeight > 0 ? snapshot.frameHeight / snapshot.frameWidth : 1;
  const walkReading = kneeWalk.update(snapshot.landmarks, now, snapshot.worldLandmarks, aspect);
  const walkSpm = walkReading.walking
    ? walkReading.cadenceSpm
    : run.locomotion.gait === 'walk'
      ? run.locomotion.cadenceSpm
      : 0;
  const walkSpeedMps = walkSpeedFromCadence(walkSpm);
  const speedMps = Math.max(run.continuous.smoothedSpeedMps, walkSpeedMps);
  const gait = walkReading.walking && run.locomotion.gait === 'still' ? 'walk' : run.locomotion.gait;
  armsUp = arms.update(snapshot.landmarks, now);
  const cadenceSpm = run.continuous.periodicity01 >= 0.3 ? run.continuous.cadenceSpm : walkSpm;
  telemetry = {
    gait,
    cadenceSpm,
    speed01: run.controls.sprintSpeed01,
    speedMps,
    trackingState: run.controls.trackingState,
    coasting: run.locomotion.coasting,
  };
  if (walkDebug) {
    const pts = [
      walkReading.visiblePoints.shoulders ? 'O' : '',
      walkReading.visiblePoints.elbows ? 'B' : '',
      walkReading.visiblePoints.knees ? 'J' : '',
      walkReading.visiblePoints.ankles ? 'T' : '',
    ]
      .filter(Boolean)
      .join('');
    const ch =
      run.continuous.smoothedSpeedMps > walkSpeedMps && run.continuous.smoothedSpeedMps >= 1
        ? 'corrida'
        : walkReading.walking
          ? walkReading.channel
          : run.locomotion.gait === 'walk'
            ? 'balanço'
            : 'parado';
    walkDebug.textContent = `${gait.toUpperCase()} (${ch}) · ${Math.round(cadenceSpm)} spm · [${pts || 'sem pontos'}]`;
  }
  setStateLabel();
}

/** A camera that stops delivering frames leaves nobody to measure: the last reading must not keep running. */
function dropStaleReading(now: number): void {
  if (telemetry === NO_PLAYER || !feed?.stale(now)) return;
  telemetry = NO_PLAYER;
  armsUp = false;
  setStateLabel();
}

async function startCamera(): Promise<void> {
  cameraButton.disabled = true;
  if (cameraStatus) cameraStatus.textContent = 'Pedindo acesso à câmera…';
  if (walkDebug) walkDebug.textContent = 'Pedindo câmera…';
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    });
    video.srcObject = stream;
    await video.play();
    landmarker = await createPoseLandmarker();
    const track = stream.getVideoTracks()[0];
    // An `ended` that fired while the model loaded will not fire again.
    if (!track || track.readyState === 'ended') throw new Error('a câmera foi desconectada');
    pipeline.reset();
    kneeWalk.reset();
    telemetry = NO_PLAYER;
    cameraOn = true;
    cameraButton.textContent = 'Desligar câmera';
    if (cameraStatus) cameraStatus.textContent = 'Câmera ligada · a imagem fica neste dispositivo';
    feed = watchCamera(video, track, {
      frame: handleSnapshot,
      ended: () => {
        stopCamera();
        if (cameraStatus) cameraStatus.textContent = 'A câmera foi desconectada · ligue novamente para continuar';
        if (walkDebug) walkDebug.textContent = 'Câmera desconectada · tente novamente';
        cameraButton.textContent = 'Tentar câmera novamente';
      },
    });
    setStateLabel();
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    video.srcObject = null;
    landmarker?.close();
    landmarker = undefined;
    const message = `Não foi possível ligar a câmera: ${error instanceof Error ? error.message : error}`;
    if (cameraStatus) cameraStatus.textContent = message;
    if (walkDebug) {
      walkDebug.textContent = message;
      walkDebug.title = message;
    }
    cameraButton.textContent = 'Tentar câmera novamente';
  } finally {
    if (cameraButton) cameraButton.disabled = false;
  }
}

function stopCamera(): void {
  cameraOn = false;
  armsUp = false;
  feed?.stop();
  feed = undefined;
  stream?.getTracks().forEach((track) => track.stop());
  stream = undefined;
  video.pause();
  video.srcObject = null;
  landmarker?.close();
  landmarker = undefined;
  pipeline.reset();
  kneeWalk.reset();
  telemetry = NO_PLAYER;
  cameraButton.textContent = 'Ligar câmera';
  if (cameraStatus) cameraStatus.textContent = 'Câmera desligada';
  if (walkDebug) {
    walkDebug.textContent = 'CÂMERA DESLIGADA';
    walkDebug.title = '';
  }
  drawCameraOverlay([]);
  setStateLabel();
}

cameraButton?.addEventListener('click', () => {
  if (cameraOn) stopCamera();
  else void startCamera();
});

characterSelect?.addEventListener('change', updateAppearance);

laneButtons.forEach((button) => {
  button.addEventListener('click', () => {
    const lane = Number(button.dataset.lane);
    if (lane === -1 || lane === 0 || lane === 1) stage?.moveLane(lane);
  });
});

function jump(distance: number): void {
  stage?.jumpTo(distance);
}

window.addEventListener('keydown', (event) => {
  if (preview) {
    const zone = ZONES[Number(event.key) - 1];
    if (zone) jump(zone.from + 40);
    if (event.key === '[') jump((stage?.distance ?? 0) - 20);
    if (event.key === ']') jump((stage?.distance ?? 0) + 20);
  }
  if (event.code === 'Space' && (event.target === document.body || event.target === canvas)) {
    event.preventDefault();
    if (!waitingToStart) {
      manualRun = true;
      setStateLabel();
    }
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
window.addEventListener('beforeunload', () => {
  stopCamera();
  leaveRoom();
});

const decimal = (value: number, digits = 0) =>
  value.toLocaleString('pt-BR', { maximumFractionDigits: digits, minimumFractionDigits: digits });
const duration = (seconds: number) => `${Math.floor(seconds / 60)} min ${String(Math.floor(seconds % 60)).padStart(2, '0')} s`;
const weightKg = () => Math.min(250, Math.max(30, Number(weightInput?.value) || DEFAULT_WEIGHT_KG));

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

function resetRaceState(showStartScreen: boolean): void {
  ended = false;
  finishedAt = undefined;
  lastHud = undefined;
  manualRun = false;
  armsUp = false;
  coastSpeedMps = 0;
  session = new SessionStats();
  stage?.restart();
  waitingToStart = showStartScreen && !preview;
  if (startScreen) startScreen.hidden = !waitingToStart;
  if (summaryPanel) summaryPanel.hidden = true;
}

function endSession(): void {
  if (ended || !lastHud) return;
  ended = true;
  if (!summaryPanel || !summaryMeasured || !summaryEstimated || !summaryNote) {
    if (startSubtitle) startSubtitle.textContent = 'Corrida concluída! Clique em Start para correr novamente.';
    resetRaceState(true);
    return;
  }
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

endButton?.addEventListener('click', endSession);
startButton?.addEventListener('click', () => {
  resetRaceState(false);
  canvas.focus();
});
finishButton?.addEventListener('click', () => {
  if (!stage) return;
  waitingToStart = false;
  if (startScreen) startScreen.hidden = true;
  stage.jumpTo(TRAIL_LENGTH);
  canvas.focus();
});
optionalElement<HTMLButtonElement>('restart-button')?.addEventListener('click', () => {
  resetRaceState(false);
});

function leaveRoom(): void {
  net?.close();
  stage?.leftRoom();
  voice?.dispose();
  voiceBridge?.close();
  net = undefined;
  voice = undefined;
  voiceBridge = undefined;
  if (joinButton) joinButton.textContent = 'Entrar na sala';
  if (micButton) {
    micButton.disabled = true;
    micButton.textContent = 'Ligar microfone';
  }
}

function showPeers(): void {
  if (!net || !netStatus) return;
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
  if (netStatus) netStatus.textContent = 'Conectando…';
  const client: NetClient = new NetClient({
    join: () => {
      showPeers();
      // A hidden tab sends no frames: without this a newcomer would never learn where this runner is.
      net?.sendState(stage!.localState(packAppearance(readAppearance())));
    },
    leave: (id) => {
      stage?.removeRemote(id);
      showPeers();
    },
    state: (id, state) => {
      stage?.setRemote(id, state);
      // Browsers slow a hidden tab's timers to one a minute while it has no voice connection.
      if (document.hidden) voiceBridge?.tick();
    },
    signal: (from, signal) => voiceBridge?.receive(from, signal),
    finish: (id, order) => stage?.setFinish(id, order),
    closed: () => {
      if (net !== client) return;
      leaveRoom();
      if (netStatus) netStatus.textContent = 'Conexão encerrada (sala cheia ou servidor parado).';
    },
  });
  net = client;
  voiceBridge = new RelayVoiceBridge(client, voicePose, listenerPose);
  // Resumed inside the click, which is what lets the browser start audio. Only listens until the microphone is on.
  voice = new ProximityVoice(voiceBridge, { microphone: false });
  void voice.resume().catch((error) => console.warn('Voz:', error));
  if (joinButton) joinButton.textContent = 'Sair da sala';
  if (micButton) micButton.disabled = false;
  showPeers();
}

joinButton?.addEventListener('click', () => {
  if (!net) return joinRoom();
  leaveRoom();
  if (netStatus) netStatus.textContent = 'Fora da sala';
});
micButton?.addEventListener('click', async () => {
  if (!voice || !micButton) return;
  const chat = voice;
  const on = chat.microphone === 'off';
  micButton.disabled = true;
  await chat.setMicrophone(on);
  if (voice !== chat) return;
  micButton.disabled = false;
  micButton.textContent = chat.microphone === 'off' ? 'Ligar microfone' : 'Desligar microfone';
  if (on && chat.microphone === 'off' && netStatus) netStatus.textContent = 'Microfone indisponível.';
  else showPeers();
});

function animate(now: number): void {
  requestAnimationFrame(animate);
  const dt = Math.min((now - previousFrame) / 1000, 0.08);
  previousFrame = now;
  if (!stage) return;
  dropStaleReading(performance.now());
  const targetSpeedMps =
    telemetry.trackingState === 'lost' || telemetry.trackingState === 'calibrating'
      ? 0
      : Math.max(0, telemetry.speedMps);
  if (targetSpeedMps >= coastSpeedMps) {
    coastSpeedMps = targetSpeedMps;
  } else {
    coastSpeedMps += (targetSpeedMps - coastSpeedMps) * (1 - Math.exp(-dt / GAME_DECEL_TAU_S));
    if (coastSpeedMps < 0.05 && targetSpeedMps === 0) coastSpeedMps = 0;
  }

  const effectiveTelemetry: RunnerTelemetry =
    coastSpeedMps > targetSpeedMps
      ? {
          ...telemetry,
          speedMps: coastSpeedMps,
          trackingState: telemetry.trackingState === 'lost' ? 'degraded' : telemetry.trackingState,
          coasting: true,
        }
      : telemetry;

  const frame = manualRun
    ? {
        gait: 'run' as const,
        cadenceSpm: 172,
        speed01: 0.78,
        speedMps: 3.5,
        trackingState: 'tracked' as const,
        coasting: false,
      }
    : effectiveTelemetry;
  const finished = lastHud?.finished ?? false;
  const hud = stage.update(dt, preview && !manualRun ? { ...frame, speedMps: 0 } : frame, {
    dance: !waitingToStart && (finished || ended || armsUp),
    stopped: waitingToStart || finished || ended,
    inspecting: preview,
  });
  lastHud = hud;
  if (!ended && !waitingToStart) {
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
  voiceBridge?.tick();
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
  if (reportOutput) {
    reportOutput.textContent = report;
    reportOutput.hidden = false;
  }
  jump(Number(query.get('s') ?? 20));
}

async function startGame(): Promise<void> {
  buildChoices();
  if (startButton) startButton.disabled = true;
  cameraButton.disabled = true;
  if (finishButton) finishButton.disabled = true;
  if (appearanceForm) appearanceForm.disabled = true;
  if (assetStatus) assetStatus.textContent = 'Carregando personagens e cenário…';
  try {
    stage = new TrailScene(canvas, (loaded, total) => {
      if (assetStatus) assetStatus.textContent = `Carregando assets ${loaded}/${total}…`;
    });
    await stage.load();
    stage.setAppearance(readAppearance());
    if (startButton) startButton.disabled = false;
    if (appearanceForm) appearanceForm.disabled = false;
    cameraButton.disabled = false;
    if (finishButton) finishButton.disabled = false;
    if (assetStatus) assetStatus.textContent = `${CHARACTERS.length} personagens Kenney Mini`;
    if (cameraStatus) cameraStatus.textContent = 'Ligue a câmera para jogar ou segure Espaço para pré-visualizar';
    if (endButton) endButton.disabled = false;
    if (joinButton) joinButton.disabled = false;
    if (preview) {
      jump(Number(query.get('s') ?? 20));
      if (cameraStatus) cameraStatus.textContent = 'Inspeção do mapa · teclas 1–6 trocam de zona, [ e ] andam 20 m, Espaço corre';
    } else {
      void startCamera();
    }
    requestAnimationFrame(animate);
    if (query.has('validate')) void validateRuntime(stage);
  } catch (error) {
    if (assetStatus) assetStatus.textContent = `Falha ao carregar os assets: ${error instanceof Error ? error.message : error}`;
    if (cameraStatus) cameraStatus.textContent = 'Confira os arquivos em public/assets/kenney e recarregue a página.';
    cameraButton.disabled = true;
  }
}

void startGame();
