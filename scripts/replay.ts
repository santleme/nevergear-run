// Runs the detector over recorded landmarks: npm run replay -- file.json [file.json ...]
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { PoseSnapshot } from '../src/detector/types.ts';
import { RunPipeline } from '../src/pipeline.ts';

const files = process.argv.slice(2);
if (!files.length) {
  console.error('Uso: npm run replay -- gravacao.json [gravacao2.json ...]');
  process.exit(1);
}

for (const file of files) {
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { frames?: unknown }).frames)) {
    throw new Error(`Arquivo inválido (esperado { label?, frames: [...] }): ${file}`);
  }
  const { frames, label } = parsed as { label?: string; frames: { snapshot: PoseSnapshot }[] };
  const pipeline = new RunPipeline();
  const count = { still: 0, walk: 0, run: 0 };
  let jumps = 0;
  let lost = 0;
  let tracked = 0;
  let speedSum = 0;
  let speedMax = 0;
  for (const { snapshot } of frames) {
    const { controls, locomotion, continuous, events } = pipeline.update(snapshot);
    if (controls.trackingState === 'lost') {
      lost += 1;
    } else {
      count[locomotion.gait] += 1;
      tracked += 1;
      speedSum += continuous.smoothedSpeedMps;
      if (continuous.smoothedSpeedMps > speedMax) speedMax = continuous.smoothedSpeedMps;
    }
    jumps += events.filter((event) => event.type === 'jump').length;
  }
  const percent = (n: number, total: number) => `${((100 * n) / Math.max(1, total)).toFixed(0)}%`;
  // Gait shares are over tracked frames only; a frame with no player is not standing still.
  const share = (n: number) => percent(n, tracked);
  const speedAvg = (speedSum / Math.max(1, tracked)).toFixed(1);
  console.log(
    `${basename(file)}${label ? ` [${label}]` : ''}: ${frames.length} quadros | sem rastreio ${percent(lost, frames.length)} | com rastreio: ` +
      `parado ${share(count.still)} | andando ${share(count.walk)} | correndo ${share(count.run)} | ` +
      `vel contínua méd/máx ${speedAvg}/${speedMax.toFixed(1)} m/s | pulos ${jumps}`,
  );
}
