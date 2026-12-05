import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import { framingAdvice, HeadWarning, upsideDown, type FramingAdvice } from './detector/framing.ts';
import { visibleImagePoint } from './detector/math.ts';
import type { PoseSnapshot } from './detector/types.ts';
import { RunPipeline } from './pipeline.ts';
import { Recorder } from './recorder.ts';
import { watchCamera } from './vision/cameraFeed.ts';
import { createPoseLandmarker } from './vision/createLandmarker.ts';

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const video = element<HTMLVideoElement>('video');
const overlay = element<HTMLCanvasElement>('overlay');
const start = element<HTMLButtonElement>('start');
const record = element<HTMLButtonElement>('record');
const label = element<HTMLSelectElement>('label');

const GAIT = { still: 'PARADO', walk: 'ANDANDO', run: 'CORRENDO' } as const;
const ADVICE: Record<FramingAdvice, string> = {
  'no-body': 'Apareça na câmera com os dois ombros',
  'too-close': 'Afaste-se da câmera',
  headroom: 'Incline a câmera para cima ou afaste-se',
  'too-far': 'Chegue mais perto',
  'off-center': 'Vá para o meio da imagem',
};
const DRAW_MIN_CONFIDENCE = 0.5;

const pipeline = new RunPipeline();
const head = new HeadWarning();
let recording: { recorder: Recorder; label: string } | undefined;
let session:
  | { stream: MediaStream; landmarker: PoseLandmarker; feed: ReturnType<typeof watchCamera>; staleTimer: number }
  | undefined;
let startToken = 0;

let partNumber = 0;
let activeParts = 0;

// Lightweight rolling diagnostics to distinguish inference cost from detector/UI work.
const timings: { inference: number[]; pipeline: number[]; draw: number[] } = {
  inference: [],
  pipeline: [],
  draw: [],
};
let lastTimingReportAt = performance.now();

function reportTimings(now: number): void {
  if (now - lastTimingReportAt < 5_000) return;
  const percentile = (values: number[], fraction: number) => {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))]!;
  };
  const summary = Object.fromEntries(
    Object.entries(timings).map(([name, values]) => [
      name,
      { p50Ms: Number(percentile(values, 0.5).toFixed(1)), p95Ms: Number(percentile(values, 0.95).toFixed(1)) },
    ]),
  );
  console.info('[nevergear perf] last 5s', summary);
  for (const values of Object.values(timings)) values.length = 0;
  lastTimingReportAt = now;
}

/**
 * Lists a finished file as a link. The browser can silently refuse a download the page starts by
 * itself, so each one waits for a click and stays available for another try until dismissed.
 */
function offer(file: Blob | undefined, recordingLabel: string): void {
  if (!file) return;
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = `corrida-${recordingLabel}-${Date.now()}.json`;
  link.textContent = `Baixar parte ${++partNumber}: ${recordingLabel} (${(file.size / 1e6).toFixed(1)} MB)`;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = 'Remover';
  const item = document.createElement('li');
  remove.addEventListener('click', () => {
    URL.revokeObjectURL(url);
    item.remove();
    activeParts -= 1;
  });
  item.append(link, ' ', remove);
  element('files').append(item);
  activeParts += 1;
}

function stopRecording(): void {
  if (!recording) return;
  offer(recording.recorder.take(), recording.label);
  recording = undefined;
  record.textContent = 'Gravar';
  label.disabled = false;
}

function stopSession(): void {
  startToken += 1;
  stopRecording();
  if (session) {
    window.clearInterval(session.staleTimer);
    session.feed.stop();
    session.stream.getTracks().forEach((track) => track.stop());
    session.landmarker.close();
    session = undefined;
  }
  video.srcObject = null;
  pipeline.reset();
  head.reset();
  overlay.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height);
  for (const values of Object.values(timings)) values.length = 0;
  lastTimingReportAt = performance.now();
  record.disabled = true;
}

// The recordings live only in this page.
addEventListener('beforeunload', (event) => {
  if (recording || activeParts > 0) event.preventDefault();
});
addEventListener('pagehide', (event) => {
  const wasActive = session !== undefined || start.disabled;
  stopSession();
  if (event.persisted && wasActive) {
    const state = element('state');
    state.textContent = '—';
    state.dataset.gait = '';
    element('numbers').textContent = '';
    element('advice').textContent = '';
    start.textContent = 'Ligar câmera';
    start.disabled = false;
  }
});

function draw(snapshot: PoseSnapshot): number {
  const startedAt = performance.now();
  const context = overlay.getContext('2d');
  if (!context) return performance.now() - startedAt;
  if (overlay.width !== snapshot.frameWidth || overlay.height !== snapshot.frameHeight) {
    overlay.width = snapshot.frameWidth;
    overlay.height = snapshot.frameHeight;
  } else {
    context.clearRect(0, 0, overlay.width, overlay.height);
  }
  context.fillStyle = context.strokeStyle = '#5f5';
  context.lineWidth = 4;
  const points = [0, 11, 12].map((index) => {
    const point = snapshot.landmarks[index];
    return visibleImagePoint(point, DRAW_MIN_CONFIDENCE) ? point : undefined;
  });
  for (const point of points) {
    if (!point) continue;
    context.beginPath();
    context.arc(point.x * overlay.width, point.y * overlay.height, 8, 0, 2 * Math.PI);
    context.fill();
  }
  const [, left, right] = points;
  if (!left || !right) return performance.now() - startedAt;
  context.beginPath();
  context.moveTo(left.x * overlay.width, left.y * overlay.height);
  context.lineTo(right.x * overlay.width, right.y * overlay.height);
  context.stroke();
  return performance.now() - startedAt;
}

function setText(id: string, text: string): void {
  const node = element(id);
  if (node.textContent !== text) node.textContent = text;
}

function show(snapshot: PoseSnapshot): { pipelineMs: number; drawMs: number } {
  const pipelineStartedAt = performance.now();
  const clean = upsideDown(snapshot) ? { ...snapshot, landmarks: [], worldLandmarks: [] } : snapshot;
  const { locomotion, controls, continuous } = pipeline.update(clean);
  const pipelineMs = performance.now() - pipelineStartedAt;
  const lost = controls.trackingState === 'lost';
  const state = element('state');
  setText('state', lost ? 'SEM RASTREIO' : GAIT[locomotion.gait]);
  const gait = lost ? '' : locomotion.gait;
  if (state.dataset.gait !== gait) state.dataset.gait = gait;
  setText(
    'numbers',
    lost
      ? ''
      : `${Math.round(locomotion.cadenceSpm)} passos/min · ${continuous.smoothedSpeedMps.toFixed(1).replace('.', ',')} m/s · intensidade ${Math.round(locomotion.intensity01 * 100)}%`,
  );
  const advice = framingAdvice(clean);
  setText(
    'advice',
    head.update(clean)
      ? 'Sua cabeça saiu da imagem'
      : advice
        ? ADVICE[advice]
        : '',
  );
  const drawMs = draw(clean);
  return { pipelineMs, drawMs };
}

function failSession(title: string, advice: string, buttonLabel = 'Tentar de novo'): void {
  stopSession();
  const state = element('state');
  state.textContent = title;
  state.dataset.gait = '';
  element('numbers').textContent = '';
  element('advice').textContent = advice;
  start.textContent = buttonLabel;
  start.disabled = false;
}

function showLost(): void {
  const state = element('state');
  setText('state', 'SEM RASTREIO');
  if (state.dataset.gait !== '') state.dataset.gait = '';
  setText('numbers', '');
}

function attachFeed(stream: MediaStream, track: MediaStreamTrack, landmarker: PoseLandmarker): void {
  let droppedStale = false;
  const feed = watchCamera(video, track, {
    frame(timestampMs) {
      droppedStale = false;
      const inferenceStartedAt = performance.now();
      const result = landmarker.detectForVideo(video, timestampMs);
      timings.inference.push(performance.now() - inferenceStartedAt);
      const snapshot: PoseSnapshot = {
        timestampMs,
        landmarks: result.landmarks[0] ?? [],
        worldLandmarks: result.worldLandmarks[0] ?? [],
        trackingState: 'tracked',
        bodyConfidence: 1,
        frameWidth: video.videoWidth,
        frameHeight: video.videoHeight,
      };
      if (recording) offer(recording.recorder.push(snapshot), recording.label);
      const { pipelineMs, drawMs } = show(snapshot);
      timings.pipeline.push(pipelineMs);
      timings.draw.push(drawMs);
      reportTimings(performance.now());
    },
    ended() {
      failSession('SEM CÂMERA', 'A câmera foi desconectada.', 'Ligar câmera');
    },
    error(error) {
      failSession('ERRO', `A detecção parou: ${error instanceof Error ? error.message : error}`);
    },
  });
  const staleTimer = window.setInterval(() => {
    if (!session || droppedStale || !feed.stale(performance.now())) return;
    droppedStale = true;
    pipeline.reset();
    head.reset();
    overlay.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height);
    showLost();
  }, 500);
  session = { stream, landmarker, feed, staleTimer };
}

start.addEventListener('click', async () => {
  if (session) {
    stopSession();
    const state = element('state');
    state.textContent = '—';
    state.dataset.gait = '';
    element('numbers').textContent = '';
    element('advice').textContent = '';
    start.textContent = 'Ligar câmera';
    return;
  }
  if (typeof video.requestVideoFrameCallback !== 'function') {
    element('advice').textContent = 'Seu navegador não suporta requestVideoFrameCallback.';
    return;
  }
  const token = ++startToken;
  start.disabled = true;
  start.textContent = 'Carregando…';
  let stream: MediaStream | undefined;
  let landmarker: PoseLandmarker | undefined;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    });
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('Nenhuma câmera encontrada.');
    if (token !== startToken) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    video.srcObject = stream;
    await video.play();
    landmarker = await createPoseLandmarker();
    if (token !== startToken) {
      stream.getTracks().forEach((t) => t.stop());
      landmarker.close();
      video.srcObject = null;
      return;
    }
    if (track.readyState === 'ended') {
      stream.getTracks().forEach((t) => t.stop());
      landmarker.close();
      video.srcObject = null;
      failSession('SEM CÂMERA', 'A câmera foi desconectada.', 'Ligar câmera');
      return;
    }
    lastTimingReportAt = performance.now();
    attachFeed(stream, track, landmarker);
    start.textContent = 'Desligar câmera';
    start.disabled = false;
    record.disabled = false;
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    landmarker?.close();
    video.srcObject = null;
    if (token !== startToken) return;
    element('advice').textContent = `Não deu para iniciar: ${error instanceof Error ? error.message : error}`;
    start.textContent = 'Tentar de novo';
    start.disabled = false;
  }
});

record.addEventListener('click', () => {
  if (!recording) {
    recording = { recorder: new Recorder(label.value), label: label.value };
    record.textContent = 'Parar';
    label.disabled = true;
    return;
  }
  stopRecording();
});
