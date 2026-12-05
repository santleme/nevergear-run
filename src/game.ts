import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import type { PoseSnapshot } from './detector/types.ts';
import { RunPipeline } from './pipeline.ts';
import { watchCamera } from './vision/cameraFeed.ts';
import { createPoseLandmarker } from './vision/createLandmarker.ts';
import {
  DEFAULT_APPEARANCE,
  HAIR_COLORS,
  HAIR_OPTIONS,
  type Appearance,
  type HairColor,
  type HairStyle,
  type SkinTone,
} from './game/avatar.ts';
import { TrailScene, type RaceHud, type RunnerTelemetry } from './game/trailScene.ts';
import { ArmsUp } from './game/gestures.ts';
import { DEFAULT_WEIGHT_KG, SessionStats } from './game/session.ts';
import { NetClient } from './net/client.ts';
import { packAppearance, SEND_HZ } from './net/protocol.ts';
import { VoiceChat } from './net/voice.ts';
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
const bodySelect = element<HTMLSelectElement>('body-choice');
const skinSelect = element<HTMLSelectElement>('skin-choice');
const hairSelect = element<HTMLSelectElement>('hair-choice');
const beardToggle = element<HTMLInputElement>('beard-toggle');
const glassesToggle = element<HTMLInputElement>('glasses-toggle');

const pipeline = new RunPipeline();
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
let finishedAt: number | undefined;
let armsUp = false;
let net: NetClient | undefined;
let voice: VoiceChat | undefined;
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

const colorButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-hair-color]')];
const skinButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-skin]')];
const laneButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-lane]')];

function buildChoices(): void {
  hairSelect.innerHTML = HAIR_OPTIONS.map((option) => `<option value="${option.id}">${option.label}</option>`).join('');
  hairSelect.value = DEFAULT_APPEARANCE.hair;
  skinButtons.forEach((button) => {
    const tone = button.dataset.skin;
    button.setAttribute('aria-pressed', String(tone === DEFAULT_APPEARANCE.skin));
  });
  colorButtons.forEach((button) => {
    const color = button.dataset.hairColor;
    const option = HAIR_COLORS.find((item) => item.id === color);
    if (option) button.style.setProperty('--swatch', option.swatch);
    button.setAttribute('aria-pressed', String(color === DEFAULT_APPEARANCE.hairColor));
  });
}

function readAppearance(): Appearance {
  const hairColor = colorButtons.find((button) => button.getAttribute('aria-pressed') === 'true')?.dataset.hairColor;
  return {
    body: bodySelect.value === 'female' ? 'female' : 'male',
    skin: skinSelect.value === 'light' ? 'light' : 'dark',
    hair: HAIR_OPTIONS.some((option) => option.id === hairSelect.value)
      ? (hairSelect.value as HairStyle)
      : DEFAULT_APPEARANCE.hair,
    hairColor: HAIR_COLORS.some((option) => option.id === hairColor)
      ? (hairColor as HairColor)
      : DEFAULT_APPEARANCE.hairColor,
    beard: beardToggle.checked,
    glasses: glassesToggle.checked,
  };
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
  const run = pipeline.update(snapshot);
  armsUp = arms.update(snapshot.landmarks, now);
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
  setStateLabel();
}

async function startCamera(): Promise<void> {
  cameraButton.disabled = true;
  cameraStatus.textContent = 'Pedindo acesso à câmera…';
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
    telemetry = NO_PLAYER;
    cameraOn = true;
    cameraButton.textContent = 'Desligar câmera';
    cameraStatus.textContent = 'Câmera ligada · a imagem fica neste dispositivo';
    feed = watchCamera(video, track, {
      frame: handleSnapshot,
      ended: () => {
        stopCamera();
        cameraStatus.textContent = 'A câmera foi desconectada · ligue novamente para continuar';
      },
    });
    setStateLabel();
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    video.srcObject = null;
    landmarker?.close();
    landmarker = undefined;
    cameraStatus.textContent = `Não foi possível ligar a câmera: ${error instanceof Error ? error.message : error}`;
  } finally {
    cameraButton.disabled = false;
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
  telemetry = NO_PLAYER;
  cameraButton.textContent = 'Ligar câmera';
  cameraStatus.textContent = 'Câmera desligada';
  setStateLabel();
}

cameraButton.addEventListener('click', () => {
  if (cameraOn) stopCamera();
  else void startCamera();
});

for (const input of [bodySelect, skinSelect, hairSelect, beardToggle, glassesToggle])
  input.addEventListener('change', updateAppearance);

colorButtons.forEach((button) => {
  button.addEventListener('click', () => {
    colorButtons.forEach((other) => other.setAttribute('aria-pressed', String(other === button)));
    updateAppearance();
  });
});

skinButtons.forEach((button) => {
  button.addEventListener('click', () => {
    const tone = button.dataset.skin;
    if (tone !== 'dark' && tone !== 'light') return;
    skinSelect.value = tone as SkinTone;
    skinButtons.forEach((other) => other.setAttribute('aria-pressed', String(other === button)));
    updateAppearance();
  });
});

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
window.addEventListener('beforeunload', () => {
  stopCamera();
  leaveRoom();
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
  session = new SessionStats();
  summaryPanel.hidden = true;
  stage?.restart();
});

function leaveRoom(): void {
  net?.close();
  stage?.leftRoom();
  voice?.close();
  net = undefined;
  voice = undefined;
  joinButton.textContent = 'Entrar na sala';
  micButton.disabled = true;
  micButton.textContent = 'Ligar microfone';
}

function showPeers(): void {
  if (!net) return;
  const count = net?.peerCount ?? 0;
  netStatus.textContent = `Na sala · ${count} ${count === 1 ? 'outro corredor' : 'outros corredores'}`;
}

function joinRoom(): void {
  // Created inside the click, which is what lets the browser start audio.
  const chat = new VoiceChat((to, signal) => net?.sendSignal(to, signal));
  voice = chat;
  netStatus.textContent = 'Conectando…';
  const client: NetClient = new NetClient({
    join: (id, initiator) => {
      chat.add(id, initiator);
      showPeers();
    },
    leave: (id) => {
      chat.remove(id);
      stage?.removeRemote(id);
      showPeers();
    },
    state: (id, state) => stage?.setRemote(id, state),
    signal: (from, signal) => chat.signal(from, signal),
    finish: (id, order) => stage?.setFinish(id, order),
    closed: () => {
      if (net !== client) return;
      leaveRoom();
      netStatus.textContent = 'Conexão encerrada (sala cheia ou servidor parado).';
    },
  });
  net = client;
  joinButton.textContent = 'Sair da sala';
  micButton.disabled = false;
  showPeers();
}

joinButton.addEventListener('click', () => {
  if (!net) return joinRoom();
  leaveRoom();
  netStatus.textContent = 'Fora da sala';
});
micButton.addEventListener('click', async () => {
  if (!voice) return;
  try {
    const chat = voice;
    await chat.setMicrophone(!chat.speaking);
    if (voice === chat) micButton.textContent = chat.speaking ? 'Desligar microfone' : 'Ligar microfone';
  } catch (error) {
    netStatus.textContent = `Microfone indisponível: ${error instanceof Error ? error.message : error}`;
  }
});

function animate(now: number): void {
  requestAnimationFrame(animate);
  const dt = Math.min((now - previousFrame) / 1000, 0.08);
  previousFrame = now;
  if (!stage) return;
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
  voice?.update(stage.camera, stage.remotePosition);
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
  jump(Number(query.get('s') ?? 20));
}

async function startGame(): Promise<void> {
  buildChoices();
  cameraButton.disabled = true;
  appearanceForm.disabled = true;
  assetStatus.textContent = 'Carregando personagens e corrida Standard…';
  try {
    stage = new TrailScene(canvas, (loaded, total) => {
      assetStatus.textContent = `Carregando assets ${loaded}/${total}…`;
    });
    await stage.load();
    stage.setAppearance(readAppearance());
    appearanceForm.disabled = false;
    cameraButton.disabled = false;
    assetStatus.textContent = 'Standard gratuito · 2 corpos · 5 cabelos · barba · 5 animações';
    cameraStatus.textContent = 'Ligue a câmera para jogar ou segure Espaço para pré-visualizar';
    endButton.disabled = false;
    joinButton.disabled = false;
    if (preview) {
      jump(Number(query.get('s') ?? 20));
      cameraStatus.textContent = 'Inspeção do mapa · teclas 1–6 trocam de zona, [ e ] andam 20 m, Espaço corre';
    }
    requestAnimationFrame(animate);
    if (query.has('validate')) void validateRuntime(stage);
  } catch (error) {
    assetStatus.textContent = `Falha ao carregar os assets: ${error instanceof Error ? error.message : error}`;
    cameraStatus.textContent = 'Confira os arquivos em public/assets/quaternius e recarregue a página.';
    cameraButton.disabled = true;
  }
}

void startGame();
