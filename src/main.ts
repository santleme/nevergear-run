import type { PoseLandmarker } from '@mediapipe/tasks-vision';
import { framingAdvice, HeadWarning, type FramingAdvice } from './detector/framing.ts';
import type { PoseSnapshot } from './detector/types.ts';
import { RunPipeline } from './pipeline.ts';
import { Recorder } from './recorder.ts';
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
const pipeline = new RunPipeline();
const head = new HeadWarning();
let recording: Recorder | undefined;

let parts = 0;

/**
 * Lists a finished file as a link. The browser can silently refuse a download the page starts by
 * itself, so each one waits for a click and stays available for another try.
 */
function offer(file: Blob | undefined): void {
  if (!file) return;
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = `corrida-${label.value}-${Date.now()}.json`;
  link.textContent = `Baixar parte ${++parts}: ${label.value} (${(file.size / 1e6).toFixed(1)} MB)`;
  const item = document.createElement('li');
  item.append(link);
  element('files').append(item);
}

// The recordings live only in this page.
addEventListener('beforeunload', (event) => {
  if (recording || parts > 0) event.preventDefault();
});

function draw(snapshot: PoseSnapshot): void {
  const context = overlay.getContext('2d')!;
  overlay.width = snapshot.frameWidth;
  overlay.height = snapshot.frameHeight;
  context.fillStyle = context.strokeStyle = '#5f5';
  context.lineWidth = 4;
  const points = [0, 11, 12].map((index) => snapshot.landmarks[index]);
  for (const point of points) {
    if (!point) continue;
    context.beginPath();
    context.arc(point.x * overlay.width, point.y * overlay.height, 8, 0, 2 * Math.PI);
    context.fill();
  }
  const [, left, right] = points;
  if (!left || !right) return;
  context.beginPath();
  context.moveTo(left.x * overlay.width, left.y * overlay.height);
  context.lineTo(right.x * overlay.width, right.y * overlay.height);
  context.stroke();
}

function show(snapshot: PoseSnapshot): void {
  const { locomotion, controls } = pipeline.update(snapshot);
  const lost = controls.trackingState === 'lost';
  const state = element('state');
  state.textContent = lost ? 'SEM RASTREIO' : GAIT[locomotion.gait];
  state.dataset.gait = lost ? '' : locomotion.gait;
  element('numbers').textContent =
    `${Math.round(locomotion.cadenceSpm)} passos/min · intensidade ${Math.round(locomotion.intensity01 * 100)}%`;
  const advice = framingAdvice(snapshot);
  element('advice').textContent = head.update(snapshot)
    ? 'Sua cabeça saiu da imagem'
    : advice
      ? ADVICE[advice]
      : '';
  draw(snapshot);
}

function watch(landmarker: PoseLandmarker): void {
  const onFrame = (now: number) => {
    try {
      measure(now);
      video.requestVideoFrameCallback(onFrame);
    } catch (error) {
      element('state').textContent = 'ERRO';
      element('advice').textContent = `A detecção parou, recarregue a página: ${error instanceof Error ? error.message : error}`;
    }
  };
  const measure = (now: number) => {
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
    offer(recording?.push(snapshot));
    show(snapshot);
  };
  video.requestVideoFrameCallback(onFrame);
}

start.addEventListener('click', async () => {
  start.disabled = true;
  start.textContent = 'Carregando…';
  let stream: MediaStream | undefined;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    });
    video.srcObject = stream;
    await video.play();
    watch(await createPoseLandmarker());
    start.textContent = 'Câmera ligada';
    record.disabled = false;
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    element('advice').textContent = `Não deu para iniciar: ${error instanceof Error ? error.message : error}`;
    start.textContent = 'Tentar de novo';
    start.disabled = false;
  }
});

record.addEventListener('click', () => {
  if (!recording) {
    recording = new Recorder(label.value);
    record.textContent = 'Parar';
    label.disabled = true;
    return;
  }
  offer(recording.take());
  recording = undefined;
  record.textContent = 'Gravar';
  label.disabled = false;
});
